import { afterEach, describe, expect, it, vi } from "vitest";
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import { RecordingsTransport } from "./recordings.js";

function response(
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(null, { status, headers });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RecordingsTransport", () => {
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
});
