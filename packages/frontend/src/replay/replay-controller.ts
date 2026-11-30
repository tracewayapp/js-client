import type { Mode, TracewayImagePolicy } from "@tracewayapp/core";
import { guarded } from "../guarded.js";
import { SessionRecorder } from "../session-recorder.js";
import type { SessionManager } from "../session/session-manager.js";
import type {
  RecordingSegment,
  RecordingsTransport,
} from "../transport/recordings.js";

/** `[session id, bytes]` of pictures the session's uploads have carried, so the 4 MiB last across its pages. */
const IMAGE_BYTES_KEY = "traceway:replay-image-bytes";

interface BufferedSegment {
  segment: RecordingSegment;
  endedAtMs: number;
  bytes: number;
  /** Charges the session for the segment's pictures: called when it is uploaded, never when it is let go of. */
  markExposed: () => void;
}

export interface ReplayApplyOptions {
  maskAllInputs: boolean;
  /** `replay.images`: `off` blanks pictures, `wifi` records their URLs, `always` also small copies. Default `wifi`. */
  images?: TracewayImagePolicy;
  /** Whether this session falls inside `replay.sessionSampleRate`; sessions outside it never stream. */
  sessionSampled: boolean;
  maxBytes: number;
  maxAgeMs: number;
}

/**
 * Runs rrweb according to the replay mode: `stream` uploads every completed
 * segment, `buffer` keeps recent segments on the device until a trigger or
 * capture flushes them, `off` stops recording and forgets what was kept.
 */
export class ReplayController {
  private readonly recorder: SessionRecorder;
  lastFlushSegments = 0;
  private mode: Mode = "off";
  private maskAllInputs = true;
  private images: TracewayImagePolicy = "wifi";
  private buffered: BufferedSegment[] = [];
  private bufferedBytes = 0;
  private maxBytes = 8 * 1024 * 1024;
  private maxAgeMs = 600_000;
  /** Index already given to the in-progress segment, because part of it was uploaded as a clip. */
  private currentIndex: number | null = null;

  constructor(
    private readonly session: SessionManager,
    private readonly transport: RecordingsTransport,
    segmentDuration?: number,
  ) {
    this.recorder = new SessionRecorder({
      segmentDuration,
      onSegmentReady: (segment) => this.handleSegment(segment, false),
    });
  }

  currentMode(): Mode {
    return this.mode;
  }

  apply(mode: Mode, options: ReplayApplyOptions): void {
    this.maxBytes = options.maxBytes;
    this.maxAgeMs = options.maxAgeMs;
    const effective: Mode =
      mode === "stream" && !options.sessionSampled ? "buffer" : mode;
    const images = options.images ?? "wifi";
    if (
      effective === "off" ||
      this.maskAllInputs !== options.maskAllInputs ||
      this.images !== images
    ) {
      this.transport.discard();
      this.recorder.stop();
      this.buffered = [];
      this.bufferedBytes = 0;
      this.currentIndex = null;
    }
    this.maskAllInputs = options.maskAllInputs;
    this.images = images;
    if (effective !== "off" && !this.recorder.isRecording()) {
      void this.recorder
        .start({ maskAllInputs: options.maskAllInputs, images })
        .catch(() => undefined);
    }
    if (effective === "stream" && this.mode !== "stream") {
      this.currentIndex = null;
      this.recorder.startFresh();
    }
    this.mode = effective;
    this.trim();
  }

  /**
   * Uploads the buffered segments that ended within the lookback window and
   * the in-progress segment, tagged as the clip of `exceptionId`. The server
   * stores a session's segment under its index, so no index goes up twice with
   * different events, as on the mobile SDKs: buffering, each buffered segment
   * goes up once, and the flush ends the in-progress segment, which goes up as
   * the session's next one while the next starts from a new snapshot.
   * Streaming, an exception's clip is an upload of its own: the session gets
   * the segment when it completes. A capture's flush while streaming sends the
   * in-progress segment under the index it will complete with, and the server
   * replaces that upload when it does.
   */
  flush(lookbackMs: number, exceptionId?: string, unloading = false): void {
    this.lastFlushSegments = 0;
    if (this.mode === "off") return;
    this.trim();
    const since = Date.now() - lookbackMs;
    const out: RecordingSegment[] = [];
    // For each segment of `out`: its pictures count for the session once the transport took it.
    const exposes: Array<() => void> = [];
    const onAdmitted = (segment: RecordingSegment) => exposes[out.indexOf(segment)]?.();
    const kept: BufferedSegment[] = [];
    for (const entry of this.buffered) {
      if (entry.endedAtMs >= since) {
        exposes[out.length] = entry.markExposed;
        out.push({ ...entry.segment, ...(exceptionId ? { exceptionId } : {}) });
      } else kept.push(entry);
    }
    this.buffered = kept;
    this.bufferedBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0);

    const session = this.session.current();
    if (this.mode === "buffer" && session) {
      const drained = this.recorder.drainCurrent();
      this.recorder.startFresh();
      if (drained) {
        exposes[out.length] = drained.markExposed;
        out.push({
          sessionId: session.id,
          segmentIndex: this.currentIndex ?? this.session.nextSegmentIndex(),
          events: drained.events,
          startedAt: drained.startedAt,
          endedAt: drained.endedAt,
          ...(exceptionId ? { exceptionId } : {}),
        });
        this.currentIndex = null;
      }
      if (out.length > 0) {
        this.lastFlushSegments = this.transport.send(out, { unloading, onAdmitted });
        this.persistImageBytes(session.id);
      }
      return;
    }

