import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
// The JSON half of the transformer, without its index: that also loads the protobuf serializers, which React
// Native never uses, and turns the JSON into bytes with TextEncoder and back with TextDecoder, which Hermes got
// late. The versions of the OpenTelemetry packages are pinned exactly, so these paths cannot move under a build.
import { createExportLogsServiceRequest } from "@opentelemetry/otlp-transformer/build/src/logs/internal.js";
import { createExportTraceServiceRequest } from "@opentelemetry/otlp-transformer/build/src/trace/internal.js";
import { JSON_ENCODER } from "@opentelemetry/otlp-transformer/build/src/common/utils.js";

/**
 * React Native's `logsToJson` and `spansToJson`. The build puts this module in the place of the browser SDK's
 * `persistence/otlp-serialize.ts` (see `tsup.config.ts`), so the pipeline the two SDKs share serializes here.
 */
export function logsToJson(records: ReadableLogRecord[]): string {
  return JSON.stringify(createExportLogsServiceRequest(records, JSON_ENCODER));
}

export function spansToJson(spans: ReadableSpan[]): string {
  return JSON.stringify(createExportTraceServiceRequest(spans, JSON_ENCODER));
}
