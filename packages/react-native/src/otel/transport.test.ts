import { gunzipSync, strFromU8 } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OtlpHttpSender, type FetchLike } from "./transport.js";

const URL = "https://traceway.example.com/api/otel/v1/logs";
const headers = () => ({ Authorization: "Bearer test-token" });

beforeEach(() => vi.useFakeTimers());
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

  it("retries a request the server could not take after 5, 30 and 120 seconds, then drops it", async () => {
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
    // The retries stay where they were: 5 seconds after the first failure, then 30 seconds later.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    online = true;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect({ pending: sender.pending(), dropped: sender.dropped }).toEqual({ pending: 0, dropped: 0 });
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
