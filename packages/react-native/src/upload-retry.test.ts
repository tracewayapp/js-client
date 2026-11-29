import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gunzipSync, strFromU8 } from "fflate";
import { TracewayReactNativeClient } from "./client.js";

const DSN = "test-token@https://example.com/api/report";

function exception(n: number) {
  return {
    traceId: null,
    stackTrace: `Error: boom ${n}\n`,
    recordedAt: new Date().toISOString(),
    isMessage: false,
  };
}

function stackTraces(call: unknown[]): string[] {
  const body = (call[1] as RequestInit).body as Uint8Array;
  const report = JSON.parse(strFromU8(gunzipSync(body)));
  return report.collectionFrames[0].stackTraces.map((s: { stackTrace: string }) => s.stackTrace);
}

describe("uploads that fail", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** When each upload was started, in ms since the test began. */
  function times(): number[] {
    return sentAt;
  }
  let sentAt: number[] = [];
  /** How uploads are answered from now on; forgets the uploads made so far. */
  function answer(status: number | (() => Promise<unknown>)) {
    sentAt = [];
    fetchMock.mockClear();
    const start = Date.now();
    fetchMock.mockImplementation(() => {
      sentAt.push(Date.now() - start);
      return typeof status === "number" ? Promise.resolve({ status }) : status();
    });
  }

  it.each([201, 202, 204])("a %i answer is a success: the report is not sent again", async (status) => {
    answer(status);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a server error after 10 s, then twice as long each time, up to 5 minutes", async () => {
    answer(503);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(3_600_000);
    const gaps = times().slice(1).map((t, i) => t - times()[i]!);
    expect(gaps.slice(0, 7)).toEqual([10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    // 16 uploads in an hour, where a fixed 10 s made 360.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(17);
  });

  it("starts again at 10 s after an upload went through", async () => {
    answer(503);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(200_000);
    answer(200);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer(503);
    client.addException(exception(2));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(times()).toEqual([10, 10_010, 30_010]);
  });

  it.each([401, 403, 404])("stops for good on %i: nothing is sent again, now or for later errors", async (status) => {
    answer(status);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(200);
    client.addException(exception(2));
    await client.flush();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([400, 413, 422])("drops a report the server refuses with %i and goes on with the next", async (status) => {
    answer(status);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(200);
    client.addException(exception(2));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stackTraces(fetchMock.mock.calls[0]!)).toEqual(["Error: boom 2\n"]);
  });

  it("keeps at most the 100 newest errors while the server is unreachable", async () => {
    answer(() => Promise.reject(new TypeError("Network request failed")));
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10, ignoreErrors: [] });
    for (let n = 0; n < 1_000; n++) {
      client.recordAction("cart", `step ${n}`);
      client.addException(exception(n));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    answer(200);
    await vi.advanceTimersByTimeAsync(600_000);
    const sent = fetchMock.mock.calls.flatMap((call) => stackTraces(call));
    expect(sent).toHaveLength(100);
    expect(sent[0]).toBe("Error: boom 900\n");
    expect(sent[99]).toBe("Error: boom 999\n");
    const last = fetchMock.mock.calls.at(-1)!;
    const report = JSON.parse(strFromU8(gunzipSync((last[1] as RequestInit).body as Uint8Array)));
    expect(report.collectionFrames[0].sessionRecordings.length).toBeLessThanOrEqual(100);
  });

  it("drops a report it cannot write (action data with a cycle), instead of retrying it ahead of every later one", async () => {
    answer(200);
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    const cart: Record<string, unknown> = { items: 2 };
    cart.self = cart;
    client.recordAction("cart", "opened", cart);
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fetchMock).not.toHaveBeenCalled();
    // The action has left the 10 s window; the next error is written and sent.
    client.addException(exception(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.flatMap((call) => stackTraces(call))).toEqual(["Error: boom 2\n"]);
  });

  it("an upload that never answers is given up after 30 s, and the next one goes out", async () => {
    answer(() => new Promise(() => {}));
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 10 });
    client.addException(exception(1));
    await vi.advanceTimersByTimeAsync(31_000);
    answer(200);
    client.addException(exception(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.flatMap((call) => stackTraces(call))).toEqual([
      "Error: boom 1\n",
      "Error: boom 2\n",
    ]);
  });
});
