import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api-logs";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
// The browser SDK's serializer, imported from here so the build's swap does not apply to it.
import * as browser from "../../../frontend/src/persistence/otlp-serialize.js";
import { logsToJson as pipelineLogsToJson } from "../pipeline.js";
import * as reactNative from "./otlp-serialize.js";

const resource = resourceFromAttributes({
  "service.name": "com.example.shop",
  "os.name": "ios",
});

describe("React Native's OTLP JSON", () => {
  it("is the JSON the browser SDK sends for the same log records", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      resource,
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    const logger = provider.getLogger("@tracewayapp/react-native", "2.1.0");
    logger.emit({
      eventName: "exception",
      severityNumber: SeverityNumber.ERROR,
      severityText: "ERROR",
      timestamp: 1_795_000_000_123,
      attributes: {
        "exception.type": "TypeError",
        "exception.message": "naïve café 😀",
        "session.id": "0a1b2c3d-0000-4000-8000-000000000001",
        count: 3,
        ratio: 0.5,
        fatal: true,
        tags: ["a", "b"],
      },
    });
    logger.emit({ body: "a console line", severityNumber: SeverityNumber.INFO });
    await provider.forceFlush();
    const records = exporter.getFinishedLogRecords();
    expect(JSON.parse(reactNative.logsToJson(records))).toEqual(
      JSON.parse(browser.logsToJson(records)),
    );
    expect(reactNative.logsToJson(records)).toContain('"eventName":"exception"');
  });

  it("is the JSON the browser SDK sends for the same spans", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      resource,
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const tracer = provider.getTracer("@tracewayapp/react-native", "2.1.0");
    const span = tracer.startSpan("GET", {
      kind: SpanKind.CLIENT,
      startTime: 1_795_000_000_000,
      attributes: {
        "http.request.method": "GET",
        "url.full": "https://api.example.com/cart",
        "http.response.status_code": 500,
      },
    });
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(1_795_000_000_250);
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(JSON.parse(reactNative.spansToJson(spans))).toEqual(
      JSON.parse(browser.spansToJson(spans)),
    );
  });

  it("is what the shared pipeline serializes with in this package", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      resource,
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    provider.getLogger("test").emit({ body: "line" });
    await provider.forceFlush();
    const records = exporter.getFinishedLogRecords();
    expect(records).toHaveLength(1);
    expect(pipelineLogsToJson(records)).toBe(reactNative.logsToJson(records));
  });

  it("needs no TextDecoder", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      resource,
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    provider.getLogger("test").emit({ body: "line" });
    await provider.forceFlush();
    const records = exporter.getFinishedLogRecords();
    const original = globalThis.TextDecoder;
    // @ts-expect-error Hermes before it had one.
    delete globalThis.TextDecoder;
    try {
      expect(reactNative.logsToJson(records)).toContain('"stringValue":"line"');
    } finally {
      globalThis.TextDecoder = original;
    }
  });
});
