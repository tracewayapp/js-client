import {
  InMemoryLogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeNative, settle } from "../test/fake-native";
import { FakeXhr } from "../test/fake-xhr";
import {
  AppState,
  emitNative,
  resetReactNativeStub,
} from "../test/react-native-stub";
import {
  TracewayReactNativeClient,
  selectorMatches,
  type TracewayReactNativeOptions,
} from "./client.js";

const TOKEN = "test-token";
const BASE = "https://traceway.example.com";

let logs: InMemoryLogRecordExporter;
let spans: InMemorySpanExporter;
let client: TracewayReactNativeClient | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

function start(
  options: TracewayReactNativeOptions = {},
): TracewayReactNativeClient {
  client = new TracewayReactNativeClient({
    token: TOKEN,
    baseUrl: BASE,
    remoteConfig: false,
    logExporter: logs,
    spanExporter: spans,
    exportDelayMs: 60_000,
    ...options,
  });
  client.start();
  return client;
}

async function exported(): Promise<ReadableLogRecord[]> {
  await client!.flush();
  return logs.getFinishedLogRecords();
}

function named(records: ReadableLogRecord[], eventName: string) {
  return records.filter((record) => record.eventName === eventName);
}

beforeEach(() => {
  resetReactNativeStub();
  logs = new InMemoryLogRecordExporter();
  spans = new InMemorySpanExporter();
  fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await client?.shutdown();
  client = null;
  vi.unstubAllGlobals();
  delete (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
  delete (globalThis as { __DEV__?: unknown }).__DEV__;
});

// Keep the native store across a restart, replacing exporters shut down by the first client.
function restart(options: TracewayReactNativeOptions = {}) {
  logs = new InMemoryLogRecordExporter();
  spans = new InMemorySpanExporter();
  return start(options);
}

function expireStoredSession(storage: Map<string, string>) {
  const key = `traceway:session:${TOKEN}`;
  const saved = JSON.parse(storage.get(key)!);
  saved.startedAtMs -= 30 * 60_000;
  saved.lastActivityMs -= 30 * 60_000;
  storage.set(key, JSON.stringify(saved));
}

describe("start", () => {
  it("starts a session and describes the app and the device in the resource", async () => {
    installFakeNative();
    const sdk = start({ environment: "staging" });
    const records = await exported();
    const [session] = named(records, "session.start");
    expect(session).toBeDefined();
    expect(session!.attributes["session.id"]).toBe(sdk.currentSessionId());
    expect(typeof session!.attributes["traceway.session.started_at"]).toBe("number");
    const resource = session!.resource.attributes;
    expect(resource["service.name"]).toBe("com.example.shop");
    expect(resource["service.version"]).toBe("3.4.5");
    expect(resource["traceway.sdk.name"]).toBe("@tracewayapp/react-native");
    expect(resource["traceway.replay.sdk.version"]).toBe("2.1.0");
    expect(resource["os.name"]).toBe("android");
    expect(resource["device.model.identifier"]).toBe("Pixel 9");
    expect(resource["deployment.environment.name"]).toBe("staging");
    expect(resource["service.instance.id"]).toBe(sdk.instanceId);
  });

  it("keeps the instance id and continues the session of an earlier run", async () => {
    const { storage } = installFakeNative();
    const first = start();
    const instance = first.instanceId;
    const session = first.currentSessionId();
    await first.shutdown();
    // An exporter that was shut down takes nothing more.
    logs = new InMemoryLogRecordExporter();
    spans = new InMemorySpanExporter();

    installFakeNative({
      storageGet: vi.fn((key: string) => storage.get(key) ?? null),
      storageSet: vi.fn((key: string, value: string | null) => {
        if (value === null) storage.delete(key);
        else storage.set(key, value);
      }),
    });
    const second = start();
    expect(second.instanceId).toBe(instance);
    expect(second.currentSessionId()).toBe(session);
    const records = await exported();
    // A session that goes on is updated, not started again.
    expect(named(records, "session.start")).toHaveLength(0);
    expect(named(records, "traceway.session.update").length).toBeGreaterThan(0);
  });

  it.each([false, true])("never reports a disabled launch on opt-in (expired %s)", async (expired) => {
    const { storage } = installFakeNative();
    const first = start({ sessions: false, attributes: { "user.id": "private" } });
    const previous = first.currentSessionId();
    expect(previous).toBeTruthy();
    await first.shutdown();
    expect(storage.get(`traceway:session:${TOKEN}`)).not.toContain("private");
    if (expired) expireStoredSession(storage);
    const next = restart();
    expect(next.currentSessionId()).not.toBe(previous);
    const records = await exported();
    expect(named(records, "session.start")).toHaveLength(1);
    expect(records.some((r) => r.attributes["session.id"] === previous)).toBe(false);
  });

  it("keeps an id for independent signals across disabled launches", async () => {
    installFakeNative();
    const first = start({ sessions: false });
    const previous = first.currentSessionId();
    await first.shutdown();
    const second = restart({ sessions: false });
    expect(second.currentSessionId()).toBe(previous);
    expect(named(await exported(), "session.start")).toHaveLength(0);
  });

  it("does not borrow attributes for an expired session saved by an older SDK", async () => {
    const { storage } = installFakeNative();
    const key = `traceway:session:${TOKEN}`;
    const id = "01700000-0000-7000-8000-000000000001";
    const now = Date.now();
    storage.set(key, JSON.stringify({ id, startedAtMs: now, lastActivityMs: now }));
    expireStoredSession(storage);
    start({ attributes: { "user.id": "next" } });
    const [closed] = named(await exported(), "session.end");
    expect(closed!.attributes["session.id"]).toBe(id);
    expect(closed!.attributes["user.id"]).toBeUndefined();
  });

  it("keeps the session when its attributes would exceed the iOS storage limit", async () => {
    const { storage } = installFakeNative();
    // The Swift bridge removes the key if the value exceeds 1 MiB *in bytes*.
    const first = start({ attributes: { large: "🧪".repeat(270_000), "user.id": "first" } });
    const id = first.currentSessionId();
    await first.shutdown();
    const key = `traceway:session:${TOKEN}`;
    const saved = storage.get(key)!;
    expect(new TextEncoder().encode(saved).length).toBeLessThanOrEqual(1024 * 1024);
    expect(JSON.parse(saved).id).toBe(id);
    expect(restart().currentSessionId()).toBe(id);
  });

  it("uses the last reported attributes, never the next account, to end an earlier session", async () => {
    const { storage } = installFakeNative();
    const first = start({ attributes: { "user.id": "first" } });
    const previous = first.currentSessionId();
    first.setAttribute("plan", "upgraded");
    await first.shutdown();
    expireStoredSession(storage);
    restart({ attributes: { "user.id": "second", newOnly: "yes" } });
    const records = await exported();
    const [closed] = named(records, "session.end");
    expect(closed!.attributes).toMatchObject({
      "session.id": previous,
      "user.id": "first",
      plan: "upgraded",
    });
    expect(closed!.attributes.newOnly).toBeUndefined();
    expect(named(records, "session.start")[0]!.attributes["user.id"]).toBe("second");
  });

  it("forgets a removed user and never fills it in from the next account", async () => {
    const { storage } = installFakeNative();
    const first = start({ attributes: { "user.id": "signed-out" } });
    first.removeAttribute("user.id");
    await first.shutdown();
    expect(storage.get(`traceway:session:${TOKEN}`)).not.toContain("signed-out");
    expireStoredSession(storage);
    restart({ attributes: { "user.id": "second" } });
    const [closed] = named(await exported(), "session.end");
    expect(closed!.attributes["user.id"]).toBeUndefined();
  });

  it("does not start reporting partway through an unreported session", async () => {
    installFakeNative();
    const first = start({ collection: { sessions: { enabled: false } } });
    first.control.applyRemote({ sessions: { enabled: true } });
    first.setAttribute("plan", "trial");
    expect(named(await exported(), "traceway.session.update")).toHaveLength(0);
  });

  it("without a token it throws for init() to report, and installs nothing", () => {
    expect(() => new TracewayReactNativeClient({} as never)).toThrow(/token/);
  });

  it("reads a 1.x connection string as token and server", () => {
    installFakeNative();
    const sdk = new TracewayReactNativeClient(
      `${TOKEN}@${BASE}/api/report`,
      { remoteConfig: false },
    );
    expect(sdk.endpoints.logs).toBe(`${BASE}/api/otel/v1/logs`);
    expect(sdk.endpoints.recordings).toBe(`${BASE}/api/recordings`);
  });
});

describe("session replay through the native recorder", () => {
  it("starts the recorder with the recordings endpoint and gives it the session and the settings", async () => {
    const { native } = installFakeNative();
    const sdk = start({ fps: 4 });
    await settle();
    expect(native.replayStart).toHaveBeenCalledWith({
      token: TOKEN,
      url: `${BASE}/api/recordings`,
      debug: false,
      fps: 4,
      maxBufferFrames: undefined,
    });
    expect(native.replaySetSession).toHaveBeenLastCalledWith(sdk.currentSessionId());
    expect(native.replayApply).toHaveBeenLastCalledWith({
      mode: "buffer",
      maxAgeMs: 600_000,
      sessionSampled: true,
      maskAllInputs: true,
      images: "wifi",
    });
  });

  it("recordAllSessions streams the replay", async () => {
    const { native } = installFakeNative();
    start({ recordAllSessions: true });
    await settle();
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "stream" }),
    );
  });

  it("an exception asks the recorder for a 30 second clip under its exception id", async () => {
    const { native } = installFakeNative();
    const sdk = start();
    await settle();
    sdk.captureException(new TypeError("cart is undefined"));
    const [exception] = named(await exported(), "exception");
    expect(exception!.attributes["exception.type"]).toBe("TypeError");
    const id = exception!.attributes["traceway.exception.id"];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(native.replayFlush).toHaveBeenCalledWith(30_000, id, false);
    expect(exception!.attributes["traceway.replay.status"]).toBe("requested");
  });

  it("an exception before the recorder has started says its clip is unavailable", async () => {
    let started: (ok: boolean) => void = () => {};
    const { native } = installFakeNative({
      replayStart: vi.fn(() => new Promise<boolean>((resolve) => (started = resolve))),
    });
    const sdk = start();
    sdk.captureException(new Error("too early"));
    const [exception] = named(await exported(), "exception");
    expect(native.replayFlush).not.toHaveBeenCalled();
    expect(exception!.attributes["traceway.replay.status"]).toBe("buffer_unavailable");
    started(true);
  });

  it("sessionRecording: false never starts the recorder", async () => {
    const { native } = installFakeNative();
    const sdk = start({ sessionRecording: false });
    await settle();
    sdk.captureException(new Error("no clip"));
    const [exception] = named(await exported(), "exception");
    expect(native.replayStart).not.toHaveBeenCalled();
    expect(native.replayFlush).not.toHaveBeenCalled();
    expect(exception!.attributes["traceway.replay.status"]).toBe("disabled");
  });

  it("without the native module telemetry is sent and replay is off", async () => {
    const sdk = start();
    await settle();
    sdk.captureException(new Error("in Expo Go"));
    const records = await exported();
    expect(named(records, "session.start")).toHaveLength(1);
    const [exception] = named(records, "exception");
    expect(exception!.attributes["traceway.replay.status"]).toBe("disabled");
    expect(exception!.resource.attributes["service.name"]).toBe("react-native");
  });

  it("a recorder that fails to start or throws never reaches the app", async () => {
    installFakeNative({
      replayStart: vi.fn(async () => {
        throw new Error("no recorder");
      }),
      replayApply: vi.fn(() => {
        throw new Error("bridge is gone");
      }),
    });
    const sdk = start();
    await settle();
    expect(() => sdk.captureException(new Error("still reported"))).not.toThrow();
    expect(named(await exported(), "exception")).toHaveLength(1);
  });

  it("tells the recorder the screen and puts it on the issue", async () => {
    const { native } = installFakeNative();
    const sdk = start({ recordAllSessions: true });
    await settle();
    sdk.recordNavigation("/orders/42", "push", undefined, "/orders/:id");
    expect(native.replaySetScreen).toHaveBeenLastCalledWith("/orders/:id");
    sdk.captureMessage("order opened");
    const records = await exported();
    const [navigation] = named(records, "browser.navigation");
    expect(navigation!.attributes["navigation.to"]).toBe("/orders/42");
    expect(navigation!.attributes["app.screen.route"]).toBe("/orders/:id");
    const [message] = named(records, "traceway.message");
    expect(message!.attributes["app.screen.name"]).toBe("/orders/:id");
    expect(message!.attributes.viewport).toBe("360x780");
  });

  it("the session's events carry the recorder's counters", async () => {
    installFakeNative();
    const sdk = start();
    await settle();
    await settle();
    sdk.setAttribute("user.id", "42");
    const update = named(await exported(), "traceway.session.update").at(-1)!;
    expect(update.attributes["user.id"]).toBe("42");
    expect(update.attributes["traceway.collection.events"]).toBeGreaterThanOrEqual(12);
    expect(update.attributes["traceway.replay.failed_segments"]).toBe(0);
  });

  it("shutdown stops the recorder", async () => {
    const { native } = installFakeNative();
    const sdk = start();
    await settle();
    await sdk.shutdown();
    client = null;
    expect(native.replayStop).toHaveBeenCalled();
  });
});

