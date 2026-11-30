import type { eventWithTime } from "@rrweb/types";
import type { TracewayImagePolicy } from "@tracewayapp/core";
import { guarded } from "./guarded.js";
import { ImageInliner, ReplaySegmentImages } from "./replay/inline-images.js";
import { maskEvent } from "./replay/mask.js";

type RecordFn = typeof import("@rrweb/record").record;

/**
 * Text inside an element with class `traceway-mask` is recorded with every character but whitespace replaced by
 * `*`, the same as rrweb's own `rr-mask` class.
 */
export const MASK_TEXT_SELECTOR = ".traceway-mask";

/**
 * Elements rrweb records as an empty box of their size, without attributes or children: anything with class
 * `traceway-blank` (like rrweb's own `rr-block`), and the media inside or carrying `traceway-mask`, which hides
 * pictures the way it hides text. rrweb's `rr-block` class is still honoured through its default `blockClass`.
 */
export const BLOCK_SELECTOR = [
  ".traceway-blank",
  ...["img", "picture", "video", "canvas", "svg"].flatMap((tag) => [
    `.traceway-mask ${tag}`,
    `${tag}.traceway-mask`,
  ]),
].join(", ");

/**
 * `maskAllInputs`: the fields whose value is recorded as `*`. rrweb's own switch of that name covers the first
 * sixteen and leaves out hidden fields (tokens, state the page posts back) and the name of a chosen file.
 */
export const MASKED_INPUTS: Record<string, true> = Object.fromEntries(
  "color date datetime-local email month number range search tel text time url week textarea select password hidden file"
    .split(" ")
    .map((type) => [type, true]),
);

/** rrweb's event types that make up a full snapshot (`EventType` of `@rrweb/types`, kept out of the bundle). */
const FULL_SNAPSHOT = 2;
const META = 4;

/** With `replay.images = "off"`: every picture is recorded as an empty box of its size. */
export const IMAGE_SELECTOR = "img, picture, image, input[type=image]";

export interface SessionRecorderOptions {
  segmentDuration?: number;
  /**
   * Fires when a segment fills up and rotates out (i.e., when `current`
   * becomes `previous`). The handed-off segment is not yet uploaded — the
   * caller decides whether to flush it. Used by the always-on path to drop
   * each completed segment onto the upload queue immediately. Segment length
   * is set by `segmentDuration` (default 30 s).
   */
  onSegmentReady?: (segment: {
    events: eventWithTime[];
    startedAt: string;
    endedAt: string;
    /** To call once the segment was taken for upload: its pictures count for the session from then on. */
    markExposed: () => void;
  }) => void;
  /**
   * Fires once per rrweb event. Used by the lifecycle layer as the activity
   * heartbeat — every DOM mutation/input rrweb sees becomes an activity tick,
   * so we don't need to re-listen for mouse/keyboard/scroll on `window`.
   */
  onActivity?: () => void;
}

interface Segment {
  images: ReplaySegmentImages;
  events: eventWithTime[];
  startedAt: string;
  startedAtMs: number;
}

export class SessionRecorder {
  private segmentDuration: number;
  private current: Segment;
  private previous: Segment | null = null;
  private stopFn: (() => void) | null = null;
  private recordFn: RecordFn | null = null;
  private starting: Promise<void> | null = null;
  private wanted = false;
  private maskAllInputs = true;
  /** The page's node rrweb recorded under `id`. */
  private readonly node = (id: number): Node | null =>
    this.recordFn?.mirror?.getNode(id) ?? null;
  /** `replay.images = "always"`: small copies of the page's images go into the recording. */
  readonly images = new ImageInliner(this.node);
  private inlineImages = false;
  /** `replay.images = "off"`; read when rrweb starts, so a change while it loads is not lost. */
  private blockImages = false;
  private onSegmentReady: SessionRecorderOptions["onSegmentReady"];
  private onActivity: SessionRecorderOptions["onActivity"];

  constructor(options: SessionRecorderOptions = {}) {
    this.segmentDuration = options.segmentDuration ?? 30_000;
    this.current = this.newSegment();
    this.onSegmentReady = options.onSegmentReady;
    this.onActivity = options.onActivity;
  }

