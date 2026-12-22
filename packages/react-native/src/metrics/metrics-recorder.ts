import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import type {
  ControlState,
  MetricBatch,
  MetricDims,
  MetricResource,
} from "@tracewayapp/core";
import {
  MetricAggregator,
  encodeMetrics,
  guarded,
  unitHash,
} from "@tracewayapp/core";
import { hrTimeToMs } from "../pipeline.js";
import { utf8Length } from "../utf8.js";

/** The resource attributes a metrics payload carries: its dimensions, never a session, user or instance id. */
const RESOURCE_DIMENSIONS = [
  "service.name",
  "service.version",
  "deployment.environment.name",
  "os.name",
  "os.major",
  "device.form_factor",
  "device.class",
  "traceway.sdk.name",
  "traceway.sdk.version",
];
/** The server refuses a larger body (64 KiB). */
const MAX_BODY_BYTES = 60 * 1024;
const MAX_HOSTS = 20;
const MAX_CUSTOM_DIMENSIONS = 2;
const MAX_DIMENSION_LENGTH = 64;
const MIN_FLUSH_SECONDS = 30;
const OVERFLOW_VALUE = "other";
const DAY_MS = 86_400_000;
const CUSTOM_NAME = /^[a-z][a-z0-9_.]{0,62}$/;
const RESERVED_PREFIX = /^(browser|app|traceway|custom)\./;
const GLOBAL_DIMENSION_KEY = /^[a-z][a-z0-9_]{0,31}$/;

export interface MetricsRecorderDeps {
  control: ControlState;
  sessionId(): string | null;
  resource(): Record<string, unknown>;
  /**
   * Posts an OTLP/HTTP JSON metrics payload. `again` gives the body for an attempt after the first: the server
   * corrects the device clock from the payload's send time and refuses a second copy only of a marked resend.
   */
  send(body: string, again: () => string): Promise<unknown>;
  scope: { name: string; version: string };
  dimensions?: Record<string, string>;
  /**
   * Where the day's user record is kept, when it outlives the run of the app. Without it no user is counted:
   * every start would count the user again.
   */
  storage?: { get(): string | null; set(value: string): void };
  /** The installation's id, for sampling users; it never leaves in a metrics payload. */
  installationId?: () => string;
  now?: () => number;
}

/** What went wrong for a user, as `app.user.affected{issue}` names it. */
export type UserIssue = "crash" | "failed_request";

/**
 * The device's aggregates, with the metric names of the Android and iOS SDKs: sessions (`app.session`), users and
 * the users something went wrong for (`app.user`, `app.user.affected`), fatal JavaScript errors (`app.crash`),
 * requests by host (`app.request.duration`, `app.request.failed`, `app.request.bytes`) and the app's own
 * `metric()` and `count()`. They are uploaded every `metrics.flushSeconds`, when the app goes to the background
 * and when a session ends, whatever the mode of the events they were measured from. Sampled per session; users
 * are sampled per installation.
 */
export class MetricsRecorder {
  private readonly aggregator: MetricAggregator;
  private readonly dimensions = new Map<string, string>();
  private readonly hosts = new Set<string>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private batchRate = 0;
  private countedSession: string | null = null;
  private userDay: { day: number; seen: string[] } | null = null;
  private readonly uploads = new Set<Promise<void>>();

  constructor(private readonly deps: MetricsRecorderDeps) {
    this.now = deps.now ?? Date.now;
    this.aggregator = new MetricAggregator({ now: this.now });
    for (const [key, value] of Object.entries(deps.dimensions ?? {}))
      this.setDimension(key, value);
  }

