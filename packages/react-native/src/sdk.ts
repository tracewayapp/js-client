import { nowISO, parseConnectionString } from "@tracewayapp/core";
import {
  TracewayReactNativeClient,
  type TracewayReactNativeOptions,
} from "./client.js";
import { formatStackTrace } from "./stack-trace.js";
import { installGlobalHandlers } from "./global-handlers.js";
import {
  installFetchInstrumentation,
  setApiHost,
} from "./fetch-instrumentation.js";
import {
  installXhrInstrumentation,
  setXhrApiHost,
} from "./xhr-instrumentation.js";
import { installConsoleInstrumentation } from "./console-instrumentation.js";
import { recordNavigationOn } from "./navigation.js";
import { collectSyncDeviceInfo } from "./device-info.js";

let client: TracewayReactNativeClient | null = null;
let warned = false;

/** @internal — exposed for tests. */
export function _resetForTesting(): void {
  client = null;
  warned = false;
  setApiHost(null);
  setXhrApiHost(null);
}

/** @internal — exposed for tests. */
export function _getClient(): TracewayReactNativeClient | null {
  return client;
}

/** One step of `init`: a part of the SDK that cannot start must not stop the app, or the other parts. */
function contained(step: () => void): void {
  try {
    step();
  } catch {
    // That part stays off.
  }
}

/**
 * Starts the SDK. It never throws: with a connection string it cannot use (a build without its environment
 * variable) it logs one warning and the SDK stays off, every other function a no-op. Calling it again once it
 * has started does nothing: the handlers and the `fetch`, XHR and console wrappers are installed once per app.
 */
export function init(
  connectionString: string,
  options: TracewayReactNativeOptions = {},
): void {
  if (client) return;
  let started: TracewayReactNativeClient;
  try {
    started = new TracewayReactNativeClient(connectionString, options ?? {});
  } catch (error) {
    if (!warned) {
      warned = true;
      contained(() =>
        console.warn("Traceway: init() failed and the SDK is off:", error),
      );
    }
    return;
  }
  client = started;

  // If the apiUrl can't be parsed, continue — the instrumentations will
  // just record every request including our own. Better than failing init.
  contained(() => {
    const { apiUrl } = parseConnectionString(connectionString);
    const host = new URL(apiUrl).host;
    setApiHost(host);
    setXhrApiHost(host);
  });

  // Never let device-info collection block init.
  if (started.captureDeviceInfo) {
    contained(() => started.setDeviceAttributes(collectSyncDeviceInfo()));
  }

  contained(() => installGlobalHandlers(started));
  if (started.captureNetwork) {
    contained(() => installFetchInstrumentation(started));
    contained(() => installXhrInstrumentation(started));
  }
  if (started.captureLogs) {
    contained(() => installConsoleInstrumentation(started));
  }
}

/**
 * Replace the auto-attached attribute map. The map is merged into every
 * subsequent capture's `attributes`, with per-call attributes winning on key
 * collision. Pass `{}` to clear.
 *
 * Use this to add app-level globals (`tenant`, `build_channel`, etc.) on top
 * of the device info collected at init.
 */
export function setDeviceAttributes(
  attributes: Record<string, string>,
): void {
  if (!client) return;
  client.setDeviceAttributes(attributes);
}

/**
 * Attach a key/value attribute to every exception emitted from here on.
 * Persists in memory until removed. Layered above device attributes; per-call
 * exception attributes still win.
 */
export function setAttribute(key: string, value: string): void {
  if (!client) return;
  client.setAttribute(key, value);
}

export function setAttributes(attrs: Record<string, string>): void {
  if (!client) return;
  client.setAttributes(attrs);
}

export function removeAttribute(key: string): void {
  if (!client) return;
  client.removeAttribute(key);
}

export function clearAttributes(): void {
  if (!client) return;
  client.clearAttributes();
}

export function captureException(
  error: Error,
  options?: { distributedTraceId?: string },
): void {
  if (!client) return;
  client.addException({
    traceId: null,
    stackTrace: formatStackTrace(error),
    recordedAt: nowISO(),
    isMessage: false,
    distributedTraceId: options?.distributedTraceId,
  });
}

export function captureExceptionWithAttributes(
  error: Error,
  attributes?: Record<string, string>,
  options?: { distributedTraceId?: string },
): void {
  if (!client) return;
  client.addException({
    traceId: null,
    stackTrace: formatStackTrace(error),
    recordedAt: nowISO(),
    attributes,
    isMessage: false,
    distributedTraceId: options?.distributedTraceId,
  });
}

export function captureMessage(msg: string): void {
  if (!client) return;
  client.addException({
    traceId: null,
    stackTrace: msg,
    recordedAt: nowISO(),
    isMessage: true,
  });
}

/**
 * Records a custom user-defined breadcrumb. Use to log any app-level action
 * that should ride along with the next exception ("user_tapped_pay",
 * "cart_synced", etc.).
 */
export function recordAction(
  category: string,
  name: string,
  data?: Record<string, unknown>,
): void {
  if (!client) return;
  client.recordAction(category, name, data);
}

/**
 * Records a navigation transition from one screen to another. Wire this into
 * your navigation library — see the "Logs & Actions" section in the README
 * for a react-navigation example.
 */
export function recordNavigation(from: string, to: string): void {
  if (!client) return;
  recordNavigationOn(client, from, to);
}

export async function flush(timeoutMs?: number): Promise<void> {
  if (!client) return;
  await client.flush(timeoutMs);
}
