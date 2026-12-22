import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unitHash } from "@tracewayapp/core";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

vi.mock("@rrweb/record", () => {
  const record = Object.assign(
    vi.fn(() => () => {}),
    { takeFullSnapshot: vi.fn() },
  );
  return { record };
});

import type {
  TracewayCapturedError,
  TracewayFrontendOptions,
  TracewayInteraction,
  TracewayLogLevel,
} from "./client.js";
import { TracewayFrontendClient } from "./client.js";
import { startInteraction as startInteractionBeforeInit } from "./index.js";
import { record } from "@rrweb/record";

let client: TracewayFrontendClient;
let logExporter: InMemoryLogRecordExporter;

function start(options: TracewayFrontendOptions = {}): TracewayFrontendClient {
  logExporter = new InMemoryLogRecordExporter();
  client = new TracewayFrontendClient({
      token: "tok_123",
      baseUrl: "https://traceway.test",
      logExporter,
      spanExporter: new InMemorySpanExporter(),
      captureWebVitals: false,
      captureResourceTiming: false,
      sessionRecording: false,
      remoteConfig: false,
      ...options,
  });
  client.start();
  return client;
}

async function exported(): Promise<ReadableLogRecord[]> {
  await client.flush();
  return logExporter.getFinishedLogRecords();
}

function events(
  records: ReadableLogRecord[],
  name: string,
): ReadableLogRecord[] {
  return records.filter((r) => r.eventName === name);
}

function apiLogs(records: ReadableLogRecord[]): ReadableLogRecord[] {
  return records.filter((r) => r.attributes["log.source"] === "api");
}

// No test here reaches the network: the client's own uploads (metrics, to a host that does not exist) would wait
// for a name lookup, and where that takes seconds to fail a flush outlasts the test. They fail at once instead, as
// an unreachable server makes them; a test that needs an answer spies on fetch itself.
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
});

