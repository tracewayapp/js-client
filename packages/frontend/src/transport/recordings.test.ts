import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import { RefusalGate, RefusalGates } from "@tracewayapp/core";
import { RecordingsTransport } from "./recordings.js";

function response(
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(null, { status, headers });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RecordingsTransport", () => {
  it("counts a retry against the batch limit when the queue fills during upload", async () => {
    vi.useFakeTimers();
    let reply!: (result: Response) => void;
    const posted: number[] = [];
    const transport = new RecordingsTransport(
      "u",
      "t",
      async (_url, init) => {
        const { segments } = JSON.parse(strFromU8(gunzipSync(init!.body as Uint8Array)));
        posted.push(segments[0].segmentIndex);
        if (posted.length === 1)
          return new Promise<Response>((resolve) => {
            reply = resolve;
          });
        return response(200);
      },
      undefined,
      undefined,
      async (text) => gzipSync(strToU8(text)),
    );
    const send = (segmentIndex: number) => transport.send([{ sessionId: "s", segmentIndex, events: [{}] }]);
    send(0);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 1; i <= 20; i++) send(i);
    await vi.advanceTimersByTimeAsync(0);
    reply(response(429, { "Retry-After": "1" }));
    await vi.advanceTimersByTimeAsync(999);
    expect(transport.pending()).toBe(20);
    expect(transport.failedSegments).toBe(1);
    expect(posted).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted).toEqual(Array.from({ length: 21 }, (_, i) => i));
    expect(transport.pending()).toBe(0);
  });

  it("discards a recording still compressing when its privacy settings change", async () => {
    let finish!: (body: Uint8Array) => void;
    const gzip = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          finish = resolve;
        }),
    );
    const fetchImpl = vi.fn(async () => response(200));
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, gzip);
    transport.send([{ sessionId: "s", events: [{ value: "private" }] }]);
    const flushing = transport.flush();
    await Promise.resolve();
    expect(gzip).toHaveBeenCalledOnce();
    transport.discard();
    finish(gzipSync(strToU8("discarded")));
    await flushing;
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(transport.pending()).toBe(0);
  });

  it("respects Retry-After even if flushed again or the page is hidden", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => response(200));
    fetchImpl.mockResolvedValueOnce(response(429, { "Retry-After": "2" }));
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, async () => null);
    transport.send([{ sessionId: "s", segmentIndex: 0, events: [{}] }]);
    await transport.flush();
    await transport.flush();
    transport.send([{ sessionId: "s", segmentIndex: 1, events: [{}] }], { unloading: true });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(transport.pending()).toBe(0);
  });

  it("keeps a late Retry-After across a privacy change without resending the old clip", async () => {
    vi.useFakeTimers();
    let reply!: (result: Response) => void;
    const posted: number[] = [];
    const transport = new RecordingsTransport(
      "u",
      "t",
      async (_url, init) => {
        const body = JSON.parse(strFromU8(gunzipSync(init!.body as Uint8Array)));
        posted.push(body.segments[0].segmentIndex);
        if (posted.length === 1)
          return new Promise<Response>((resolve) => {
            reply = resolve;
          });
        return response(200);
      },
      undefined,
      undefined,
      async () => null,
    );
    transport.send([{ sessionId: "s", segmentIndex: 0, events: [{}] }]);
    await vi.advanceTimersByTimeAsync(0);
    transport.discard();
    transport.send([{ sessionId: "s", segmentIndex: 1, events: [{}] }]);
    reply(response(503, { "Retry-After": "1" }));
    await vi.advanceTimersByTimeAsync(999);
    expect(posted).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted).toEqual([0, 1]);
    expect(transport.pending()).toBe(0);
  });

  it("applies a hidden page's Retry-After to the next upload", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => response(200));
    send.mockResolvedValueOnce(response(429, { "Retry-After": "1" }));
    const transport = new RecordingsTransport("u", "t", send, undefined, undefined, async () => null);
    transport.send([{ sessionId: "s", events: [{}] }], { unloading: true });
    await vi.advanceTimersByTimeAsync(0);
    transport.send([{ sessionId: "s", events: [{}] }]);
    await transport.flush();
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(transport.failedSegments).toBe(1);
  });

  it("compresses off the main thread when the browser can, and on it otherwise; a closing page's at once", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(strFromU8(gunzipSync(init!.body as Uint8Array)));
      return response(200);
    });
    // Stands for the SDK's Worker.
    const worker = vi.fn(async (text: string) => gzipSync(strToU8(text)));
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, worker);
    transport.send([{ sessionId: "s", segmentIndex: 0, events: [{ type: 4 }] }]);
    await transport.flush();
    expect(worker).toHaveBeenCalledOnce();
    expect(JSON.parse(bodies[0]!).segments[0].segmentIndex).toBe(0);

    // No Worker: the same body, compressed here.
    const here = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, async () => null);
    here.send([{ sessionId: "s", segmentIndex: 1, events: [{ type: 4 }] }]);
    await here.flush();
    expect(JSON.parse(bodies[1]!).segments[0].segmentIndex).toBe(1);

    // A page that is closing cannot wait for the Worker's answer.
    transport.send([{ sessionId: "s", segmentIndex: 2, events: [{ type: 4 }] }], { unloading: true });
    expect(worker).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(bodies).toHaveLength(3));
    expect(JSON.parse(bodies[2]!).segments[0].segmentIndex).toBe(2);
  });

  it("sends the accepted partial recording unchanged, including on retry", async () => {
    vi.useFakeTimers();
    const uploaded: string[] = [];
    const transport = new RecordingsTransport("u", "t", async (_url, init) => {
      uploaded.push(strFromU8(gunzipSync(init!.body as Uint8Array)));
      return response(uploaded.length === 1 ? 503 : 200);
    });
    const attributes = { rr_dataURL: "data:image/png;base64,AQ==" };
    transport.send([{ sessionId: "s", events: [{ attributes }] }]);
    attributes.rr_dataURL = "";
    await transport.flush();
    attributes.rr_dataURL = "later";
    await vi.runAllTimersAsync();
    expect(uploaded).toHaveLength(2);
    expect(uploaded[0]).toContain("data:image/png;base64,AQ==");
    expect(uploaded[1]).toBe(uploaded[0]);
  });

  it("posts gzipped segments with the project token", async () => {
    const fetchImpl = vi.fn(async () => response(200));
    const transport = new RecordingsTransport(
      "https://t.test/api/recordings",
      "tok",
      fetchImpl,
    );
    transport.send([
      { sessionId: "s", segmentIndex: 0, events: [{ type: 2 }] },
    ]);
    await transport.flush();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://t.test/api/recordings");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
    const body = JSON.parse(strFromU8(gunzipSync(init.body as Uint8Array)));
    expect(body).toEqual({
      segments: [{ sessionId: "s", segmentIndex: 0, events: [{ type: 2 }] }],
    });
  });

  it("retries server errors a bounded number of times and drops permanent failures", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => response(503, { "Retry-After": "1" }));
    const transport = new RecordingsTransport("u", "t", fetchImpl);
    transport.send([{ sessionId: "s", events: [{}] }]);
    for (let i = 0; i < 6; i++) await vi.runAllTimersAsync();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(transport.pending()).toBe(0);
    expect(transport.failedSegments).toBe(1);

    const rejected = vi.fn(async () => response(413));
    const other = new RecordingsTransport("u", "t", rejected);
    other.send([{ sessionId: "s", events: [{}] }]);
    await vi.runAllTimersAsync();
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(other.pending()).toBe(0);
    expect(other.failedSegments).toBe(1);
  });

  it("gives up a request that is never answered, tries it again and goes on with the queue (js-r7)", async () => {
    vi.useFakeTimers();
    const posted: number[] = [];
    let aborted = false;
    const fetchImpl = vi.fn((_url: unknown, init?: RequestInit) => {
      posted.push(JSON.parse(strFromU8(gunzipSync(init!.body as Uint8Array))).segments[0].segmentIndex);
      // The first request reaches a server, or a proxy, that holds it without answering.
      if (posted.length > 1) return Promise.resolve(response(200));
      init!.signal?.addEventListener("abort", () => { aborted = true; });
      return new Promise<Response>(() => {});
    });
    const transport = new RecordingsTransport("u", "t", fetchImpl as unknown as typeof fetch, undefined, undefined, async () => null);
    transport.send([{ sessionId: "s", segmentIndex: 0, events: [{ type: 2 }] }]);
    await vi.advanceTimersByTimeAsync(29_000);
    transport.send([{ sessionId: "s", segmentIndex: 1, events: [{ type: 2 }] }]);
    expect(posted).toEqual([0]);
    // 30 seconds without an answer, then the first retry delay.
    await vi.advanceTimersByTimeAsync(1_000 + 5_000);
    expect(aborted).toBe(true);
    expect(posted).toEqual([0, 0, 1]);
    let flushed = false;
    void transport.flush().then(() => { flushed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(true);
    expect(transport.pending()).toBe(0);
    expect(transport.failedSegments).toBe(0);
  });

  it("flush() resolves while a request is never answered (js-r7)", async () => {
    vi.useFakeTimers();
    const transport = new RecordingsTransport("u", "t", (() => new Promise<Response>(() => {})) as typeof fetch, undefined, undefined, async () => null);
    transport.send([{ sessionId: "s", segmentIndex: 0, events: [{ type: 2 }] }]);
    let flushed = false;
    void transport.flush().then(() => { flushed = true; });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(flushed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushed).toBe(true);
    // Kept for its retries.
    expect(transport.pending()).toBe(1);
    transport.discard();
  });

  it("a CompressionStream that never finishes: the body is compressed here after 5 seconds (js-r7)", async () => {
    vi.useFakeTimers();
    // jsdom's Blob has no stream(); a browser's has.
    vi.stubGlobal("Blob", (await import("node:buffer")).Blob);
    vi.stubGlobal("CompressionStream", class {
      readable = new ReadableStream();
      writable = new WritableStream();
    });
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(strFromU8(gunzipSync(init!.body as Uint8Array)));
      return response(200);
    });
    // The Worker gave up (its own 10 seconds), so the main thread's CompressionStream is next.
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, async () => null);
    transport.send([{ sessionId: "s", segmentIndex: 7, events: [{ type: 2 }] }]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(bodies).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!).segments[0].segmentIndex).toBe(7);
  });

  // Two independent 32 KiB pictures are allowed in a segment, but together
  // they cannot leave in the last keepalive request, even after compression.
  function picture(seed: number) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let url = "data:image/jpeg;base64,";
    for (let i = 0; i < 44_000; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      url += alphabet[seed & 63];
    }
    return url;
  }

  function closingUpload() {
    const requests: RequestInit[] = [];
    const transport = new RecordingsTransport("u", "t", async (_input, request) => {
      requests.push(request!);
      return response(200);
    }, undefined, undefined, async text => gzipSync(strToU8(text)));
    const clip = {
      sessionId: "s",
      segmentIndex: 7,
      events: [
        { type: 2, data: { node: { childNodes: [1, 2].map(id => ({
          id, tagName: "img", attributes: {
            src: "/item-" + id, rr_width: "58px", rr_height: "46px", rr_dataURL: picture(id),
          },
        })) } } },
        { type: 3, data: { source: 0, attributes: [{ id: 2, attributes: { rr_dataURL: null } }] } },
        { type: 5, data: { tag: "review", payload: 'literal "rr_dataURL":"data:image/jpeg;base64,..."' } },
      ],
    };
    return {
      clip, requests, transport,
      payload: () => JSON.parse(strFromU8(gunzipSync(requests[0]!.body as Uint8Array))).segments[0],
    };
  }

  it("keeps the end of a closing replay when its embedded pictures exceed the keepalive budget", async () => {
    const { clip, transport, requests, payload } = closingUpload();
    const before = JSON.stringify(clip);
    expect(gzipSync(strToU8(before)).byteLength).toBeGreaterThan(44 * 1024);
    transport.send([clip], { unloading: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.keepalive).toBe(true);
    expect((requests[0]!.body as Uint8Array).byteLength).toBeLessThanOrEqual(44 * 1024);
    const expected = JSON.parse(before);
    for (const image of expected.events[0].data.node.childNodes) delete image.attributes.rr_dataURL;
    expect(payload()).toEqual(expected);
    expect(JSON.stringify(clip)).toBe(before);
    await transport.flush();
    expect(requests).toHaveLength(1);
    expect(transport.failedSegments).toBe(0);
  });

  it("keeps all copies when the closing replay compresses to fit", () => {
    const { clip, transport, requests, payload } = closingUpload();
    const nodes = clip.events[0]!.data.node!.childNodes;
    for (const image of nodes) image.attributes.rr_dataURL = "data:image/jpeg;base64," + "A".repeat(44_000);
    transport.send([clip], { unloading: true });
    expect(requests).toHaveLength(1);
    expect(payload()).toEqual(clip);
  });

  it("keeps the full replay queued when even the layout is too large for keepalive", async () => {
    const { clip, transport, requests, payload } = closingUpload();
    clip.events[2]!.data.payload = picture(3) + picture(4);
    transport.send([clip], { unloading: true });
    expect(requests).toHaveLength(0);
    expect(transport.pending()).toBe(1);
    await transport.flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.keepalive).toBe(false);
    expect(payload()).toEqual(clip);
  });

  it("keeps a previously queued replay intact when a smaller closing segment leaves", async () => {
    const { clip, transport, requests } = closingUpload();
    transport.send([clip]);
    transport.send([{ sessionId: "s", segmentIndex: 8, events: [{ type: 2 }] }], { unloading: true });
    expect(requests).toHaveLength(1);
    expect(transport.pending()).toBe(1);
    await transport.flush();
    expect(requests).toHaveLength(2);
    expect(JSON.parse(strFromU8(gunzipSync(requests[1]!.body as Uint8Array))).segments).toEqual([clip]);
  });

  it("counts the reduced layout against the remaining keepalive budget", async () => {
    const { clip, transport, requests } = closingUpload();
    transport.send([{ sessionId: "s", segmentIndex: 6, events: [{ text: picture(3) }] }]);
    // The two layouts separately fit but their sum exceeds the shared limit.
    clip.events[2]!.data.payload = picture(4);
    transport.send([clip], { unloading: true });
    expect(requests).toHaveLength(1);
    expect(transport.pending()).toBe(1);
    await transport.flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.keepalive).toBe(false);
    expect(JSON.parse(strFromU8(gunzipSync(requests[1]!.body as Uint8Array))).segments).toEqual([clip]);
  });

  it("does not rewrite an exception clip when the page is hidden", async () => {
    const { clip, transport, requests, payload } = closingUpload();
    const exception = { ...clip, exceptionId: "e" };
    transport.send([exception], { unloading: true });
    expect(requests).toHaveLength(0);
    await transport.flush();
    expect(requests).toHaveLength(1);
    expect(payload()).toEqual(exception);
  });

  it("uses keepalive while the page unloads, within the browser's budget", () => {
    const fetchImpl = vi.fn(async () => response(200));
    const transport = new RecordingsTransport("u", "t", fetchImpl);
    transport.send([{ sessionId: "s", events: [{ type: 3 }] }], {
      unloading: true,
    });
    expect(
      (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
        .keepalive,
    ).toBe(true);
  });

  it("strips inline images on unload even when raw batch is between 528 KiB and 1056 KiB", () => {
    const { clip, transport, requests, payload } = closingUpload();
    // Grow inline image payload to ~600 KiB (> half of KEEPALIVE_BUDGET_BYTES * 24).
    const nodes = clip.events[0]!.data.node!.childNodes;
    nodes[0]!.attributes.rr_dataURL = "data:image/jpeg;base64," + picture(1).repeat(10);
    nodes[1]!.attributes.rr_dataURL = "data:image/jpeg;base64," + picture(2).repeat(10);
    const rawLen = JSON.stringify({ segments: [clip] }).length;
    expect(rawLen).toBeGreaterThan(528 * 1024);
    expect(rawLen).toBeLessThan(1056 * 1024);
    transport.send([clip], { unloading: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.keepalive).toBe(true);
    expect(payload().events[0].data.node.childNodes[0].attributes.rr_dataURL).toBeUndefined();
  });

  it("caps Retry-After delays at one day so huge headers cannot wedge replay", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { "Retry-After": "999999999" } }),
        )
        .mockResolvedValue(response(200));
      const transport = new RecordingsTransport("u", "t", fetchImpl);
      transport.send([{ sessionId: "s", events: [{ type: 2 }] }]);
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // After 1 day (+1s), retry fires instead of waiting 31 years.
      await vi.advanceTimersByTimeAsync(86_401_000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a recordings endpoint that refuses the token or the address (backoff)", () => {
  const segment = (index: number) => ({ sessionId: "s", segmentIndex: index, events: [{ type: 3 }] });
  /** The seconds since `start` at which each request left. */
  let at: number[];
  let start: number;

  /** A transport whose server answers the requests with `statuses`, in order. */
  function refusing(statuses: number[], gate = new RefusalGate("u")) {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => {
      at.push((Date.now() - start) / 1000);
      return response(statuses[Math.min(at.length, statuses.length) - 1]!, { "Retry-After": "5" });
    });
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, undefined, gate);
    return { transport, fetchImpl };
  }
  const counts = (transport: RecordingsTransport) => ({ requests: at.length, pending: transport.pending(), failed: transport.failedSegments });

  beforeEach(() => {
    vi.useFakeTimers();
    at = [];
    start = Date.now();
  });

  it.each([401, 403, 404])("that answers %i is asked again after 1 minute, then 2, 4, 8, 16, 30 and 30", async (status) => {
    const { transport } = refusing([status]);
    // The replay goes on recording: a segment every 10 seconds for 100 minutes.
    let accepted = 0;
    while (Date.now() - start < 6_000_000) {
      accepted += transport.send([segment(accepted)]);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 420, 900, 1860, 3660, 5460]);
    // Posted or not, a segment is taken and counted as failed, as one the server refused was before.
    expect({ accepted, ...counts(transport) }).toEqual({ accepted: 600, requests: 8, pending: 0, failed: 600 });
  });

  it("drops what is queued behind a refused batch without a request", async () => {
    let answer!: (response: Response) => void;
    const fetchImpl = vi.fn((_url: unknown, _init?: RequestInit) => {
      at.push(0);
      return new Promise<Response>((resolve) => (answer = resolve));
    });
    const transport = new RecordingsTransport("u", "t", fetchImpl, undefined, undefined, undefined, new RefusalGate("u"));
    for (let i = 0; i < 3; i++) transport.send([segment(i)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(counts(transport)).toEqual({ requests: 1, pending: 2, failed: 0 });
    answer(response(401));
    await vi.advanceTimersByTimeAsync(0);
    expect(counts(transport)).toEqual({ requests: 1, pending: 0, failed: 3 });
  });

  it("a 2xx after a pause ends the backoff: the next refusal pauses for one minute again", async () => {
    const { transport } = refusing([401, 401, 200, 200, 401, 401]);
    for (let i = 0; i < 27; i++) {
      transport.send([segment(i)]);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 60, 180, 190, 200, 260]);
    expect(transport.failedSegments).toBe(25);
  });

  it.each([400, 413, 422])("a %i drops that batch only: the next one is sent", async (status) => {
    const { transport } = refusing([status]);
    for (let i = 0; i < 3; i++) {
      transport.send([segment(i)]);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at).toEqual([0, 10, 20]);
  });

  it("a probe that gets a 503 is tried again as usual and keeps the backoff where it was", async () => {
    const { transport } = refusing([401, 503, 401, 200]);
    transport.send([segment(0)]);
    await vi.advanceTimersByTimeAsync(60_000);
    // The probe at 60: a 503 (again after the 5 s the server asks for), then the second refusal: 2 minutes.
    transport.send([segment(1)]);
    await vi.advanceTimersByTimeAsync(5_000 + 119_999);
    transport.send([segment(2)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(at).toEqual([0, 60, 65]);
    await vi.advanceTimersByTimeAsync(1);
    transport.send([segment(3)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(at).toEqual([0, 60, 65, 185]);
    expect(counts(transport)).toEqual({ requests: 4, pending: 0, failed: 3 });
  });

  it("a closing page sends a paused endpoint no keepalive request", async () => {
    const { transport, fetchImpl } = refusing([401]);
    transport.send([segment(0)]);
    await vi.advanceTimersByTimeAsync(10_000);
    transport.send([segment(1)], { unloading: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // A page that was only hidden drops it as it drops the others.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(counts(transport)).toEqual({ requests: 1, pending: 0, failed: 2 });
  });

  it("the refusal of a keepalive request pauses the endpoint as any other", async () => {
    const { transport, fetchImpl } = refusing([401]);
    transport.send([segment(0)], { unloading: true });
    expect(fetchImpl.mock.calls[0]![1]!.keepalive).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    // The page was hidden, not closed.
    transport.send([segment(1)]);
    await vi.advanceTimersByTimeAsync(49_999);
    expect(counts(transport)).toEqual({ requests: 1, pending: 0, failed: 2 });
    await vi.advanceTimersByTimeAsync(1);
    transport.send([segment(2)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(at).toEqual([0, 60]);
  });

  it("pauses on its own: another endpoint's transport goes on sending", async () => {
    const gates = new RefusalGates();
    const { transport } = refusing([401], gates.of("u"));
    const taken = vi.fn(async () => response(200));
    const other = new RecordingsTransport("other", "t", taken, undefined, undefined, undefined, gates.of("other"));
    for (let i = 0; i < 3; i++) {
      transport.send([segment(i)]);
      other.send([segment(i)]);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect({ refused: at.length, taken: taken.mock.calls.length, failed: other.failedSegments }).toEqual({ refused: 1, taken: 3, failed: 0 });
  });
});
