import type { RefusalGate } from "@tracewayapp/core";
import { gzipSync, strToU8 } from "fflate";
import { gzipStream, offThread } from "../replay/off-thread.js";
import { fetchWithin, GZIP_TIMEOUT_MS, within } from "./otlp-fetch.js";

export interface RecordingSegment {
  /** The `traceway.exception.id` of the exception this segment is a clip of. */
  exceptionId?: string;
  sessionId?: string;
  segmentIndex?: number;
  events: unknown[];
  startedAt?: string;
  endedAt?: string;
}

interface Batch {
  segments: string[];
  attempts: number;
  /** Compressed once for a closing page and found larger than the keepalive budget: not compressed again. */
  unfit?: boolean;
}

const MAX_SEGMENTS_PER_REQUEST = 100;
/** Batches kept while uploads fail (offline, an outage): the oldest go first, counted as failed. */
const MAX_QUEUED_BATCHES = 20;
/**
 * Browsers cap all in-flight keepalive bodies of a page at 64 KiB. Replay takes what is left after the room
 * kept for the session's closing event, which must not be the request that is refused.
 */
const KEEPALIVE_BUDGET_BYTES = 44 * 1024;
/**
 * Characters a hidden page compresses at most, in JavaScript and at once, to see what fits that budget. A segment
 * compresses 5 to 16 times: a batch longer than this cannot fit, and is not compressed to find out.
 */
const KEEPALIVE_MAX_INPUT_CHARS = KEEPALIVE_BUDGET_BYTES * 24;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** How long an upload may go unanswered before it counts as failed and is retried: segments are large bodies. */
const UPLOAD_TIMEOUT_MS = 30_000;
const PERMANENT_FAILURES = new Set([400, 401, 403, 404, 413, 422]);

/**
 * Sends replay segments to the dedicated, non-OpenTelemetry recordings
 * endpoint. Failed batches are retried a few times with growing delays and
 * then dropped, so a server that keeps rejecting them cannot grow memory.
 * After a 401, 403 or 404 (a wrong or revoked token, a wrong address) the
 * endpoint is paused (`gate`): the batches queued behind the refused one,
 * and those of the pause, are counted as failed without a request, a
 * closing page's included. A page with a bad token posted every segment.
 */
