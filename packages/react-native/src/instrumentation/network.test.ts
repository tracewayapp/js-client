import { ROOT_CONTEXT, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeXhr } from "../../test/fake-xhr";
import { activeContext, interactionOf } from "../interaction.js";
import { installNetworkCapture, withoutCredentials } from "./network.js";

let exporter: InMemorySpanExporter;
let provider: TracerProvider;
let uninstall: () => void = () => {};

function install(options: { own?: string[]; propagate?: RegExp[] } = {}) {
  uninstall = installNetworkCapture({
    tracer: () => provider.getTracer("test"),
    ignore: (url) => (options.own ?? []).includes(url),
    propagate: (url) => (options.propagate ?? []).some((p) => p.test(url)),
    parent: () => activeContext(),
  });
}

async function finished() {
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

function request(method: string, url: string, body?: unknown): FakeXhr {
  const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
  xhr.open(method, url);
  xhr.send(body);
  return xhr;
}

beforeEach(() => {
  FakeXhr.instances = [];
  // A class of its own per test: the wrappers go on its prototype.
  vi.stubGlobal("XMLHttpRequest", class extends FakeXhr {});
  exporter = new InMemorySpanExporter();
  provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.unstubAllGlobals();
});

describe("installNetworkCapture", () => {
  it("traces a request as a CLIENT span with the HTTP attributes", async () => {
    install();
    const xhr = request("post", "https://api.example.com:8443/orders?id=1", "{\"a\":1}");
    expect((await finished())).toHaveLength(0);
    xhr.respond(201, { "Content-Length": "42" });
    const [span] = (await finished());
    expect(span!.name).toBe("POST");
    expect(span!.kind).toBe(SpanKind.CLIENT);
    expect(span!.attributes).toMatchObject({
      "http.request.method": "POST",
      "url.full": "https://api.example.com:8443/orders?id=1",
      "server.address": "api.example.com",
      "server.port": 8443,
      "http.response.status_code": 201,
      "http.request.body.size": 7,
      "http.response.body.size": 42,
    });
    expect(span!.status.code).toBe(SpanStatusCode.UNSET);
    expect(xhr.listenerCount()).toBe(0);
  });

  it.each(["café 東京 🚀", "\ud800", "\ud800東"])(
    "reports a string request body's UTF-8 byte length (%j)",
    async (body) => {
      install();
      request("POST", "https://api.example.com", body).respond(200);
      const [span] = await finished();
      expect(span!.attributes["http.request.body.size"]).toBe(new TextEncoder().encode(body).byteLength);
    },
  );

  it("marks 4xx and 5xx answers and failed requests as errors", async () => {
    install();
    request("GET", "https://api.example.com/a").respond(503);
    request("GET", "https://api.example.com/b").fire("timeout");
    request("GET", "https://api.example.com/c").fire("error");
    const [unavailable, timeout, failed] = (await finished());
    expect(unavailable!.attributes["error.type"]).toBe("503");
    expect(unavailable!.status.code).toBe(SpanStatusCode.ERROR);
    expect(timeout!.attributes["error.type"]).toBe("timeout");
    expect(timeout!.attributes["http.response.status_code"]).toBeUndefined();
    expect(failed!.attributes["error.type"]).toBe("error");
  });

  it("ends a span once, whatever the request fires afterwards", async () => {
    install();
    const xhr = request("GET", "https://api.example.com/a");
    xhr.respond(200);
    xhr.fire("abort");
    expect((await finished())).toHaveLength(1);
  });

  it("does not trace the SDK's own requests", async () => {
    install({ own: ["https://traceway.example.com/api/otel/v1/logs"] });
    const xhr = request("POST", "https://traceway.example.com/api/otel/v1/logs");
    xhr.respond(200);
    expect((await finished())).toHaveLength(0);
    expect(xhr.requestHeaders.traceparent).toBeUndefined();
  });

  it("adds traceparent only to the URLs named for it", async () => {
    install({ propagate: [/^https:\/\/api\.example\.com\//] });
    const mine = request("GET", "https://api.example.com/cart");
    const theirs = request("GET", "https://cdn.example.net/logo.png");
    mine.respond(200);
    theirs.respond(200);
    const [span] = (await finished());
    const context = span!.spanContext();
    expect(mine.requestHeaders.traceparent).toBe(
      `00-${context.traceId}-${context.spanId}-01`,
    );
    expect(theirs.requestHeaders.traceparent).toBeUndefined();
  });

  it("a request started inside an interaction's run() is its child", async () => {
    install();
    const parent = provider.getTracer("test").startSpan("checkout", {}, ROOT_CONTEXT);
    const interaction = interactionOf(parent);
    const inside = interaction.run(() => request("GET", "https://api.example.com/pay"));
    const outside = request("GET", "https://api.example.com/other");
    inside.respond(200);
    outside.respond(200);
    interaction.end();
    const spans = (await finished());
    const pay = spans.find((s) => String(s.attributes["url.full"]).endsWith("/pay"))!;
    const other = spans.find((s) => String(s.attributes["url.full"]).endsWith("/other"))!;
    expect(pay.spanContext().traceId).toBe(interaction.traceId);
    expect(pay.parentSpanContext?.spanId).toBe(interaction.spanId);
    expect(other.spanContext().traceId).not.toBe(interaction.traceId);
  });

  it("keeps a user and password in the URL out of the span", async () => {
    expect(withoutCredentials("https://user:secret@api.example.com/a")).toBe(
      "https://api.example.com/a",
    );
    install();
    request("GET", "https://user:secret@api.example.com/a").respond(200);
    const [span] = (await finished());
    expect(span!.attributes["url.full"]).toBe("https://api.example.com/a");
    expect(span!.attributes["server.address"]).toBe("api.example.com");
  });

  it("a tracer that throws never reaches the request", async () => {
    uninstall = installNetworkCapture({
      tracer: () => {
        throw new Error("no tracer");
      },
      ignore: () => false,
      propagate: () => false,
      parent: () => ROOT_CONTEXT,
    });
    const xhr = request("GET", "https://api.example.com/a");
    expect(xhr.url).toBe("https://api.example.com/a");
    expect(() => xhr.respond(200)).not.toThrow();
  });

  it("uninstalling puts the original methods back and traces nothing more", async () => {
    const Xhr = (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest;
    const open = Xhr.prototype.open;
    const send = Xhr.prototype.send;
    install();
    expect(Xhr.prototype.open).not.toBe(open);
    uninstall();
    expect(Xhr.prototype.open).toBe(open);
    expect(Xhr.prototype.send).toBe(send);
    request("GET", "https://api.example.com/a").respond(200);
    expect((await finished())).toHaveLength(0);
  });
});
