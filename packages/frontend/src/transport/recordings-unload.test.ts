import { afterEach, describe, expect, it, vi } from "vitest";

/** Characters handed to the JavaScript gzip, which runs on the main thread. */
let gzipped: number[] = [];
vi.mock("fflate", async (original) => {
  const actual = await original<typeof import("fflate")>();
  return {
    ...actual,
    gzipSync: (data: Uint8Array, ...rest: []) => {
      gzipped.push(data.byteLength);
      return actual.gzipSync(data, ...rest);
    },
  };
});

import { RecordingsTransport } from "./recordings.js";

/** Events that do not compress away: about `chars` characters of digits. */
function events(chars: number): unknown[] {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  return Array.from({ length: Math.ceil(chars / 100) }, (_, i) => ({
    type: 3,
    timestamp: i,
    data: { text: Array.from({ length: 9 }, () => next().toString().padStart(10, "0")).join("") },
  }));
}

afterEach(() => {
  gzipped = [];
  vi.useRealTimers();
});

describe("a page that is hidden while replay uploads fail", () => {
  it("compresses on the main thread what can fit the keepalive budget, not every queued batch on every hide", async () => {
    const keepalive: number[] = [];
    let online = false;
    const transport = new RecordingsTransport(
      "u",
      "t",
      async (_url, init) => {
        if (init?.keepalive) keepalive.push((init.body as Uint8Array).byteLength);
        if (!online) throw new TypeError("Failed to fetch");
        return new Response(null);
      },
      undefined,
      undefined,
      // Stands for the SDK's Worker, so that nothing of the uploads that fail runs on this thread.
      async (text) => new TextEncoder().encode(text),
    );
    vi.useFakeTimers();
    // Nineteen segments of 300,000 characters wait, one short of what the queue holds: the endpoint is unreachable.
    for (let index = 0; index < 19; index++) {
      transport.send([{ sessionId: "s", segmentIndex: index, events: events(300_000) }]);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(transport.pending()).toBe(19);
    gzipped = [];

    // The user switches tabs five times.
    for (let hide = 0; hide < 5; hide++) {
      transport.send([{ sessionId: "s", segmentIndex: 100 + hide, events: events(2_000) }], { unloading: true });
      await vi.advanceTimersByTimeAsync(10);
    }

    // The small segments left with keepalive; the large ones could never fit 44 KiB.
    expect(keepalive).toHaveLength(5);
    const work = gzipped.reduce((sum, bytes) => sum + bytes, 0);
    // On origin/main: 5 hides x 19 batches x 300,000 = 28 MB through gzip in JavaScript.
    expect(work).toBeLessThan(5 * 1_100_000);
    expect(transport.pending()).toBe(19);
  });

  it("still sends a queued batch that fits, once", async () => {
    const bodies: number[] = [];
    const transport = new RecordingsTransport("u", "t", async (_url, init) => {
      bodies.push((init!.body as Uint8Array).byteLength);
      return new Response(null);
    });
    transport.send([{ sessionId: "s", segmentIndex: 0, events: events(20_000) }], { unloading: true });
    transport.send([{ sessionId: "s", segmentIndex: 1, events: events(20_000) }], { unloading: true });
    expect(bodies).toHaveLength(2);
    expect(transport.pending()).toBe(0);
  });
});
