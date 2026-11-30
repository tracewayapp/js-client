import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { debugLog, guarded } from "@tracewayapp/core";
import { gzipSync, strToU8 } from "fflate";
import { logsToJson, spansToJson } from "../pipeline.js";

/** The waits before a request the server answered with 429 or 5xx is sent again; after the last it is dropped. */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** The wait after an attempt that got no answer: it doubles with each one in a row, up to five minutes. */
const UNANSWERED_DELAY_MS = 5_000;
const UNANSWERED_DELAY_MAX_MS = 300_000;
/** The server refuses this one request for good: it is dropped, and the next is sent. */
const PERMANENT_FAILURES = new Set([400, 413, 422]);
/** The server refuses the token or the address, and with it every request: the sender pauses. */
const REFUSALS = new Set([401, 403, 404]);
/** The pause after a refusal: it doubles with each one in a row, up to half an hour. */
const REFUSED_PAUSE_MS = 60_000;
const REFUSED_PAUSE_MAX_MS = 30 * 60_000;
/** Requests kept while the server cannot be reached: the oldest go first. */
const MAX_QUEUED_REQUESTS = 50;
const MAX_QUEUED_CHARS = 4 * 1024 * 1024;
/** Below this a gzip header costs more than it saves. */
const GZIP_MIN_CHARS = 1024;
/** How long one upload may take. Without a limit, an upload that is never answered would be the last one tried. */
const UPLOAD_TIMEOUT_MS = 30_000;

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

interface Pending {
  body: string;
  /** How many of `RETRY_DELAYS_MS` the server's 429 and 5xx answers have used up. */
  attempts: number;
  /** The body of an attempt after the first, for a payload that states when it is sent. */
  again?: () => string;
  tried?: boolean;
}

/**
 * Posts OTLP/HTTP JSON to one endpoint, one request at a time, gzipped: by fflate here, or by React Native where
 * it compresses a body itself (`nativeGzip`, Android). A request that got no answer (no connection, or none
 * within 30 seconds) is kept and tried again after 5 seconds, then 10, 20 and so on up to every 5 minutes, until
 * the server answers: a phone is offline for longer than any fixed number of retries. A request the server
 * answered with 429 or 5xx is sent again after 5, 30 and 120 seconds, then dropped, so that one request the server
 * keeps failing on does not hold the others back for good; a request it refused for good (400, 413, 422) is
 * dropped at once. After a 401, 403 or 404 (a wrong or revoked token, a wrong address) the sender pauses: what is
 * queued is dropped, and so is everything handed to it for a minute, without a request. The request after the
 * pause shows whether the server takes them again; each further refusal doubles the pause, up to 30 minutes, and
 * a 2xx ends it. An app with a bad token asked the server again with every batch, for as long as it ran. The
 * queue is in memory and bounded (50 requests, 4 MiB, the oldest go first): what is in it when the app is killed
 * is lost.
 */
export class OtlpHttpSender {
  private queue: Pending[] = [];
  private queuedChars = 0;
  private sending: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the retry that `timer` waits for is due. */
  private retryAt = 0;
  /** A flush cut the wait for a retry short: the attempt it makes is not counted, whatever comes of it. */
  private early = false;
  /** Attempts in a row that got no answer; any answer of the server sets it back to none. */
  private unanswered = 0;
  /** Refusals (401, 403, 404) in a row; a 2xx sets it back to none. */
  private refusals = 0;
  /** Until when nothing is sent after a refusal. */
  private pausedUntil = 0;
  private stopped = false;
  /** Requests given up on, for `traceway.collection.health`. */
  dropped = 0;

  constructor(
    private readonly url: string,
    private readonly headers: () => Record<string, string>,
    private readonly fetchImpl: FetchLike = (url, init) =>
      fetch(url, init as RequestInit),
    /** The platform gzips a string body that says `Content-Encoding: gzip`; it is handed the text. */
    private readonly nativeGzip = false,
  ) {}

  /**
   * Queues `body`; the promise settles when it was sent or handed to the retry queue. With `again`, an attempt
   * after the first posts what it returns instead. `false`: the body was not taken (the sender is stopped, or
   * paused after a refusal).
   */
  send(body: string, again?: () => string): Promise<boolean> {
    if (this.stopped || !body) return Promise.resolve(false);
    const pause = this.pausedUntil - Date.now();
    // A pause longer than the longest there is means the device's clock was set back: it is over.
    if (pause > 0 && pause <= REFUSED_PAUSE_MAX_MS) {
      this.dropped++;
      return Promise.resolve(false);
    }
    this.queue.push({ body, attempts: 0, again });
    this.queuedChars += body.length;
    while (
      this.queue.length > MAX_QUEUED_REQUESTS ||
      (this.queuedChars > MAX_QUEUED_CHARS && this.queue.length > 1)
    ) {
      this.queuedChars -= this.queue.shift()!.body.length;
      this.dropped++;
    }
    return this.drain().then(() => true);
  }

