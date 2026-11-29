export {
  init,
  captureException,
  captureExceptionWithAttributes,
  captureMessage,
  log,
  recordAction,
  track,
  metric,
  count,
  setMetricDimension,
  recordNavigation,
  setRoute,
  tracer,
  startInteraction,
  setDeviceAttributes,
  setAttribute,
  setAttributes,
  removeAttribute,
  clearAttributes,
  getInstanceId,
  currentSessionId,
  flush,
  refreshConfig,
  shutdown,
} from "./sdk.js";

export {
  TracewayReactNativeClient,
  DEFAULT_IGNORE_PATTERNS,
  SDK_VERSION,
} from "./client.js";
export type {
  TracewayReactNativeOptions,
  TracewayCapturedError,
  TracewayLogLevel,
} from "./client.js";
export type { TracewayInteraction } from "./interaction.js";
export type { ErrorLimits } from "./pipeline.js";

export { useTracewayAttributes } from "./use-traceway-attributes.js";
export { TracewayAttributes } from "./traceway-attributes.js";
export type { TracewayAttributesProps } from "./traceway-attributes.js";

export { TracewayProvider, TracewayContext } from "./provider.js";
export type {
  TracewayProviderProps,
  TracewayContextValue,
} from "./provider.js";
export { useTraceway } from "./use-traceway.js";
export { TracewayErrorBoundary } from "./error-boundary.js";
export type { TracewayErrorBoundaryProps } from "./error-boundary.js";
export {
  TracewayMask,
  TRACEWAY_MASK,
  TRACEWAY_BLANK,
} from "./traceway-mask.js";
export type { TracewayMaskProps } from "./traceway-mask.js";

export { formatStackTrace } from "./stack-trace.js";

export type {
  CollectionSettings,
  TracewayImagePolicy,
} from "@tracewayapp/core";
