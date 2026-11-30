import { afterEach, describe, expect, it, vi } from "vitest";

let emit: ((e: unknown) => void) | null = null;
/** rrweb called while the document is still loading: it starts recording at the window's `load` event. */
let waitingForLoad = false;
/** The pictures the page shows, by the id rrweb's mirror has them under: a snapshot carries a node for each. */
let page = new Map<number, HTMLImageElement>();
vi.mock("@rrweb/record", () => {
  const record = Object.assign(
    vi.fn((opts: { emit: (e: unknown) => void }) => {
      emit = opts.emit;
      return () => {
        emit = null;
      };
    }),
    {
      // As rrweb does: a Meta and a FullSnapshot, stamped when they are emitted.
      takeFullSnapshot: vi.fn(() => {
        if (waitingForLoad) throw new Error("please take full snapshot after start recording");
        emit?.({ type: 4, timestamp: Date.now(), data: {} });
        emit?.({
          type: 2,
          timestamp: Date.now(),
          data:
            page.size === 0
              ? {}
              : {
                  node: {
                    type: 0,
                    id: 1,
                    childNodes: [...page].map(([id, img]) => ({
                      type: 2,
                      id,
                      tagName: "img",
                      attributes: { src: img.getAttribute("src") },
                      childNodes: [],
                    })),
                  },
                },
        });
      }),
      mirror: { getNode: (id: number) => page.get(id) ?? null },
    },
  );
  return { record };
});

import { SessionManager } from "../session/session-manager.js";
import { RecordingsTransport, type RecordingSegment } from "../transport/recordings.js";
import { ReplaySegmentImages } from "./inline-images.js";
import { record } from "@rrweb/record";
import { ReplayController } from "./replay-controller.js";

const SEGMENT_MS = 30_000;

function setup(realTransport?: RecordingsTransport) {
  const sent: RecordingSegment[][] = [];
  const transport = {
    discard: () => {},
    send: (segments: RecordingSegment[]) => {
      sent.push(segments);
      return segments.length;
    },
  } as unknown as RecordingsTransport;
  const session = new SessionManager({
    storeKey: "test",
    onStart: () => {},
    onEnd: () => {},
    onHidden: () => {},
    onVisible: () => {},
  });
  session.start();
  const replay = new ReplayController(session, realTransport ?? transport, SEGMENT_MS);
  return { sent, session, replay };
}

const options = {
  maskAllInputs: true,
  sessionSampled: true,
  maxBytes: 1_000_000,
  maxAgeMs: 600_000,
};

async function started(replay: ReplayController, mode: "buffer" | "stream") {
  replay.apply(mode, options);
  await vi.waitFor(() => expect(emit).not.toBeNull());
}

/** The window's `load` event as rrweb handles it: a Load event, then its first snapshot, and it is recording. */
function pageLoads() {
  emit!({ type: 1, timestamp: Date.now(), data: {} });
  waitingForLoad = false;
  record.takeFullSnapshot();
}

afterEach(() => {
  sessionStorage.clear();
  emit = null;
  waitingForLoad = false;
  page = new Map();
});

