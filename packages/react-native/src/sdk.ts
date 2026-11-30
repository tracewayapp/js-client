import type { Tracer } from "@opentelemetry/api";
import { debugLog, guarded, setupWarning } from "@tracewayapp/core";
import {
  TracewayReactNativeClient,
  type TracewayLogLevel,
  type TracewayReactNativeOptions,
} from "./client.js";
import { interactionOf, type TracewayInteraction } from "./interaction.js";

let client: TracewayReactNativeClient | null = null;
/** What the last `init()` that failed was warned of, until `shutdown()`. */
let lastInitFailure: string | null = null;

/** @internal — exposed for tests. */
export function _getClient(): TracewayReactNativeClient | null {
  return client;
}

/**
 * Starts the SDK: `init({ token: "YOUR_TOKEN" })`, with `baseUrl` for a server of your own. A second call does
 * nothing until `shutdown()`. A start that cannot work (no token, a URL that is none) logs one warning and leaves
 * the SDK off; it never throws.
 */
export function init(options: TracewayReactNativeOptions): void;
/** @deprecated Use `init({ token, baseUrl })`. A 1.x connection string still works, with one warning. */
export function init(
  connectionString: string,
  options?: TracewayReactNativeOptions,
): void;
export function init(
  start: TracewayReactNativeOptions | string,
  options?: TracewayReactNativeOptions,
): void {
  if (client) return debugLog("init() already ran; ignored until shutdown()");
  let next: TracewayReactNativeClient | null = null;
  try {
    next = new TracewayReactNativeClient(start, options);
    next.start();
    client = next;
  } catch (error) {
    // Undoes what a start that failed half-way installed.
    void next?.shutdown().catch(() => undefined);
    guarded("init", () => {
      // Once for the same mistake: a provider calls init() every time it mounts.
      const failure = String(error);
      if (failure === lastInitFailure) return;
      lastInitFailure = failure;
      console.warn("Traceway: init() failed and the SDK is off:", error);
    });
  }
}

export function captureException(
  error: unknown,
  attributes?: Record<string, string>,
): void {
  client?.captureException(error, attributes);
}

/** @deprecated `captureException(error, attributes)` takes the attributes itself. */
export function captureExceptionWithAttributes(
  error: unknown,
  attributes?: Record<string, string>,
): void {
  client?.captureException(error, attributes);
}

export function captureMessage(
  message: string,
  attributes?: Record<string, string>,
): void {
  client?.captureMessage(message, attributes);
}

/**
 * Records a log line of the app's own (signal `console`), e.g. `log("cart restored", "info", { items: 3 })`. The
 * console mode, sample rate and minimum severity apply to it as to the captured `console.*` lines.
 */
export function log(
  message: string,
  level?: TracewayLogLevel,
  attributes?: Record<string, string | number | boolean>,
): void {
  client?.log(message, level, attributes);
}

/** A breadcrumb shown next to the session's replay, e.g. `recordAction("cart", "item_added", { sku })`. */
export function recordAction(
  category: string,
  name: string,
  data?: Record<string, unknown>,
): void {
  client?.recordAction(category, name, data);
}

/** A named app event, e.g. `track("checkout_failed", { step: "payment" })`, which triggers can match. */
export function track(
  eventName: string,
  attributes?: Record<string, string | number | boolean>,
): void {
  client?.track(eventName, attributes);
}

/** An observation of a metric of the app's own, e.g. `metric("checkout.duration", 840, { plan: "pro" })`. */
export function metric(
  name: string,
  value: number,
  dims?: Record<string, string | number | boolean>,
): void {
  client?.metric(name, value, dims);
}

/** Adds to a counter of the app's own, e.g. `count("cart.item_added")`. */
export function count(
  name: string,
  n?: number,
  dims?: Record<string, string | number | boolean>,
): void {
  client?.count(name, n, dims);
}

/** A dimension on every metric from now on; `null` removes it. Two keys at most: never a user id. */
export function setMetricDimension(key: string, value: string | null): void {
  client?.setMetricDimension(key, value);
}