  /**
   * Sends what is queued now, without waiting for a retry delay. Tried before its retry was due, a batch that
   * fails again keeps its retries and their times: the app going to the background and coming back a few times
   * without a connection must not use them up in seconds.
   */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.early = true;
    }
    this.timer = null;
    return this.drain();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.queuedChars = 0;
  }

  pending(): number {
    return this.queue.length;
  }

  private drain(): Promise<void> {
    if (this.sending) return this.sending;
    if (this.timer !== null || this.queue.length === 0)
      return Promise.resolve();
    this.sending = this.run().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async run(): Promise<void> {
    while (this.queue.length > 0 && !this.stopped) {
      const next = this.queue[0]!;
      const early = this.early;
      this.early = false;
      const outcome = await this.post(
        (next.tried && next.again && guarded("transport", next.again)) || next.body,
      );
      next.tried = true;
      if (this.stopped) return;
      if (outcome !== "unanswered") this.unanswered = 0;
      if (outcome === "refused") {
        // Whatever is queued would be refused as well: it goes with this one, and nothing is sent for the pause.
        this.dropped += this.queue.length;
        this.queue = [];
        this.queuedChars = 0;
        this.pausedUntil =
          Date.now() + Math.min(REFUSED_PAUSE_MS * 2 ** this.refusals++, REFUSED_PAUSE_MAX_MS);
        return;
      }
      if (outcome === "sent") this.refusals = 0;
      if (outcome === "retry" || outcome === "unanswered") {
        const delay = early
          ? Math.max(0, this.retryAt - Date.now())
          : outcome === "unanswered"
            ? Math.min(UNANSWERED_DELAY_MS * 2 ** this.unanswered++, UNANSWERED_DELAY_MAX_MS)
            : RETRY_DELAYS_MS[next.attempts++];
        if (delay === undefined) {
          this.remove(next);
          this.dropped++;
          continue;
        }
        this.retryAt = Date.now() + delay;
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.drain();
        }, delay);
        return;
      }
      this.remove(next);
      if (outcome === "drop") this.dropped++;
    }
  }

  private remove(entry: Pending): void {
    const index = this.queue.indexOf(entry);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.queuedChars -= entry.body.length;
  }

  private async post(
    body: string,
  ): Promise<"sent" | "retry" | "unanswered" | "drop" | "refused"> {
    try {
      const headers: Record<string, string> = {
        ...this.headers(),
        "Content-Type": "application/json",
      };
      let payload: string | Uint8Array = body;
      if (body.length >= GZIP_MIN_CHARS) {
        if (this.nativeGzip) headers["Content-Encoding"] = "gzip";
        else
          try {
            payload = gzipSync(strToU8(body));
            headers["Content-Encoding"] = "gzip";
          } catch {
            payload = body;
          }
      }
      const response = await this.answered(headers, payload);
      if (response.ok) return "sent";
      if (REFUSALS.has(response.status)) {
        debugLog(
          `${this.url} answered ${response.status}: the token or the address is refused. Uploads to it pause, for a minute at first and up to 30 minutes while it keeps refusing`,
          undefined,
          true,
        );
        return "refused";
      }
      if (PERMANENT_FAILURES.has(response.status)) {
        debugLog(`${this.url} answered ${response.status}; the batch is dropped`, undefined, true);
        return "drop";
      }
      return "retry";
    } catch {
      return "unanswered";
    }
  }

  /**
   * The answer to one request, or a rejection after 30 seconds without one: a connection that died without a reset
   * (Wi-Fi to cellular, a captive portal) leaves the promise of React Native's `fetch` pending for good.
   */
  private async answered(
    headers: Record<string, string>,
    body: string | Uint8Array,
  ): Promise<{ ok: boolean; status: number }> {
    const controller =
      typeof AbortController === "function" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.fetchImpl(this.url, {
          method: "POST",
          headers,
          body,
          ...(controller ? { signal: controller.signal } : {}),
        }),
        // Not only the abort: a fetch that ignores its signal must not hold the queue either.
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("upload timed out"));
            controller?.abort();
          }, UPLOAD_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The log exporter of the SDK's batch processor: records that may no longer leave are filtered out here. */
export class OtlpLogExporter implements LogRecordExporter {
  constructor(
    private readonly sender: OtlpHttpSender,
    private readonly allowed: (eventName: string | undefined) => boolean,
  ) {}

  export(
    records: ReadableLogRecord[],
    done: (result: ExportResult) => void,
  ): void {
    let body = "";
    try {
      const kept = records.filter((record) => this.allowed(record.eventName));
      if (kept.length > 0) body = logsToJson(kept);
    } catch (error) {
      done({ code: ExportResultCode.FAILED, error: error as Error });
      return;
    }
    if (!body) {
      done({ code: ExportResultCode.SUCCESS });
      return;
    }
    void this.sender
      .send(body)
      .then(() => done({ code: ExportResultCode.SUCCESS }));
  }

  forceFlush(): Promise<void> {
    return this.sender.flush();
  }

  shutdown(): Promise<void> {
    return this.sender.flush();
  }
}

export class OtlpSpanExporter implements SpanExporter {
  constructor(
    private readonly sender: OtlpHttpSender,
    private readonly allowed: () => boolean,
  ) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    let body = "";
    try {
      if (this.allowed() && spans.length > 0) body = spansToJson(spans);
    } catch (error) {
      done({ code: ExportResultCode.FAILED, error: error as Error });
      return;
    }
    if (!body) {
      done({ code: ExportResultCode.SUCCESS });
      return;
    }
    void this.sender
      .send(body)
      .then(() => done({ code: ExportResultCode.SUCCESS }));
  }

  forceFlush(): Promise<void> {
    return this.sender.flush();
  }

  shutdown(): Promise<void> {
    return this.sender.flush();
  }
}
