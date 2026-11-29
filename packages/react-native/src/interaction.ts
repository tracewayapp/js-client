import { SpanStatusCode, trace, ROOT_CONTEXT } from "@opentelemetry/api";
import type { Context, Span } from "@opentelemetry/api";
import { guarded } from "@tracewayapp/core";

/**
 * One user action traced from start to end, e.g. a checkout: a span named after it (`traceway.interaction: true`)
 * that the requests started inside `run()` are children of. Before `init()` and after `shutdown()` it records
 * nothing and only runs the work.
 */
export interface TracewayInteraction {
  /** The trace this interaction starts (32 hex digits), or null when it records nothing. */
  readonly traceId: string | null;
  /** The interaction's own span id (16 hex digits), or null. */
  readonly spanId: string | null;
  /** Whether `end()` was called. */
  readonly isEnded: boolean;
  /** Runs `callback` as part of the interaction and returns what it returns; what it throws reaches the caller. */
  run<T>(callback: () => T): T;
  /** `callback`, wrapped to run as part of the interaction whenever it is called. */
  bind<Args extends unknown[], Result>(
    callback: (...args: Args) => Result,
  ): (...args: Args) => Result;
  /** Sets an attribute on the interaction's span, e.g. `setAttribute("cart.size", 3)`. */
  setAttribute(key: string, value: string | number | boolean): void;
  /** Reports `error` as an exception of this interaction and marks the interaction failed. */
  captureException(error: unknown, attributes?: Record<string, string>): void;
  /** Ends the interaction; only the first call counts. `failed` marks it failed without an exception. */
  end(failed?: boolean): void;
}

// React Native has no context manager that follows promises, so "inside run()" means the synchronous part of the
// callback: a request started there is a child of the interaction. Work continued after an await is not.
const running: Span[] = [];

/** The interaction span whose `run()` is executing now. */
export function activeInteractionSpan(): Span | undefined {
  return running[running.length - 1];
}

/** The context a span started now belongs under: the running interaction, else none. */
export function activeContext(): Context {
  const span = activeInteractionSpan();
  return span ? trace.setSpan(ROOT_CONTEXT, span) : ROOT_CONTEXT;
}

/** An interaction of `span`; without one it only runs the work. */
export function interactionOf(
  span?: Span,
  capture?: (error: unknown, attributes?: Record<string, string>) => void,
): TracewayInteraction {
  const within = <T>(callback: () => T): T => {
    if (!span) return callback();
    running.push(span);
    try {
      return callback();
    } finally {
      const index = running.lastIndexOf(span);
      if (index >= 0) running.splice(index, 1);
    }
  };
  const ids = span?.spanContext();
  let ended = false;
  return {
    traceId: ids?.traceId ?? null,
    spanId: ids?.spanId ?? null,
    get isEnded() {
      return ended;
    },
    run: within,
    bind:
      (callback) =>
      (...args) =>
        within(() => callback(...args)),
    setAttribute: (key, value) => {
      if (!ended) guarded("interaction", () => span?.setAttribute(key, value));
    },
    captureException: (error, attributes) => {
      guarded("interaction", () => span?.setStatus({ code: SpanStatusCode.ERROR }));
      within(() => capture?.(error, attributes));
    },
    end: (failed) => {
      if (ended) return;
      ended = true;
      guarded("interaction", () => {
        if (failed) span?.setStatus({ code: SpanStatusCode.ERROR });
        span?.end(Date.now());
      });
    },
  };
}
