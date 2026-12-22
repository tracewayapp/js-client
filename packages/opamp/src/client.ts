import type {
  AgentConfigObject,
  AgentToServer,
  AttributeValue,
  ServerToAgent,
} from "./messages.js";
import {
  decodeServerToAgent,
  encodeAgentToServer,
  RemoteConfigStatus,
  ServerErrorType,
  ServerToAgentFlags,
} from "./messages.js";

export interface AgentDescription {
  identifying: Record<string, AttributeValue>;
  nonIdentifying: Record<string, AttributeValue>;
}

export interface RemoteConfig {
  configMap: Record<string, AgentConfigObject>;
  configHash: Uint8Array;
}

export type ApplyResult =
  { applied: true } | { applied: false; errorMessage: string };

export interface OpampClientOptions {
  /** The server's OpAMP endpoint, e.g. https://cloud.tracewayapp.com/api/otel/v1/opamp. */
  endpoint: string;
  headers?: Record<string, string>;
  instanceUid: Uint8Array;
  capabilities: number;
  customCapabilities?: string[];
  /** Read on every poll: the client sends its full state each time, so a stateless server can answer. */
  describe: () => AgentDescription;
  onRemoteConfig: (config: RemoteConfig) => ApplyResult;
  /** Hash of the config applied on an earlier page, so the server does not resend what is already in effect. */
  appliedConfigHash?: Uint8Array;
  onHeartbeatChange?: (seconds: number) => void;
  onInstanceUidChange?: (uid: Uint8Array) => void;
  /** Called once when the server rejects the credentials; the client stops polling. */
  onUnauthorized?: () => void;
  /** A server without OpAMP (404, 405, 501): the client stops polling. */
  onUnsupported?: () => void;
  /** Fetch failed, including a missing CORS preflight on older cross-origin servers. */
  onUnavailable?: () => void;
  onConnected?: () => void;
  defaultPollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

const MIN_POLL_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const FIRST_BACKOFF_MS = 30_000;
/** A poll the server's answer asks for at once: reporting an applied config, then its full state. */
const MAX_IMMEDIATE_POLLS = 2;

export function uuidString(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sameBytes(
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * An OpAMP client for the plain-HTTP transport: it polls, applies the remote
 * config the server offers and reports the result on the next poll. Polling
 * follows the server's heartbeat interval, backs off on errors and honours
 * Retry-After; a 413 is not retried and a 401/403 stops the client.
 */
export class OpampHttpClient {
  private uid: Uint8Array;
  private sequenceNum = 0;
  private status: AgentToServer["remoteConfigStatus"];
  private intervalMs: number;
  private backoffMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private stopped = true;
  private lastPollAt = 0;
  /** Polls made at once since the last one that waited for the interval. */
  private immediatePolls = 0;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpampClientOptions) {
    this.uid = options.instanceUid;
    this.intervalMs = Math.max(
      options.defaultPollIntervalMs ?? 300_000,
      MIN_POLL_INTERVAL_MS,
    );
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    if (options.appliedConfigHash?.length) {
      this.status = {
        lastRemoteConfigHash: options.appliedConfigHash,
        status: RemoteConfigStatus.Applied,
      };
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    this.controller?.abort();
    this.controller = null;
    this.inFlight = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  pollIntervalMs(): number {
    return this.intervalMs;
  }

  millisSinceLastPoll(): number {
    return this.lastPollAt === 0 ? Infinity : Date.now() - this.lastPollAt;
  }

  /** Polls now unless a poll is running or the client is backing off after an error. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (this.backoffMs > 0 && this.timer !== null) return Promise.resolve();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.inFlight = this.exchange(controller).finally(() => {
      // A restart may already have another poll in progress.
      if (this.controller === controller) {
        this.controller = null;
        this.inFlight = null;
      }
    });
    return this.inFlight;
  }

  /** Polls with the current description even if a poll is under way, e.g. right after a targeting attribute changed. */
  async refresh(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    await this.poll();
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.poll();
      },
      // Browsers run a delay over 2^31 - 1 ms at once (a huge Retry-After or heartbeat).
      Math.min(delayMs, 2 ** 31 - 1),
    );
  }

  private async exchange(controller: AbortController): Promise<void> {
    const { signal } = controller;
    // Custom fetch implementations can ignore cancellation, including while reading the body.
    const aborted = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    const timer = setTimeout(
      () => controller.abort(),
      this.options.requestTimeoutMs ?? 10_000,
    );
    try {
      await Promise.race([this.exchangeWithSignal(signal), aborted]);
      if (signal.aborted && this.controller === controller) {
        this.options.onUnavailable?.();
        this.backOff(null);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async exchangeWithSignal(signal: AbortSignal): Promise<void> {
    this.lastPollAt = Date.now();
    let agentDescription: AgentToServer["agentDescription"];
    try {
      agentDescription = this.options.describe();
    } catch {
      // The app's description, not the server, failed: no reason to give up on the server.
      this.backOff(null);
      return;
    }
    let response: Response;
    try {
      response = await this.send(
        {
          instanceUid: this.uid,
          sequenceNum: this.sequenceNum++,
          agentDescription,
          capabilities: this.options.capabilities,
          remoteConfigStatus: this.status,
          customCapabilities: this.options.customCapabilities,
        },
        signal,
      );
    } catch {
      if (signal.aborted) return;
      this.options.onUnavailable?.();
      this.backOff(null);
      return;
    }

    if (signal.aborted) return;
    if (
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501
    ) {
      this.stop();
      this.options.onUnsupported?.();
      return;
    }
    if (response.status === 401 || response.status === 403) {
      this.stop();
      this.options.onUnauthorized?.();
      return;
    }
    if (response.status === 413) {
      this.backoffMs = 0;
      this.schedule(this.intervalMs);
      return;
    }
    let message: ServerToAgent | null = null;
    try {
      message = decodeServerToAgent(
        new Uint8Array(await response.arrayBuffer()),
      );
    } catch {
      message = null;
    }
    if (signal.aborted) return;
    if (
      response.status === 429 ||
      response.status >= 500 ||
      message?.errorResponse?.type === ServerErrorType.Unavailable
    ) {
      const header = Number(response.headers.get("Retry-After"));
      const retryAfter =
        Number.isFinite(header) && header > 0
          ? header * 1000
          : (message?.errorResponse?.retryAfterMs ?? null);
      this.backOff(retryAfter);
      return;
    }
    if (!response.ok || !message) {
      this.backOff(null);
      return;
    }
    if (this.stopped) return;
    this.backoffMs = 0;
    const applied = this.handle(message);
    if (applied && !this.stopped) this.options.onConnected?.();
  }

  private handle(message: ServerToAgent): boolean {
    if (message.newInstanceUid?.length === 16) {
      this.uid = message.newInstanceUid;
      this.options.onInstanceUidChange?.(this.uid);
    }
    if (message.heartbeatIntervalSeconds) {
      const next = Math.max(
        message.heartbeatIntervalSeconds * 1000,
        MIN_POLL_INTERVAL_MS,
      );
      if (next !== this.intervalMs) {
        this.intervalMs = next;
        this.options.onHeartbeatChange?.(message.heartbeatIntervalSeconds);
      }
    }

    let reportNow = false;
    let applied = true;
    if (
      message.remoteConfig &&
      !sameBytes(
        message.remoteConfig.configHash,
        this.status?.lastRemoteConfigHash,
      )
    ) {
      let result: ApplyResult;
      try {
        result = this.options.onRemoteConfig(message.remoteConfig);
      } catch (err) {
        result = {
          applied: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
      applied = result.applied;
      this.status = result.applied
        ? {
            lastRemoteConfigHash: message.remoteConfig.configHash,
            status: RemoteConfigStatus.Applied,
          }
        : {
            lastRemoteConfigHash: message.remoteConfig.configHash,
            status: RemoteConfigStatus.Failed,
            errorMessage: result.errorMessage,
          };
      reportNow = true;
    }
    // The server answers a poll it cannot evaluate with ReportFullState; this client always sends its full state,
    // so it only needs to poll again. A freshly applied config is reported straight away for the same reason.
    // Twice in a row at most: a server that asks every time, or offers a config with another hash every time,
    // would otherwise be polled as fast as it answers, by every client.
    if (
      (reportNow ||
        (message.flags & ServerToAgentFlags.ReportFullState) !== 0) &&
      this.immediatePolls++ < MAX_IMMEDIATE_POLLS
    ) {
      this.schedule(0);
      return applied;
    }
    this.immediatePolls = 0;
    this.schedule(this.intervalMs);
    return applied;
  }

  private backOff(retryAfterMs: number | null): void {
    this.backoffMs =
      retryAfterMs ??
      Math.min(
        this.backoffMs > 0 ? this.backoffMs * 2 : FIRST_BACKOFF_MS,
        MAX_BACKOFF_MS,
      );
    this.schedule(Math.max(this.backoffMs, 1_000));
  }

  private send(message: AgentToServer, signal: AbortSignal): Promise<Response> {
    return this.fetchImpl(this.options.endpoint, {
      method: "POST",
      signal,
      headers: {
        ...this.options.headers,
        "Content-Type": "application/x-protobuf",
        "OpAMP-Instance-UID": uuidString(this.uid),
      },
      body: encodeAgentToServer(message) as BodyInit,
    });
  }
}