/**
 * Reports that the app shows the screen `path`, e.g. `recordNavigation("/orders/42", "push", "/orders",
 * "/orders/:id")`: wire it to your navigation library. `action` is how it got there (`push`, `replace`, `pop`,
 * ...; default `push`), `from` the screen it left (default: the screen reported before) and `route` the route
 * template, which names the screen. Issues, log lines, taps and the replay carry that screen until the next call.
 */
export function recordNavigation(
  path: string,
  action?: string,
  from?: string,
  route?: string,
): void {
  // 1.x took (from, to). Two arguments whose second is no way of getting to a screen are that call.
  if (
    arguments.length === 2 &&
    typeof action === "string" &&
    !NAVIGATION_ACTIONS.has(action.toLowerCase())
  ) {
    setupWarning(
      'recordNavigation(from, to) is the 1.x form: use recordNavigation(to, "push", from)',
    );
    client?.recordNavigation(action, "push", path);
    return;
  }
  client?.recordNavigation(path, action, from, route);
}

/** The ways of getting to a screen that navigation libraries name; anything else in second place is a screen. */
const NAVIGATION_ACTIONS = new Set([
  "push",
  "pop",
  "replace",
  "remove",
  "reset",
  "navigate",
  "back",
  "forward",
  "go_back",
  "goback",
  "pop_to_top",
  "poptotop",
  "present",
  "dismiss",
  "jump_to",
  "jumpto",
  "initial",
  "tab",
  "modal",
]);

/** Names the screen shown by its route template, e.g. `setRoute("/orders/:id")`; `null` takes the name off. */
export function setRoute(template: string | null): void {
  client?.setRoute(template);
}

/**
 * The SDK's OpenTelemetry tracer, for spans of your own: they are exported to Traceway with the session id.
 * `undefined` before `init()` and after `shutdown()`. It is never registered as a global tracer provider.
 */
export function tracer(): Tracer | undefined {
  return client?.tracer();
}

/**
 * Starts tracing one user action, e.g. `const checkout = startInteraction("checkout")`: requests started inside
 * `checkout.run(() => …)` are its children; call `checkout.end()` when it is over.
 */
export function startInteraction(
  name: string,
  attributes?: Record<string, string | number | boolean>,
): TracewayInteraction {
  return (
    guarded("startInteraction", () =>
      client?.startInteraction(name, attributes),
    ) ?? interactionOf()
  );
}

/**
 * Attaches a key/value attribute to every session and issue from here on (e.g. `setAttribute("user.id", "42")`).
 * An open session is updated at once.
 */
export function setAttribute(key: string, value: string): void {
  client?.setAttribute(key, value);
}

export function setAttributes(attrs: Record<string, string>): void {
  client?.setAttributes(attrs);
}

export function removeAttribute(key: string): void {
  client?.removeAttribute(key);
}

export function clearAttributes(): void {
  client?.clearAttributes();
}

/** @deprecated Device attributes are part of every record's resource; this adds `attributes` like `setAttributes`. */
export function setDeviceAttributes(attributes: Record<string, string>): void {
  client?.setAttributes(attributes);
}

/** The id this installation of the app reports to Traceway's remote settings, or null before `init()`. */
export function getInstanceId(): string | null {
  return client?.instanceId ?? null;
}

export function currentSessionId(): string | null {
  return client?.currentSessionId() ?? null;
}

/**
 * Sends everything that is queued for sending, replay clips included. Buffered telemetry stays on the device.
 * Resolves when the attempt is over, or after `timeoutMs`.
 */
export async function flush(timeoutMs?: number): Promise<void> {
  if (!client) return;
  const done = client.flush().catch(() => undefined);
  if (timeoutMs === undefined) return done;
  await Promise.race([
    done,
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Fetches this client's remote collection settings now instead of at the next poll. */
export async function refreshConfig(): Promise<void> {
  await client?.refreshConfig().catch(() => undefined);
}

/** Flushes, removes the instrumentations and stops recording. `init()` may be called again afterwards. */
export async function shutdown(): Promise<void> {
  const current = client;
  client = null;
  lastInitFailure = null;
  await current?.shutdown().catch(() => undefined);
}
