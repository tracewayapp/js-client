import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { debugLog } from "@tracewayapp/core";
import { gzipSync, strToU8 } from "fflate";
import { logsToJson, spansToJson } from "../pipeline.js";

const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
const PERMANENT_FAILURES = new Set([400, 401, 403, 404, 413, 422]);
/** Requests kept while the server cannot be reached: the oldest go first. */
const MAX_QUEUED_REQUESTS = 50;
const MAX_QUEUED_CHARS = 4 * 1024 * 1024;
/** Below this a gzip header costs more than it saves. */
const GZIP_MIN_CHARS = 1024;

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
  },
) => Promise<{ ok: boolean; status: number }>;

interface Pending {
  body: string;
  attempts: number;
}

/**
 * Posts OTLP/HTTP JSON to one endpoint, one request at a time, gzipped: by fflate here, or by React Native where
 * it compresses a body itself (`nativeGzip`, Android). A request the server could not take
 * (no connection, 429, 5xx) is kept and sent again after 5, 30 and 120 seconds, then dropped; a request it
 * refused for good is dropped at once. The queue is in memory: what is in it when the app is killed is lost.
 */
export class OtlpHttpSender {
  private queue: Pending[] = [];
  private queuedChars = 0;
  private sending: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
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

  /** Queues `body`; the promise settles when it was sent or handed to the retry queue. */
  send(body: string): Promise<boolean> {
    if (this.stopped || !body) return Promise.resolve(false);
    this.queue.push({ body, attempts: 0 });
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

  /** Sends what is queued now, without waiting for a retry delay. */
  flush(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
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
      const outcome = await this.post(next.body);
      if (this.stopped) return;
      if (outcome === "retry") {
        const delay = RETRY_DELAYS_MS[next.attempts++];
        if (delay === undefined) {
          this.remove(next);
          this.dropped++;
          continue;
        }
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

  private async post(body: string): Promise<"sent" | "retry" | "drop"> {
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
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: payload,
      });
      if (response.ok) return "sent";
      if (PERMANENT_FAILURES.has(response.status)) {
        debugLog(`${this.url} answered ${response.status}; the batch is dropped`, undefined, true);
        return "drop";
      }
      return "retry";
    } catch {
      return "retry";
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