afterEach(async () => {
  await client?.shutdown();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

describe("TracewayFrontendClient", () => {
  it("retains earlier breadcrumbs but respects a disabled error trigger", async () => {
    start();
    client["logger"]!.emit({
      eventName: "earlier-context",
      timestamp: new Date(Date.now() - 120_000),
    });
    client.captureException(new Error("context test"));
    expect(events(await exported(), "earlier-context")).toHaveLength(1);
    client.control.applyRemote({
      triggers: [{ id: "default-exception", enabled: false }],
    });
    client.track("private-buffer");
    client.captureException(new Error("disabled trigger"));
    expect(events(await exported(), "private-buffer")).toHaveLength(0);
  });

  it("an exception while rrweb still waits for the page's load: the trigger completes and the status says no clip (js-r3)", async () => {
    vi.mocked(record.takeFullSnapshot).mockImplementation(() => {
      throw new Error("please take full snapshot after start recording");
    });
    try {
      start({ sessionRecording: true });
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      client.captureException(new Error("before load"));
      const records = await exported();
      const [error] = events(records, "exception");
      expect(error!.attributes["traceway.replay.status"]).toBe("buffer_unavailable");
      expect(events(records, "traceway.trigger.fired").map((r) => r.attributes["traceway.trigger.id"])).toEqual(["default-exception"]);
    } finally {
      vi.mocked(record.takeFullSnapshot).mockReset();
    }
  });

  it("keeps the replay clip limit across a page reload in the same session", async () => {
    start({ sessionRecording: true });
    client.control.applyRemote({
      triggers: [{ id: "default-exception", maxPerSession: 1 }],
    });
    client.captureException(new Error("first clip"));
    await exported();
    const session = client.currentSessionId();
    await client.shutdown();
    start({ sessionRecording: true });
    expect(client.currentSessionId()).toBe(session);
    client.control.applyRemote({
      triggers: [{ id: "default-exception", maxPerSession: 1 }],
    });
    client.captureException(new Error("after reload"));
    const errors = events(await exported(), "exception");
    expect(errors[0]!.attributes["traceway.replay.status"]).toBe(
      "session_clip_limit",
    );
  });

  it("keeps errors and health metadata when the diagnostic budget is exhausted", async () => {
    start({
      baselineSampleRate: 1,
      collectionLimits: { maxEvents: 2 },
      captureLogs: false,
      captureNavigation: false,
      captureUserActions: false,
    });
    client.track("one");
    client.track("two");
    client.track("dropped");
    client.captureException(new Error("budget error"));
    const records = await exported();
    expect(events(records, "one")).toHaveLength(1);
    expect(events(records, "two")).toHaveLength(1);
    expect(events(records, "dropped")).toHaveLength(0);
    expect(events(records, "exception")).toHaveLength(1);
    expect(
      events(records, "exception")[0]!.attributes[
        "traceway.collection.dropped"
      ],
    ).toBe(1);
  });

  it("uploads the failed interaction root when it ends after the exception flush", async () => {
    const spans = new InMemorySpanExporter();
    start({ spanExporter: spans });
    const interaction = client.startInteraction("failed-root");
    interaction.bind(() =>
      client.captureException(new Error("interaction failed")),
    )();
    await exported();
    interaction.end();
    await exported();
    expect(
      spans
        .getFinishedSpans()
        .find((span) => span.name === "failed-root")
        ?.spanContext().traceId,
    ).toBe(interaction.traceId);
  });

  it("binds overlapping async interaction callbacks without linking unrelated errors", async () => {
    start();
    const first = client.startInteraction("checkout");
    const second = client.startInteraction("search");
    await Promise.resolve();
    first.bind(() => client.captureException(new Error("checkout failed")))();
    second.captureException(new Error("search failed"));
    client.captureException(new Error("unrelated"));
    first.end();
    second.end();
    const errors = events(await exported(), "exception");
    expect(errors[0]!.spanContext?.traceId).toBe(first.traceId);
    expect(errors[1]!.spanContext?.traceId).toBe(second.traceId);
    expect(errors[2]!.spanContext).toBeUndefined();
    expect(first.traceId).not.toBe(second.traceId);
  });

  it("has the mobile SDKs' interaction: attributes, spanId, setAttribute, isEnded and end(failed) (JS2-13)", async () => {
    const spans = new InMemorySpanExporter();
    // Streamed, so the interaction that did not fail is uploaded too.
    start({ spanExporter: spans, collection: { signals: { network: { mode: "stream" } } } });
    const checkout: TracewayInteraction = client.startInteraction("checkout", {
      "cart.size": 3,
      "traceway.interaction": false,
    });
    expect(checkout.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(checkout.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(checkout.isEnded).toBe(false);
    checkout.setAttribute("payment.method", "card");
    checkout.end(true);
    expect(checkout.isEnded).toBe(true);
    checkout.setAttribute("after.end", true);
    checkout.end();
    const search = client.startInteraction("search");
    search.end();
    await exported();
    const [failed, ok] = ["checkout", "search"].map(
      (name) => spans.getFinishedSpans().find((span) => span.name === name)!,
    );
    expect(failed.spanContext().spanId).toBe(checkout.spanId);
    expect(failed.attributes).toMatchObject({
      "cart.size": 3,
      "traceway.interaction": true,
      "payment.method": "card",
    });
    expect(failed.attributes["after.end"]).toBeUndefined();
    expect(failed.status.code).toBe(2);
    expect(ok.status.code).toBe(0);
  });

  it("returns an interaction with the same members before init(): it only runs the work", () => {
    const idle = startInteractionBeforeInit("checkout", { step: 1 });
    expect(idle.traceId).toBeNull();
    expect(idle.spanId).toBeNull();
    expect(idle.isEnded).toBe(false);
    expect(() => idle.setAttribute("k", "v")).not.toThrow();
    expect(idle.run(() => 42)).toBe(42);
    idle.end(true);
    expect(idle.isEnded).toBe(true);
  });

  it("hands beforeCapture the original error and isMessage, as the mobile SDKs do (JS2-14)", async () => {
    const seen: TracewayCapturedError[] = [];
    class PaymentDeclined extends Error {}
    start({
      beforeCapture: (e) => {
        seen.push(e);
        return !(e.error instanceof PaymentDeclined);
      },
    });
    const declined = new PaymentDeclined("card declined");
    client.captureException(declined);
    client.captureException({ code: 7 });
    client.captureMessage("slow checkout");
    const thrown = new TypeError("page bug");
    window.dispatchEvent(new ErrorEvent("error", { error: thrown, message: thrown.message }));
    const messages = events(await exported(), "exception").map(
      (r) => r.attributes["exception.message"],
    );
    expect(messages).toEqual(['{"code":7}', "page bug"]);
    expect(seen.map((e) => [e.error, e.isMessage, e.message])).toEqual([
      [declined, false, "card declined"],
      [{ code: 7 }, false, '{"code":7}'],
      [undefined, true, "slow checkout"],
      [thrown, false, "page bug"],
    ]);
  });

  it("keeps healthy metadata without streaming healthy breadcrumbs, web vital events or replay", async () => {
    start({ captureWebVitals: true, sessionRecording: true });
    client.track("healthy");
    const records = await exported();
    expect(events(records, "healthy")).toHaveLength(0);
    expect(events(records, "session.start")).toHaveLength(1);
    expect(client.control.settings().signals.webVitals.mode).toBe("buffer");
    expect(client.control.settings().replay.mode).toBe("buffer");
    expect(client.control.settings().sessions.baselineSampleRate).toBe(0);
  });

  it("samples whole healthy sessions consistently across reloads without streaming replay", async () => {
    start({ baselineSampleRate: 0.5, sessionRecording: true });
    const session = client.currentSessionId()!;
    const sampled = unitHash(session) < 0.5;
    for (let i = 0; i < 20; i++) client.track("baseline");
    expect(events(await exported(), "baseline")).toHaveLength(sampled ? 20 : 0);
    expect(client.control.replayMode()).toBe("buffer");
    await client.shutdown();
    start({ baselineSampleRate: 0.5, sessionRecording: true });
    expect(client.currentSessionId()).toBe(session);
    client.track("baseline-next-page");
    expect(events(await exported(), "baseline-next-page")).toHaveLength(
      sampled ? 1 : 0,
    );
    client.control.applyRemote({
      sessions: { baselineSampleRate: 1 },
      signals: { custom: { mode: "off" } },
    });
    client.track("explicitly-off");
    expect(events(await exported(), "explicitly-off")).toHaveLength(0);
  });

  it("can enable and revoke baseline sampling remotely without affecting exception capture", async () => {
    start();
    client.control.applyRemote({ sessions: { baselineSampleRate: 1 } });
    client.track("sampled");
    expect(events(await exported(), "sampled")).toHaveLength(1);
    client.control.applyRemote({ sessions: { baselineSampleRate: 0 } });
    client.track("buffered-again");
    expect(events(await exported(), "buffered-again")).toHaveLength(0);
    client.captureException(new Error("first error"));
    const records = await exported();
    expect(events(records, "exception")).toHaveLength(1);
    expect(events(records, "buffered-again")).toHaveLength(1);
  });

  it("applies error protection before starting replay triggers", async () => {
    start();
    const error = new Error("repeated");
    for (let i = 0; i < 100; i++) client.captureException(error);
    const records = await exported();
    expect(events(records, "exception")).toHaveLength(1);
    expect(events(records, "traceway.trigger.fired")).toHaveLength(1);
  });

  it("starts on the page that opts in, then continues on the next page", async () => {
    const original = location.href;
    try {
      history.replaceState(null, "", "/unreported");
      const first = start({ sessions: false });
      const id = first.currentSessionId();
      expect(id).toBeTruthy();
      await first.shutdown();

      history.replaceState(null, "", "/allowed");
      const next = start();
      const session = next.currentSessionId();
      expect(session).not.toBe(id);
      const [opened] = events(await exported(), "session.start");
      expect(opened!.attributes.path).toBe("/allowed");
      await next.shutdown();

      history.replaceState(null, "", "/continued");
      expect(start().currentSessionId()).toBe(session);
      const [update] = events(await exported(), "traceway.session.update");
      expect(update!.attributes.path).toBe("/allowed");
    } finally {
      history.replaceState(null, "", original);
    }
  });

  it("does not recover a disabled page's URL from the browser referrer", async () => {
    await start({ sessions: false }).shutdown();
    vi.spyOn(document, "referrer", "get").mockReturnValue("https://example.test/unreported");
    start();
    const [opened] = events(await exported(), "session.start");
    expect(opened!.attributes.referrer).toBeUndefined();
    await client.shutdown();
    start();
    const [update] = events(await exported(), "traceway.session.update");
    expect(update!.attributes.referrer).toBeUndefined();
  });

  it("pins a regular entry referrer across full page navigations", async () => {
    const referrer = vi.spyOn(document, "referrer", "get").mockReturnValue("https://example.test/entry");
    await start().shutdown();
    referrer.mockReturnValue("https://example.test/later");
    start();
    const [update] = events(await exported(), "traceway.session.update");
    expect(update!.attributes.referrer).toBe("https://example.test/entry");
  });

  it("keeps the correlation id across unreported pages without saving the entry URL", async () => {
    const first = start({ sessions: false });
    const id = first.currentSessionId();
    await first.shutdown();
    const saved = sessionStorage.getItem("traceway:session:tok_123");
    expect(saved).toBeTruthy();
    expect(saved).not.toContain(location.href);
    expect(start({ sessions: false }).currentSessionId()).toBe(id);
  });

  it("a setting change cannot publish the entry of an unreported session", async () => {
    start({ collection: { sessions: { enabled: false } } });
    client.control.applyRemote({ sessions: { enabled: true } });
    client.setAttribute("plan", "trial");
    expect(events(await exported(), "traceway.session.update")).toHaveLength(0);
  });

  it("keeps control and replay on Traceway when telemetry uses another base URL", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    start({
      telemetry: { url: "https://collector.example/otlp/" },
      sessions: false,
    });
    expect(client.endpoints.logs).toBe(
      "https://collector.example/otlp/v1/logs",
    );
    expect(client.endpoints.traces).toBe(
      "https://collector.example/otlp/v1/traces",
    );
    expect(client.endpoints.opamp).toBe(
      "https://traceway.test/api/otel/v1/opamp",
    );
    expect(client.endpoints.recordings).toBe(
      "https://traceway.test/api/recordings",
    );
  });

  it.each([
    "file:///tmp/collector",
    "https://user:pass@collector.test",
    "https://collector.test?token=a",
    "https://collector.test/#fragment",
  ])("rejects ambiguous telemetry base %s", (url) => {
    expect(
      () =>
        new TracewayFrontendClient({ token: "tok", baseUrl: "https://traceway.test", telemetry: { url } }),
    ).toThrow();
  });

  it("derives the OTLP endpoints and a stable instance id from the connection string", () => {
    start();
    expect(client.endpoints.logs).toBe(
      "https://traceway.test/api/otel/v1/logs",
    );
    expect(client.endpoints.recordings).toBe(
      "https://traceway.test/api/recordings",
    );
    expect(client.instanceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(localStorage.getItem("traceway:instance:tok_123")).toBe(
      client.instanceId,
    );
  });

  it("replaces a malformed cached instance ID instead of disabling OpAMP", () => {
    const malformed = "-".repeat(36);
    localStorage.setItem("traceway:instance:tok_123", malformed);
    start();
    expect(client.instanceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(localStorage.getItem("traceway:instance:tok_123")).toBe(
      client.instanceId,
    );
  });

  it.each([
    ["a", true],
    ["界", false],
    ["😀", false],
  ])(
    "uses UTF-8 bytes for the keepalive budget (%s)",
    async (character, keepalive) => {
      start();
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("{}", { status: 200 }));
      const body = JSON.stringify({
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    eventName: "exception",
                    body: { stringValue: character.repeat(25_000) },
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(await client["sendOtlpJson"]("logs", body, true)).toBe("sent");
      expect(fetchMock).toHaveBeenCalledWith(
        client.endpoints.logs,
        expect.objectContaining({ keepalive, body }),
      );
    },
  );

  it("a stored batch whose upload is never answered is given up after 10 seconds, to be tried again (js-r7)", async () => {
    start();
    vi.useFakeTimers();
    let aborted = false;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      return new Promise<Response>(() => {});
    });
    try {
      const body = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName: "exception" }] }] }] });
      let result: string | undefined;
      void client["sendOtlpJson"]("logs", body).then((sent) => { result = sent; });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      // What the outbox waits for before it releases its lock and schedules the next attempt.
      expect(result).toBe("retry");
      expect(aborted).toBe(true);
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("streams exceptions with their id, session and context", async () => {
    start({ attributes: { tenant: "acme" } });
    client.setAttribute("user.id", "u-1");
    client.captureException(new TypeError("x is undefined"));

    const records = await exported();
    const [exception] = events(records, "exception");
    expect(exception).toBeDefined();
    const attrs = exception!.attributes;
    expect(attrs["exception.type"]).toBe("TypeError");
    expect(attrs["exception.message"]).toBe("x is undefined");
    expect(attrs["traceway.exception.id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(attrs["session.id"]).toBe(client.currentSessionId());
    expect(attrs["user.id"]).toBe("u-1");
    expect(attrs.tenant).toBe("acme");
    expect(attrs.url).toBeDefined();
    expect(exception!.resource.attributes["service.instance.id"]).toBe(
      client.instanceId,
    );

    const [sessionStart] = events(records, "session.start");
    expect(sessionStart!.attributes["session.id"]).toBe(
      client.currentSessionId(),
    );
    expect(typeof sessionStart!.attributes["traceway.session.started_at"]).toBe(
      "number",
    );
    expect(events(records, "traceway.session.update")).toHaveLength(1);
  });

  it("does not keep retrying refused recordings after shutdown", async () => {
    vi.useFakeTimers();
    try {
      const requests: string[] = [];
      vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
        if (String(url).endsWith("/recordings")) {
          requests.push(String(url));
          return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
        }
        return new Response(null, { status: 200 });
      });
      start();
      const recordings = (client as any).recordings;
      recordings.send([{ sessionId: client.currentSessionId(), segmentIndex: 0, events: [{}] }]);
      await client.shutdown();
      const atStop = requests.length;
      await vi.advanceTimersByTimeAsync(1100);
      expect(requests.length).toBe(atStop);
      expect(atStop).toBe(1);
      expect(recordings.pending()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges an exception's clip that carries no session id to the session it was recorded in", () => {
    // Streaming, a clip goes up with only its exceptionId. Counted under no session, it reset the session's
    // traceway.collection.* counters, and the next segment overwrote what had been saved of them.
    start();
    const sessionId = client.currentSessionId()!;
    expect(sessionId).toBeTruthy();
    const recordings = (client as any).recordings;
    const counted = () => (client as any).collectionBudget.snapshot()["traceway.collection.events"];
    recordings.send([{ sessionId, segmentIndex: 0, events: [{}, {}] }]);
    recordings.send([{ exceptionId: "0195f2a0-0000-7000-8000-00000000c11b", events: [{}, {}, {}] }]);
    recordings.send([{ sessionId, segmentIndex: 1, events: [{}] }]);
    recordings.discard();
    expect(counted()).toBe(6);
  });

  it("tells the session which picture policy its replay records under (§14.5)", async () => {
    start({ collection: { replay: { images: "off" } } });
    const [sessionStart] = events(await exported(), "session.start");
    expect(sessionStart!.attributes["traceway.replay.images"]).toBe("off");
    expect(sessionStart!.attributes["traceway.replay.image_bytes"]).toBe(0);
  });

  describe("the app's replay privacy limits against rules (§14.5)", () => {
    const rrwebOptions = () => vi.mocked(record).mock.lastCall?.[0];
    const remote = (overlay: Record<string, unknown>) =>
      (client as any).applyRemoteConfig({
        configMap: {
          traceway: {
            body: new TextEncoder().encode(JSON.stringify(overlay)),
          },
        },
        configHash: new Uint8Array([7]),
      });

    it("holds replay.images at the replayImages option, and the session reports what applies", async () => {
      vi.mocked(record).mockClear();
      start({
        sessionRecording: true,
        replayImages: "wifi",
        collection: { replay: { images: "always" } },
      });
      expect(client.control.settings().replay.images).toBe("wifi");
      const [sessionStart] = events(await exported(), "session.start");
      expect(sessionStart!.attributes["traceway.replay.images"]).toBe("wifi");
      expect(remote({ replay: { images: "always" } }).applied).toBe(true);
      expect(client.control.settings().replay.images).toBe("wifi");
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      // URL references only: no copies of the page's pictures go into the recording.
      expect((client as any).replay.recorder.inlineImages).toBe(false);
      expect(String(rrwebOptions()?.blockSelector)).not.toContain("img, picture");
    });

    it("records pictures as empty boxes under replayImages: off, whatever a rule says", async () => {
      vi.mocked(record).mockClear();
      start({ sessionRecording: true, replayImages: "off" });
      remote({ replay: { images: "always" } });
      expect(client.control.settings().replay.images).toBe("off");
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      expect(String(rrwebOptions()?.blockSelector)).toContain("img, picture");
      expect((client as any).replay.recorder.inlineImages).toBe(false);
    });

    it("leaves replay.images to the settings by default", () => {
      start({ sessionRecording: true });
      remote({ replay: { images: "always" } });
      expect(client.control.settings().replay.images).toBe("always");
    });

    it("keeps inputs masked when the app set maskAllInputs: true and a rule switches it off", async () => {
      vi.mocked(record).mockClear();
      start({
        sessionRecording: true,
        collection: { replay: { maskAllInputs: true } },
      });
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
      expect(remote({ replay: { maskAllInputs: false } }).applied).toBe(true);
      expect(client.control.settings().replay.maskAllInputs).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Nothing changed, so rrweb was not restarted, and it still masks.
      expect(record).toHaveBeenCalledTimes(1);
      expect(rrwebOptions()?.maskInputOptions).toMatchObject({ text: true, hidden: true });
    });

    it("still lets a rule switch input masking off when the app left maskAllInputs unset", async () => {
      vi.mocked(record).mockClear();
      start({ sessionRecording: true });
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
      expect(rrwebOptions()?.maskInputOptions).toMatchObject({ text: true, hidden: true });
      remote({ replay: { maskAllInputs: false } });
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
      expect(rrwebOptions()?.maskInputOptions).toBeUndefined();
    });
  });

  it("keeps breadcrumbs on the device until the error trigger flushes them", async () => {
    start();
    client.recordAction("cart", "add_item", { sku: "A1" });
    expect(events(await exported(), "traceway.action")).toHaveLength(0);

    client.captureException(new Error("checkout broke"));
    const records = await exported();
    expect(events(records, "traceway.action")).toHaveLength(1);
    expect(
      events(records, "traceway.trigger.fired")[0]!.attributes[
        "traceway.trigger.id"
      ],
    ).toBe("default-exception");
  });

  it("follows remote settings, including the kill switch", async () => {
    start();
    client.control.applyRemote({ signals: { custom: { mode: "stream" } } });
    client.track("viewed_pricing");
    expect(events(await exported(), "viewed_pricing")).toHaveLength(1);

    client.control.applyRemote({ enabled: false });
    const before = (await exported()).length;
    client.captureException(new Error("dropped"));
    client.track("viewed_pricing");
    expect((await exported()).length).toBe(before);
  });

  it("runs multi-step triggers sent by the server", async () => {
    start();
    client.control.applyRemote({
      triggers: [
        {
          id: "repeated-checkout-failure",
          steps: [
            {
              match: { key: "event.name", op: "eq", value: "checkout_failed" },
            },
            {
              match: { key: "event.name", op: "eq", value: "checkout_failed" },
              withinSeconds: 60,
            },
          ],
          actions: [
            { type: "flush", lookbackSeconds: 60, signals: ["custom"] },
          ],
        },
      ],
    });
    client.track("checkout_failed", { step: "payment" });
    expect(events(await exported(), "checkout_failed")).toHaveLength(0);
    client.track("checkout_failed", { step: "payment" });
    expect(events(await exported(), "checkout_failed")).toHaveLength(2);
  });

  it("starts a capture on the device when a log line repeats, and keeps it on the next page", async () => {
    start();
    client.control.applyRemote({
      triggers: [
        {
          id: "payment-log",
          steps: [
            {
              match: {
                all: [
                  { key: "event.name", op: "eq", value: "browser.console" },
                  { key: "body", op: "icontains", value: "payment failed" },
                ],
              },
              count: 2,
              periodSeconds: 60,
            },
          ],
          actions: [
            { type: "capture", durationSeconds: 1800, lookbackSeconds: 120 },
          ],
        },
      ],
    });
    client.track("before_capture");
    console.warn("Payment FAILED for order 1");
    expect(events(await exported(), "traceway.capture.started")).toHaveLength(
      0,
    );
    console.warn("payment failed for order 2");

    const records = await exported();
    const [started] = events(records, "traceway.capture.started");
    expect(started!.attributes["traceway.capture.source"]).toBe("trigger");
    expect(started!.attributes["traceway.trigger.id"]).toBe("payment-log");
    expect(events(records, "before_capture")).toHaveLength(1);
    expect(events(records, "browser.console").map((r) => r.body)).toEqual([
      "Payment FAILED for order 1",
      "payment failed for order 2",
    ]);

    client.track("during_capture");
    expect(events(await exported(), "during_capture")).toHaveLength(1);

    console.warn("payment failed again");
    console.warn("payment failed and again");
    expect(events(await exported(), "traceway.capture.started")).toHaveLength(
      1,
    );

    await client.shutdown();
    start();
    client.track("next_page");
    expect(events(await exported(), "next_page")).toHaveLength(1);
  });

  it("brings back console a rule switched off once a log line starts a capture, starting with that line", async () => {
    start();
    client.control.applyRemote({
      signals: { console: { mode: "off" }, custom: { mode: "off" } },
      triggers: [
        {
          id: "checkout-log",
          steps: [
            {
              match: {
                all: [
                  { key: "event.name", op: "eq", value: "browser.console" },
                  { key: "body", op: "glob", value: "*checkout*timeout*" },
                ],
              },
            },
          ],
          actions: [{ type: "capture", durationSeconds: 600 }],
        },
      ],
    });
    console.warn("rendering cart");
    client.track("dropped_by_rule");
    console.error("checkout request timeout after 30s");
    console.warn("retrying checkout");
    client.track("kept_by_capture");

    const records = await exported();
    expect(events(records, "traceway.capture.started")).toHaveLength(1);
    expect(events(records, "browser.console").map((r) => r.body)).toEqual([
      "checkout request timeout after 30s",
      "retrying checkout",
    ]);
    expect(events(records, "dropped_by_rule")).toHaveLength(0);
    expect(events(records, "kept_by_capture")).toHaveLength(1);
  });

  it("drops exceptions matched by ignoreErrors or rejected by beforeCapture", async () => {
    start({ beforeCapture: (e) => e.message !== "private" });
    client.captureException(new Error("Failed to fetch"));
    client.captureException(new Error("private"));
    client.captureException(new Error("kept"));
    const messages = events(await exported(), "exception").map(
      (r) => r.attributes["exception.message"],
    );
    expect(messages).toEqual(["kept"]);
  });

  it("records messages as their own event", async () => {
    start();
    client.captureMessage("payment provider slow", { provider: "stripe" });
    const [message] = events(await exported(), "traceway.message");
    expect(message!.body).toBe("payment provider slow");
    expect(message!.attributes.provider).toBe("stripe");
  });

  it("records log() lines as console records with the level's severity, log.source and attributes", async () => {
    start({ attributes: { tenant: "acme" } });
    client.control.applyRemote({
      signals: { console: { mode: "stream", minSeverity: "trace" } },
    });
    client.setAttribute("user.id", "u-1");
    client.log("cart synced", undefined, {
      items: 3,
      tenant: "beta",
      "log.source": "app",
    });
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const)
      client.log(`at ${level}`, level);
    client.log("unknown level", "verbose" as TracewayLogLevel);

    const lines = apiLogs(await exported());
    expect(lines.map((r) => [r.body, r.severityNumber, r.severityText])).toEqual([
      ["cart synced", 9, "INFO"],
      ["at trace", 1, "TRACE"],
      ["at debug", 5, "DEBUG"],
      ["at info", 9, "INFO"],
      ["at warn", 13, "WARN"],
      ["at error", 17, "ERROR"],
      ["at fatal", 21, "FATAL"],
      ["unknown level", 9, "INFO"],
    ]);
    expect(lines.every((r) => r.eventName === undefined)).toBe(true);
    expect(lines[0]!.attributes).toEqual({
      tenant: "beta",
      "user.id": "u-1",
      items: 3,
      "log.source": "api",
      "session.id": client.currentSessionId(),
      // Where the page was (§14.4).
      "app.screen.name": location.pathname,
      "app.screen.duration_ms": expect.any(Number),
      viewport: `${innerWidth}x${innerHeight}`,
    });
  });

  it("buffers log() lines like console lines and drops those below minSeverity", async () => {
    start();
    client.log("detail", "debug");
    client.log("slow checkout", "warn");
    expect(apiLogs(await exported())).toHaveLength(0);

    client.captureException(new Error("checkout broke"));
    expect(apiLogs(await exported()).map((r) => r.body)).toEqual(["slow checkout"]);

    client.control.applyRemote({
      signals: { console: { mode: "stream", minSeverity: "error" } },
    });
    client.log("still slow", "warn");
    client.log("payment failed", "error");
    expect(apiLogs(await exported()).map((r) => r.body)).toEqual([
      "slow checkout",
      "payment failed",
    ]);
  });

  it("drops log() lines when captureLogs is off, whatever the settings say", async () => {
    start({ captureLogs: false });
    client.control.applyRemote({ signals: { console: { mode: "stream" } } });
    client.log("not collected", "fatal");
    client.captureException(new Error("flush"));
    const records = await exported();
    expect(events(records, "exception")).toHaveLength(1);
    expect(apiLogs(records)).toHaveLength(0);
  });
  it("drops buffered and queued telemetry when collection is restricted", async () => {
    start();
    client.track("buffered_private");
    client.captureMessage("queued_private");
    client.control.applyRemote({
      limits: { signals: { custom: "off", messages: "off" } },
    });
    client.captureException(new Error("flush trigger"));
    const records = await exported();
    expect(events(records, "buffered_private")).toHaveLength(0);
    expect(events(records, "traceway.message")).toHaveLength(0);
    client.control.applyRemote(null);
    client.runAction({ type: "flush", lookbackSeconds: 600 });
    expect(events(await exported(), "buffered_private")).toHaveLength(0);
  });

  it("accounts for console bodies in the buffer budget", async () => {
    start();
    client.control.applyRemote({ buffer: { maxBytes: 2_000 } });
    console.info("x".repeat(5_000));
    client.captureException(new Error("flush"));
    expect(events(await exported(), "browser.console")).toHaveLength(0);
  });

  it("does not let a trigger bypass sample rates", async () => {
    start();
    client.control.applyRemote({ signals: { errors: { sampleRate: 0 } } });
    client.captureException(new Error("sampled out"));
    expect(events(await exported(), "exception")).toHaveLength(0);
  });

  it("emits and flushes session.end before flushing metrics on unload", () => {
    start();
    const order: string[] = [];
    const origEmit = (client as any).emitSessionEvent.bind(client);
    vi.spyOn(client as any, "emitSessionEvent").mockImplementation(
      (...args: unknown[]) => {
        order.push(`emit:${args[0]}`);
        return origEmit(...args);
      },
    );
    vi.spyOn((client as any).logSink, "forceFlush").mockImplementation(() => {
      order.push("logSink.forceFlush");
      return Promise.resolve();
    });
    vi.spyOn((client as any).metrics, "flush").mockImplementation(
      (unloading: unknown) => {
        order.push(`metrics.flush(${unloading})`);
      },
    );
    const session = (client as any).sessions.current();
    (client as any).onSessionEnd(session, Date.now(), true);
    expect(order.indexOf("emit:session.end")).toBeLessThan(
      order.indexOf("metrics.flush(true)"),
    );
    expect(order.indexOf("logSink.forceFlush")).toBeLessThan(
      order.indexOf("metrics.flush(true)"),
    );
  });

  it("drains tracewayPersistence outbox as well as primary persistence outbox on visible", () => {
    start();
    const primaryDrain = vi.fn(() => Promise.resolve());
    const tracewayDrain = vi.fn(() => Promise.resolve());
    (client as any).persistence = {
      exporterOutbox: () => ({ drain: primaryDrain }),
      stop: () => {},
    };
    (client as any).tracewayPersistence = {
      exporterOutbox: () => ({ drain: tracewayDrain }),
      stop: () => {},
    };

    (client as any).onVisible();
    expect(primaryDrain).toHaveBeenCalledOnce();
    expect(tracewayDrain).toHaveBeenCalledOnce();
  });
});