  start(): void {
    this.running = true;
    this.batchRate = this.deps.control.metrics()?.sampleRate ?? 0;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * The settings changed. A payload states one sample rate, which the server weights all of it by, so what was
   * recorded under the previous rate is uploaded before the new one counts; a rate of 0 discards it.
   */
  configure(): void {
    const rate = this.deps.control.metrics()?.sampleRate ?? 0;
    if (rate !== this.batchRate) {
      if (rate > 0) this.flush();
      else this.aggregator.drain();
      this.batchRate = rate;
    }
    if (this.running) this.schedule();
  }

  /**
   * Counts the installation once per UTC day, and once per day for each thing that went wrong for it, so "users
   * affected" is a ratio of two counters and no id leaves the device.
   */
  private user(issue?: UserIssue): void {
    const settings = this.deps.control.metrics();
    const storage = this.deps.storage;
    const installation = this.deps.installationId?.();
    if (!settings || !storage || !installation) return;
    if (unitHash(installation) >= settings.sampleRate) return;
    const day = Math.floor(this.now() / DAY_MS);
    const wanted = issue ? ["user", issue] : ["user"];
    if (this.userDay?.day === day && wanted.every((name) => this.userDay!.seen.includes(name)))
      return;
    let seen: string[] = [];
    try {
      const record = JSON.parse(storage.get() ?? "null") as { d?: unknown; i?: unknown } | null;
      if (record && record.d === day && Array.isArray(record.i)) seen = record.i.map(String);
    } catch {
      // A record this SDK cannot read starts the day again.
    }
    const added = wanted.filter((name) => !seen.includes(name));
    seen = [...seen, ...added];
    if (added.length > 0) storage.set(JSON.stringify({ d: day, i: seen }));
    this.userDay = { day, seen };
    for (const name of added) {
      if (name === "user") this.aggregator.count("app.user");
      else this.aggregator.count("app.user.affected", 1, { issue: name });
    }
  }

  /** A fatal JavaScript error: in a release build React Native ends the app after it. */
  crash(): void {
    guarded("metrics", () => this.user("crash"));
    if (this.active()) this.aggregator.count("app.crash");
  }

  /** Counts the session once; a session resumed from an earlier run was counted by that run. */
  sessionStarted(id: string, resumed = false): void {
    guarded("metrics", () => this.user());
    if (this.countedSession === id) return;
    this.countedSession = id;
    if (resumed || !this.active(id)) return;
    this.aggregator.count("app.session");
  }

  /** A traced request ended. */
  onRequest(span: ReadableSpan): void {
    const address = span.attributes["server.address"];
    if (typeof address !== "string" || !address) return;
    const status = span.attributes["http.response.status_code"];
    const failed =
      span.attributes["error.type"] !== undefined &&
      !(typeof status === "number" && status > 0 && status < 500);
    if (failed) guarded("metrics", () => this.user("failed_request"));
    if (!this.active()) return;
    let host = address.toLowerCase().slice(0, MAX_DIMENSION_LENGTH);
    if (!this.hosts.has(host)) {
      if (this.hosts.size >= MAX_HOSTS) host = OVERFLOW_VALUE;
      else this.hosts.add(host);
    }
    const dims = { host };
    this.aggregator.observe(
      "app.request.duration",
      hrTimeToMs(span.duration),
      dims,
      "ms",
    );
    this.aggregator.ratio("app.request.failed", failed ? 1 : 0, 1, dims);
    const bytes = span.attributes["http.response.body.size"];
    if (typeof bytes === "number" && bytes >= 0)
      this.aggregator.observe("app.request.bytes", bytes, dims, "By");
  }

  metric(
    name: string,
    value: number,
    dims?: Record<string, string | number | boolean>,
  ): void {
    if (!this.isCustomName(name) || !this.active()) return;
    this.aggregator.observe(name, value, this.customDims(dims));
  }

  count(
    name: string,
    n = 1,
    dims?: Record<string, string | number | boolean>,
  ): void {
    if (!this.isCustomName(name) || !this.active()) return;
    this.aggregator.count(name, n, this.customDims(dims));
  }

  /** A dimension on every metric from now on; null removes it. Two keys at most. */
  setDimension(key: string, value: string | null): void {
    if (typeof key !== "string") return;
    if (value === null || value === undefined) {
      if (this.dimensions.has(key)) {
        this.flush();
        this.dimensions.delete(key);
      }
      return;
    }
    if (
      !GLOBAL_DIMENSION_KEY.test(key) ||
      (!this.dimensions.has(key) &&
        this.dimensions.size >= MAX_CUSTOM_DIMENSIONS)
    )
      return;
    const text = String(value).slice(0, MAX_DIMENSION_LENGTH);
    if (this.dimensions.get(key) === text) return;
    // A payload states its dimensions once: what was measured under the old value leaves first.
    this.flush();
    this.dimensions.set(key, text);
  }

  /** Uploads what was collected. */
  flush(): void {
    const batch = this.aggregator.drain();
    if (!batch || !(this.batchRate > 0) || !this.deps.control.metrics()) return;
    guarded("metrics", () => this.sendBatch(batch));
  }

  /** Settles when the uploads started so far have an answer. */
  async settled(): Promise<void> {
    await Promise.all([...this.uploads]);
  }

  private active(session?: string): boolean {
    const settings = this.deps.control.metrics();
    if (!settings) return false;
    const id = session ?? this.deps.sessionId();
    if (!id) return false;
    return unitHash(id) < settings.sampleRate;
  }

  private isCustomName(name: unknown): name is string {
    return (
      typeof name === "string" &&
      CUSTOM_NAME.test(name) &&
      !RESERVED_PREFIX.test(name)
    );
  }

  private customDims(
    dims?: Record<string, string | number | boolean>,
  ): MetricDims {
    const out: MetricDims = {};
    let count = 0;
    for (const [key, value] of Object.entries(dims ?? {})) {
      if (count >= MAX_CUSTOM_DIMENSIONS) break;
      if (!GLOBAL_DIMENSION_KEY.test(key) || value == null) continue;
      out[key] = String(value).slice(0, MAX_DIMENSION_LENGTH);
      count++;
    }
    return out;
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const settings = this.deps.control.metrics();
    if (!this.running || !settings) return;
    const seconds = Math.max(MIN_FLUSH_SECONDS, settings.flushSeconds);
    this.timer = setTimeout(
      () =>
        guarded("metrics", () => {
          this.timer = null;
          this.flush();
          this.schedule();
        }),
      seconds * 1000,
    );
  }

  private sendBatch(batch: MetricBatch): void {
    const all = guarded("metrics", () => this.deps.resource(), {});
    const resource: MetricResource = {
      "traceway.metrics": "aggregated",
      "traceway.sample_rate": this.batchRate,
      "traceway.sent_at": this.now(),
      "traceway.batch_id": batchId(),
    };
    for (const key of RESOURCE_DIMENSIONS) {
      const value = all[key];
      if (typeof value === "string" && value) resource[key] = value;
    }
    for (const [key, value] of this.dimensions) resource[`custom.${key}`] = value;
    const payload = encodeMetrics(batch, resource, this.deps.scope);
    const body = JSON.stringify(payload);
    if (utf8Length(body) > MAX_BODY_BYTES) {
      // A payload over the server's limit is sent as two; a single cell that is too large is dropped.
      const cells = batch.histograms.length + batch.sums.length;
      if (cells < 2) return;
      const half = Math.ceil(cells / 2);
      const cut = Math.min(half, batch.histograms.length);
      this.sendBatch({
        ...batch,
        histograms: batch.histograms.slice(0, cut),
        sums: batch.sums.slice(0, half - cut),
      });
      this.sendBatch({
        ...batch,
        histograms: batch.histograms.slice(cut),
        sums: batch.sums.slice(half - cut),
      });
      return;
    }
    // As the browser's recorder does for its one resend: the payload states the time of this attempt, and that
    // it is not the first.
    const again = (): string => {
      const { attributes } = (
        payload.resourceMetrics as Array<{
          resource: { attributes: Array<{ key: string; value: unknown }> };
        }>
      )[0]!.resource;
      for (const attribute of attributes)
        if (attribute.key === "traceway.sent_at") attribute.value = { doubleValue: this.now() };
      if (!attributes.some((attribute) => attribute.key === "traceway.retry"))
        attributes.push({ key: "traceway.retry", value: { boolValue: true } });
      return JSON.stringify(payload);
    };
    const sent = Promise.resolve()
      .then(() => this.deps.send(body, again))
      .then(
        () => undefined,
        () => undefined,
      );
    this.uploads.add(sent);
    void sent.finally(() => this.uploads.delete(sent));
  }
}

function batchId(): string {
  let id = "";
  for (let i = 0; i < 32; i++) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}
