import type { RefusalGate } from "@tracewayapp/core";
import { gzipStream } from "../replay/off-thread.js";

/** A smaller body is sent as it is. */
const MIN_GZIP_CHARS = 1024;
/** How long a body may take to compress before it is sent as it is. */
export const GZIP_TIMEOUT_MS = 5_000;
/** How long an upload outside the OTLP exporters may go unanswered, as the exporters' own timeout. */
export const UPLOAD_TIMEOUT_MS = 10_000;

/** `work`, or a rejection once `ms` have passed (`expired` runs first): nothing the SDK awaits waits without end. */
export function within<T>(work: Promise<T>, ms: number, expired?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired?.();
        reject(new Error("timeout"));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * `send(url, init)`, aborted and rejected when it is not answered within `ms`: a connection that stalls, or a
 * proxy that holds the request, otherwise keeps its sender, and `flush()` and `shutdown()`, waiting for good.
 */
export function fetchWithin(
  send: typeof fetch,
  url: string,
  init: RequestInit,
  ms = UPLOAD_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  return within(send(url, { ...init, signal: controller.signal }), ms, () => controller.abort());
}

/**
 * Gzips what the SDK uploads to Traceway as OTLP JSON (logs, spans, metrics), which compresses five to twenty
 * times. Only with the browser's own `CompressionStream`: it is native, and its work is not the main thread's. A
 * hidden page may never run another task, so there a body leaves as it is, and so does a body still being
 * compressed when the page is hidden.
 */
export class BodyEncoder {
  /** Set while the page is hidden or closing. */
  hidden = false;
  private waiting = new Set<() => void>();

  constructor(
    private readonly compress: (data: string | Uint8Array) => Promise<Uint8Array> = gzipStream,
  ) {}

  /** The page is hidden or closing: bodies being compressed leave now, uncompressed, while requests still start. */
  pageHidden(): void {
    this.hidden = true;
    for (const leave of this.waiting) leave();
    this.waiting.clear();
  }

  /** `data`, gzipped when it can be now; `gzip` says whether it is. */
  async encode<T extends string | Uint8Array>(
    data: T,
  ): Promise<{ body: T | Uint8Array; gzip: boolean }> {
    if (
      this.hidden ||
      data.length < MIN_GZIP_CHARS ||
      typeof CompressionStream !== "function" ||
      (typeof document !== "undefined" && document.visibilityState === "hidden")
    )
      return { body: data, gzip: false };
    let leave!: () => void;
    const hidden = new Promise<null>((resolve) => (leave = () => resolve(null)));
    this.waiting.add(leave);
    const timer = setTimeout(leave, GZIP_TIMEOUT_MS);
    const body = await Promise.race([this.compress(data).catch(() => null), hidden]);
    clearTimeout(timer);
    this.waiting.delete(leave);
    return body ? { body, gzip: true } : { body: data, gzip: false };
  }
}

/**
 * The server refused the batch for good (a 4xx other than 408 and 429), or its endpoint is paused after a refusal of
 * the token or the address: it is not kept to be sent again.
 */
export class OtlpRefused extends Error {}

/** What the OTLP exporters of `@opentelemetry/otlp-exporter-base` expect of their transport. */
type Sent =
  | { status: "success" }
  | { status: "failure"; error: Error }
  | { status: "retryable"; error?: Error; retryInMillis?: number };

/** Browsers allow a page 64 KiB of keepalive bodies in flight, and Chrome nine such requests. */
const MAX_KEEPALIVE_BYTES = 60 * 1024;
const MAX_KEEPALIVE_REQUESTS = 9;
let keepaliveBytes = 0;
let keepaliveRequests = 0;

/**
 * The transport of the SDK's OTLP exporters: `fetch` with keepalive, a timeout and a few retries, as the exporters'
 * own, which it replaces to gzip the body (`encoder`; null for another provider's endpoint, which may not allow
 * the `Content-Encoding` header across origins). After a 401, 403 or 404 (a wrong or revoked token, a wrong
 * address) the endpoint is paused (`gate`): until the pause is over a batch is given back as refused without a
 * request, a closing page's included. A page with a bad token asked the server again with every batch.
 */
export class OtlpFetchTransport {
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly encoder: BodyEncoder | null,
    /** The pause of this endpoint, shared with whatever else posts to it. */
    private readonly gate?: RefusalGate,
  ) {}

  async send(data: Uint8Array, timeoutMillis: number): Promise<Sent> {
    const deadline = Date.now() + timeoutMillis;
    const { body, gzip } = this.encoder
      ? await this.encoder.encode(data)
      : { body: data, gzip: false };
    let backoff = 1_000;
    for (let attempt = 0; ; attempt++) {
      const result = await this.post(body, gzip, deadline - Date.now());
      if (result.status !== "retryable" || attempt >= 5) return result;
      const wait =
        result.retryInMillis ?? Math.min(backoff * (0.8 + 0.4 * Math.random()), 5_000);
      backoff *= 1.5;
      if (wait > deadline - Date.now()) return result;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  private async post(body: Uint8Array, gzip: boolean, timeoutMillis: number): Promise<Sent> {
    // Asked before every attempt: the endpoint may have been paused while this batch waited for another try.
    if (this.gate?.paused()) return { status: "failure", error: new OtlpRefused() };
    const keepalive =
      keepaliveBytes + body.byteLength <= MAX_KEEPALIVE_BYTES &&
      keepaliveRequests < MAX_KEEPALIVE_REQUESTS;
    if (keepalive) {
      keepaliveBytes += body.byteLength;
      keepaliveRequests++;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMillis);
    try {
      // The page's fetch from before the instrumentation wrapped it: an export is not a request of the app's.
      const send = (globalThis.fetch as { __original?: typeof fetch }).__original ?? globalThis.fetch;
      const response = await send(this.url, {
        method: "POST",
        headers: gzip ? { ...this.headers, "Content-Encoding": "gzip" } : this.headers,
        body: body as BodyInit,
        keepalive,
        signal: controller.signal,
      });
      const status = response.status;
      this.gate?.answered(status);
      if (response.ok) return { status: "success" };
      if ([429, 502, 503, 504].includes(status)) {
        const after = Number(response.headers.get("Retry-After"));
        return { status: "retryable", retryInMillis: after > 0 ? after * 1000 : undefined };
      }
      return {
        status: "failure",
        error:
          status >= 400 && status < 500 && status !== 408
            ? new OtlpRefused(`status ${status}`)
            : new Error(`status ${status}`),
      };
    } catch (error) {
      // No answer: worth another try until the time is up.
      return { status: controller.signal.aborted ? "failure" : "retryable", error: error as Error };
    } finally {
      clearTimeout(timer);
      if (keepalive) {
        keepaliveBytes -= body.byteLength;
        keepaliveRequests--;
      }
    }
  }

  shutdown(): void {}
}