describe("breadcrumbs and triggers", () => {
  it("buffers console lines and uploads them with the next exception", async () => {
    installFakeNative();
    const sdk = start();
    console.info("cart restored");
    expect((await exported()).some((r) => r.body === "cart restored")).toBe(false);
    sdk.captureException(new Error("checkout failed"));
    const records = await exported();
    const line = records.find((r) => r.body === "cart restored");
    expect(line).toBeDefined();
    expect(line!.eventName).toBeUndefined();
    expect(line!.attributes["log.source"]).toBe("console");
    expect(line!.severityText).toBe("INFO");
  });

  it("log() is a console-signal record with log.source api", async () => {
    installFakeNative();
    const sdk = start({ recordAllSessions: true });
    sdk.log("payment retried", "warn", { attempt: 2 });
    const line = (await exported()).find((r) => r.body === "payment retried")!;
    expect(line.attributes["log.source"]).toBe("api");
    expect(line.attributes.attempt).toBe(2);
    expect(line.severityNumber).toBe(13);
  });

  it("a tap from the native tracker is the click record of the mobile SDKs", async () => {
    installFakeNative();
    start({ recordAllSessions: true });
    emitNative("TracewayTap", {
      x: 120.4,
      y: 300.6,
      selector: 'ReactViewGroup[key="buy"]',
      tag: "ReactViewGroup",
      text: "Buy now",
    });
    const [click] = named(await exported(), "browser.user_action.click");
    expect(click!.attributes["browser.css_selector"]).toBe('ReactViewGroup[key="buy"]');
    expect(click!.attributes["app.widget.name"]).toBe("ReactViewGroup");
    expect(click!.attributes["app.widget.text"]).toBe("Buy now");
    expect(click!.attributes["app.screen.coordinate.x"]).toBe(120);
    expect(click!.attributes["app.screen.coordinate.y"]).toBe(301);
  });

  it("captureUserActions: false listens for no taps", async () => {
    installFakeNative();
    start({ recordAllSessions: true, captureUserActions: false });
    emitNative("TracewayTap", { x: 1, y: 1, selector: "View" });
    expect(named(await exported(), "browser.user_action.click")).toHaveLength(0);
  });

  it("ignoreErrors and beforeCapture drop reports; a throwing beforeCapture keeps them", async () => {
    installFakeNative();
    const sdk = start({
      ignoreErrors: ["Session expired"],
      beforeCapture: (captured) => {
        if (captured.message === "boom in callback") throw new Error("callback");
        return captured.message !== "dropped by callback";
      },
    });
    sdk.captureException(new Error("Session expired, log in again"));
    sdk.captureException(new Error("dropped by callback"));
    sdk.captureException(new Error("boom in callback"));
    sdk.captureException(new Error("kept"));
    const messages = named(await exported(), "exception").map(
      (r) => r.attributes["exception.message"],
    );
    expect(messages).toEqual(["boom in callback", "kept"]);
  });

  it("a trigger from the app's collection settings streams replay when its event is tracked", async () => {
    const { native } = installFakeNative();
    const sdk = start({
      collection: {
        triggers: [
          {
            id: "checkout-failed",
            steps: [{ match: { key: "event.name", op: "eq", value: "checkout_failed" } }],
            actions: [{ type: "startReplay", durationSeconds: 60 }],
          },
        ],
      },
    });
    await settle();
    sdk.track("checkout_failed", { step: "payment" });
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "stream" }),
    );
    const [fired] = named(await exported(), "traceway.trigger.fired");
    expect(fired!.attributes["traceway.trigger.id"]).toBe("checkout-failed");
    expect(fired!.attributes["traceway.trigger.replay"]).toBe("true");
  });
});

