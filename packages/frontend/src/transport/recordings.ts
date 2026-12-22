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
  body: string;
  count: number;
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
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** How long an upload may go unanswered before it counts as failed and is retried: segments are large bodies. */
const UPLOAD_TIMEOUT_MS = 30_000;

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
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private generation = 0;

  // Retry-After belongs to the endpoint even when a policy change discards the batch.
  private retryAt = 0;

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
      const parts = accepted.slice(i, i + MAX_SEGMENTS_PER_REQUEST);
      this.queue.push({
        body: '{"segments":[' + parts.join(",") + "]}",
        count: parts.length,
        attempts: 0,
      });
    }
    this.trimQueue();
    // To a paused endpoint not even a closing page posts: the queue is dropped, should the page live on.
    if (options.unloading && !this.gate?.paused() && !this.serverDelay()) {
      const closing = segments.length === 1 && accepted.length && !segments[0]!.exceptionId;
      this.drainKeepalive(closing ? this.queue[this.queue.length - 1] : undefined);
    } else {
      this.schedule(0);
    }
    return accepted.length;
  }

  discard(): void {
    this.generation++;
    this.queue = [];
    this.cancelTimer();
  }

  pending(): number {
    return this.queue.reduce((n, b) => n + b.count, 0);
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  // Remaining server delay in milliseconds. Explicit flushes also respect it.
  private serverDelay(): number {
    return Math.max(0, this.retryAt - Date.now());
  }

  async flush(): Promise<void> {
    this.cancelTimer();
    await this.inFlight;
    await this.drain();
  }

  private schedule(delayMs: number): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.drain();
      },
      // A longer Retry-After would run at once: browsers wrap delays over 2^31 - 1 ms.
      Math.min(delayMs, 2 ** 31 - 1),
    );
  }

  // The queue may have filled during compression or upload. A retry is the oldest batch.
  private trimQueue(retry?: Batch): void {
    if (retry) this.queue.unshift(retry);
    while (this.queue.length > MAX_QUEUED_BATCHES)
      this.recordFailure(this.queue.shift()!.count);
  }

  private drain(): Promise<void> {
    return this.inFlight ??= (async () => {
      while (this.queue.length) {
        const wait = this.serverDelay();
        if (wait) return this.schedule(wait);
        const batch = this.queue.shift()!;
        const generation = this.generation;
        if (!this.gate?.paused()) {
          let outcome: "sent" | "drop" | "retry" = "retry";
          try {
            const body = await this.compress(batch.body);
            // The policy can change while the Worker is compressing a recording.
            if (generation !== this.generation) continue;
            if (this.serverDelay()) {
              // A keepalive response arrived while compression ran.
              this.trimQueue(batch);
              continue;
            }
            outcome = this.gate?.paused() ? "drop" : await this.request(body, false);
          } catch {
            // Retry network errors.
          }
          if (generation !== this.generation || outcome === "sent") continue;
          const delay = RETRY_DELAYS_MS[batch.attempts++];
          if (outcome === "retry" && delay) {
            this.trimQueue(batch);
            return this.schedule(this.serverDelay() || delay);
          }
        }
        this.recordFailure(batch.count);
      }
    })().finally(() => {
      this.inFlight = undefined;
    });
  }

  // A hidden page may resume. Leave batches that cannot fit for a normal upload.
  private drainKeepalive(closing?: Batch): void {
    let budget = KEEPALIVE_BUDGET_BYTES;
    // Bound the synchronous work on a page closing. A segment usually compresses
    // 5 to 16 times. Beyond this limit even a 24:1 ratio would not fit.
    let input = KEEPALIVE_BUDGET_BYTES * 24;
    this.queue = this.queue.filter((batch) => {
      if (batch.unfit || batch.body.length > input) return true;
      input -= batch.body.length;
      let body = gzipSync(strToU8(batch.body));
      // If the last session segment cannot leave with its picture copies, try
      // its layout under the same work and wire limits. Start from the exact
      // admitted snapshot. Keep URL references, dimensions and null resets.
      // Should that still not fit, a resumed tab can send the original batch.
      if (body.byteLength > budget && batch === closing && batch.body.includes("rr_dataURL")) {
        try {
          const layout = JSON.stringify(JSON.parse(batch.body), (key, value) =>
            key === "rr_dataURL" && typeof value === "string" && value.startsWith("data:image/") ? undefined : value,
          );
          if (layout.length <= input) {
            input -= layout.length;
            body = gzipSync(strToU8(layout));
          }
        } catch {
          // A deeply nested snapshot may exceed the replacer's stack.
        }
      }
      if (body.byteLength > budget) {
        batch.unfit = body.byteLength > KEEPALIVE_BUDGET_BYTES;
        return true;
      }
      budget -= body.byteLength;
      void this.request(body, true)
        .catch(() => "drop")
        .then((result) => {
          if (result !== "sent") this.recordFailure(batch.count);
        });
      return false;
    });
  }

  private recordFailure(count: number): void {
    this.failedSegments += count;
    this.onFailure();
  }

  /**
   * Off the main thread where the browser allows it: in the SDK's Worker, else with the browser's own
   * `CompressionStream` here, which is native and faster than gzip in JavaScript, else synchronously.
   */
  private async compress(text: string): Promise<Uint8Array> {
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

  private async request(body: Uint8Array, keepalive: boolean): Promise<"sent" | "drop" | "retry"> {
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
    const response = await (keepalive
      ? this.fetchImpl(this.url, init)
      : fetchWithin(this.fetchImpl, this.url, init, UPLOAD_TIMEOUT_MS));
    this.gate?.answered(response.status);
    if (response.ok) return "sent";
    if ([400, 401, 403, 404, 413, 422].includes(response.status)) return "drop";
    const delay = Number(response.headers.get("Retry-After")) * 1000;
    if (Number.isFinite(delay) && delay > 0)
      this.retryAt = Math.max(this.retryAt, Date.now() + Math.min(delay, 86_400_000));
    return "retry";
  }
}
