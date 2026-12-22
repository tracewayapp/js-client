import { afterEach, describe, expect, it, vi } from "vitest";
import { installConsoleCapture } from "./console.js";
import { installErrorHandler, installRejectionTracker } from "./errors.js";

afterEach(() => {
  delete (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
  delete (globalThis as { HermesInternal?: unknown }).HermesInternal;
  delete (globalThis as { __DEV__?: unknown }).__DEV__;
  vi.useRealTimers();
});

describe("installConsoleCapture", () => {
  it("reports each line with its level and still calls the console", () => {
    const original = console.info;
    const seen: unknown[][] = [];
    console.info = (...args: unknown[]) => void seen.push(args);
    const lines: Array<[string, string]> = [];
    const undo = installConsoleCapture((level, message) => lines.push([level, message]));
    try {
      console.info("order", { id: 7 }, new Error("late"));
      expect(seen).toHaveLength(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]![0]).toBe("info");
      expect(lines[0]![1]).toContain("order");
      expect(lines[0]![1]).toContain('"id":7');
    } finally {
      undo();
      expect(console.info).not.toBe(original);
      console.info = original;
    }
  });

  it("a recorder that throws or logs does not break or repeat the line", () => {
    const original = console.warn;
    const out = vi.fn();
    console.warn = out;
    let calls = 0;
    const undo = installConsoleCapture(() => {
      calls++;
      console.warn("from inside the recorder");
      throw new Error("recorder failed");
    });
    try {
      expect(() => console.warn("line")).not.toThrow();
      expect(calls).toBe(1);
      expect(out).toHaveBeenCalledTimes(2);
    } finally {
      undo();
      console.warn = original;
    }
  });

  it("taking it off leaves a wrapper someone added later in place and records nothing more", () => {
    const original = console.debug;
    const lines: string[] = [];
    const undo = installConsoleCapture((_level, message) => lines.push(message));
    const ours = console.debug;
    const theirs = (...args: unknown[]) => ours.apply(console, args);
    console.debug = theirs;
    undo();
    expect(console.debug).toBe(theirs);
    console.debug("after");
    expect(lines).toHaveLength(0);
    console.debug = original;
  });
});

describe("installErrorHandler", () => {
  function errorUtils() {
    const previous = vi.fn();
    let handler: (error: unknown, fatal?: boolean) => void = previous;
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => handler,
      setGlobalHandler: (next: typeof handler) => (handler = next),
    };
    return { previous, raise: (e: unknown, fatal?: boolean) => handler(e, fatal), current: () => handler };
  }

  it("does nothing where React Native's ErrorUtils is missing", () => {
    expect(() =>
      installErrorHandler({ onError: vi.fn(), beforeFatalExit: async () => {} })(),
    ).not.toThrow();
  });

  it("a fatal error is handed on after two seconds when its report cannot leave", async () => {
    vi.useFakeTimers();
    const { previous, raise } = errorUtils();
    installErrorHandler({
      onError: vi.fn(),
      beforeFatalExit: () => new Promise(() => {}),
    });
    const error = new Error("offline crash");
    raise(error, true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(previous).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(previous).toHaveBeenCalledTimes(1);
    expect(previous).toHaveBeenCalledWith(error, true);
  });

  it("a recorder or a flush that throws still lets the error through, once", async () => {
    const { previous, raise } = errorUtils();
    installErrorHandler({
      onError: () => {
        throw new Error("recorder failed");
      },
      beforeFatalExit: () => {
        throw new Error("flush failed");
      },
    });
    raise(new Error("crash"), true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(previous).toHaveBeenCalledTimes(1);
  });

  it("uninstalling under someone else's wrapper leaves theirs and stops recording", () => {
    const { previous, raise, current } = errorUtils();
    const onError = vi.fn();
    const undo = installErrorHandler({ onError, beforeFatalExit: async () => {} });
    const ours = current();
    const theirs = vi.fn((error: unknown, fatal?: boolean) => ours(error, fatal));
    (globalThis as unknown as { ErrorUtils: { setGlobalHandler(h: unknown): void } }).ErrorUtils.setGlobalHandler(theirs);
    undo();
    raise(new Error("later"), false);
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(previous).toHaveBeenCalledTimes(1);
  });
});

describe("installRejectionTracker", () => {
  it("reports unhandled rejections on Hermes and nothing elsewhere", () => {
    const onUnhandled = vi.fn();
    installRejectionTracker(onUnhandled);
    let tracker: { onUnhandled(id: number, rejection: unknown): void } | undefined;
    (globalThis as { HermesInternal?: unknown }).HermesInternal = {
      enablePromiseRejectionTracker: (options: typeof tracker) => (tracker = options),
    };
    installRejectionTracker(onUnhandled);
    const reason = new Error("nobody caught this");
    tracker!.onUnhandled(1, reason);
    expect(onUnhandled).toHaveBeenCalledWith(reason);
  });

  it("writes React Native's development warning itself, since it replaces that tracker", () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let tracker: { onUnhandled(id: number, rejection: unknown): void } | undefined;
    (globalThis as { HermesInternal?: unknown }).HermesInternal = {
      enablePromiseRejectionTracker: (options: typeof tracker) => (tracker = options),
    };
    installRejectionTracker(() => {
      throw new Error("recorder failed");
    });
    expect(() => tracker!.onUnhandled(3, new TypeError("x is undefined"))).not.toThrow();
    expect(warn.mock.calls[0]![0]).toContain("Possible unhandled promise rejection (id: 3)");
    warn.mockRestore();
  });

  it("returns an uninstall function that stops forwarding unhandled rejections", () => {
    const onUnhandled = vi.fn();
    let tracker: { onUnhandled(id: number, rejection: unknown): void } | undefined;
    (globalThis as { HermesInternal?: unknown }).HermesInternal = {
      enablePromiseRejectionTracker: (options: typeof tracker) => (tracker = options),
    };
    const undo = installRejectionTracker(onUnhandled);
    tracker!.onUnhandled(1, new Error("before uninstall"));
    expect(onUnhandled).toHaveBeenCalledTimes(1);
    undo();
    tracker!.onUnhandled(2, new Error("after uninstall"));
    expect(onUnhandled).toHaveBeenCalledTimes(1);
  });
});