  /**
   * Starts recording. rrweb is loaded on first use, so a page whose replay
   * is switched off never downloads or runs it.
   */
  start(
    options: { maskAllInputs?: boolean; images?: TracewayImagePolicy } = {},
  ): Promise<void> {
    this.wanted = true;
    this.maskAllInputs = options.maskAllInputs ?? true;
    const images = options.images ?? "wifi";
    this.inlineImages = images === "always";
    this.blockImages = images === "off";
    if (this.stopFn) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = import("@rrweb/record")
      .then(({ record }) => {
        this.recordFn = record;
        if (!this.wanted || this.stopFn) return;
        this.replaceCurrent();
        this.previous = null;
        this.stopFn =
          record({
            // rrweb calls it inside the page's own calls too (insertRule, setProperty, attachShadow), before the
            // native method runs: a failure here would make the page's call throw.
            // No rrweb `errorHandler`: its proxies run the page's own insertRule/setProperty inside the same try,
            // so swallowing would also swallow the page's own errors (an invalid rule, a feature test).
            emit: (event) => guarded("replay", () => this.onEvent(event)),
            // Unset, rrweb masks passwords only.
            maskInputOptions: this.maskAllInputs ? MASKED_INPUTS : undefined,
            maskTextSelector: MASK_TEXT_SELECTOR,
            blockSelector: this.blockImages
              ? `${BLOCK_SELECTOR}, ${IMAGE_SELECTOR}`
              : BLOCK_SELECTOR,
          }) ?? null;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  stop(): void {
    this.images.clearCache();
    this.wanted = false;
    this.replaceCurrent();
    this.previous = null;
    if (this.stopFn) {
      this.stopFn();
      this.stopFn = null;
    }
  }

  isRecording(): boolean {
    return this.stopFn !== null;
  }

  /** The in-progress segment as it stands, without rotating it; null when empty. */
  peekCurrent(): {
    events: eventWithTime[];
    startedAt: string;
    endedAt: string;
    markExposed: () => void;
  } | null {
    if (this.current.events.length === 0) return null;
    this.current.images.completeLayout();
    const lastTs =
      this.current.events[this.current.events.length - 1]!.timestamp;
    return {
      events: this.current.events.slice(),
      startedAt: this.current.startedAt,
      endedAt: new Date(lastTs).toISOString(),
      markExposed: this.exposes(this.current),
    };
  }

  /** The session is charged for the pictures of `segment` that no upload carried before. */
  private exposes(segment: Segment): () => void {
    return () => {
      this.images.bytes += segment.images.expose();
    };
  }

  // Rotation is driven off rrweb event timestamps rather than wall-clock
  // setInterval — when a tab is backgrounded the timer can be throttled or
  // suspended for arbitrarily long, which used to leave page-load events
  // sitting in `current` for tens of minutes and inflate the reported
  // recording duration.
  private onEvent(event: eventWithTime): void {
    // Subscriber errors must not break recording.
    if (this.onActivity) guarded("replay", this.onActivity);
    // The event that fills the segment ends it. It happened before the snapshot that starts the next segment, which
    // rrweb stamps once it has serialized the page and which already shows the event: stored after that snapshot,
    // its timestamp would go back. A snapshot's own Meta and FullSnapshot never rotate, so a snapshot slower than
    // the segment does not start another one.
    const full =
      this.current.events.length > 0 &&
      event.type !== META &&
      event.type !== FULL_SNAPSHOT &&
      event.timestamp - this.current.startedAtMs >= this.segmentDuration;
    this.store(event);
    if (full) this.rotate(event.timestamp);
  }

  private rotate(now: number): void {
    const completed = this.current;
    completed.images.completeLayout();
    const tooStale = now - completed.startedAtMs >= 2 * this.segmentDuration;
    this.previous = tooStale ? null : completed;
    this.replaceCurrent();
    this.snapshot();
    // Notify subscribers about the completed segment after we've rotated so
    // they observe a stable recorder state. `endedAt` is the timestamp of
    // the last event included in the segment.
    if (this.onSegmentReady && completed.events.length > 0) {
      const lastTs = completed.events[completed.events.length - 1]!.timestamp;
      // Subscriber errors must not break recording — rrweb keeps emitting.
      guarded("replay", () =>
        this.onSegmentReady!({
          events: completed.events,
          startedAt: completed.startedAt,
          endedAt: new Date(lastTs).toISOString(),
          markExposed: this.exposes(completed),
        }),
      );
    }
  }

  private store(event: eventWithTime): void {
    // An event that could not be masked is not kept: losing it costs part of the replay, keeping it could show
    // what the page masks.
    if (!guarded("mask", () => (maskEvent(event, this.node, this.maskAllInputs), true), false))
      return;
    // Every policy passes the segment: an image whose inline source is removed keeps its box.
    const segment = this.current.images;
    const encoded = this.inlineImages && !segment.overflowed &&
      guarded("images", () => (this.images.inline(event, true, segment), true), false);
    // An encoding failure can leave an event only partially processed. Scrub it in full before retention.
    if (!encoded && !guarded("images", () => (this.images.sanitize(event, undefined, segment), true), false)) return;
    if (this.current.events.length === 0) {
      this.current.startedAtMs = event.timestamp;
      this.current.startedAt = new Date(event.timestamp).toISOString();
    }
    this.current.events.push(event);
  }

  /**
   * Forcibly rotates the current segment and returns it. Used on session-end
   * triggers (pagehide / inactivity) to drain the in-flight segment before
   * upload. Returns `null` when there are no events to drain.
   */
  drainCurrent(): {
    events: eventWithTime[];
    startedAt: string;
    endedAt: string;
    markExposed: () => void;
  } | null {
    if (this.current.events.length === 0) return null;
    this.current.images.completeLayout();
    const completed = this.replaceCurrent();
    const lastTs = completed.events[completed.events.length - 1]!.timestamp;
    return {
      events: completed.events,
      startedAt: completed.startedAt,
      endedAt: new Date(lastTs).toISOString(),
      markExposed: this.exposes(completed),
    };
  }

  /**
   * Starts the current segment with a full snapshot. Called while the document is still loading, rrweb starts
   * recording at the window's `load` event and refuses a snapshot until then, by throwing: its own first snapshot
   * starts the segment then. It refuses the same way once another `record()` of the page was stopped.
   */
  private snapshot(): void {
    guarded("replay", () => this.recordFn?.takeFullSnapshot());
  }

  /** A segment that leaves `current` takes no more pictures: what it holds may already be uploaded. */
  private replaceCurrent(): Segment {
    const old = this.current;
    old.images.close();
    this.current = this.newSegment();
    return old;
  }

  private newSegment(): Segment {
    const now = Date.now();
    return {
      images: new ReplaySegmentImages(this.node),
      events: [],
      startedAt: new Date(now).toISOString(),
      startedAtMs: now,
    };
  }

  getSegments(): { events: eventWithTime[]; timestamp: string }[] {
    this.current.images.completeLayout();
    const segments: { events: eventWithTime[]; timestamp: string }[] = [];
    if (this.previous && this.previous.events.length > 0) {
      segments.push({
        events: this.previous.events,
        timestamp: this.previous.startedAt,
      });
    }
    if (this.current.events.length > 0) {
      segments.push({
        events: this.current.events,
        timestamp: this.current.startedAt,
      });
    }
    return segments;
  }

  /**
   * Events for the per-exception clip. Returns a single segment so the clip is
   * bounded to `segmentDuration` (default 30 s) no matter how long the session
   * has been running: shipping `previous` + `current` would span up to two
   * segments (~60 s). We prefer `current` because it is closest to the error;
   * each segment is self-contained (it begins with the meta + full snapshot
   * rrweb emits at record start and on every rotation), so it replays
   * standalone without `previous`.
   */
  getClipEvents(): eventWithTime[] {
    this.current.images.completeLayout();
    if (this.current.events.length > 0) return this.current.events;
    if (this.previous && this.previous.events.length > 0) {
      return this.previous.events;
    }
    return [];
  }

  hasSegments(): boolean {
    return (
      this.current.events.length > 0 ||
      (this.previous !== null && this.previous.events.length > 0)
    );
  }

  /**
   * Discards the in-flight segment and starts a new one from a full
   * snapshot, so it replays on its own: used when a session opens again and
   * when a hidden page becomes visible after its segment was flushed.
   */
  startFresh(): void {
    this.previous = null;
    this.replaceCurrent();
    if (this.stopFn) this.snapshot();
  }

  flush(): void {
    this.previous = null;
    this.replaceCurrent();
    if (this.stopFn) this.snapshot();
  }
}