describe("ReplayController", () => {
  it("charges partial images only after that segment passes admission", async () => {
    let acceptPartial = false;
    const transport = new RecordingsTransport("u", "t", async () => new Response(null), segment =>
      segment.segmentIndex === 0 || acceptPartial);
    const { replay, session } = setup(transport);
    const exposed = vi.spyOn(ReplaySegmentImages.prototype, "expose");
    try {
      // Streaming, a clip is the in-progress segment as it stands, which keeps recording.
      await started(replay, "stream");
      const now = Date.now();
      emit!({ type: 2, timestamp: now - SEGMENT_MS - 1 });
      // Fills segment 0, which streams; the in-progress one starts with the next snapshot.
      emit!({ type: 3, timestamp: now });
      // The transport took segment 0: the session is charged for its pictures.
      expect(exposed).toHaveBeenCalledOnce();
      replay.flush(60_000, "first");
      expect(replay.lastFlushSegments).toBe(0);
      expect(exposed).toHaveBeenCalledOnce();
      acceptPartial = true;
      replay.flush(60_000, "second");
      expect(replay.lastFlushSegments).toBe(1);
      expect(exposed).toHaveBeenCalledTimes(2);
    } finally {
      exposed.mockRestore();
      transport.discard();
      replay.stop();
      session.stop();
    }
  });

  it("buffering, sizes a completed segment without serializing it", async () => {
    // JSON.stringify of a segment (a full snapshot of the page) is the main thread's time, every 30 seconds.
    const { replay, session } = setup();
    await started(replay, "buffer");
    const serialized: unknown[] = [];
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value: unknown, ...rest: unknown[]) => {
      serialized.push(value);
      return (stringify as (...args: unknown[]) => string)(value, ...rest);
    });
    try {
      const t0 = Date.now();
      const page = { type: 2, timestamp: t0, data: { node: { type: 0, childNodes: Array.from({ length: 500 }, (_, id) => ({ type: 3, id, textContent: "text of node " + id })) } } };
      emit!({ type: 4, timestamp: t0, data: { href: "https://app.test/", width: 390, height: 844 } });
      emit!(page);
      emit!({ type: 3, timestamp: t0 + SEGMENT_MS + 1, data: { source: 2 } });
      const withEvents = serialized.filter((value) => JSON.stringify === spy && typeof value === "object" && value !== null && "events" in value);
      expect(withEvents).toHaveLength(0);
      expect(serialized).not.toContain(page);

      // The size it counts is close to the real one: the buffer's byte limit still holds.
      const { bytes, segment } = (replay as unknown as { buffered: Array<{ bytes: number; segment: unknown }> }).buffered[0]!;
      const real = stringify(segment).length;
      expect(bytes).toBeGreaterThan(real * 0.8);
      expect(bytes).toBeLessThan(real * 1.5);
    } finally {
      spy.mockRestore();
      replay.stop();
      session.stop();
    }
  });

  it("streams each completed segment under the session", async () => {
    const { sent, session, replay } = setup();
    await started(replay, "stream");
    const t0 = Date.now();
    emit!({ type: 2, timestamp: t0 });
    emit!({ type: 3, timestamp: t0 + SEGMENT_MS + 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({
      sessionId: session.currentId(),
      segmentIndex: 0,
    });
    replay.stop();
    session.stop();
  });

  it("streaming, uploads an exception's clip on its own: the segment it is part of never overwrites it", async () => {
    // The server stores a segment under its session and index: an upload under the index of the segment in progress
    // is replaced when that segment completes, and the exception would show the whole segment.
    const exceptionId = "0195f2a0-0000-7000-8000-00000000c11b";
    const { sent, session, replay } = setup();
    await started(replay, "stream");
    const t0 = Date.now();
    emit!({ type: 4, timestamp: t0, data: {} });
    emit!({ type: 2, timestamp: t0, data: {} });
    emit!({ type: 3, timestamp: t0 + 1_000, data: { source: 2 } });
    replay.flush(30_000, exceptionId);
    expect(sent).toHaveLength(1);
    const [clip] = sent[0]!;
    expect(clip).toEqual({
      exceptionId,
      events: [
        { type: 4, timestamp: t0, data: {} },
        { type: 2, timestamp: t0, data: {} },
        { type: 3, timestamp: t0 + 1_000, data: { source: 2 } },
      ],
      startedAt: new Date(t0).toISOString(),
      endedAt: new Date(t0 + 1_000).toISOString(),
    });

    emit!({ type: 3, timestamp: t0 + 2_000, data: { source: 2 } });
    emit!({ type: 3, timestamp: t0 + SEGMENT_MS, data: { source: 2 } });
    expect(sent).toHaveLength(2);
    const [segment] = sent[1]!;
    expect(segment).toMatchObject({ sessionId: session.currentId(), segmentIndex: 0 });
    expect(segment!.exceptionId).toBeUndefined();
    expect(segment!.events).toHaveLength(5);
    // The clip took no index: the segments' indices stay 0, 1, 2…
    emit!({ type: 3, timestamp: Date.now() + 2 * SEGMENT_MS, data: { source: 2 } });
    expect(sent[2]![0]).toMatchObject({ sessionId: session.currentId(), segmentIndex: 1 });
    replay.stop();
    session.stop();
  });

  it("buffering, a second clip within the lookback never rewrites the first exception's upload", async () => {
    // The server stores a session's segment as sessions/<session>/<index>.json: an index sent twice is rewritten.
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    const t0 = Date.now();
    emit!({ type: 3, timestamp: t0, data: { source: 2, note: "before A" } });
    replay.flush(30_000, "exception-a");
    emit!({ type: 3, timestamp: t0 + 1_000, data: { source: 2, note: "before B" } });
    replay.flush(30_000, "exception-b");
    // The segment in progress fills up and is kept, then a third clip.
    emit!({ type: 3, timestamp: t0 + SEGMENT_MS + 2_000, data: { source: 2, note: "before C" } });
    replay.flush(60_000, "exception-c");

    const key = (segment: RecordingSegment) => `${segment.sessionId}/${segment.segmentIndex}`;
    const keys = sent.flat().map(key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(sent.flat().every((segment) => segment.sessionId === session.currentId())).toBe(true);
    const first = sent[0]!.find((segment) => segment.exceptionId === "exception-a")!;
    expect(JSON.stringify(first.events)).toContain("before A");
    expect(JSON.stringify(first.events)).not.toContain("before B");
    // Each clip after the first starts from its own snapshot.
    for (const clip of sent.slice(1).flat()) expect(clip.events.slice(0, 2).map((e: any) => e.type)).toEqual([4, 2]);
    expect(JSON.stringify(sent[1])).toContain("before B");
    expect(JSON.stringify(sent[2])).toContain("before C");
    replay.stop();
    session.stop();
  });

  it("buffers segments and uploads them with the in-progress clip on flush", async () => {
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    const t0 = Date.now();
    emit!({ type: 2, timestamp: t0 - 40_000 });
    emit!({ type: 3, timestamp: t0 - 5_000 });
    emit!({ type: 3, timestamp: t0 });
    expect(sent).toHaveLength(0);

    replay.flush(60_000, "0195f2a0-0000-7000-8000-00000000abcd");
    expect(sent).toHaveLength(1);
    const [completed, clip] = sent[0]!;
    expect(completed).toMatchObject({
      sessionId: session.currentId(),
      segmentIndex: 0,
    });
    expect(completed!.exceptionId).toBe("0195f2a0-0000-7000-8000-00000000abcd");
    expect(clip).toMatchObject({
      sessionId: session.currentId(),
      segmentIndex: 1,
      exceptionId: "0195f2a0-0000-7000-8000-00000000abcd",
    });

    // The flush ended segment 1; segment 2 starts from a new snapshot, fills up and is kept. What went up before
    // does not go up again.
    emit!({ type: 3, timestamp: Date.now() + SEGMENT_MS + 1 });
    replay.flush(60_000);
    expect(sent[1]!.map((segment) => segment.segmentIndex)).toEqual([2, 3]);
    replay.stop();
    session.stop();
  });

  it("switched to stream while rrweb still waits for the page's load: streams once the page has loaded (js-r3)", async () => {
    // A script in <head>: the remote settings arrive before the window's load event.
    waitingForLoad = true;
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    expect(() => replay.apply("stream", options)).not.toThrow();
    expect(replay.currentMode()).toBe("stream");
    pageLoads();
    emit!({ type: 3, timestamp: Date.now() + SEGMENT_MS + 1, data: { source: 2 } });
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({ sessionId: session.currentId(), segmentIndex: 0 });
    expect(sent[0]![0]!.events.map((event: any) => event.type)).toEqual([1, 4, 2, 3]);
    replay.stop();
    session.stop();
  });

  it("a flush while rrweb still waits for the page's load throws nothing and uploads nothing (js-r3)", async () => {
    waitingForLoad = true;
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    expect(() => replay.flush(30_000, "exception-before-load")).not.toThrow();
    expect(replay.lastFlushSegments).toBe(0);
    expect(sent).toHaveLength(0);
    // The session starting again and the tab becoming visible take a snapshot too.
    expect(() => replay.onSessionStart()).not.toThrow();
    replay.apply("stream", options);
    expect(() => replay.onVisible()).not.toThrow();
    replay.stop();
    session.stop();
  });

  it("streaming, uploads no clip without a full snapshot after the hidden tab's segment left (js-r5)", async () => {
    const { sent, session, replay } = setup();
    await started(replay, "stream");
    const t0 = Date.now();
    emit!({ type: 4, timestamp: t0, data: {} });
    emit!({ type: 2, timestamp: t0, data: {} });
    emit!({ type: 3, timestamp: t0 + 1_000, data: { source: 2 } });
    replay.onHidden();
    expect(sent).toHaveLength(1);
    // The hidden page changes a little (a poll fails), then throws.
    emit!({ type: 3, timestamp: t0 + 2_000, data: { source: 0 } });
    replay.flush(60_000, "exception-while-hidden");
    const clips = sent.flat().filter((segment) => segment.exceptionId);
    expect(clips.map((clip) => clip.events.map((event: any) => event.type))).toEqual([]);
    expect(replay.lastFlushSegments).toBe(0);
    // The session still gets those events with its next segment.
    replay.onHidden();
    expect(sent.at(-1)![0]).toMatchObject({ sessionId: session.currentId(), segmentIndex: 1 });
    replay.stop();
    session.stop();
  });

  it.each(["buffer", "stream"] as const)("%s: uploads no clip without a full snapshot after the session ended (js-r5)", async (mode) => {
    const { sent, session, replay } = setup();
    await started(replay, mode);
    const t0 = Date.now();
    emit!({ type: 4, timestamp: t0, data: {} });
    emit!({ type: 2, timestamp: t0, data: {} });
    emit!({ type: 3, timestamp: t0 + 1_000, data: { source: 2 } });
    // 15 minutes without input: the session ends, and the page stays open.
    replay.onSessionEnd(false);
    session.close();
    const before = sent.length;
    emit!({ type: 3, timestamp: t0 + 2_000, data: { source: 0 } });
    replay.flush(60_000, "exception-after-session-end");
    // Buffering, the ended session's last segment is inside the lookback and goes up for the exception: it has
    // the snapshot. The events after it, which belong to no session, do not go up without one.
    const expected = mode === "buffer" ? [[4, 2, 3]] : [];
    expect(sent.slice(before).flat().map((clip) => clip.events.map((event: any) => event.type))).toEqual(expected);
    expect(replay.lastFlushSegments).toBe(expected.length);
    replay.stop();
    session.stop();
  });

  it("buffering, an exception's clip is one request of two session segments with the same exceptionId (js-r1)", async () => {
    // What the server has to play as one clip: the default lookback (30 s) is one segment long, so on a page open
    // longer than that the last completed segment is inside it, next to the one in progress.
    const exceptionId = "0195f2a0-0000-7000-8000-00000000r1r1";
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    const t0 = Date.now();
    emit!({ type: 4, timestamp: t0 - 40_000, data: {} });
    emit!({ type: 2, timestamp: t0 - 40_000, data: {} });
    // Fills the first segment; the mock's snapshot starts the second.
    emit!({ type: 3, timestamp: t0 - 5_000, data: { source: 2 } });
    emit!({ type: 3, timestamp: t0 + 1, data: { source: 2 } });
    replay.flush(30_000, exceptionId);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.map((segment) => ({
      sessionId: segment.sessionId,
      segmentIndex: segment.segmentIndex,
      exceptionId: segment.exceptionId,
      types: segment.events.map((event: any) => event.type),
    }))).toEqual([
      { sessionId: session.currentId(), segmentIndex: 0, exceptionId, types: [4, 2, 3] },
      { sessionId: session.currentId(), segmentIndex: 1, exceptionId, types: [4, 2, 3] },
    ]);
    // The second continues the first: neither alone is the 30 seconds before the error.
    expect(Date.parse(sent[0]![0]!.endedAt!)).toBeLessThanOrEqual(Date.parse(sent[0]![1]!.startedAt!));
    expect(replay.lastFlushSegments).toBe(2);
    replay.stop();
    session.stop();
  });

  it("forgets what it kept when switched off", async () => {
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    emit!({ type: 2, timestamp: Date.now() - 40_000 });
    emit!({ type: 3, timestamp: Date.now() });
    replay.apply("off", options);
    replay.flush(600_000, "x");
    expect(sent).toHaveLength(0);
    session.stop();
  });

  it("keeps an unsampled session's replay buffered even when streaming is asked for", async () => {
    const { sent, session, replay } = setup();
    replay.apply("stream", { ...options, sessionSampled: false });
    await vi.waitFor(() => expect(emit).not.toBeNull());
    expect(replay.currentMode()).toBe("buffer");
    emit!({ type: 2, timestamp: Date.now() - 40_000 });
    emit!({ type: 3, timestamp: Date.now() });
    expect(sent).toHaveLength(0);
    replay.stop();
    session.stop();
  });
  it("restarts rrweb and drops old data when input masking changes", async () => {
    const { sent, session, replay } = setup();
    replay.apply("buffer", { ...options, maskAllInputs: false });
    await vi.waitFor(() => expect(emit).not.toBeNull());
    emit!({ type: 2, timestamp: Date.now(), data: { secret: "private" } });
    replay.apply("buffer", { ...options, maskAllInputs: true });
    await vi.waitFor(() =>
      expect(vi.mocked(record).mock.lastCall?.[0]?.maskInputOptions).toMatchObject({ text: true, hidden: true }),
    );
    replay.flush(600_000);
    expect(sent).toHaveLength(0);
    replay.stop();
    session.stop();
  });

  it("restarts rrweb with the picture policy when replay.images changes (§14.5)", async () => {
    const { sent, session, replay } = setup();
    const blockSelector = () =>
      String(vi.mocked(record).mock.lastCall?.[0]?.blockSelector);
    replay.apply("buffer", options);
    await vi.waitFor(() => expect(emit).not.toBeNull());
    expect(blockSelector()).not.toContain("img, picture");
    emit!({ type: 2, timestamp: Date.now(), data: { photo: "url" } });
    const calls = vi.mocked(record).mock.calls.length;
    replay.apply("buffer", { ...options, images: "off" });
    await vi.waitFor(() =>
      expect(vi.mocked(record).mock.calls.length).toBe(calls + 1),
    );
    expect(blockSelector()).toContain("img, picture");
    // What was recorded under the other policy is gone.
    replay.flush(600_000);
    expect(sent).toHaveLength(0);
    replay.apply("buffer", { ...options, images: "off" });
    expect(vi.mocked(record).mock.calls.length).toBe(calls + 1);
    replay.apply("buffer", { ...options, images: "always" });
    await vi.waitFor(() =>
      expect(vi.mocked(record).mock.calls.length).toBe(calls + 2),
    );
    expect(blockSelector()).not.toContain("img, picture");
    // The recorder mock has no mirror and its events no nodes: nothing to add, and the events are still kept.
    emit!({ type: 2, timestamp: Date.now() });
    emit!({ type: 3, timestamp: Date.now(), data: { source: 0 } });
    replay.flush(600_000);
    expect(sent.flat()[0]?.events).toHaveLength(2);
    replay.onSessionStart();
    expect(replay.imageBytes()).toBe(0);
    replay.stop();
    session.stop();
  });

  it("keeps a new session's exception clip free of the previous session's buffered pictures", async () => {
    const { sent, session, replay } = setup();
    await started(replay, "buffer");
    const now = Date.now();
    emit!({ type: 2, timestamp: now - 40_000, data: { note: "prior avatar" } });
    emit!({ type: 3, timestamp: now, data: { source: 0 } });
    replay.onSessionEnd(false);
    const current = session.current()!;
    vi.spyOn(session, "current").mockReturnValue({ ...current, id: "new-session" });
    replay.onSessionStart();
    emit!({ type: 2, timestamp: now, data: { note: "current avatar" } });
    replay.flush(600_000, "new-exception");
    expect(JSON.stringify(sent)).toContain("current avatar");
    expect(JSON.stringify(sent)).not.toContain("prior avatar");
    replay.stop();
    session.stop();
  });

  it("keeps a session's picture budget across its pages, and starts a new session's at zero (§14.5)", async () => {
    const { session, replay } = setup();
    await started(replay, "stream");
    const clearCache = vi.spyOn((replay as any).recorder.images, "clearCache");
    replay.onSessionStart();
    expect(clearCache).toHaveBeenCalledTimes(1);
    (replay as any).recorder.images.bytes = 1_000;
    const t0 = Date.now();
    emit!({ type: 2, timestamp: t0 });
    emit!({ type: 3, timestamp: t0 + SEGMENT_MS + 1 });
    replay.stop();
    // The next page of the same session.
    const next = new ReplayController(session, { discard() {}, send: () => 1 } as any);
    next.onSessionStart();
    expect(next.imageBytes()).toBe(1_000);
    sessionStorage.setItem("traceway:replay-image-bytes", "{not json");
    next.onSessionStart();
    expect(next.imageBytes()).toBe(0);
    sessionStorage.setItem("traceway:replay-image-bytes", JSON.stringify(["another-session", 5]));
    next.onSessionStart();
    expect(next.imageBytes()).toBe(0);
    session.stop();
  });

  it("drains the final segment before ending the session and persists its index", async () => {
    const sent: RecordingSegment[][] = [];
    let replay: ReplayController;
    const session = new SessionManager({
      storeKey: "closing",
      onStart: () => {},
      onHidden: () => {},
      onVisible: () => {},
      onEnd: (_session, _at, unloading) => replay.onSessionEnd(unloading),
    });
    session.start();
    const id = session.currentId();
    replay = new ReplayController(session, {
      send: (segments: RecordingSegment[]) => {
        sent.push(segments);
        return segments.length;
      },
    } as unknown as RecordingsTransport);
    await started(replay, "stream");
    emit!({ type: 2, timestamp: Date.now() });
    window.dispatchEvent(new Event("pagehide"));
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({ sessionId: id, segmentIndex: 0 });
    expect(session.currentId()).toBeNull();
    replay.stop();
    session.stop();
    const next = new SessionManager({
      storeKey: "closing",
      onStart: () => {},
      onEnd: () => {},
      onHidden: () => {},
      onVisible: () => {},
    });
    next.start();
    expect(next.currentId()).toBe(id);
    expect(next.nextSegmentIndex()).toBe(1);
    next.stop();
  });
});