    const partial = this.recorder.peekCurrent();
    if (partial) {
      const segment: RecordingSegment = {
        events: partial.events,
        startedAt: partial.startedAt,
        endedAt: partial.endedAt,
      };
      if (session && !(exceptionId && this.mode === "stream")) {
        this.currentIndex ??= this.session.nextSegmentIndex();
        segment.sessionId = session.id;
        segment.segmentIndex = this.currentIndex;
      }
      if (exceptionId) segment.exceptionId = exceptionId;
      // An exception's clip is played on its own. After the segment left with the hidden tab, or the session
      // ended, what was recorded since has no full snapshot to play it on: it is not sent, and the exception's
      // replay status says that no clip could be made.
      if (segment.sessionId || (exceptionId && partial.events.some((event) => event.type === 2))) {
        exposes[out.length] = partial.markExposed;
        out.push(segment);
      }
    }
    if (out.length > 0) {
      this.lastFlushSegments = this.transport.send(out, { unloading, onAdmitted });
      if (session) this.persistImageBytes(session.id);
    }
  }

  /** The session ended: the in-progress segment is closed out under it. */
  onSessionEnd(unloading: boolean): void {
    const drained = this.recorder.drainCurrent();
    if (drained) this.handleSegment(drained, unloading);
    this.currentIndex = null;
  }

  /** Bytes of pictures this session's uploads have carried (`replay.images = "always"`). */
  imageBytes(): number {
    return this.recorder.images.bytes;
  }

  onSessionStart(): void {
    const id = this.session.current()?.id;
    this.buffered = this.buffered.filter(entry => entry.segment.sessionId === id);
    this.bufferedBytes = this.buffered.reduce((sum, entry) => sum + entry.bytes, 0);
    this.recorder.images.clearCache();
    this.recorder.images.bytes = guarded(
      "images",
      () => {
        const [session, bytes] = JSON.parse(
          sessionStorage.getItem(IMAGE_BYTES_KEY) ?? "[]",
        );
        return session === id && bytes > 0 ? +bytes : 0;
      },
      0,
    );
    this.currentIndex = null;
    this.recorder.startFresh();
  }

  /** The page was hidden and may never come back: a streaming segment leaves while it still can. */
  onHidden(): void {
    if (this.mode !== "stream") return;
    const drained = this.recorder.drainCurrent();
    if (drained) this.handleSegment(drained, true);
  }

  onVisible(): void {
    if (this.mode === "stream") this.recorder.startFresh();
  }

  stop(): void {
    this.recorder.stop();
  }

  private handleSegment(
    segment: { events: unknown[]; startedAt: string; endedAt: string; markExposed: () => void },
    unloading: boolean,
  ): void {
    const session = this.session.current();
    if (!session || segment.events.length === 0) return;
    const index = this.currentIndex ?? this.session.nextSegmentIndex();
    this.currentIndex = null;
    const payload: RecordingSegment = {
      sessionId: session.id,
      segmentIndex: index,
      events: segment.events,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
    };

    if (this.mode === "stream") {
      this.transport.send([payload], { unloading, onAdmitted: segment.markExposed });
      this.persistImageBytes(session.id);
      return;
    }
    if (this.mode === "buffer") {
      const bytes = estimateSegmentBytes(payload);
      this.buffered.push({
        segment: payload,
        endedAtMs: Date.parse(segment.endedAt) || Date.now(),
        bytes,
        markExposed: segment.markExposed,
      });
      this.bufferedBytes += bytes;
      this.trim();
    }
  }

  private persistImageBytes(sessionId: string): void {
    const imageBytes = this.recorder.images.bytes;
    if (imageBytes)
      guarded("images", () =>
        sessionStorage.setItem(
          IMAGE_BYTES_KEY,
          JSON.stringify([sessionId, imageBytes]),
        ),
      );
  }

  private trim(): void {
    const cutoff = Date.now() - this.maxAgeMs;
    while (
      this.buffered.length > 0 &&
      (this.bufferedBytes > this.maxBytes ||
        this.buffered[0]!.endedAtMs < cutoff)
    ) {
      this.bufferedBytes -= this.buffered.shift()!.bytes;
    }
  }
}

/**
 * About how many bytes the segment is as JSON, for the buffer's limit: the lengths of its strings and keys are
 * added up. Writing the JSON to measure it took the main thread ten times as long, with every completed segment.
 */
function estimateSegmentBytes(segment: RecordingSegment): number {
  try {
    let bytes = 0;
    const stack: unknown[] = [segment];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "string") bytes += value.length + 2;
      else if (typeof value !== "object" || value === null) bytes += 6;
      else if (Array.isArray(value)) {
        bytes += 2;
        for (let i = 0; i < value.length; i++) stack.push(value[i]);
      } else {
        bytes += 2;
        for (const key in value) {
          bytes += key.length + 4;
          stack.push((value as Record<string, unknown>)[key]);
        }
      }
    }
    return bytes;
  } catch {
    return 64 * 1024;
  }
}