describe("a trigger whose emit action matches itself (js-n5)", () => {
  it("stops after a few rounds instead of recursing until the stack overflows", async () => {
    const { native } = installFakeNative();
    const sdk = start({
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
    await settle();
    native.storageSet!.mockClear();
    sdk.track("loop.event");
    const records = await exported();
    const counts = {
      events: named(records, "loop.event").length,
      fired: named(records, "traceway.trigger.fired").length,
      // Each round saves the trigger limits through the native module.
      storageWrites: native.storageSet!.mock.calls.length,
    };
    expect(counts.events).toBeLessThanOrEqual(5);
    expect(counts.fired).toBeLessThanOrEqual(5);
    expect(counts.storageWrites).toBeLessThanOrEqual(10);
    // A marker event that fires another trigger still does.
    expect(counts.events).toBeGreaterThanOrEqual(2);
  });
});

describe("the app's lifecycle", () => {
  it("going to the background reports the session and flushes", async () => {
    const { native } = installFakeNative();
    start();
    await settle();
    logs.reset();
    AppState.emit("background");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await client!.flush();
    expect(native.replayStats).toHaveBeenCalled();
    expect(
      named(logs.getFinishedLogRecords(), "traceway.session.update").length,
    ).toBeGreaterThan(0);
  });

  it("a session left idle past the timeout ends at its last activity and a new one starts", async () => {
    const { native } = installFakeNative();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sdk = start({ sessionTimeoutMs: 60_000 });
      await settle();
      const first = sdk.currentSessionId();
      const leftAt = Date.now();
      AppState.emit("background");
      vi.setSystemTime(leftAt + 5 * 60_000);
      AppState.emit("active");
      const second = sdk.currentSessionId();
      expect(second).not.toBe(first);
      expect(native.replaySetSession).toHaveBeenCalledWith(null);
      expect(native.replaySetSession).toHaveBeenLastCalledWith(second);
      const records = await exported();
      const end = named(records, "session.end").find(
        (r) => r.attributes["session.id"] === first,
      )!;
      expect(end).toBeDefined();
      expect(Math.round(end.hrTime[0] * 1000 + end.hrTime[1] / 1e6)).toBe(leftAt);
      expect(
        named(records, "session.start").some(
          (r) => r.attributes["session.id"] === second,
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a new session's first records count that session's uploads, not the one before (js-n9)", async () => {
    installFakeNative();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sdk = start({
        sessionTimeoutMs: 60_000,
        collection: { signals: { custom: { mode: "stream" } } },
      });
      await settle();
      const first = sdk.currentSessionId();
      for (let i = 0; i < 20; i++) sdk.track("cart.item_added", { index: i });
      AppState.emit("background");
      vi.setSystemTime(Date.now() + 5 * 60_000);
      AppState.emit("active");
      const second = sdk.currentSessionId();
      expect(second).not.toBe(first);
      // Before anything else is admitted in the new session, an error is reported in it.
      sdk.captureException(new Error("first thing in the new session"));
      // The recorder's counters have been read again by now.
      await settle();
      sdk.captureException(new Error("later in the new session"));
      const records = await exported();
      const startOf = named(records, "session.start").find((r) => r.attributes["session.id"] === second)!;
      const [error, later] = named(records, "exception");
      const counted = (record: ReadableLogRecord) =>
        [record.attributes["traceway.collection.events"], record.attributes["traceway.collection.bytes"]];
      // 12 events and 2048 bytes are the fake native recorder's own counters (test/fake-native.ts).
      expect({ start: counted(startOf), error: counted(error!), later: counted(later!) }).toEqual({
        start: [0, 0],
        error: [0, 0],
        later: [12, 2048],
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("a new session's first records do not carry the recorder's counters of the session before (js-n9)", async () => {
    // The native recorder counts per session; JavaScript keeps what it last read for up to 30 seconds.
    let recording: string | null = null;
    let first: string | null = null;
    installFakeNative({
      replaySetSession: vi.fn((id: string | null) => {
        recording = id;
      }),
      replayStats: vi.fn(async () => ({
        "traceway.collection.bytes": recording === first ? 900_000 : 0,
        "traceway.collection.events": recording === first ? 500 : 0,
        "traceway.collection.dropped": recording === first ? 3 : 0,
        "traceway.replay.failed_segments": 0,
      })),
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sdk = start({ sessionTimeoutMs: 60_000 });
      first = sdk.currentSessionId();
      await settle();
      AppState.emit("background");
      await settle();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      AppState.emit("active");
      const second = sdk.currentSessionId();
      expect(second).not.toBe(first);
      const records = await exported();
      const startOf = named(records, "session.start").find((r) => r.attributes["session.id"] === second)!;
      expect({
        events: startOf.attributes["traceway.collection.events"],
        bytes: startOf.attributes["traceway.collection.bytes"],
        dropped: startOf.attributes["traceway.collection.dropped"],
      }).toEqual({ events: 0, bytes: 0, dropped: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("uncaught errors", () => {
  function installErrorUtils() {
    const previous = vi.fn();
    let handler: (error: unknown, fatal?: boolean) => void = previous;
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => handler,
      setGlobalHandler: (next: typeof handler) => (handler = next),
    };
    return { previous, raise: (error: unknown, fatal?: boolean) => handler(error, fatal) };
  }

  it("records a non-fatal error and hands it to the previous handler at once", async () => {
    installFakeNative();
    const { previous, raise } = installErrorUtils();
    start();
    const error = new Error("handler threw");
    raise(error, false);
    expect(previous).toHaveBeenCalledWith(error, false);
    expect(named(await exported(), "exception")).toHaveLength(1);
  });

  it("a fatal error in a release build stores its clip, is sent, and then reaches the previous handler", async () => {
    const { native } = installFakeNative();
    const { previous, raise } = installErrorUtils();
    start({ ignoreErrors: ["render failed"] });
    await settle();
    const error = new Error("render failed");
    raise(error, true);
    // Still being sent.
    expect(previous).not.toHaveBeenCalled();
    await settle(50);
    expect(previous).toHaveBeenCalledWith(error, true);
    const [exception] = named(logs.getFinishedLogRecords(), "exception");
    // A crash is reported even when a filter names it.
    expect(exception!.attributes["exception.message"]).toBe("render failed");
    expect(exception!.attributes["exception.fatal"]).toBe("true");
    expect(native.replayFlush).toHaveBeenCalledWith(
      30_000,
      exception!.attributes["traceway.exception.id"],
      true,
    );
  });

  it("in development a fatal error reaches the red box at once", () => {
    installFakeNative();
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    const { previous, raise } = installErrorUtils();
    start();
    const error = new Error("dev crash");
    raise(error, true);
    expect(previous).toHaveBeenCalledWith(error, true);
  });

  it("shutdown puts the previous handler back", async () => {
    installFakeNative();
    const { previous, raise } = installErrorUtils();
    const sdk = start();
    await sdk.shutdown();
    client = null;
    const before = logs.getFinishedLogRecords().length;
    raise(new Error("after shutdown"), false);
    expect(previous).toHaveBeenCalledTimes(1);
    expect(logs.getFinishedLogRecords()).toHaveLength(before);
  });
});

describe("propagateTraceHeaderCorsUrls (js-f3)", () => {
  function traced(urls: string[]): Record<string, boolean> {
    const result: Record<string, boolean> = {};
    for (const url of urls) {
      const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
      xhr.open("GET", url);
      xhr.send();
      result[url] = xhr.requestHeaders.traceparent !== undefined;
    }
    return result;
  }

  beforeEach(() => {
    FakeXhr.instances = [];
    // A class of its own per test: the wrappers go on its prototype.
    vi.stubGlobal("XMLHttpRequest", class extends FakeXhr {});
  });

  // The table every Traceway SDK tests this option with: an entry that names a host matches that host only.
  it.each<[string, Record<string, boolean>]>([
    [
      "https://api.example.com",
      {
        "https://api.example.com": true,
        "https://api.example.com/x": true,
        "https://api.example.com?x=1": true,
        "https://api.example.com:8443/x": true,
        "https://API.example.com/x": true,
        "https://api.example.com.other.net/x": false,
        "https://api.example.com@other.host/x": false,
        "https://api.example.com:pass@other.host/x": false,
        "https://api.example.com:443@other.host/x": false,
        "https://api.example.community/x": false,
        "http://api.example.com/x": false,
      },
    ],
    [
      "https://api.example.com/",
      { "https://api.example.com/x": true, "https://api.example.com.other.net/": false },
    ],
    [
      "https://api.example.com/v1",
      {
        "https://api.example.com/v1/users": true,
        "https://api.example.com/v1beta": true,
        "https://api.example.com/V1/users": false,
      },
    ],
    [
      "https://api.example.com:8443",
      {
        "https://api.example.com:8443/x": true,
        "https://api.example.com:84430/x": false,
        "https://api.example.com:8443@h/": false,
      },
    ],
    ["https://", { "https://anything.example.org/x": true, "http://anything.example.org/x": false }],
    ["HTTPS://API.EXAMPLE.COM", { "https://api.example.com/x": true }],
  ])("the entry %s names its host only", (entry, urls) => {
    installFakeNative();
    start({ propagateTraceHeaderCorsUrls: [entry] });
    expect(traced(Object.keys(urls))).toEqual(urls);
  });

  it("a RegExp entry is tested as it is, and the deprecated distributedTraceHosts keeps naming hosts", () => {
    installFakeNative();
    start({
      propagateTraceHeaderCorsUrls: [/^https:\/\/img\.example\.com/],
      distributedTraceHosts: ["api.example.com"],
    });
    expect(
      traced([
        "https://img.example.com.other.net/x",
        "https://api.example.com/x",
        "http://api.example.com:8080/x",
        "https://api.example.com.other.net/x",
      ]),
    ).toEqual({
      "https://img.example.com.other.net/x": true,
      "https://api.example.com/x": true,
      "http://api.example.com:8080/x": true,
      "https://api.example.com.other.net/x": false,
    });
  });
});

describe("selectorMatches", () => {
  it("matches the tapped selector, its end and its parts", () => {
    const tapped = 'ReactViewGroup > ReactViewGroup[key="buy"] > ReactTextView';
    expect(selectorMatches(tapped, tapped)).toBe(true);
    expect(selectorMatches(tapped, "ReactTextView")).toBe(true);
    expect(selectorMatches(tapped, 'ReactViewGroup[key="buy"]')).toBe(true);
    expect(selectorMatches(tapped, "Text")).toBe(false);
    expect(selectorMatches(undefined, "ReactTextView")).toBe(false);
    expect(selectorMatches(tapped, "")).toBe(false);
  });
});

describe("regression tests for client edge cases", () => {
  it("setRoute works before the first recordNavigation and updates native replay screen", async () => {
    const { native } = installFakeNative();
    const sdk = start();
    await settle();
    sdk.setRoute("/orders/:id");
    sdk.captureException(new Error("early route error"));
    const [exc] = named(await exported(), "exception");
    expect(exc!.attributes["app.screen.name"]).toBe("/orders/:id");
    expect(exc!.attributes["app.screen.route"]).toBe("/orders/:id");
    expect(Number(exc!.attributes["app.screen.duration_ms"])).toBeLessThan(60_000);
    expect(native.replaySetScreen).toHaveBeenCalledWith("/orders/:id");
  });

  it("skips no-op setAttribute and setAttributes calls without emitting session.update", async () => {
    installFakeNative();
    const sdk = start({ recordAllSessions: true });
    const refreshSpy = vi.spyOn(sdk as any, "refreshSession");
    sdk.setAttribute("user.id", "u-1");
    sdk.setAttribute("user.id", "u-1");
    sdk.setAttributes({ "user.id": "u-1" });
    sdk.setAttributes({ "user.id": "u-1", plan: "pro" });
    sdk.setAttributes({ plan: "pro" });

    // Only 2 actual changes: setting user.id="u-1", and adding plan="pro".
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    const updates = named(await exported(), "traceway.session.update");
    expect(updates).toHaveLength(2);
  });

  it("enforces the 56 KiB UTF-8 byte cap on global attributes in OpAMP describe()", () => {
    installFakeNative();
    const sdk = start();
    for (let i = 0; i < 64; i++) {
      sdk.setAttribute(`feature.flag.${i}`, "a".repeat(1024));
    }
    const described = (sdk as any).describe() as {
      nonIdentifying: Record<string, string | number | boolean>;
    };
    let attrBytes = 0;
    for (const [k, v] of Object.entries(described.nonIdentifying)) {
      if (k.startsWith("feature.flag.")) {
        attrBytes += new TextEncoder().encode(k + String(v)).byteLength;
      }
    }
    expect(attrBytes).toBeLessThanOrEqual(56 * 1024);
    expect(described.nonIdentifying["feature.flag.0"]).toBeDefined();
    expect(described.nonIdentifying["feature.flag.63"]).toBeUndefined();
  });

  it("uninstalls the Hermes rejection tracker on shutdown", async () => {
    let tracker: { onUnhandled(id: number, rejection: unknown): void } | undefined;
    (globalThis as { HermesInternal?: unknown }).HermesInternal = {
      enablePromiseRejectionTracker: (options: typeof tracker) => (tracker = options),
    };
    try {
      installFakeNative();
      const sdk = start();
      tracker!.onUnhandled(1, new Error("while active"));
      expect(named(await exported(), "exception")).toHaveLength(1);

      await sdk.shutdown();
      const spy = vi.spyOn(sdk, "captureException");
      tracker!.onUnhandled(2, new Error("after shutdown"));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as { HermesInternal?: unknown }).HermesInternal;
    }
  });

  it("flushes metricsSender when the app returns to active state", () => {
    installFakeNative();
    const sdk = start();
    const metricsFlush = vi.spyOn((sdk as any).metricsSender, "flush");
    AppState.emit("active");
    expect(metricsFlush).toHaveBeenCalledOnce();
  });

  it("streams replay for captures and startReplay triggers even when replay.sessionSampleRate is 0", async () => {
    const { native } = installFakeNative();
    const sdk = start();
    await settle();
    sdk.control.applyRemote({
      replay: { mode: "buffer", sessionSampleRate: 0 },
    });
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "buffer", sessionSampled: false }),
    );

    sdk.control.applyRemote({
      replay: { mode: "buffer", sessionSampleRate: 0 },
      captures: [
        {
          id: "rn-cap",
          until: new Date(Date.now() + 60_000).toISOString(),
          lookbackSeconds: 0,
          signals: ["*"],
          replay: true,
        },
      ],
    });
    expect(sdk.control.hasReplayOverride()).toBe(true);
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "stream", sessionSampled: true }),
    );

    sdk.control.applyRemote({
      replay: { mode: "buffer", sessionSampleRate: 0 },
      captures: [],
    });
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "buffer", sessionSampled: false }),
    );

    sdk.runAction({ type: "startReplay", durationSeconds: 60 });
    expect(native.replayApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "stream", sessionSampled: true }),
    );
  });

  it("does not confirm cached captures on failed initial OpAMP poll and clears them on 401", async () => {
    const cachedDoc = {
      schemaVersion: 1,
      captures: [
        {
          id: "rn-stale",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          lookbackSeconds: 600,
          signals: ["*"],
        },
      ],
    };

    // Case 1: initial 503 failure does not confirm cached captures.
    {
      const { storage } = installFakeNative();
      storage.set(
        `traceway:config:${TOKEN}`,
        JSON.stringify({ hash: "0102", body: JSON.stringify(cachedDoc) }),
      );
      FakeXhr.instances = [];
      class FailingXhr extends FakeXhr {
        override send(body?: unknown) {
          super.send(body);
          this.status = 503;
          this.response = new ArrayBuffer(0);
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal("XMLHttpRequest", FailingXhr);
      const sdk = start({ remoteConfig: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(named(await exported(), "traceway.capture.started")).toHaveLength(0);
      await sdk.shutdown();
    }

    // Case 2: 401 clears stale cached captures so they stop streaming.
    {
      logs = new InMemoryLogRecordExporter();
      spans = new InMemorySpanExporter();
      const { storage } = installFakeNative();
      storage.set(
        `traceway:config:${TOKEN}`,
        JSON.stringify({ hash: "0102", body: JSON.stringify(cachedDoc) }),
      );
      FakeXhr.instances = [];
      class UnauthorizedXhr extends FakeXhr {
        override send(body?: unknown) {
          super.send(body);
          this.status = 401;
          this.response = new ArrayBuffer(0);
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal("XMLHttpRequest", UnauthorizedXhr);
      const sdk = start({ remoteConfig: true });
      await vi.waitFor(() =>
        expect(sdk.control.settings().captures).toEqual([]),
      );
      expect(sdk.control.modeFor("custom")).toBe("buffer");
      expect(named(await exported(), "traceway.capture.started")).toHaveLength(0);
    }
  });
});
