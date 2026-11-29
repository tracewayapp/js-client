import { afterEach, describe, expect, it, vi } from "vitest";
import { offThread, resetOffThread } from "./off-thread.js";

/** A Worker that answers as the SDK's would, or fails. */
class FakeWorker {
  static instances: FakeWorker[] = [];
  static reply: (message: any) => object | "fail" | "silent" = () => ({});
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  constructor(readonly url: string) {
    FakeWorker.instances.push(this);
  }
  postMessage(message: any, transfer: unknown[]): void {
    const answer = FakeWorker.reply(message);
    if (answer === "silent") return;
    queueMicrotask(() => (answer === "fail" ? this.onerror?.() : this.onmessage?.({ data: { id: message.id, ...answer, transfer } })));
  }
  terminate(): void {
    this.terminated = true;
  }
}

function stubBrowser(): void {
  FakeWorker.instances = [];
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("OffscreenCanvas", function OffscreenCanvas() {});
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close() {} })));
  vi.stubGlobal("CompressionStream", function CompressionStream() {});
  URL.createObjectURL ??= () => "blob:worker";
  URL.revokeObjectURL ??= () => {};
}

afterEach(() => {
  resetOffThread();
  vi.unstubAllGlobals();
});

describe("offThread", () => {
  it("makes a picture copy in one Worker, from a bitmap scaled to the copy's size", async () => {
    stubBrowser();
    FakeWorker.reply = (m) => (m.op === "picture" ? { url: "data:image/jpeg;base64,AAAA" } : {});
    expect(offThread.pictures()).toBe(true);
    const image = document.createElement("img");
    const limits = { maxPngSide: 192, maxBytes: 49152, quality: 0.45 };
    await expect(offThread.picture(image, 120, 80, limits)).resolves.toEqual({ url: "data:image/jpeg;base64,AAAA" });
    expect(createImageBitmap).toHaveBeenCalledWith(image, { resizeWidth: 120, resizeHeight: 80, resizeQuality: "high" });
    FakeWorker.reply = () => ({ failed: true, tainted: true });
    await expect(offThread.picture(image, 120, 80, limits)).resolves.toEqual({ tainted: true });
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it("gzips in the Worker, and says when it cannot", async () => {
    stubBrowser();
    const body = new Uint8Array([31, 139, 8]).buffer;
    FakeWorker.reply = (m) => (m.op === "gzip" ? { body } : {});
    await expect(offThread.gzip("{}")).resolves.toEqual(new Uint8Array([31, 139, 8]));
    vi.stubGlobal("CompressionStream", undefined);
    await expect(offThread.gzip("{}")).resolves.toBeNull();
  });

  it("gives the work back for good when the Worker fails or cannot start", async () => {
    stubBrowser();
    FakeWorker.reply = () => "fail";
    const image = document.createElement("img");
    await expect(offThread.picture(image, 10, 10, { maxPngSide: 192, maxBytes: 1, quality: 0.45 })).resolves.toEqual({ failed: true });
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(offThread.pictures()).toBe(false);
    await expect(offThread.gzip("{}")).resolves.toBeNull();

    resetOffThread();
    vi.stubGlobal("Worker", function Blocked() {
      throw new DOMException("blocked by the page's Content-Security-Policy", "SecurityError");
    });
    expect(offThread.pictures()).toBe(false);
    vi.unstubAllGlobals();
    resetOffThread();
    // No Worker at all (an old browser, a test DOM).
    expect(offThread.pictures()).toBe(false);
  });

  it("gives the work back when the Worker does not answer within 10 seconds, instead of waiting for good", async () => {
    stubBrowser();
    vi.useFakeTimers();
    try {
      // A Worker that died without an error event, or that the browser froze.
      FakeWorker.reply = () => "silent";
      const gzip = offThread.gzip("{}");
      let answered = false;
      void gzip.then(() => (answered = true));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(gzip).resolves.toBeNull();
      expect(FakeWorker.instances[0]!.terminated).toBe(true);
      // For good: the next call does not start or wait for another Worker.
      await expect(offThread.gzip("{}")).resolves.toBeNull();
      expect(FakeWorker.instances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
