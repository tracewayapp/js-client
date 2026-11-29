import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  JsonLogsSerializer,
  JsonTraceSerializer,
} from "@opentelemetry/otlp-transformer";

// The one module of the pipeline that names the browser's encoder: React Native builds with its own
// (packages/react-native/src/otel/otlp-serialize.ts), which needs no TextDecoder.
const decoder = new TextDecoder();

/** An OTLP/HTTP JSON logs request holding `records`. */
export function logsToJson(records: ReadableLogRecord[]): string {
  return decoder.decode(JsonLogsSerializer.serializeRequest(records));
}

/** An OTLP/HTTP JSON trace request holding `spans`. */
export function spansToJson(spans: ReadableSpan[]): string {
  return decoder.decode(JsonTraceSerializer.serializeRequest(spans));
}
