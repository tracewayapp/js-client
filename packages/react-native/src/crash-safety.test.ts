import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeNative, settle } from "../test/fake-native";
import {
  AppState,
  emitNative,
  resetReactNativeStub,
} from "../test/react-native-stub";
import * as traceway from "./index.js";

// The SDK never takes the app down (CONTRACT §13): every public call is safe before init, after shutdown, twice
// and with arguments it cannot use, and a failure inside the SDK stays inside it.

const garbage: unknown[] = [undefined, null, 42, {}, [], () => {}, Symbol("x"), "", NaN];

function callEverything(): void {
  for (const value of garbage) {
    const any = value as never;
    traceway.captureException(any, any);
    traceway.captureExceptionWithAttributes(any, any);
    traceway.captureMessage(any, any);
    traceway.log(any, any, any);
    traceway.recordAction(any, any, any);
    traceway.track(any, any);
    traceway.metric(any, any, any);
    traceway.count(any, any, any);
    traceway.setMetricDimension(any, any);
    traceway.recordNavigation(any, any, any, any);
    traceway.setRoute(any);
    traceway.setAttribute(any, any);
    traceway.setAttributes(any);
    traceway.removeAttribute(any);
    traceway.setDeviceAttributes(any);
    traceway.startInteraction(any, any).run(() => 1);
    traceway.tracer();
    traceway.getInstanceId();
    traceway.currentSessionId();
  }
  traceway.clearAttributes();
}

beforeEach(() => {
  resetReactNativeStub();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200 })));
});

