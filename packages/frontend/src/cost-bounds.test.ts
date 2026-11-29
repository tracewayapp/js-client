/** What the SDK may cost the page it runs in: main-thread work per record, and uploads per call of the app. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

let emit: ((event: unknown) => void) | null = null;
vi.mock("@rrweb/record", () => {
  const record = Object.assign(
    vi.fn((options: { emit: (event: unknown) => void }) => {
      emit = options.emit;
      return () => {
        emit = null;
      };
    }),
    { takeFullSnapshot: vi.fn() },
  );
  return { record };
});

import { record } from "@rrweb/record";
import type { TracewayFrontendOptions } from "./client.js";
import {
  captureException,
  captureMessage,
  flush,
  init,
  setAttribute,
  setAttributes,
  shutdown,
  track,
} from "./index.js";

let logs: InMemoryLogRecordExporter;

function start(extra: TracewayFrontendOptions = {}): void {
  logs = new InMemoryLogRecordExporter();
  init({
    token: "tok_123",
    baseUrl: "https://traceway.test",
    logExporter: logs,
    spanExporter: new InMemorySpanExporter(),
    captureWebVitals: false,
    captureResourceTiming: false,
    sessionRecording: false,
    remoteConfig: false,
    ...extra,
  });
}

async function exported(eventName?: string): Promise<ReadableLogRecord[]> {
  await flush();
  const all = logs.getFinishedLogRecords();
  return eventName ? all.filter((r) => r.eventName === eventName) : all;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null)));
});

afterEach(async () => {
  await shutdown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(record.takeFullSnapshot).mockClear();
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.clear();
});

describe("the window's size on records", () => {
  let reads = 0;
  let width = 390;

  beforeEach(() => {
    reads = 0;
    width = 390;
    // On a phone, and in a frame, reading these makes the browser lay the page out first.
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => (reads++, width) });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => (reads++, 844) });
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 768 });
  });

  it("is read once and again after a resize, not with every console line", async () => {
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    start({ collection: { signals: { console: { mode: "stream" } } } });
    reads = 0;
    for (let i = 0; i < 200; i++) console.log("step", i);
    expect(reads).toBeLessThanOrEqual(2);

    width = 844;
    window.dispatchEvent(new Event("resize"));
    reads = 0;
    for (let i = 0; i < 200; i++) console.log("turned", i);
    expect(reads).toBeLessThanOrEqual(2);
    quiet.mockRestore();

    const lines = (await exported()).filter((r) => typeof r.body === "string");
    expect(lines.find((r) => r.body === "step 199")?.attributes.viewport).toBe("390x844");
    expect(lines.find((r) => r.body === "turned 0")?.attributes.viewport).toBe("844x844");
  });
});

describe("a trigger whose emit action matches itself", () => {
  it("stops after a few rounds instead of recursing until the stack overflows", async () => {
    start({
      collection: {
        signals: { custom: { mode: "stream" } },
        triggers: [
          {
            id: "loop",
            steps: [{ match: { key: "event.name", op: "eq", value: "loop.event" } }],
            actions: [{ type: "emit", eventName: "loop.event" }],
          },
        ],
      },
    });
    track("loop.event");
    expect((await exported("loop.event")).length).toBeLessThanOrEqual(5);
    expect((await exported("traceway.trigger.fired")).length).toBeLessThanOrEqual(5);
    // A marker event that fires another trigger still does.
    expect((await exported("loop.event")).length).toBeGreaterThanOrEqual(2);
  });
});

describe("sessionRecordingSegmentDuration", () => {
  const snapshot = (at: number) => {
    emit!({ type: 4, timestamp: at, data: {} });
    emit!({ type: 2, timestamp: at, data: { node: { type: 0, childNodes: [], id: 1 }, initialOffset: { top: 0, left: 0 } } });
  };
  const change = (at: number) =>
    emit!({ type: 3, timestamp: at, data: { source: 0, texts: [], attributes: [], removes: [], adds: [] } });

  async function recording(duration: unknown): Promise<void> {
    start({ sessionRecording: true, sessionRecordingSegmentDuration: duration as number });
    await vi.waitFor(() => expect(emit).not.toBeNull());
    vi.mocked(record.takeFullSnapshot).mockClear();
  }

  it.each([0, 30, -5])("%d, seconds taken for milliseconds, does not take a snapshot of the page with every change", async (duration) => {
    await recording(duration);
    const at = Date.now();
    snapshot(at);
    for (let i = 1; i <= 40; i++) change(at + i * 100);
    // Four seconds of changes: no segment has ended.
    expect(record.takeFullSnapshot).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, "30s", Number.POSITIVE_INFINITY])("%s still ends segments, so the one in memory does not grow for the whole session", async (duration) => {
    await recording(duration);
    const at = Date.now();
    snapshot(at);
    for (let minute = 1; minute <= 20; minute++) change(at + minute * 60_000);
    expect(vi.mocked(record.takeFullSnapshot).mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe("exportDelayMs", () => {
  it.each([0, -1, Number.NaN])("%d does not send every record as a batch of its own", async (delay) => {
    vi.useFakeTimers();
    start({ exportDelayMs: delay });
    await vi.advanceTimersByTimeAsync(200);
    const batches = vi.spyOn(logs, "export");
    for (let i = 0; i < 8; i++) {
      captureMessage(`message ${i}`);
      await vi.advanceTimersByTimeAsync(5);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    const sent = batches.mock.calls
      .map(([records]) => records.filter((r) => String(r.body).startsWith("message ")))
      .filter((records) => records.length > 0);
    expect(sent.flat()).toHaveLength(8);
    expect(sent.length).toBeLessThanOrEqual(2);
  });
});

describe("setAttribute with the value it already has", () => {
  it("sends no session update: one for a change, none for repeating it", async () => {
    start();
    const before = (await exported("traceway.session.update")).length;
    for (let i = 0; i < 50; i++) setAttribute("user.id", "42");
    for (let i = 0; i < 50; i++) setAttributes({ "user.id": "42", plan: "pro" });
    for (let i = 0; i < 50; i++) setAttributes({ plan: "pro" });
    const updates = (await exported("traceway.session.update")).slice(before);
    // user.id, then plan.
    expect(updates).toHaveLength(2);
    expect(updates[1]!.attributes).toMatchObject({ "user.id": "42", plan: "pro" });
  });
});

describe("what one exception or message may weigh", () => {
  /** One attribute value, and the text of one message. */
  const ATTRIBUTE = 65_536;
  const BODY = 16_384;

  it("cuts the message of a thrown value that is not an Error, and runs none of its code", async () => {
    start();
    let ran = 0;
    captureException({
      rows: "x".repeat(2_000_000),
      get secret() {
        ran++;
        return 1;
      },
      toJSON() {
        ran++;
        return { leaked: true };
      },
    });
    const [exception] = await exported("exception");
    expect(ran).toBe(0);
    expect(String(exception!.attributes["exception.message"]).length).toBeLessThanOrEqual(BODY);
    expect(String(exception!.attributes["exception.stacktrace"]).length).toBeLessThanOrEqual(ATTRIBUTE);
  });

  it("cuts an Error's message and stack, and a message's text", async () => {
    start();
    captureException(new Error("y".repeat(2_000_000)));
    captureMessage("z".repeat(2_000_000));
    const [exception] = await exported("exception");
    expect(String(exception!.attributes["exception.message"]).length).toBeLessThanOrEqual(ATTRIBUTE);
    expect(String(exception!.attributes["exception.stacktrace"]).length).toBeLessThanOrEqual(ATTRIBUTE);
    const message = (await exported()).find((r) => String(r.body).startsWith("zzz"));
    expect(String(message!.body).length).toBeLessThanOrEqual(BODY);
  });
});

describe("init() after the page has loaded", () => {
  it.each(["interactive", "complete"])("records the landing page's navigation (readyState %s)", async (state) => {
    Object.defineProperty(document, "readyState", { configurable: true, get: () => state });
    try {
      start({ collection: { signals: { navigation: { mode: "stream" } } } });
    } finally {
      delete (document as unknown as Record<string, unknown>).readyState;
    }
    const landings = (await exported("browser.navigation")).filter(
      (r) => r.attributes["browser.navigation.same_document"] === false,
    );
    expect(landings).toHaveLength(1);
    expect(landings[0]!.attributes["url.full"]).toBe(location.href);
  });
});
