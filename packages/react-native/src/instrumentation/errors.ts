import { guarded } from "@tracewayapp/core";

interface RNErrorUtils {
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
  getGlobalHandler?(): ((error: unknown, isFatal?: boolean) => void) | undefined;
}

interface HermesRejectionTracker {
  enablePromiseRejectionTracker?(options: {
    allRejections: boolean;
    onUnhandled(id: number, rejection: unknown): void;
    onHandled?(id: number): void;
  }): void;
}

export interface ErrorHooks {
  /** An error nothing caught. `fatal`: React Native ends the app after its handler. */
  onError(error: unknown, fatal: boolean): void;
  /**
   * Settles when what `onError` recorded has left the device, or cannot within the time it has. Awaited before a
   * fatal error is handed on in a release build, where React Native then ends the process.
   */
  beforeFatalExit(): Promise<void>;
}

/** How long a fatal error waits for its report to leave before the app is allowed to die. */
const FATAL_FLUSH_MS = 2_000;

/**
 * Records uncaught errors through React Native's `ErrorUtils` and hands every one to the handler that was there
 * before, with the same arguments: the red box in development, the crash in release. A fatal error in a release
 * build is handed on once its report was sent, or after two seconds; nothing is swallowed. Returns what puts the
 * previous handler back.
 */
export function installErrorHandler(hooks: ErrorHooks): () => void {
  const errorUtils = (globalThis as { ErrorUtils?: RNErrorUtils }).ErrorUtils;
  if (!errorUtils || typeof errorUtils.setGlobalHandler !== "function")
    return () => {};
  const previous = guarded("errors", () => errorUtils.getGlobalHandler?.());
  let installed = true;
  const handler = (error: unknown, isFatal?: boolean): void => {
    const forward = () => {
      if (typeof previous === "function") previous(error, isFatal);
    };
    if (!installed) return forward();
    guarded("errors", () => hooks.onError(error, isFatal === true));
    const development =
      (globalThis as { __DEV__?: boolean }).__DEV__ === true;
    if (isFatal !== true || development) return forward();
    let forwarded = false;
    const once = () => {
      if (forwarded) return;
      forwarded = true;
      forward();
    };
    const timer = setTimeout(once, FATAL_FLUSH_MS);
    let wait: Promise<void>;
    try {
      wait = hooks.beforeFatalExit();
    } catch {
      wait = Promise.resolve();
    }
    void wait
      .catch(() => undefined)
      .then(() => {
        clearTimeout(timer);
        once();
      });
  };
  errorUtils.setGlobalHandler(handler);
  return () => {
    installed = false;
    // Only when no one wrapped this handler since: theirs calls ours, which now only forwards.
    guarded("errors", () => {
      if (errorUtils.getGlobalHandler?.() === handler && typeof previous === "function")
        errorUtils.setGlobalHandler(previous);
    });
  };
}

/**
 * Reports promises rejected with nothing handling them, on Hermes, whose tracker is the only one React Native has.
 * Enabling it replaces the tracker React Native set for its development warning, so the warning is written here
 * the same way. Does nothing on another engine.
 */
export function installRejectionTracker(
  onUnhandled: (reason: unknown) => void,
): () => void {
  const hermes = (globalThis as { HermesInternal?: HermesRejectionTracker })
    .HermesInternal;
  if (typeof hermes?.enablePromiseRejectionTracker !== "function")
    return () => {};
  let active = true;
  guarded("rejections", () =>
    hermes.enablePromiseRejectionTracker!({
      allRejections: true,
      onUnhandled: (id, rejection) => {
        if (active) guarded("rejections", () => onUnhandled(rejection));
        if ((globalThis as { __DEV__?: boolean }).__DEV__ === true) {
          const text =
            rejection instanceof Error
              ? `${rejection.name}: ${rejection.message}`
              : String(rejection);
          guarded("rejections", () =>
            console.warn(`Possible unhandled promise rejection (id: ${id}):\n${text}`),
          );
        }
      },
      onHandled: () => undefined,
    }),
  );
  return () => {
    active = false;
  };
}