export class RecordingsTransport {
  private queue: Batch[] = [];
  failedSegments = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private generation = 0;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
    private readonly admit: (segment: RecordingSegment, serialized: string) => boolean = () => true,
    private readonly onFailure: () => void = () => {},
    /** Gzip off the main thread; null when this browser cannot, and then it is done here. */
    private readonly gzipOffThread: (text: string) => Promise<Uint8Array | null> = (text) => offThread.gzip(text),
    /** The pause of this endpoint. */
    private readonly gate?: RefusalGate,
  ) {}

  send(
    segments: RecordingSegment[],
    options: { unloading?: boolean; onAdmitted?: (segment: RecordingSegment) => void } = {},
  ): number {
    const accepted: string[] = [];
    for (const segment of segments) {
      // Later events can take the embedded pictures out of the live segment. Queue the exact snapshot admitted here.
      let serialized: string;
      try {
        serialized = JSON.stringify(segment);
      } catch {
        this.recordFailure(1);
        continue;
      }
      if (this.admit(segment, serialized)) {
        accepted.push(serialized);
        options.onAdmitted?.(segment);
      }
    }
    for (let i = 0; i < accepted.length; i += MAX_SEGMENTS_PER_REQUEST) {
      this.queue.push({
        segments: accepted.slice(i, i + MAX_SEGMENTS_PER_REQUEST),
        attempts: 0,
      });
    }
    while (this.queue.length > MAX_QUEUED_BATCHES)
      this.recordFailure(this.queue.shift()!.segments.length);
    // To a paused endpoint not even a closing page posts: the queue is dropped, should the page live on.
    if (options.unloading && !this.gate?.paused()) {
      this.drainKeepalive();
    } else {
      this.schedule(0);
    }
    return accepted.length;
  }

  discard(): void {
    this.generation++;
    this.queue = [];
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  pending(): number {
    return this.queue.reduce((n, b) => n + b.segments.length, 0);
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.inFlight;
    await this.drain();
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.drain();
      },
      // A longer Retry-After would run at once: browsers wrap delays over 2^31 - 1 ms.
      Math.min(delayMs, 2 ** 31 - 1),
    );
  }

  private drain(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.shift()!;
        const generation = this.generation;
        const retryAfterMs = await this.post(batch, false);
        if (generation !== this.generation) continue;
        if (retryAfterMs !== null) {
          this.queue.unshift(batch);
          this.schedule(retryAfterMs);
          return;
        }
      }
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private drainKeepalive(): void {
    let budget = KEEPALIVE_BUDGET_BYTES;
    let input = KEEPALIVE_MAX_INPUT_CHARS;
    const remaining: Batch[] = [];
    for (const batch of this.queue) {
      const chars = batch.segments.reduce((sum, segment) => sum + segment.length, 0);
      if (batch.unfit || chars > input) {
        remaining.push(batch);
        continue;
      }
      input -= chars;
      const body = this.encode(batch.segments);
      if (body.byteLength > budget) {
        batch.unfit = body.byteLength > KEEPALIVE_BUDGET_BYTES;
        remaining.push(batch);
        continue;
      }
      budget -= body.byteLength;
      void this.request(body, true)
        .then((response) => {
          this.gate?.answered(response.status);
          if (!response.ok) this.recordFailure(batch.segments.length);
        })
        .catch(() => this.recordFailure(batch.segments.length));
    }
    this.queue = remaining;
  }

  /** Returns null when the batch is done (sent or given up), else how long to wait before retrying. */
  private async post(batch: Batch, keepalive: boolean): Promise<number | null> {
    if (this.gate?.paused()) {
      this.recordFailure(batch.segments.length);
      return null;
    }
    batch.attempts++;
    let response: Response;
    try {
      response = await this.request(await this.compress(batch.segments), keepalive);
    } catch {
      return this.retryDelay(batch, null);
    }
    this.gate?.answered(response.status);
    if (response.ok) return null;
    if (PERMANENT_FAILURES.has(response.status)) {
      this.recordFailure(batch.segments.length);
      return null;
    }
    const retryAfter = Number(response.headers.get("Retry-After"));
    return this.retryDelay(
      batch,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
    );
  }

  private retryDelay(batch: Batch, requested: number | null): number | null {
    if (batch.attempts > RETRY_DELAYS_MS.length) {
      this.recordFailure(batch.segments.length);
      return null;
    }
    return requested ?? RETRY_DELAYS_MS[batch.attempts - 1]!;
  }

  private recordFailure(count: number): void {
    this.failedSegments += count;
    this.onFailure();
  }

  /** For a page that is closing: at once, in this task, since a Worker's answer may never come. */
  private encode(segments: string[]): Uint8Array {
    return gzipSync(strToU8(this.body(segments)));
  }

  /**
   * Off the main thread where the browser allows it: in the SDK's Worker, else with the browser's own
   * `CompressionStream` here, which is native and faster than gzip in JavaScript, else as `encode`.
   */
  private async compress(segments: string[]): Promise<Uint8Array> {
    const text = this.body(segments);
    try {
      const gzipped = await this.gzipOffThread(text);
      if (gzipped) return gzipped;
    } catch {
      // Done here instead.
    }
    try {
      return await within(gzipStream(text), GZIP_TIMEOUT_MS);
    } catch {
      // Then in JavaScript.
    }
    return gzipSync(strToU8(text));
  }

  private body(segments: string[]): string {
    return '{"segments":[' + segments.join(",") + "]}";
  }

  private request(body: Uint8Array, keepalive: boolean): Promise<Response> {
    const init: RequestInit = {
      method: "POST",
      keepalive,
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        Authorization: `Bearer ${this.token}`,
      },
      body: body as BodyInit,
    };
    // A closing page's request is left to the browser: nothing waits for it, and no timer may run again.
    return keepalive
      ? this.fetchImpl(this.url, init)
      : fetchWithin(this.fetchImpl, this.url, init, UPLOAD_TIMEOUT_MS);
  }
}
