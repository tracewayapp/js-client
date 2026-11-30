import type { Mode, TracewayImagePolicy } from "@tracewayapp/core";
import { debugLog, guarded, setupWarning } from "@tracewayapp/core";
import type {
  NativeReplayOptions,
  NativeReplaySettings,
  TracewayNativeModule,
} from "../platform.js";

export interface ReplayApplyOptions {
  maskAllInputs: boolean;
  images: TracewayImagePolicy;
  /** Whether this session falls inside `replay.sessionSampleRate`; sessions outside it never stream. */
  sessionSampled: boolean;
  maxAgeMs: number;
}

const STATS_INTERVAL_MS = 30_000;

/**
 * Runs the native recorder (the wireframe replay of the Traceway Android and iOS SDKs) according to the replay
 * mode the JavaScript side decides: `stream` uploads the session as consecutive segments, `buffer` keeps the
 * last frames on the device until a trigger or capture flushes them, `off` stops recording and forgets them.
 *
 * The recording, its segments, their upload to `/api/recordings` and its budgets all stay in native code; this
 * class only tells it the session, the settings and when to upload a clip. Without the native module (Expo Go)
 * every call does nothing and the mode stays `off`.
 */
export class NativeReplayController {
  private started = false;
  private starting: Promise<boolean> | null = null;
  private stopped = false;
  private mode: Mode = "off";
  private settings: NativeReplaySettings | null = null;
  private sessionId: string | null = null;
  private screen: string | null = null;
  private lastStats: Record<string, number> = {};
  private lastStatsAt = 0;

  constructor(
    private readonly native: TracewayNativeModule | null,
    private readonly options: NativeReplayOptions,
  ) {}

  /** Whether a recorder exists in this build of the app. */
  available(): boolean {
    return this.native !== null;
  }

  /** The mode the recorder runs in: `off` until it has started, and without the native module. */
  currentMode(): Mode {
    return this.started ? this.mode : "off";
  }

  start(): Promise<boolean> {
    if (this.starting) return this.starting;
    const native = this.native;
    if (!native) {
      const text =
        "session replay needs the native module of @tracewayapp/react-native, which this build of the app does not have (Expo Go, or a build made before the package was installed): telemetry is sent, the screen is not recorded";
      // In development the missing module is a setup step to do; a release build says it only when asked.
      if ((globalThis as { __DEV__?: boolean }).__DEV__ === true) setupWarning(text);
      else debugLog(text);
      return (this.starting = Promise.resolve(false));
    }
    this.stopped = false;
    this.starting = settled(() => native.replayStart(this.options), false)
      .then((ok) => ok === true)
      .then((ok) => {
        if (this.stopped) return false;
        this.started = ok;
        if (!ok) {
          debugLog("the native replay recorder did not start; the screen is not recorded");
          return false;
        }
        // What was decided while it started.
        this.push(() => native.replaySetScreen(this.screen));
        this.push(() => native.replaySetSession(this.sessionId));
        if (this.settings) {
          const settings = this.settings;
          this.push(() => native.replayApply(settings));
        }
        return true;
      });
    return this.starting;
  }

  apply(mode: Mode, options: ReplayApplyOptions): void {
    this.mode = mode === "stream" && !options.sessionSampled ? "buffer" : mode;
    const settings: NativeReplaySettings = {
      mode,
      maxAgeMs: options.maxAgeMs,
      sessionSampled: options.sessionSampled,
      maskAllInputs: options.maskAllInputs,
      images: options.images,
    };
    const previous = this.settings;
    this.settings = settings;
    if (
      previous &&
      previous.mode === settings.mode &&
      previous.maxAgeMs === settings.maxAgeMs &&
      previous.sessionSampled === settings.sessionSampled &&
      previous.maskAllInputs === settings.maskAllInputs &&
      previous.images === settings.images
    )
      return;
    if (this.started) this.push(() => this.native!.replayApply(settings));
  }

  /** The session recorded from now on; null when none is open. */
  setSession(sessionId: string | null): void {
    if (this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    // The recorder counts per session: what was last read is the session before's, and is read again.
    this.lastStats = {};
    this.lastStatsAt = 0;
    if (this.started) this.push(() => this.native!.replaySetSession(sessionId));
  }

  /** The screen name the recording's frames carry. */
  setScreen(name: string | null): void {
    if (this.screen === name) return;
    this.screen = name;
    if (this.started) this.push(() => this.native!.replaySetScreen(name));
  }

  /**
   * Uploads the last `lookbackMs` of the recording: as the clip of `exceptionId` when given, else as part of the
   * session. Returns whether the recorder was asked to; whether it had frames is known only later (`flushed`).
   * `fatal` has the native side store the clip before the process can die.
   */
  flush(lookbackMs: number, exceptionId?: string, fatal = false): boolean {
    if (!this.started || this.mode === "off") return false;
    // Called here, not a microtask later: a fatal error's clip is on its way to native code before the
    // handler that ends the process runs.
    this.flushed = settled(
      () => this.native!.replayFlush(lookbackMs, exceptionId ?? null, fatal),
      false,
    ).then((ok) => ok === true);
    return true;
  }

  /** Whether the last `flush` made a clip. */
  flushed: Promise<boolean> = Promise.resolve(false);

  /** The recorder's counters as last read (`traceway.collection.*`, `traceway.replay.*`). */
  stats(): Record<string, number> {
    if (this.started && Date.now() - this.lastStatsAt > STATS_INTERVAL_MS)
      void this.refreshStats();
    return this.lastStats;
  }

  refreshStats(): Promise<Record<string, number>> {
    if (!this.started) return Promise.resolve(this.lastStats);
    this.lastStatsAt = Date.now();
    const session = this.sessionId;
    return settled<Record<string, number> | null>(
      () => this.native!.replayStats(),
      null,
    ).then((stats) => {
      // An answer that arrives after the session changed counts the one before.
      if (!stats || typeof stats !== "object" || session !== this.sessionId)
        return this.lastStats;
      const numbers: Record<string, number> = {};
      for (const [key, value] of Object.entries(stats))
        if (typeof value === "number" && Number.isFinite(value))
          numbers[key] = value;
      return (this.lastStats = numbers);
    });
  }

  /** Settles when the clips being assembled were sent or given up, or after `timeoutMs`. */
  drain(timeoutMs: number): Promise<void> {
    if (!this.started) return Promise.resolve();
    return settled(() => this.native!.replayDrain(timeoutMs), false).then(
      () => undefined,
    );
  }

  stop(): void {
    this.stopped = true;
    this.starting = null;
    if (this.started) this.push(() => this.native!.replayStop());
    this.started = false;
    this.settings = null;
  }

  private push(call: () => void): void {
    guarded("replay", call);
  }
}

/** What a native call answers; `fallback` when it throws or rejects. The call itself is made at once. */
function settled<T>(call: () => Promise<T> | T, fallback: T): Promise<T> {
  try {
    return Promise.resolve(call()).catch(() => fallback);
  } catch {
    return Promise.resolve(fallback);
  }
}
