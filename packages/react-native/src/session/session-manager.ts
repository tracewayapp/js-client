import { generateUUID, guarded } from "@tracewayapp/core";
import type { KeyValueStore } from "../storage.js";

export const DEFAULT_SESSION_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 30_000;
const PERSIST_INTERVAL_MS = 5_000;

export interface SessionInfo {
  id: string;
  startedAtMs: number;
}

export interface SessionManagerOptions {
  store: KeyValueStore;
  storeKey: string;
  onStart(session: SessionInfo, resumed: boolean): void;
  /** `earlierRun`: a session a previous run of the app left open, ended at its last activity. */
  onEnd(session: SessionInfo, endedAtMs: number, earlierRun: boolean): void;
  /** Whether the app is in the foreground, where being open counts as activity without a tap source. */
  foreground(): boolean;
  inactivityMs?: number;
  maxDurationMs?: number;
  now?: () => number;
}

interface Stored {
  id: string;
  startedAtMs: number;
  lastActivityMs: number;
}

/**
 * One session per app run, as on the Android and iOS SDKs: it ends after `inactivityMs` without activity or
 * `maxDurationMs` in all. A restart of the app or a return from the background inside the inactivity window
 * continues the same session. A session an earlier run left open (the app was killed in the background, as most
 * mobile sessions end) and that is over by the next start is ended first, at its last activity; then the next
 * one starts.
 */
export class SessionManager {
  private session: SessionInfo | null = null;
  private lastActivityMs = 0;
  private lastPersistMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private readonly inactivityMs: number;
  private readonly maxDurationMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SessionManagerOptions) {
    const timeout = options.inactivityMs;
    this.inactivityMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_SESSION_TIMEOUT_MS;
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.open();
    this.timer = setInterval(
      () =>
        guarded("session", () => {
          // Without a tap source the app being open is the user's activity.
          if (this.options.foreground()) this.markActivity();
          else this.check();
        }),
      CHECK_INTERVAL_MS,
    );
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
    this.persist(true);
    this.session = null;
  }

  current(): SessionInfo | null {
    return this.session;
  }

  currentId(): string | null {
    return this.session?.id ?? null;
  }

  /** The user did something: an expired session is replaced first. */
  markActivity(): void {
    if (!this.started) return;
    this.check();
    if (!this.session) this.open();
    this.lastActivityMs = this.now();
    this.persist(false);
  }

  /**
   * The app went to the background: the user was in it until now, which is the session's last activity and, if
   * the app is not opened again in time, its end.
   */
  leave(): void {
    if (!this.started) return;
    this.check();
    if (!this.session) return;
    this.lastActivityMs = this.now();
    this.persist(true);
  }

  /** The app came back to the foreground: the same session inside the inactivity window, else its successor. */
  resume(): void {
    this.markActivity();
  }

  /** Ends an expired session. The next activity starts its successor. */
  check(): void {
    const current = this.session;
    if (!current) return;
    const now = this.now();
    const idle = now - this.lastActivityMs >= this.inactivityMs;
    const tooLong = now - current.startedAtMs >= this.maxDurationMs;
    if (!idle && !tooLong) return;
    this.session = null;
    this.options.store.set(this.options.storeKey, null);
    this.options.onEnd(current, idle ? this.lastActivityMs : now, false);
  }

  private open(): void {
    const now = this.now();
    const stored = this.read();
    let resumed = false;
    if (stored) {
      if (
        now - stored.lastActivityMs < this.inactivityMs &&
        now - stored.startedAtMs < this.maxDurationMs
      ) {
        this.session = { id: stored.id, startedAtMs: stored.startedAtMs };
        resumed = true;
      } else {
        this.options.store.set(this.options.storeKey, null);
        const endedAtMs = Math.max(
          stored.startedAtMs,
          Math.min(stored.lastActivityMs, stored.startedAtMs + this.maxDurationMs),
        );
        guarded("session", () =>
          this.options.onEnd(
            { id: stored.id, startedAtMs: stored.startedAtMs },
            endedAtMs,
            true,
          ),
        );
      }
    }
    if (!resumed) this.session = { id: generateUUID(), startedAtMs: now };
    this.lastActivityMs = now;
    this.persist(true);
    this.options.onStart(this.session!, resumed);
  }

  private read(): Stored | null {
    try {
      const raw = this.options.store.get(this.options.storeKey);
      if (!raw) return null;
      const stored = JSON.parse(raw) as Partial<Stored>;
      if (
        typeof stored.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stored.id) ||
        !Number.isFinite(stored.startedAtMs) ||
        !Number.isFinite(stored.lastActivityMs)
      )
        return null;
      return stored as Stored;
    } catch {
      return null;
    }
  }

  private persist(force: boolean): void {
    if (!this.session) return;
    const now = this.now();
    if (!force && now - this.lastPersistMs < PERSIST_INTERVAL_MS) return;
    this.lastPersistMs = now;
    this.options.store.set(
      this.options.storeKey,
      JSON.stringify({
        id: this.session.id,
        startedAtMs: this.session.startedAtMs,
        lastActivityMs: this.lastActivityMs,
      } satisfies Stored),
    );
  }
}