describe("the session's 4 MiB of pictures count what is uploaded (js-f4)", () => {
  /** The characters of one picture's copy: two of them fit a segment's 128 KiB. */
  const COPY = 50 * 1024;
  let nextId = 100;

  /** The page now shows these new pictures, loaded, and no others. */
  function show(count: number) {
    page = new Map();
    for (let i = 0; i < count; i++) {
      const id = nextId++;
      const img = document.createElement("img");
      img.setAttribute("src", `https://app.test/photo-${id}.jpg`);
      for (const [key, value] of Object.entries({ complete: true, naturalWidth: 300, naturalHeight: 200, width: 300, height: 200 }))
        Object.defineProperty(img, key, { configurable: true, value });
      page.set(id, img);
    }
  }

  /** The copies in what the transport took, in upload order: their count and their characters. */
  function pictures(segments: RecordingSegment[]) {
    let copies = 0;
    let bytes = 0;
    for (const segment of segments)
      for (const event of segment.events as Array<{ type: number; data?: { node?: { childNodes?: Array<{ attributes: Record<string, unknown> }> } } }>)
        for (const node of (event.type === 2 && event.data?.node?.childNodes) || [])
          if (typeof node.attributes.rr_dataURL === "string") {
            copies++;
            bytes += node.attributes.rr_dataURL.length;
          }
    return { copies, bytes };
  }

  /** A controller on a transport that takes every segment, with the uploads it took and a clock the test moves. */
  async function recording(mode: "buffer" | "stream", onTestFinished: (fn: () => void) => void) {
    vi.spyOn(performance, "now").mockReturnValue(0);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }),
    } as any);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,".padEnd(COPY, "A"));
    const uploads: RecordingSegment[][] = [];
    const taken: RecordingSegment[] = [];
    const transport = new RecordingsTransport("u", "t", async () => new Response(null), (_segment, serialized) => {
      taken.push(JSON.parse(serialized));
      return true;
    });
    const send = transport.send.bind(transport);
    transport.send = (segments, options) => {
      const from = taken.length;
      const count = send(segments, options);
      uploads.push(taken.slice(from));
      return count;
    };
    const { replay, session } = setup(transport);
    replay.apply(mode, { ...options, images: "always" });
    await vi.waitFor(() => expect(emit).not.toBeNull());
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      transport.discard();
      replay.stop();
      session.stop();
    });
    let now = Date.now();
    return {
      replay,
      session,
      uploads,
      taken,
      /** Moves the clock. */
      wait: (ms: number) => vi.setSystemTime((now += ms)),
      /** The event that fills the segment: it is completed, and the next starts with a snapshot of the page. */
      fill: () => {
        vi.setSystemTime((now += SEGMENT_MS));
        emit!({ type: 3, timestamp: now, data: { source: 2 } });
      },
    };
  }

  it("buffering, pictures that never leave the device spend nothing: a later exception's clip has its pictures", async ({ onTestFinished }) => {
    const { replay, session, uploads, taken, wait, fill } = await recording("buffer", onTestFinished);
    // Forty minutes of browsing with nothing uploaded: 81 segments, each showing two new pictures, 8 MiB in all.
    show(2);
    record.takeFullSnapshot();
    for (let i = 0; i < 80; i++) {
      show(2);
      fill();
    }
    expect(uploads).toEqual([]);
    const beforeAnyUpload = replay.imageBytes();

    // An exception ten seconds later: the segment that ended within the lookback and the one in progress.
    wait(10_000);
    replay.flush(30_000, "first");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.map((segment) => segment.exceptionId)).toEqual(["first", "first"]);
    expect({ beforeAnyUpload, ...pictures(uploads[0]!), imageBytes: replay.imageBytes() }).toEqual({
      beforeAnyUpload: 0,
      copies: 4,
      bytes: 4 * COPY,
      imageBytes: 4 * COPY,
    });
    expect(JSON.parse(sessionStorage.getItem("traceway:replay-image-bytes")!)).toEqual([session.currentId(), 4 * COPY]);

    // A second exception five seconds later. The buffered segment the first clip took is still inside this lookback:
    // it went up once and is not sent or counted again. The new segment shows the same two pictures, sent again.
    wait(5_000);
    replay.flush(30_000, "second");
    expect(uploads).toHaveLength(2);
    expect(uploads[1]!.map((segment) => segment.exceptionId)).toEqual(["second"]);
    expect(new Set(taken.map((segment) => segment.segmentIndex)).size).toBe(3);
    expect({ ...pictures(uploads[1]!), imageBytes: replay.imageBytes() }).toEqual({
      copies: 2,
      bytes: 2 * COPY,
      imageBytes: 6 * COPY,
    });
    expect(replay.imageBytes()).toBe(pictures(taken).bytes);
  });

  it("buffering, a segment the buffer let go of unsent is never counted", async ({ onTestFinished }) => {
    const { replay, uploads, taken, wait, fill } = await recording("buffer", onTestFinished);
    show(2);
    record.takeFullSnapshot();
    for (let i = 0; i < 12; i++) fill();
    // The buffer keeps ten minutes and a megabyte. An hour later nothing in it is recent enough for a clip.
    wait(3_600_000);
    replay.flush(30_000, "late");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toHaveLength(1);
    expect(replay.imageBytes()).toBe(pictures(taken).bytes);
    expect(replay.imageBytes()).toBe(2 * COPY);
  });

  it("streaming, pictures an exception's clip and then their segment both carry are counted once", async ({ onTestFinished }) => {
    const { replay, uploads, fill } = await recording("stream", onTestFinished);
    show(2);
    record.takeFullSnapshot();
    // The clip is the segment as it stands, and an upload of its own; a second exception sends the same again.
    replay.flush(30_000, "first");
    replay.flush(30_000, "second");
    expect(uploads.map((segments) => pictures(segments).copies)).toEqual([2, 2]);
    expect(replay.imageBytes()).toBe(2 * COPY);
    // The segment completes and goes up under the session with the same two pictures.
    show(0);
    fill();
    expect(uploads.map((segments) => pictures(segments).copies)).toEqual([2, 2, 2]);
    expect(uploads[2]![0]!.exceptionId).toBeUndefined();
    expect(replay.imageBytes()).toBe(2 * COPY);
  });

  it("streaming, pictures are counted as their segments go up, and stop within a segment of 4 MiB", async ({ onTestFinished }) => {
    const { replay, uploads, taken, fill } = await recording("stream", onTestFinished);
    show(2);
    record.takeFullSnapshot();
    for (let i = 0; i < 60; i++) {
      show(2);
      fill();
    }
    // The session ends: its last segment goes up as well.
    replay.onSessionEnd(false);
    expect(uploads).toHaveLength(61);
    const perSegment = uploads.map((segments) => pictures(segments).copies);
    // Both pictures in each of the first 40 segments (4,096,000 characters), none from the 44th on.
    expect(perSegment.slice(0, 40)).toEqual(Array(40).fill(2));
    expect(perSegment.slice(43)).toEqual(Array(18).fill(0));
    expect(replay.imageBytes()).toBe(pictures(taken).bytes);
    expect(Math.abs(replay.imageBytes() - 4 * 1024 * 1024)).toBeLessThanOrEqual(128 * 1024);
  });
});

