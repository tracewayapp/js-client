import { generateUUID } from "@tracewayapp/core";
import { pageAttributes } from "../default-attributes.js";
import {
  DEFAULT_INACTIVITY_MS,
  DEFAULT_MAX_DURATION_MS,
  SessionLifecycle,
} from "../session-lifecycle.js";
import {
  clearStoredSession,
  readStoredSession,
  writeStoredSession,
} from "../session-store.js";

const ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "scroll",
  "touchstart",
] as const;
const ACTIVITY_THROTTLE_MS = 1_000;

export interface SessionInfo {
  id: string;
  startedAtMs: number;
  /** Entry URL, path and referrer for the whole session, or null when it started unreported. */
  entry: Record<string, string> | null;
}

export interface SessionManagerOptions {
  storeKey: string;
  reportingEnabled?(): boolean;
  onStart(session: SessionInfo, resumed: boolean): void;
  onEnd(session: SessionInfo, endedAtMs: number, unloading: boolean): void;
  /** The page was hidden: the browser may freeze or discard it without a pagehide. */
  onHidden(): void;
  onVisible(): void;
  inactivityMs?: number;
  maxDurationMs?: number;
}

/**
 * One session per tab, as in 1.x: it ends after 15 minutes without activity
 * or 60 minutes in total, and the next page of the same tab continues it.
 * Activity is any input, so sessions work whether or not replay is recording.
 */
export class SessionManager {
  private session: SessionInfo | null = null;
  private segmentIndex = 0;
  private lifecycle: SessionLifecycle | null = null;
  private lastActivityPersistMs = 0;
  private boundActivity = () => this.markActivity();

  constructor(private readonly options: SessionManagerOptions) {}

  start(): void {
    if (typeof window === "undefined") return;
    const lastActivityMs = this.open();
    this.lifecycle = new SessionLifecycle({
      startedAtMs: this.session!.startedAtMs,
      lastActivityMs,
      inactivityMs: this.options.inactivityMs,
      maxDurationMs: this.options.maxDurationMs,
      onSessionEnd: (endedAtMs) => this.end(endedAtMs, false),
      onUnloading: () => this.close(),
      onSessionRestart: () => this.restart(),
      onSoftFlush: () => {
        this.persist(Date.now());
        this.options.onHidden();
      },
      onResume: () => {
        this.persist();
        this.options.onVisible();
      },
    });
    this.lifecycle.install();
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, this.boundActivity, {
        passive: true,
        capture: true,
      });
    }
  }

  close(): void {
    const expired = this.lifecycle?.expiredAt();
    this.end(expired ?? Date.now(), true, expired != null);
  }

  stop(): void {
    this.lifecycle?.uninstall();
    this.lifecycle = null;
    if (typeof window !== "undefined") {
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, this.boundActivity, {
          capture: true,
        });
      }
    }
  }

  /** The open session's id; null between an inactivity end and the next activity. */
  currentId(): string | null {
    return this.session?.id ?? null;
  }

  current(): SessionInfo | null {
    return this.session;
  }

  nextSegmentIndex(): number {
    const index = this.segmentIndex++;
    // The browser may discard a hidden page without a pagehide, and the next page continues only a session
    // stored as closed: an index taken while hidden (the segment a hidden tab uploads, one that rotates there)
    // must not store it as open again.
    this.persist(
      typeof document !== "undefined" && document.visibilityState === "hidden"
        ? Date.now()
        : undefined,
    );
    return index;
  }

  markActivity(): void {
    const now = Date.now();
    if (now - this.lastActivityPersistMs < ACTIVITY_THROTTLE_MS && this.session)
      return;
    this.lastActivityPersistMs = now;
    this.lifecycle?.markActivity();
  }

  private open(): number {
    const now = Date.now();
    const stored = readStoredSession(this.options.storeKey);
    const inactivity = this.options.inactivityMs ?? DEFAULT_INACTIVITY_MS;
    const maxDuration = this.options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    // Independent signals keep a correlation id even with reporting off.
    // Opting in starts on this page and cannot publish an earlier entry.
    const reporting = this.options.reportingEnabled?.() !== false;
    const resumable =
      stored !== null &&
      (!reporting || stored.entry !== null) &&
      stored.closedAtMs !== undefined &&
      stored.lastActivityMs <= now &&
      now - stored.lastActivityMs < inactivity &&
      now - stored.startedAtMs < maxDuration;

    this.session = {
      id: resumable ? stored.id : generateUUID(),
      startedAtMs: resumable ? stored.startedAtMs : now,
      entry: !reporting
        ? null
        : resumable && stored.entry
          ? stored.entry
          : pageAttributes(stored?.entry !== null),
    };
    this.segmentIndex = resumable ? stored.segmentIndex : 0;
    this.persist();
    this.options.onStart(this.session, resumable);
    return resumable ? stored.lastActivityMs : now;
  }

  private end(endedAtMs: number, unloading: boolean, expired = false): void {
    if (!this.session) return;
    try {
      this.options.onEnd(this.session, endedAtMs, unloading);
    } finally {
      if (unloading && !expired) this.persist(Date.now());
      else clearStoredSession(this.options.storeKey);
      this.session = null;
    }
  }

  private restart(): void {
    const lastActivityMs = this.open();
    this.lifecycle?.continueFrom(this.session!.startedAtMs, lastActivityMs);
  }

  private persist(closedAtMs?: number): void {
    if (!this.session) return;
    writeStoredSession(this.options.storeKey, {
      ...this.session,
      startedAt: new Date(this.session.startedAtMs).toISOString(),
      lastActivityMs: this.lifecycle?.lastActivity() ?? Date.now(),
      segmentIndex: this.segmentIndex,
      closedAtMs,
    });
  }
}
