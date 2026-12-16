import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { Context, Span, Tracer } from "@opentelemetry/api";
import { guarded } from "@tracewayapp/core";
import { utf8Length } from "../utf8.js";

export interface NetworkHooks {
  tracer(): Tracer | undefined;
  /** The SDK's own requests, which are not traced. */
  ignore(url: string): boolean;
  /** Whether a request to `url` carries the W3C `traceparent` header. */
  propagate(url: string): boolean;
  /** What a request started now is a child of. */
  parent(): Context;
}

interface TracedXhr extends XMLHttpRequest {
  __traceway?: {
    method: string;
    url: string;
    span?: Span;
    done?: boolean;
  };
}

/** `scheme://host[:port]` of an absolute URL. React Native's `URL` cannot be relied on to parse one. */
const AUTHORITY = /^([a-z][a-z\d+.-]*):\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/?#:]+)(?::(\d+))?/i;

/** The URL without the user and password an app may have put in it. */
export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#@]*@/i, "$1");
}

function bodySize(body: unknown): number | undefined {
  if (body == null) return undefined;
  if (typeof body === "string") return utf8Length(body);
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return undefined;
}

/**
 * Traces every HTTP request as a CLIENT span of the SDK's tracer, with the attributes of the OpenTelemetry HTTP
 * conventions the browser SDK's spans carry. `XMLHttpRequest` is wrapped and nothing else: React Native's `fetch`
 * is built on it, as are axios and the other clients, so one wrapper sees each request once. The request itself
 * is never changed except for the `traceparent` header on the URLs `propagate` names, and a failure in here never
 * reaches the request. Returns what takes the wrappers off.
 */
export function installNetworkCapture(hooks: NetworkHooks): () => void {
  const Xhr = (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
    .XMLHttpRequest;
  if (typeof Xhr !== "function" || !Xhr.prototype) return () => {};
  const originalOpen = Xhr.prototype.open;
  const originalSend = Xhr.prototype.send;
  let active = true;

  const patchedOpen = function (
    this: TracedXhr,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): unknown {
    if (active)
      guarded("network", () => {
        this.__traceway = {
          method: String(method ?? "GET").toUpperCase(),
          url: String(url),
        };
      });
    return (originalOpen as (...args: unknown[]) => unknown).apply(this, [
      method,
      url,
      ...rest,
    ]);
  };

  const patchedSend = function (this: TracedXhr, body?: unknown): unknown {
    const request = active ? this.__traceway : undefined;
    if (request && !request.span)
      guarded("network", () => start(this, request, body));
    return (originalSend as (...args: unknown[]) => unknown).apply(this, [
      body,
    ]);
  };

  function start(
    xhr: TracedXhr,
    request: NonNullable<TracedXhr["__traceway"]>,
    body: unknown,
  ): void {
    if (hooks.ignore(request.url)) return;
    const tracer = hooks.tracer();
    if (!tracer) return;
    const url = withoutCredentials(request.url);
    const attributes: Record<string, string | number> = {
      "http.request.method": request.method,
      "url.full": url,
    };
    const authority = AUTHORITY.exec(url);
    if (authority) {
      attributes["server.address"] = authority[2]!;
      if (authority[3]) attributes["server.port"] = Number(authority[3]);
    }
    const size = bodySize(body);
    if (size !== undefined) attributes["http.request.body.size"] = size;
    const span = tracer.startSpan(
      request.method,
      { kind: SpanKind.CLIENT, startTime: Date.now(), attributes },
      hooks.parent(),
    );
    request.span = span;
    request.done = false;
    if (hooks.propagate(request.url)) {
      const context = span.spanContext();
      guarded("network", () =>
        xhr.setRequestHeader(
          "traceparent",
          `00-${context.traceId}-${context.spanId}-0${context.traceFlags & 1}`,
        ),
      );
    }
    const finish = (failure?: string) =>
      guarded("network", () => {
        if (request.done) return;
        request.done = true;
        for (const [type, listener] of listeners)
          xhr.removeEventListener(type, listener);
        const status = failure ? 0 : xhr.status;
        if (status > 0) span.setAttribute("http.response.status_code", status);
        if (!failure) {
          const length = guarded("network", () => xhr.getResponseHeader("content-length"));
          if (length != null && Number.isFinite(Number(length)))
            span.setAttribute("http.response.body.size", Number(length));
        }
        if (failure || status >= 400 || status === 0) {
          span.setAttribute("error.type", failure ?? String(status || "error"));
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        span.end(Date.now());
        request.span = undefined;
      });
    const listeners: Array<[string, () => void]> = [
      ["load", () => finish()],
      ["error", () => finish("error")],
      ["abort", () => finish("abort")],
      ["timeout", () => finish("timeout")],
    ];
    for (const [type, listener] of listeners)
      xhr.addEventListener(type, listener);
  }

  Xhr.prototype.open = patchedOpen as typeof Xhr.prototype.open;
  Xhr.prototype.send = patchedSend as typeof Xhr.prototype.send;
  return () => {
    active = false;
    if (Xhr.prototype.open === patchedOpen) Xhr.prototype.open = originalOpen;
    if (Xhr.prototype.send === patchedSend) Xhr.prototype.send = originalSend;
  };
}
