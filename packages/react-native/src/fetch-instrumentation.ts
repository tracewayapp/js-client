import { generateUUID } from "@tracewayapp/core";
import type { TracewayReactNativeClient } from "./client.js";
import {
  DISTRIBUTED_TRACE_HEADER,
  setActiveDistributedTraceId,
  clearActiveDistributedTraceId,
  shouldInjectTraceHeader,
} from "./distributed-trace.js";

/**
 * Hostname of the Traceway ingestion endpoint — captured at install time so
 * we can skip our own report POSTs from auto-instrumentation (otherwise every
 * report would itself record a network event, recursing forever).
 */
let apiHost: string | null = null;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  // RN's `fetch` polyfill exposes Request, but we guard against the typing
  // gap by feature-detecting `.url`.
  if (
    typeof (input as { url?: unknown }).url === "string"
  ) {
    return (input as { url: string }).url;
  }
  return String(input);
}

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method;
  const m = (input as { method?: unknown }).method;
  if (typeof m === "string") return m;
  return "GET";
}

function requestBytesOf(init?: RequestInit): number | undefined {
  if (!init?.body) return undefined;
  const body = init.body as unknown;
  if (typeof body === "string") return body.length;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return undefined;
}

function responseBytesOf(response: Response): number | undefined {
  const contentLength = response.headers.get("content-length");
  if (contentLength === null) return undefined;
  const parsed = Number(contentLength);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isApiUrl(url: string): boolean {
  if (apiHost === null) return false;
  try {
    return new URL(url).host === apiHost;
  } catch {
    return false;
  }
}

export function setApiHost(host: string | null): void {
  apiHost = host;
}

/** More than zero while the wrapped `fetch` is being called. */
let insideFetch = 0;

/**
 * Whether the app's `fetch` is starting a request right now. React Native's `fetch` is made of `XMLHttpRequest`
 * and opens it before it returns, so the XHR wrapper leaves that request to the fetch wrapper: recorded by both,
 * every request of the app would appear twice.
 */
export function isInsideFetch(): boolean {
  return insideFetch > 0;
}

/** The headers `fetch(input, init)` sends: `init.headers` when given, else those of a `Request` passed as input. */
function headersOf(input: RequestInfo | URL, init?: RequestInit): HeadersInit | undefined {
  if (init?.headers) return init.headers as HeadersInit;
  const own =
    typeof input === "object" && input !== null && !(input instanceof URL)
      ? (input as { headers?: unknown }).headers
      : undefined;
  return own ? (own as HeadersInit) : undefined;
}

/**
 * Wraps `global.fetch` to record every HTTP call as a network action. Errors
 * are propagated unchanged — we only piggyback on the call.
 *
 * Calls to the Traceway ingestion endpoint itself are skipped to avoid an
 * infinite loop.
 */
export function installFetchInstrumentation(
  client: TracewayReactNativeClient,
): void {
  const g = globalThis as { fetch?: typeof fetch };
  const originalFetch = g.fetch;
  if (typeof originalFetch !== "function") return;

  g.fetch = function (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const send = (sentInit?: RequestInit): Promise<Response> => {
      insideFetch++;
      try {
        return originalFetch.call(this, input, sentInit);
      } finally {
        insideFetch--;
      }
    };

    let url: string;
    let method: string;
    let requestBytes: number | undefined;
    let nextInit = init;
    let traceId: string | null = null;
    try {
      url = urlOf(input);
      if (isApiUrl(url)) {
        return originalFetch.call(this, input, init);
      }
      method = methodOf(input, init).toUpperCase();
      requestBytes = requestBytesOf(init);
      if (shouldInjectTraceHeader(url, client.distributedTraceHosts)) {
        // The request's own headers stay: `init.headers` takes the place of the headers of a `Request` object.
        const headers = new Headers(headersOf(input, init));
        traceId = generateUUID();
        headers.set(DISTRIBUTED_TRACE_HEADER, traceId);
        setActiveDistributedTraceId(traceId);
        nextInit = { ...init, headers };
      }
    } catch {
      // An argument this wrapper cannot read: `fetch` itself answers it, as it would without Traceway.
      if (traceId !== null) clearActiveDistributedTraceId(traceId);
      return send(init);
    }
    const start = Date.now();
    const startedAt = new Date(start).toISOString();

    const recordEvent = (response: Response | null, error: unknown): void => {
      try {
        client.recordNetworkEvent({
          method,
          url,
          durationMs: Date.now() - start,
          statusCode: response?.status,
          requestBytes,
          responseBytes: response ? responseBytesOf(response) : undefined,
          error: error ? String(error) : undefined,
          timestamp: startedAt,
        });
      } catch {
        // Never let event recording break the host app's networking.
      }
    };

    return send(nextInit)
      .then((response) => {
        recordEvent(response, null);
        if (client.captureHttpServerErrors && response.status >= 500) {
          try {
            client.captureHttpServerError(method, url, response.status);
          } catch {
            // The app gets its response whatever happens to the report.
          }
        }
        return response;
      })
      .catch((err) => {
        recordEvent(null, err);
        throw err;
      })
      .finally(() => {
        if (traceId !== null) {
          clearActiveDistributedTraceId(traceId);
        }
      });
  };
}
