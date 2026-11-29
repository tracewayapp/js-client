import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeNative, settle } from "../../test/fake-native";
import { resetReactNativeStub } from "../../test/react-native-stub";
import type { TracewayNativeModule } from "../platform.js";
import { NativeReplayController } from "./replay-controller.js";

const OPTIONS = {
  token: "test-token",
  url: "https://traceway.example.com/api/recordings",
  debug: false,
};
const SETTINGS = {
  maskAllInputs: true,
  images: "wifi" as const,
  sessionSampled: true,
  maxAgeMs: 600_000,
};

afterEach(() => resetReactNativeStub());

function controller(overrides: Record<string, unknown> = {}) {
  const { native } = installFakeNative(overrides);
  return {
    native,
    replay: new NativeReplayController(native as unknown as TracewayNativeModule, OPTIONS),
  };
}

describe("NativeReplayController", () => {
  it("holds the session, screen and settings until the recorder has started, then sends them once", async () => {
    let started: (ok: boolean) => void = () => {};
    const { native, replay } = controller({
      replayStart: vi.fn(() => new Promise<boolean>((resolve) => (started = resolve))),
    });
    void replay.start();
    replay.setSession("session-1");
    replay.setScreen("/home");
    replay.apply("buffer", SETTINGS);
    expect(native.replayApply).not.toHaveBeenCalled();
    expect(replay.currentMode()).toBe("off");
    started(true);
    await settle();
    expect(native.replaySetScreen).toHaveBeenCalledWith("/home");
    expect(native.replaySetSession).toHaveBeenCalledWith("session-1");
    expect(native.replayApply).toHaveBeenCalledTimes(1);
    expect(native.replayApply).toHaveBeenCalledWith({ mode: "buffer", ...SETTINGS });
    expect(replay.currentMode()).toBe("buffer");
  });

  it("crosses to native code only when something changed", async () => {
    const { native, replay } = controller();
    await replay.start();
    replay.setSession("session-1");
    replay.setSession("session-1");
    replay.apply("buffer", SETTINGS);
    replay.apply("buffer", { ...SETTINGS });
    replay.apply("stream", SETTINGS);
    expect(native.replaySetSession).toHaveBeenCalledTimes(2);
    expect(native.replayApply).toHaveBeenCalledTimes(2);
  });

  it("a session outside the sample rate buffers instead of streaming", async () => {
    const { replay } = controller();
    await replay.start();
    replay.apply("stream", { ...SETTINGS, sessionSampled: false });
    expect(replay.currentMode()).toBe("buffer");
  });

  it("flush asks for a clip and reports whether one was made", async () => {
    const { native, replay } = controller({ replayFlush: vi.fn(async () => false) });
    await replay.start();
    replay.apply("buffer", SETTINGS);
    expect(replay.flush(30_000, "exception-1", true)).toBe(true);
    expect(native.replayFlush).toHaveBeenCalledWith(30_000, "exception-1", true);
    expect(await replay.flushed).toBe(false);
    replay.flush(600_000);
    expect(native.replayFlush).toHaveBeenLastCalledWith(600_000, null, false);
  });

  it("flush does nothing while replay is off or the recorder has not started", async () => {
    const { native, replay } = controller();
    expect(replay.flush(30_000, "exception-1")).toBe(false);
    await replay.start();
    replay.apply("off", SETTINGS);
    expect(replay.flush(30_000, "exception-1")).toBe(false);
    expect(native.replayFlush).not.toHaveBeenCalled();
  });

  it("keeps only the numbers of the recorder's counters", async () => {
    const { replay } = controller({
      replayStats: vi.fn(async () => ({
        "traceway.collection.bytes": 10,
        "traceway.replay.capture.rate": 4.5,
        odd: "text",
        nan: Number.NaN,
      })),
    });
    await replay.start();
    expect(await replay.refreshStats()).toEqual({
      "traceway.collection.bytes": 10,
      "traceway.replay.capture.rate": 4.5,
    });
    expect(replay.stats()["traceway.collection.bytes"]).toBe(10);
  });

  it("without a native module every call does nothing", async () => {
    const replay = new NativeReplayController(null, OPTIONS);
    expect(replay.available()).toBe(false);
    expect(await replay.start()).toBe(false);
    replay.setSession("session-1");
    replay.apply("stream", SETTINGS);
    expect(replay.currentMode()).toBe("off");
    expect(replay.flush(1000)).toBe(false);
    await replay.drain(10);
    expect(replay.stats()).toEqual({});
    replay.stop();
  });

  it("contains a native module that throws or rejects", async () => {
    const boom = () => {
      throw new Error("bridge is gone");
    };
    const { replay } = controller({
      replayApply: vi.fn(boom),
      replaySetSession: vi.fn(boom),
      replaySetScreen: vi.fn(boom),
      replayFlush: vi.fn(async () => {
        throw new Error("rejected");
      }),
      replayStats: vi.fn(boom),
      replayDrain: vi.fn(boom),
      replayStop: vi.fn(boom),
    });
    await replay.start();
    expect(() => {
      replay.setSession("s");
      replay.setScreen("x");
      replay.apply("buffer", SETTINGS);
      replay.flush(1000, "e");
    }).not.toThrow();
    expect(await replay.flushed).toBe(false);
    expect(await replay.refreshStats()).toEqual({});
    await expect(replay.drain(10)).resolves.toBeUndefined();
    expect(() => replay.stop()).not.toThrow();
  });

  it("a stop while it starts wins", async () => {
    let started: (ok: boolean) => void = () => {};
    const { native, replay } = controller({
      replayStart: vi.fn(() => new Promise<boolean>((resolve) => (started = resolve))),
    });
    const starting = replay.start();
    replay.apply("buffer", SETTINGS);
    replay.stop();
    started(true);
    expect(await starting).toBe(false);
    expect(native.replayApply).not.toHaveBeenCalled();
    expect(replay.currentMode()).toBe("off");
  });
});
