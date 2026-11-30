import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { RefusalGate, RefusalGates } from "@tracewayapp/core";

vi.mock("@rrweb/record", () => ({
  record: Object.assign(
    vi.fn(() => () => {}),
    { takeFullSnapshot: vi.fn() },
  ),
}));

import { TracewayFrontendClient } from "../client.js";
import { listByToken, OUTBOX_STORE, resetDatabase } from "../persistence/idb.js";
import { BodyEncoder, OtlpFetchTransport, OtlpRefused } from "./otlp-fetch.js";

interface Post {
  url: string;
  headers: Record<string, string>;
  keepalive: boolean;
  bytes: number;
  /** The body as the server reads it. */
  text: string;
}

let posts: Post[];
let answer: (post: Post) => Response;

/** Stands for the browser's `CompressionStream`, which the test DOM lacks a `Blob.stream()` for. */
const gzip = async (data: string | Uint8Array): Promise<Uint8Array> => new Uint8Array(gzipSync(Buffer.from(data as Uint8Array)));

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetDatabase();
  posts = [];
  answer = () => new Response(null, { status: 200 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const raw = Buffer.from(init.body as Uint8Array);
    const headers = init.headers as Record<string, string>;
    const post: Post = {
      url: String(url),
      headers,
      keepalive: init.keepalive === true,
      bytes: raw.length,
      text: (headers["Content-Encoding"] === "gzip" ? gunzipSync(raw) : raw).toString(),
    };
    posts.push(post);
    return answer(post);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

const HEADERS = { Authorization: "Bearer tok", "Content-Type": "application/json" };
const body = (chars: number) => new TextEncoder().encode(JSON.stringify({ resourceLogs: "log line ".repeat(Math.ceil(chars / 9)) }));

describe("OtlpFetchTransport", () => {
  it("gzips a body of 1 KB or more and says so; a smaller one leaves as it is", async () => {
    const transport = new OtlpFetchTransport("https://traceway.test/api/otel/v1/logs", HEADERS, new BodyEncoder(gzip));
    const large = body(20_000);
    await expect(transport.send(large, 10_000)).resolves.toEqual({ status: "success" });
    await expect(transport.send(body(300), 10_000)).resolves.toEqual({ status: "success" });

    expect(posts[0]!.headers).toEqual({ ...HEADERS, "Content-Encoding": "gzip" });
    expect(posts[0]!.text).toBe(new TextDecoder().decode(large));
    // The same batch is a twentieth of its size on the wire.
    expect(posts[0]!.bytes).toBeLessThan(large.byteLength / 20);
    expect(posts[1]!.headers).toEqual(HEADERS);
    expect(posts.every((post) => post.keepalive)).toBe(true);
  });

  it("sends another provider's endpoint no Content-Encoding header", async () => {
    const transport = new OtlpFetchTransport("https://otel.example/v1/logs", { "Content-Type": "application/json" }, null);
    await transport.send(body(20_000), 10_000);
    expect(posts[0]!.headers).toEqual({ "Content-Type": "application/json" });
    expect(posts[0]!.bytes).toBeGreaterThan(20_000);
  });

  it("on a hidden page sends the body as it is, in the same task", async () => {
    const encoder = new BodyEncoder(gzip);
    encoder.pageHidden();
    const transport = new OtlpFetchTransport("u", HEADERS, encoder);
    void transport.send(body(20_000), 10_000);
    // Microtasks only: a closing page runs no later task.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers).toEqual(HEADERS);
  });

  it("lets a body leave uncompressed when the page is hidden while it is being compressed", async () => {
    // A compression that has not finished when the user leaves.
    const encoder = new BodyEncoder(() => new Promise(() => {}));
    const transport = new OtlpFetchTransport("u", HEADERS, encoder);
    const sent = transport.send(body(20_000), 10_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(posts).toHaveLength(0);

    encoder.pageHidden();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers).toEqual(HEADERS);
    expect(posts[0]!.keepalive).toBe(true);
    await expect(sent).resolves.toEqual({ status: "success" });
  });

  it("sends a body uncompressed after 5 seconds of a compression that does not finish", async () => {
    vi.useFakeTimers();
    const transport = new OtlpFetchTransport("u", HEADERS, new BodyEncoder(() => new Promise(() => {})));
    const sent = transport.send(body(20_000), 10_000);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(posts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    await expect(sent).resolves.toEqual({ status: "success" });
    expect(posts[0]!.headers).toEqual(HEADERS);
  });

  it("sends a body uncompressed when the browser cannot compress it", async () => {
    const transport = new OtlpFetchTransport("u", HEADERS, new BodyEncoder(async () => {
      throw new Error("no CompressionStream here");
    }));
    await expect(transport.send(body(20_000), 10_000)).resolves.toEqual({ status: "success" });
    expect(posts[0]!.headers).toEqual(HEADERS);
  });

  it("keeps keepalive within what browsers allow a page: 60 KB of bodies in flight", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      posts.push({ url: "", headers: {}, keepalive: init.keepalive === true, bytes: 0, text: "" });
      await held;
      return new Response(null);
    });
    const transport = new OtlpFetchTransport("u", HEADERS, null);
    const first = transport.send(new Uint8Array(40_000), 10_000);
    const second = transport.send(new Uint8Array(40_000), 10_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(posts.map((post) => post.keepalive)).toEqual([true, false]);
    await transport.send(new Uint8Array(40_000), 10_000);
    expect(posts[2]!.keepalive).toBe(true);
  });

  it.each([400, 401, 403, 404, 413, 422])("reports a %i as refused for good, after one request", async (status) => {
    answer = () => new Response(null, { status });
    const transport = new OtlpFetchTransport("u", HEADERS, null);
    const result = await transport.send(body(300), 10_000);
    expect(result.status).toBe("failure");
    expect((result as { error: Error }).error).toBeInstanceOf(OtlpRefused);
    expect(posts).toHaveLength(1);
  });

  it("tries a 503 or a network failure again, a few times within the timeout, then gives the batch back", async () => {
    vi.useFakeTimers();
    for (const failing of [() => new Response(null, { status: 503 }), () => { throw new TypeError("Failed to fetch"); }]) {
      posts = [];
      answer = failing;
      const transport = new OtlpFetchTransport("u", HEADERS, null);
      const sent = transport.send(body(300), 10_000);
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await sent;
      expect(result.status).toBe("retryable");
      expect((result as { error?: Error }).error).not.toBeInstanceOf(OtlpRefused);
      expect(posts.length).toBeGreaterThanOrEqual(3);
      expect(posts.length).toBeLessThanOrEqual(6);
    }
  });

  it("does not wait for a Retry-After that is past the timeout, and gives up a request that does not answer", async () => {
    vi.useFakeTimers();
    answer = () => new Response(null, { status: 503, headers: { "Retry-After": "30" } });
    const transport = new OtlpFetchTransport("u", HEADERS, null);
    await expect(transport.send(body(300), 10_000)).resolves.toMatchObject({ status: "retryable" });
    expect(posts).toHaveLength(1);

    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    const hung = transport.send(body(300), 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(hung).resolves.toMatchObject({ status: "failure" });
  });
});

describe("the SDK's own exporters", () => {
  function client(extra: Record<string, unknown> = {}): TracewayFrontendClient {
    return new TracewayFrontendClient({
      token: "tok",
      baseUrl: "https://traceway.test",
      remoteConfig: false,
      sessionRecording: false,
      captureWebVitals: false,
      captureResourceTiming: false,
      captureMetrics: false,
      ...extra,
    });
  }
  /** The exporters' encoder with the stand-in for `CompressionStream`. */
  function compressing(started: TracewayFrontendClient): void {
    (started as unknown as { encoder: { compress: typeof gzip } }).encoder.compress = gzip;
  }

  it("send logs and spans to Traceway gzipped, through the SDK's transport", async () => {
    const started = client({ collection: { signals: { network: { mode: "stream" }, custom: { mode: "stream" } } } });
    compressing(started);
    started.start();
    try {
      for (let i = 0; i < 40; i++) started.track("cart.updated", { items: i, coupon: "none" });
      const span = started.tracer()!.startSpan("checkout");
      for (let i = 0; i < 40; i++) span.setAttribute(`step.${i}`, "a value that repeats and compresses");
      span.end();
      await started.flush();

      const logs = posts.filter((post) => post.url === "https://traceway.test/api/otel/v1/logs");
      const traces = posts.filter((post) => post.url === "https://traceway.test/api/otel/v1/traces");
      expect(logs.length).toBeGreaterThan(0);
      expect(traces.length).toBeGreaterThan(0);
      for (const post of [...logs, ...traces]) {
        expect(post.headers).toMatchObject({ Authorization: "Bearer tok", "Content-Type": "application/json", "Content-Encoding": "gzip" });
        expect(post.bytes).toBeLessThan(post.text.length / 3);
      }
      expect(logs.map((post) => post.text).join("")).toContain("cart.updated");
      expect(JSON.parse(traces[0]!.text).resourceSpans[0].scopeSpans[0].spans[0].name).toBe("checkout");
    } finally {
      await started.shutdown();
    }
  });

  it("send another provider's endpoint its own headers and no Content-Encoding", async () => {
    const started = client({
      token: undefined,
      telemetry: { url: "https://otel.example", headers: { "x-api-key": "k" } },
      collection: { signals: { custom: { mode: "stream" } } },
    });
    compressing(started);
    started.start();
    try {
      for (let i = 0; i < 40; i++) started.track("cart.updated", { items: i });
      await started.flush();
      const logs = posts.filter((post) => post.url === "https://otel.example/v1/logs");
      expect(logs.length).toBeGreaterThan(0);
      for (const post of logs) expect(post.headers).toEqual({ "x-api-key": "k", "Content-Type": "application/json" });
    } finally {
      await started.shutdown();
    }
  });

  it("send a batch the server refuses once: it is not kept for the outbox to send again", async () => {
    answer = (post) => new Response(null, { status: post.url.endsWith("/v1/logs") ? 401 : 200 });
    const started = client({ sessions: false, spanExporter: new InMemorySpanExporter() });
    started.start();
    try {
      started.captureMessage("refused message");
      await started.flush();
      const refused = () => posts.filter((post) => post.text.includes("refused message"));
      expect(refused()).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await listByToken(OUTBOX_STORE, "tok")).toHaveLength(0);
      // What the outbox does five seconds after a batch was added.
      await (started as unknown as { persistence: { outbox: { drain(): Promise<void> } } }).persistence.outbox.drain();
      expect(refused()).toHaveLength(1);
    } finally {
      await started.shutdown();
    }
  });

  it("keep a batch for the outbox when the server is down, and the outbox sends it gzipped", async () => {
    answer = () => new Response(null, { status: 503, headers: { "Retry-After": "60" } });
    const started = client({ sessions: false, spanExporter: new InMemorySpanExporter() });
    compressing(started);
    started.start();
    try {
      started.captureMessage("kept message " + "with a long text ".repeat(80));
      await started.flush();
      await vi.waitFor(async () => expect(await listByToken(OUTBOX_STORE, "tok")).toHaveLength(1));
      posts = [];
      answer = () => new Response(null, { status: 200 });
      await (started as unknown as { persistence: { outbox: { drain(): Promise<void> } } }).persistence.outbox.drain();
      expect(posts).toHaveLength(1);
      expect(posts[0]!.headers).toMatchObject({ "Content-Encoding": "gzip" });
      expect(posts[0]!.text).toContain("kept message");
      expect(await listByToken(OUTBOX_STORE, "tok")).toHaveLength(0);
    } finally {
      await started.shutdown();
    }
  });
});

describe("a server that refuses the token or the address (backoff)", () => {
  const LOGS = "https://traceway.test/api/otel/v1/logs";
  const TRACES = "https://traceway.test/api/otel/v1/traces";
  /** The seconds since `start` at which each request left. */
  let at: number[];
  let start: number;

  /** The server answers the requests with `statuses`, in order; 0 is no answer. */
  function answers(statuses: number[]): void {
    answer = () => {
      at.push((Date.now() - start) / 1000);
      const status = statuses[Math.min(at.length, statuses.length) - 1]!;
      if (status === 0) throw new Error("Failed to fetch");
      return new Response(null, { status });
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    at = [];
    start = Date.now();
  });

  it.each([401, 403, 404])("that answers %i is asked again after 1 minute, then 2, 4, 8, 16, 30 and 30", async (status) => {
    answers([status]);
    const transport = new OtlpFetchTransport(LOGS, HEADERS, null, new RefusalGate(LOGS));
    // The app goes on recording: a batch every 10 seconds for 100 minutes.
    const results: Awaited<ReturnType<OtlpFetchTransport["send"]>>[] = [];
    while (Date.now() - start < 6_000_000) {
      results.push(await transport.send(body(300), 10_000));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 420, 900, 1860, 3660, 5460]);
    // Posted or not, each batch is given back as refused: the exporter drops it, and nothing keeps it for later.
    expect(results).toHaveLength(600);
    expect(results.filter((result) => result.status !== "failure" || !(result.error instanceof OtlpRefused))).toEqual([]);
  });

  it("a 2xx after a pause ends the backoff: the next refusal pauses for one minute again", async () => {
    answers([401, 401, 200, 200, 401, 401]);
    const transport = new OtlpFetchTransport(LOGS, HEADERS, null, new RefusalGate(LOGS));
    // 401 at 0 pauses until 60, 401 at 60 until 180, where the server takes the batch; refused again at 200.
    for (let i = 0; i < 27; i++) {
      await transport.send(body(300), 10_000);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 190, 200, 260]);
  });

  it.each([400, 413, 422])("a %i drops that batch only: the next one is sent", async (status) => {
    answers([status]);
    const transport = new OtlpFetchTransport(LOGS, HEADERS, null, new RefusalGate(LOGS));
    for (let i = 0; i < 3; i++) await expect(transport.send(body(300), 10_000)).resolves.toMatchObject({ status: "failure" });
    expect(at).toEqual([0, 0, 0]);
  });

  it("each endpoint pauses on its own: a refused logs endpoint does not stop the spans", async () => {
    answer = (post) => new Response(null, { status: post.url === LOGS ? 401 : 200 });
    const gates = new RefusalGates();
    const logs = new OtlpFetchTransport(LOGS, HEADERS, null, gates.of(LOGS));
    const traces = new OtlpFetchTransport(TRACES, HEADERS, null, gates.of(TRACES));
    for (let i = 0; i < 3; i++) {
      await logs.send(body(300), 10_000);
      await expect(traces.send(body(300), 10_000)).resolves.toEqual({ status: "success" });
    }
    expect(posts.map((post) => post.url)).toEqual([LOGS, TRACES, TRACES, TRACES]);
  });

  it("a probe that gets no answer or a 503 is tried again as usual and keeps the backoff where it was", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    answers([401, 0, 503, 401, 200]);
    const transport = new OtlpFetchTransport(LOGS, HEADERS, null, new RefusalGate(LOGS));
    await transport.send(body(300), 10_000);
    await vi.advanceTimersByTimeAsync(60_000);
    // The probe at 60: no answer (again after 1 s), a 503 (again after 1.5 s), then the second refusal: 2 minutes.
    const probe = transport.send(body(300), 10_000);
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(probe).resolves.toMatchObject({ status: "failure" });
    expect(at).toEqual([0, 60, 61, 62.5]);
    await vi.advanceTimersByTimeAsync(119_999);
    await transport.send(body(300), 10_000);
    expect(at).toEqual([0, 60, 61, 62.5]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(transport.send(body(300), 10_000)).resolves.toEqual({ status: "success" });
    expect(at).toEqual([0, 60, 61, 62.5, 182.5]);
    vi.restoreAllMocks();
  });

  it("a batch that waits for its next try is not posted once the endpoint is paused", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const gate = new RefusalGate(LOGS);
    const exporter = new OtlpFetchTransport(LOGS, HEADERS, null, gate);
    answers([503, 401]);
    const waiting = exporter.send(body(300), 10_000);
    await vi.advanceTimersByTimeAsync(500);
    // Another sender of the same endpoint is refused while the batch waits a second for its second try.
    await new OtlpFetchTransport(LOGS, HEADERS, null, gate).send(body(300), 10_000);
    await vi.advanceTimersByTimeAsync(500);
    const result = await waiting;
    expect(at).toEqual([0, 0.5]);
    expect(result.status === "failure" && result.error instanceof OtlpRefused).toBe(true);
    vi.restoreAllMocks();
  });

  describe("the client", () => {
    function client(extra: Record<string, unknown> = {}): TracewayFrontendClient {
      return new TracewayFrontendClient({
        token: "tok",
        baseUrl: "https://traceway.test",
        remoteConfig: false,
        sessionRecording: false,
        captureWebVitals: false,
        captureResourceTiming: false,
        captureMetrics: false,
        sessions: false,
        collection: { signals: { network: { mode: "stream" }, custom: { mode: "stream" } } },
        ...extra,
      });
    }
    const outboxOf = (started: TracewayFrontendClient) =>
      (started as unknown as { persistence: { outbox: { drain(): Promise<void> } } }).persistence.outbox;

    beforeEach(() => {
      // Only the clock is the test's: the client's storage and exporters run on real timers.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["Date"] });
      start = Date.now();
    });

    it("asks a logs endpoint that answers 401 once per pause, keeps nothing for later, and goes on sending spans", async () => {
      answer = (post) => {
        if (post.url !== LOGS) return new Response(null, { status: 200 });
        at.push((Date.now() - start) / 1000);
        return new Response(null, { status: 401 });
      };
      const started = client();
      started.start();
      try {
        // An event and a span every 10 seconds for 100 minutes.
        for (let i = 0; i < 600; i++) {
          started.track("cart.updated", { items: i });
          started.tracer()!.startSpan("checkout").end();
          await started.flush();
          vi.setSystemTime(Date.now() + 10_000);
        }
        expect(at).toEqual([0, 60, 180, 420, 900, 1860, 3660, 5460]);
        expect(posts.filter((post) => post.url === TRACES)).toHaveLength(600);
        expect(await listByToken(OUTBOX_STORE, "tok")).toHaveLength(0);
      } finally {
        await started.shutdown();
      }
    });

    it("does not post what waits in the outbox to a paused endpoint, and does not delete it", async () => {
      answer = () => new Response(null, { status: 503, headers: { "Retry-After": "60" } });
      const started = client();
      started.start();
      try {
        // Three batches the server could not take wait on the device.
        for (let i = 1; i <= 3; i++) {
          started.track("cart.updated", { items: i });
          await started.flush();
          await vi.waitFor(async () => expect(await listByToken(OUTBOX_STORE, "tok")).toHaveLength(i));
        }
        posts = [];
        answer = (post) => new Response(null, { status: post.url === LOGS ? 401 : 200 });
        const stored = async () => (await listByToken(OUTBOX_STORE, "tok")).map((batch) => batch.attempts);

        // The first is refused and deleted, as before; the two behind it stay, unsent and uncounted.
        await outboxOf(started).drain();
        expect(posts.map((post) => post.url)).toEqual([LOGS]);
        expect(await stored()).toEqual([0, 0]);

        // During the pause neither the outbox nor the exporter asks the server, and a new batch is not stored.
        vi.setSystemTime(Date.now() + 59_999);
        started.track("cart.updated", { items: 4 });
        await started.flush();
        await outboxOf(started).drain();
        expect(posts.map((post) => post.url)).toEqual([LOGS]);
        expect(await stored()).toEqual([0, 0]);

        // After it the server takes them.
        vi.setSystemTime(Date.now() + 1);
        answer = () => new Response(null, { status: 200 });
        await outboxOf(started).drain();
        expect(posts.map((post) => post.url)).toEqual([LOGS, LOGS, LOGS]);
        expect(await stored()).toEqual([]);
      } finally {
        await started.shutdown();
      }
    });
  });
});