afterEach(async () => {
  await traceway.shutdown();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function init(options: traceway.TracewayReactNativeOptions = {}) {
  traceway.init({
    token: "test-token",
    baseUrl: "https://traceway.example.com",
    remoteConfig: false,
    logExporter: new InMemoryLogRecordExporter(),
    spanExporter: new InMemorySpanExporter(),
    ...options,
  });
}

describe("crash safety", () => {
  it("every public function does nothing before init()", async () => {
    expect(callEverything).not.toThrow();
    await expect(traceway.flush(10)).resolves.toBeUndefined();
    await expect(traceway.refreshConfig()).resolves.toBeUndefined();
    await expect(traceway.shutdown()).resolves.toBeUndefined();
    expect(traceway.currentSessionId()).toBeNull();
    expect(traceway.startInteraction("x").traceId).toBeNull();
  });

  it("every public function takes garbage while running, and after shutdown()", async () => {
    installFakeNative();
    init();
    expect(callEverything).not.toThrow();
    await traceway.flush(50);
    await traceway.shutdown();
    expect(callEverything).not.toThrow();
  });

  it("init() with nothing usable warns once and leaves the SDK off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const start of [undefined, null, {}, { token: "" }, "no-at-sign", "@https://x", { token: "t", baseUrl: "ftp://x" }])
      expect(() => traceway.init(start as never)).not.toThrow();
    expect(traceway.getInstanceId()).toBeNull();
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]![0])).toContain("init() failed and the SDK is off");
  });

  it("init() without a token, called again and again, warns once (js-o10)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // <TracewayProvider> calls init() every time it mounts.
    for (let i = 0; i < 3; i++) traceway.init({} as never);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(traceway.getInstanceId()).toBeNull();
    // Another mistake is another warning.
    traceway.init({ token: "t", baseUrl: "ftp://x" } as never);
    traceway.init({ token: "t", baseUrl: "ftp://x" } as never);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("an exception, a message and a log line are bounded, and a thrown value's code is not run (js-n8)", async () => {
    installFakeNative();
    const logs = new InMemoryLogRecordExporter();
    init({ logExporter: logs, collection: { signals: { console: { mode: "stream" } } } });
    let ran = 0;
    // A 2 MB API response passed as the error, and an Error whose message embeds one.
    traceway.captureException({
      rows: "x".repeat(2_000_000),
      get secret() {
        ran++;
        return 1;
      },
      toJSON() {
        ran++;
        return "x".repeat(2_000_000);
      },
    });
    traceway.captureException(new Error("y".repeat(2_000_000)));
    traceway.captureMessage("z".repeat(2_000_000));
    traceway.log("w".repeat(2_000_000), "error");
    await traceway.flush();
    const records = logs.getFinishedLogRecords();
    const [value, error] = records.filter((r) => r.eventName === "exception");
    const body = (start: string) => String(records.find((r) => String(r.body).startsWith(start))?.body).length;
    expect({
      ran,
      valueMessage: String(value!.attributes["exception.message"]).length,
      errorMessage: String(error!.attributes["exception.message"]).length,
      errorStack: String(error!.attributes["exception.stacktrace"]).length,
      message: body("zzz"),
      log: body("www"),
    }).toEqual({
      ran: 0,
      valueMessage: 16_384,
      errorMessage: 65_536,
      errorStack: 65_536,
      message: 16_384,
      log: 16_384,
    });
  });

  it("a second init() is ignored until shutdown()", async () => {
    installFakeNative();
    init();
    const instance = traceway.getInstanceId();
    const session = traceway.currentSessionId();
    init({ serviceName: "another" });
    expect(traceway.getInstanceId()).toBe(instance);
    expect(traceway.currentSessionId()).toBe(session);
  });

  it("a native module whose every method throws costs the replay, never the app", async () => {
    const boom = () => {
      throw new Error("native module failed");
    };
    installFakeNative({
      getConstants: boom,
      storageGet: boom,
      storageSet: boom,
      replayStart: boom,
      replayApply: boom,
      replaySetSession: boom,
      replayFlush: boom,
      replaySetScreen: boom,
      replayStats: boom,
      replayDrain: boom,
      replayStop: boom,
    });
    expect(() => init()).not.toThrow();
    await settle();
    expect(() => {
      traceway.captureException(new Error("reported anyway"));
      traceway.recordNavigation("/home");
      AppState.emit("background");
      AppState.emit("active");
      emitNative("TracewayTap", { x: 1, y: 2 });
      emitNative("TracewayTap", null);
    }).not.toThrow();
    expect(traceway.currentSessionId()).toMatch(/^[0-9a-f-]{36}$/);
    await expect(traceway.flush(100)).resolves.toBeUndefined();
  });

  it("callbacks of the app that throw do not stop the report or the caller", async () => {
    installFakeNative();
    const logs = new InMemoryLogRecordExporter();
    init({
      logExporter: logs,
      beforeCapture: () => {
        throw new Error("the app's callback");
      },
    });
    const hostile = {
      get message(): string {
        throw new Error("getter");
      },
      toString() {
        throw new Error("toString");
      },
    };
    expect(() => {
      traceway.captureException(new Error("kept"));
      traceway.captureException(hostile);
      traceway.recordAction("cart", "added", hostile as never);
      console.info("line", hostile);
    }).not.toThrow();
    await traceway.flush();
    expect(
      logs.getFinishedLogRecords().some((r) => r.attributes["exception.message"] === "kept"),
    ).toBe(true);
  });

  it("an exporter that throws or never answers does not reach the app", async () => {
    installFakeNative();
    init({
      logExporter: {
        export: () => {
          throw new Error("exporter failed");
        },
        forceFlush: async () => {},
        shutdown: async () => {},
      },
    });
    expect(() => traceway.captureException(new Error("lost, quietly"))).not.toThrow();
    await expect(traceway.flush(100)).resolves.toBeUndefined();
  });

  it("the app's console, XMLHttpRequest and error handler are as they were after shutdown()", async () => {
    installFakeNative();
    class Xhr {
      open(): void {}
      send(): void {}
    }
    vi.stubGlobal("XMLHttpRequest", Xhr);
    const open = Xhr.prototype.open;
    const send = Xhr.prototype.send;
    const info = console.info;
    const handler = vi.fn();
    let current = handler;
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => current,
      setGlobalHandler: (next: typeof handler) => (current = next),
    };
    init();
    expect(console.info).not.toBe(info);
    expect(Xhr.prototype.open).not.toBe(open);
    expect(current).not.toBe(handler);
    await traceway.shutdown();
    expect(console.info).toBe(info);
    expect(Xhr.prototype.open).toBe(open);
    expect(Xhr.prototype.send).toBe(send);
    expect(current).toBe(handler);
    expect(AppState.listenerCount()).toBe(0);
    delete (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
  });
});
