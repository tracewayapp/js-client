import { debugLog } from "@tracewayapp/core";
import { gunzipSync, strFromU8 } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OtlpHttpSender, type FetchLike } from "./transport.js";

vi.mock("@tracewayapp/core", async (original) => ({
  ...(await original<typeof import("@tracewayapp/core")>()),
  debugLog: vi.fn(),
}));

const URL = "https://traceway.example.com/api/otel/v1/logs";
const headers = () => ({ Authorization: "Bearer test-token" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(debugLog).mockClear();
});
afterEach(() => vi.useRealTimers());

describe("OtlpHttpSender", () => {
  it("posts JSON with the project token, gzipped when it is worth it", async () => {
    const calls: Array<Parameters<FetchLike>> = [];
    const sender = new OtlpHttpSender(URL, headers, async (...args) => {
      calls.push(args);
      return { ok: true, status: 200 };
    });
    await sender.send('{"resourceLogs":[]}');
    const large = JSON.stringify({ resourceLogs: ["x".repeat(4000)] });
    await sender.send(large);
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toBe(URL);
    expect(calls[0]![1].headers).toMatchObject({
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    });
    expect(calls[0]![1].headers["Content-Encoding"]).toBeUndefined();
    expect(calls[0]![1].body).toBe('{"resourceLogs":[]}');
    expect(calls[1]![1].headers["Content-Encoding"]).toBe("gzip");
    expect(strFromU8(gunzipSync(calls[1]![1].body as Uint8Array))).toBe(large);
  });

  it("where React Native compresses the body itself, it gets the text and the header", async () => {
    const calls: Array<Parameters<FetchLike>> = [];
    const sender = new OtlpHttpSender(
      URL,
      headers,
      async (...args) => {
        calls.push(args);
        return { ok: true, status: 200 };
      },
      true,
    );
    const large = JSON.stringify({ resourceLogs: ["x".repeat(4000)] });
    await sender.send(large);
    await sender.send("{}");
    expect(calls[0]![1].body).toBe(large);
    expect(calls[0]![1].headers["Content-Encoding"]).toBe("gzip");
    expect(calls[1]![1].headers["Content-Encoding"]).toBeUndefined();
  });

  it("retries a request the server answered with 503 after 5, 30 and 120 seconds, then drops it", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: false, status: 503 }));
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("{}");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sender.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(sender.pending()).toBe(0);
    expect(sender.dropped).toBe(1);
  });

  it("sends what waited once the server answers again, in order", async () => {
    let online = false;
    const bodies: string[] = [];
    const sender = new OtlpHttpSender(URL, headers, async (_url, init) => {
      if (!online) throw new Error("Network request failed");
      bodies.push(String(init.body));
      return { ok: true, status: 200 };
    });
    await sender.send("first");
    await sender.send("second");
    expect(sender.pending()).toBe(2);
    online = true;
    await sender.flush();
    expect(bodies).toEqual(["first", "second"]);
    expect(sender.dropped).toBe(0);
  });

  it("drops a request the server refuses for good", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: false, status: 401 }));
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("{}");
    expect(sender.pending()).toBe(0);
    expect(sender.dropped).toBe(1);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps at most 50 requests while offline, dropping the oldest", async () => {
    const sender = new OtlpHttpSender(URL, headers, async () => {
      throw new Error("offline");
    });
    for (let i = 0; i < 60; i++) void sender.send(`body ${i}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.pending()).toBe(50);
    expect(sender.dropped).toBe(10);
  });

  it("gives up an upload that is never answered, even when fetch ignores its abort signal (js-n1)", async () => {
    const bodies: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const fetchImpl = vi.fn<FetchLike>((_url, init) => {
      bodies.push(String(init.body));
      signals.push(init.signal);
      // The network path died without a reset: this promise never settles, and nothing listens to the signal.
      return bodies.length === 1
        ? new Promise(() => {})
        : Promise.resolve({ ok: true, status: 200 });
    });
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    void sender.send("a");
    await vi.advanceTimersByTimeAsync(29_000);
    let flushed = false;
    void sender.flush().then(() => {
      flushed = true;
    });
    void sender.send("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(false);
    // 30 seconds without an answer: the upload failed, and it is tried again like any other that did.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushed).toBe(true);
    expect(signals[0]?.aborted).toBe(true);
    expect(sender.pending()).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bodies).toEqual(["a", "a", "b"]);
    expect(sender.pending()).toBe(0);
    expect(sender.dropped).toBe(0);
  });

  it("a flush before a retry is due is an attempt of its own: it uses up none of the batch's retries (js-n2)", async () => {
    let online = false;
    const fetchImpl = vi.fn<FetchLike>(async () => {
      if (!online) throw new Error("Network request failed");
      return { ok: true, status: 200 };
    });
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("report");
    // No connection, and the app goes to the background and comes back four times in two seconds: each is a flush.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(500);
      await sender.flush();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 1, dropped: 0 });
    // The retries stay where they were: 5 seconds after the first failure, then 10 seconds later.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    online = true;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 0 });
  });

  it("a request that got no answer is tried again after 5 s, doubling to 5 minutes, until it is sent (js-f1)", async () => {
    let online = false;
    const start = Date.now();
    const at: number[] = [];
    const sent: string[] = [];
    const sender = new OtlpHttpSender(URL, headers, async (_url, init) => {
      at.push((Date.now() - start) / 1000);
      if (!online) throw new Error("Network request failed");
      sent.push(String(init.body));
      return { ok: true, status: 200 };
    });
    await sender.send("report");
    // Ten minutes without a connection: the phone was in a tunnel, a lift, a plane.
    await vi.advanceTimersByTimeAsync(600_000);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 1, dropped: 0 });
    online = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(at).toEqual([0, 5, 15, 35, 75, 155, 315, 615]);
    expect(sent).toEqual(["report"]);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 0 });
  });

  it("the wait without an answer stays at 5 minutes, and starts again at 5 s once the server answered (js-f1)", async () => {
    let online = false;
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      if (!online) throw new Error("Network request failed");
      return { ok: true, status: 200 };
    });
    await sender.send("first");
    await vi.advanceTimersByTimeAsync(1_500_000);
    expect(at).toEqual([0, 5, 15, 35, 75, 155, 315, 615, 915, 1215]);
    online = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(at).toHaveLength(11);
    expect(sender.pending()).toBe(0);
    online = false;
    at.length = 0;
    await sender.send("second");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(at).toEqual([1515, 1520, 1530]);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 1, dropped: 0 });
  });

  it("an upload that is not answered within 30 seconds is tried again on the same schedule (js-f1)", async () => {
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, () => {
      at.push((Date.now() - start) / 1000);
      return at.length <= 4 ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200 });
    });
    void sender.send("report");
    // Each attempt waits 30 seconds for an answer, then 5, 10, 20 and 40 seconds.
    await vi.advanceTimersByTimeAsync(195_000);
    expect(at).toEqual([0, 35, 75, 125, 195]);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 0 });
  });

  it("attempts without an answer between 503s use up none of the three retries, and the 503s keep theirs (js-f1)", async () => {
    const answers = [503, 0, 0, 503, 0, 503, 503, 200];
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      const status = answers[at.length - 1]!;
      if (status === 0) throw new Error("Network request failed");
      return { ok: status === 200, status };
    });
    await sender.send("report");
    await vi.advanceTimersByTimeAsync(600_000);
    // 503: 5 s. No answer twice: 5 and 10 s. 503: 30 s. No answer: 5 s again. 503: 120 s. The fourth 503 drops it.
    expect(at).toEqual([0, 5, 10, 20, 50, 55, 175]);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 1 });
  });

  it("a flush before a retry is due is not counted for a request the server answered with 503 either (js-f1)", async () => {
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      return { ok: false, status: 503 };
    });
    await sender.send("report");
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(500);
      await sender.flush();
    }
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 1, dropped: 0 });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(at).toEqual([0, 0.5, 1, 1.5, 2, 5, 35, 155]);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 1 });
  });

  it("a server that refuses the token is asked again after 1 minute, then 2, 4, 8, 16, 30 and 30 (js-f2)", async () => {
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      return { ok: false, status: 401 };
    });
    // The app goes on recording: a batch every 10 seconds for 100 minutes, and a flush after each.
    let batches = 0;
    let settled = 0;
    while (Date.now() - start < 6_000_000) {
      batches++;
      void sender.send(`batch ${batches}`).then(() => settled++);
      void sender.flush();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 420, 900, 1860, 3660, 5460]);
    expect({ pending: sender.pending(), dropped: sender.dropped, settled }).toEqual({
      pending: 0,
      dropped: batches,
      settled: batches,
    });
    // One text for all eight refusals, logged with `once`: the debug log says it the first time only.
    const lines = vi.mocked(debugLog).mock.calls;
    expect(lines[0]).toEqual([expect.stringContaining(`${URL} answered 401`), undefined, true]);
    expect(lines.filter(([text, , once]) => text !== lines[0]![0] || once !== true)).toEqual([]);
  });

  it.each([401, 403, 404])("after a %i nothing is sent for a minute, and what was queued behind it is dropped (js-f2)", async (status) => {
    let answer!: (response: { ok: boolean; status: number }) => void;
    let requests = 0;
    const fetchImpl = vi.fn<FetchLike>(() =>
      ++requests === 1
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve({ ok: false, status }),
    );
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    const sent = [sender.send("first"), sender.send("second"), sender.send("third")];
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.pending()).toBe(3);
    answer({ ok: false, status });
    await Promise.all(sent);
    expect({ calls: fetchImpl.mock.calls.length, pending: sender.pending(), dropped: sender.dropped }).toEqual({
      calls: 1,
      pending: 0,
      dropped: 3,
    });
    // During the pause a body is dropped at once: its promise resolves, and it is counted.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await sender.send("fourth")).toBe(false);
    await sender.flush();
    expect({ calls: fetchImpl.mock.calls.length, pending: sender.pending(), dropped: sender.dropped }).toEqual({
      calls: 1,
      pending: 0,
      dropped: 4,
    });
    await vi.advanceTimersByTimeAsync(1);
    void sender.send("fifth");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![1].body).toBe("fifth");
  });

  it("a 2xx after a pause ends the backoff: the next refusal pauses for one minute again (js-f2)", async () => {
    const answers = [401, 401, 200, 200, 401, 401];
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      const status = answers[at.length - 1]!;
      return { ok: status === 200, status };
    });
    // A batch every 10 seconds. 401 at 0 pauses until 60, 401 at 60 until 180, where the server takes the batch.
    for (let i = 0; i < 20; i++) {
      void sender.send(`batch ${i}`);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 190]);
    expect(sender.dropped).toBe(18);
    // Refused again at 200: one minute, not four.
    for (let i = 0; i < 7; i++) {
      void sender.send(`batch ${20 + i}`);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 190, 200, 260]);
  });

  it.each([400, 413, 422])("a %i drops that batch only: the next one is sent (js-f2)", async (status) => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: false, status }));
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("first");
    expect(await sender.send("second")).toBe(true);
    expect({ calls: fetchImpl.mock.calls.length, pending: sender.pending(), dropped: sender.dropped }).toEqual({
      calls: 2,
      pending: 0,
      dropped: 2,
    });
  });

  it("a clock that is set back during a pause does not make the pause longer than 30 minutes (js-f2)", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: false, status: 401 }));
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("first");
    // The user sets the date back a day: by the clock, the pause would end a day and a minute from now.
    vi.setSystemTime(Date.now() - 24 * 3_600_000);
    await sender.send("second");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("each sender pauses on its own: a refused logs endpoint does not stop the spans (js-f2)", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) =>
      url.endsWith("/logs") ? { ok: false, status: 401 } : { ok: true, status: 200 },
    );
    const logs = new OtlpHttpSender(URL, headers, fetchImpl);
    const spans = new OtlpHttpSender(URL.replace("/logs", "/traces"), headers, fetchImpl);
    for (let i = 0; i < 3; i++) {
      await logs.send("{}");
      await spans.send("{}");
    }
    expect(fetchImpl.mock.calls.map(([url]) => url.slice(url.lastIndexOf("/")))).toEqual([
      "/logs",
      "/traces",
      "/traces",
      "/traces",
    ]);
    expect({ logs: logs.dropped, spans: spans.dropped }).toEqual({ logs: 3, spans: 0 });
  });

  it("a probe that gets no answer or a 503 is retried as usual and keeps the backoff where it was (js-f2)", async () => {
    const answers = [401, 0, 503, 401, 200];
    const start = Date.now();
    const at: number[] = [];
    const sender = new OtlpHttpSender(URL, headers, async () => {
      at.push((Date.now() - start) / 1000);
      const status = answers[at.length - 1]!;
      if (status === 0) throw new Error("Network request failed");
      return { ok: status === 200, status };
    });
    await sender.send("first");
    await vi.advanceTimersByTimeAsync(60_000);
    // The probe at 60: no answer (again after 5 s), a 503 (again after 5 s), then the second refusal: 2 minutes.
    void sender.send("probe");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(at).toEqual([0, 60, 65, 70]);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(await sender.send("too early")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sender.send("second probe")).toBe(true);
    expect(at).toEqual([0, 60, 65, 70, 190]);
    expect(sender.dropped).toBe(3);
  });

  it("stop forgets what is queued and sends nothing more", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: false, status: 500 }));
    const sender = new OtlpHttpSender(URL, headers, fetchImpl);
    await sender.send("{}");
    sender.stop();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await sender.send("{}")).toBe(false);
  });
});
