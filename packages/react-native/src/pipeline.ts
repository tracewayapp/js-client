/**
 * The telemetry pipeline of the browser SDK that does not depend on a browser, used as it is: the router that
 * classifies, enriches, buffers and streams every record, the event names, the OTLP JSON helpers and the limits.
 * React Native builds these modules from `packages/frontend/src` into its own bundle, so both SDKs run the same
 * code and send the same records; only `persistence/otlp-serialize.ts` is replaced (see `tsup.config.ts`).
 */
export {
  ControlLogProcessor,
  ControlSpanProcessor,
  TelemetryRouter,
  hrTimeToMs,
} from "../../frontend/src/otel/router.js";
export type {
  BufferedItem,
  LiveItem,
  ObservedRecord,
  RouterHooks,
} from "../../frontend/src/otel/router.js";
export {
  ATTR_DEBUG_IDS,
  ATTR_EXCEPTION_ID,
  ATTR_LOG_SOURCE,
  ATTR_SESSION_ID,
  ATTR_SESSION_STARTED_AT,
  EVENT_ACTION,
  EVENT_CAPTURE_STARTED,
  EVENT_CONFIG_APPLIED,
  EVENT_EXCEPTION,
  EVENT_MESSAGE,
  EVENT_SESSION_END,
  EVENT_SESSION_START,
  EVENT_SESSION_UPDATE,
  EVENT_TRIGGER_FIRED,
  classifyLog,
  severityNumberOf,
} from "../../frontend/src/otel/events.js";
export type { RecordSignal } from "../../frontend/src/otel/events.js";
export {
  forgetJson,
  logsToJson,
  mergeRequests,
  recordJson,
  spansToJson,
} from "../../frontend/src/persistence/otlp-json.js";
export type { StoredBatch } from "../../frontend/src/persistence/idb.js";
export { ErrorLimiter } from "../../frontend/src/error-limiter.js";
export type { ErrorLimits } from "../../frontend/src/error-limiter.js";
export { ScreenState, routeTemplate } from "../../frontend/src/screen-state.js";
