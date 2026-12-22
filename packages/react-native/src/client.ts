import { version as packageVersion } from "../package.json";
import { SpanStatusCode } from "@opentelemetry/api";
import type { Tracer } from "@opentelemetry/api";
import type { Logger } from "@opentelemetry/api-logs";
import { SeverityNumber } from "@opentelemetry/api-logs";
import {
  defaultResource,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import type { SdkLogRecord } from "@opentelemetry/sdk-logs";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from "@opentelemetry/sdk-logs";
import type { LogRecordExporter } from "@opentelemetry/sdk-logs";
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type {
  CollectionSettings,
  FieldLookup,
  FiredTrigger,
  Settings,
  SignalName,
  SignalSelector,
  TracewayEndpoints,
  TracewayImagePolicy,
  TriggerAction,
} from "@tracewayapp/core";
import {
  applyOverlay,
  ceilingsFrom,
  ControlState,
  debugLog,
  defaultSettings,
  generateUUID,
  guarded,
  IMAGE_POLICIES,
  parseSettingsDocument,
  resolveEndpoints,
  RingBuffer,
  safeJson,
  setGuardedDebug,
  setupWarning,
  SEVERITIES,
  startOptions,
  traceHeaderUrlPattern,
  TriggerEngine,
  unitHash,
  uuidToBytes,
  uuidv7,
} from "@tracewayapp/core";
import type { AttributeValue, RemoteConfig } from "@tracewayapp/opamp";
import {
  AgentCapabilities,
  OpampHttpClient,
  utf8Decode,
} from "@tracewayapp/opamp";
import { installConsoleCapture } from "./instrumentation/console.js";
import {
  installErrorHandler,
  installRejectionTracker,
} from "./instrumentation/errors.js";
import { installNetworkCapture } from "./instrumentation/network.js";
import {
  activeContext,
  activeInteractionSpan,
  interactionOf,
  type TracewayInteraction,
} from "./interaction.js";
import { MetricsRecorder } from "./metrics/metrics-recorder.js";
import { binaryFetch } from "./otel/binary-fetch.js";
import {
  OtlpHttpSender,
  OtlpLogExporter,
  OtlpSpanExporter,
} from "./otel/transport.js";
import type { BufferedItem, ObservedRecord, RecordSignal } from "./pipeline.js";
import {
  ATTR_EXCEPTION_ID,
  ATTR_LOG_SOURCE,
  ATTR_SESSION_ID,
  ATTR_SESSION_STARTED_AT,
  classifyLog,
  ControlLogProcessor,
  ControlSpanProcessor,
  ErrorLimiter,
  EVENT_ACTION,
  EVENT_CAPTURE_STARTED,
  EVENT_CONFIG_APPLIED,
  EVENT_EXCEPTION,
  EVENT_MESSAGE,
  EVENT_SESSION_END,
  EVENT_SESSION_START,
  EVENT_SESSION_UPDATE,
  EVENT_TRIGGER_FIRED,
  forgetJson,
  recordJson,
  routeTemplate,
  ScreenState,
  severityNumberOf,
  TelemetryRouter,
  type ErrorLimits,
} from "./pipeline.js";
import {
  appState,
  compressesRequestBodies,
  nativeConstants,
  nativeModule,
  onAppState,
  onNativeTap,
  osName,
  osVersion,
  screenInfo,
  viewport,
  type NativeTap,
  type TracewayNativeModule,
} from "./platform.js";
import { NativeReplayController } from "./replay/replay-controller.js";
import { SessionManager, type SessionInfo } from "./session/session-manager.js";
import { MemoryStore, NativeStore, type KeyValueStore } from "./storage.js";
import { utf8Length } from "./utf8.js";

export const SDK_VERSION = packageVersion;
export const SCOPE_NAME = "@tracewayapp/react-native";
const HEALTH_DELAY_MS = 1_000;
const MAX_HEALTH_DELAY_MS = 300_000;
/** A flush hands the whole buffer to the batch processor at once; its default queue of 2048 drops the rest. */
const FLUSH_QUEUE_SIZE = 16_384;
/** A session may upload this much telemetry; replay has the native recorder's own budget. */
const MAX_SESSION_BYTES = 50 * 1024 * 1024;
const MAX_SESSION_EVENTS = 10_000;
/** Marker events an `emit` action may set off through other triggers, one inside the other. */
const MAX_EMIT_DEPTH = 4;
/** Characters of a message or log line (`captureMessage`, `log`), as of a console line. */
const MAX_BODY_CHARS = 16_384;
/** Characters of one attribute value: an exception's message or stack, action data, an address. */
const MAX_ATTRIBUTE_CHARS = 65_536;
/** Bytes of app attributes sent in one OpAMP poll; the server refuses a poll larger than 64 KiB. */
const MAX_DESCRIBED_BYTES = 56 * 1024;

function cut(text: string): string {
  return typeof text === "string" && text.length > MAX_BODY_CHARS
    ? text.slice(0, MAX_BODY_CHARS)
    : text;
}

export const DEFAULT_IGNORE_PATTERNS: Array<string | RegExp> = [
  "Network request failed",
  "Failed to fetch",
  "NetworkError when attempting to fetch resource",
  "Load failed",
  "Network Error",
  "The operation was aborted",
  /timeout/i,
  /status code 4\d{2}/,
  /failed: 4\d{2}/,
];

/**
 * The level of a `log()` line. It sets the OpenTelemetry severity number (trace 1, debug 5, info 9, warn 13,
 * error 17, fatal 21), the numbers the console signal's `minSeverity` compares against.
 */
export type TracewayLogLevel =
  | "trace"
  | "debug"
  | "info"
  | "warn"
  | "error"
  | "fatal";

/** What `beforeCapture` sees of an exception or a message before it is recorded. */
export interface TracewayCapturedError {
  /** What was thrown, or passed to `captureException`; undefined for a message. */
  error?: unknown;
  /** The exception's type (`TypeError`); undefined for a message. */
  type?: string;
  message?: string;
  /** A message from `captureMessage`, not an exception. */
  isMessage: boolean;
  stack?: string;
  /** The attributes it will carry: the app's own and the screen it happened on. */
  attributes: Record<string, unknown>;
}

export interface TracewayReactNativeOptions {
  /** The project token. */
  token?: string;
  /** The Traceway server. Default Traceway Cloud, `https://cloud.tracewayapp.com`. */
  baseUrl?: string;
  /** Collection settings of the app's own, laid over the SDK's defaults and under the server's rules. */
  collection?: CollectionSettings;
  /** Logs what the SDK starts with, drops and fails at, with the app's own `console.warn`. */
  debug?: boolean;
  /** `service.name`. Default: the app's bundle or application id. */
  serviceName?: string;
  /** `service.version`. Default: the version of the installed app. */
  version?: string;
  environment?: string;
  /** Attributes of every session and issue from the start, e.g. `{ "user.id": "42" }`. */
  attributes?: Record<string, string>;
  /** A report whose `Type: message` line matches one of them is dropped. Replaces `DEFAULT_IGNORE_PATTERNS`. */
  ignoreErrors?: Array<string | RegExp>;
  /** Return false to drop an exception or message. */
  beforeCapture?: (exception: TracewayCapturedError) => boolean;

  /** Session replay, recorded by the native Android and iOS SDKs. `false` records nothing. Default true. */
  sessionRecording?: boolean;
  /**
   * The most replay records of the pictures image views show: `off`, `wifi` (on an unmetered connection) or
   * `always`. A ceiling: the lower of it and the `replay.images` setting applies. Default `always`.
   */
  replayImages?: TracewayImagePolicy;
  /** How often the screen is captured at most, per second. Default 5. */
  fps?: number;
  /** Frames the recorder keeps for a clip. Default 150, 30 seconds at 5 a second. */
  maxBufferFrames?: number;
  /** Stream every session's replay and breadcrumbs instead of keeping them for errors. */
  recordAllSessions?: boolean;
  sessions?: boolean;
  baselineSampleRate?: number;
  /** A session ends after this long without activity. Default 15 minutes. */
  sessionTimeoutMs?: number;
  errorLimits?: Partial<ErrorLimits>;

  captureLogs?: boolean;
  captureNetwork?: boolean;
  captureNavigation?: boolean;
  /** Taps, reported by the native module. */
  captureUserActions?: boolean;
  captureMetrics?: boolean;
  metricDimensions?: Record<string, string>;
  /** Promises rejected with nothing handling them (Hermes). Default true. */
  captureUnhandledRejections?: boolean;

  /** Also report every response with status 500 or more as a message issue. */
  captureHttpServerErrors?: boolean;
  /**
   * The URLs whose requests carry the W3C `traceparent` header: a string names the URLs that start with it, and
   * one that names a host (`"https://api.example.com"`) that host only, on any port unless it names one; a RegExp
   * names those it matches. React Native has no origin of its own, so no URL gets the header unless named here.
   */
  propagateTraceHeaderCorsUrls?: Array<string | RegExp>;
  /** `false`: never ask the server for collection settings. */
  remoteConfig?: boolean;
  exportDelayMs?: number;

  /** For tests: where records go instead of the OTLP endpoints. */
  logExporter?: LogRecordExporter;
  spanExporter?: SpanExporter;

  /** @deprecated 1.x names of `propagateTraceHeaderCorsUrls` entries: hosts, without a scheme. */
  distributedTraceHosts?: Array<string | RegExp>;
  /** @deprecated 1.x option; device attributes are always part of the resource. */
  captureDeviceInfo?: boolean;
  /** @deprecated 1.x option, ignored: batches leave after `exportDelayMs`. */
  debounceMs?: number;
  /** @deprecated 1.x option, ignored. */
  retryDelayMs?: number;
  /** @deprecated 1.x option, ignored: `collection.buffer.maxAgeSeconds` is the buffer's window. */
  eventsWindowMs?: number;
  /** @deprecated 1.x option, ignored. */
  eventsMaxCount?: number;
  /** Deprecated and ignored: telemetry is always sent as OTLP. */
  transport?: unknown;
}

interface LocalCapture {
  id: string;
  triggerId: string;
  untilMs: number;
  signals: SignalSelector;
  replay: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectorSet(
  signals: SignalSelector | undefined,
): ReadonlySet<string> | "*" {
  if (!signals || signals.includes("*")) return "*";
  return new Set(signals);
}

/**
 * The React Native client: the browser SDK's OpenTelemetry pipeline (`pipeline.ts`) with React Native's sources of
 * telemetry in front of it and the native recorder of the Traceway Android and iOS SDKs for session replay.
 *
 * Every record passes the same `TelemetryRouter` as in the browser, under the same collection settings
 * (`ControlState`: defaults, the app's `collection`, the server's rules over OpAMP, clamped to the `init()`
 * ceilings) and the same trigger engine, so a rule, trigger or capture means the same on both.
 */
export class TracewayReactNativeClient {
  readonly endpoints: TracewayEndpoints;
  readonly instanceId: string;
  readonly control: ControlState;

  private readonly token: string;
  private readonly options: TracewayReactNativeOptions;
  private readonly ignoreErrors: Array<string | RegExp>;
  private readonly propagateTo: RegExp[];
  private readonly ownUrls: string[];
  private readonly buffer: RingBuffer<BufferedItem>;
  private readonly triggers = new TriggerEngine();
  private readonly store: KeyValueStore;
  private readonly native: TracewayNativeModule | null;
  private readonly sessions: SessionManager;
  private readonly replay: NativeReplayController;
  private readonly errorLimiter: ErrorLimiter;
  private readonly logSender: OtlpHttpSender;
  private readonly spanSender: OtlpHttpSender;
  private readonly metricsSender: OtlpHttpSender;
  private readonly logSink: BatchLogRecordProcessor;
  private readonly spanSink: BatchSpanProcessor;
  private readonly metrics: MetricsRecorder;
  private readonly screen = new ScreenState();
  private globalAttributes: Record<string, string>;
  private router: TelemetryRouter | null = null;
  private logger: Logger | null = null;
  private loggerProvider: LoggerProvider | null = null;
  private tracerProvider: TracerProvider | null = null;
  private undo: Array<() => void> = [];
  private started = false;
  private opamp: OpampHttpClient | null = null;
  private resourceAttributes: Record<string, unknown> = {};
  private appliedConfigHash: Uint8Array | undefined;
  private describeTimer: ReturnType<typeof setTimeout> | null = null;
  private overrideTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private healthDelayMs = HEALTH_DELAY_MS;
  private healthReported = false;
  /** Whether the server has answered (or failed to) since this run started; see runCaptures. */
  private capturesConfirmed = false;
  private savedTriggerProgress = "";
  private savedProgressVersion = -1;
  /** What the exception being recorded was made of, for `beforeCapture`: set right before it is emitted. */
  private thrown: unknown;
  /** The JavaScript error being recorded ends the process: its replay clip is stored before it does. */
  private fatal = false;
  private emitDepth = 0;
  private sessionBytes = 0;
  private sessionEvents = 0;
  private sessionDropped = 0;
  private budgetSession: string | null = null;

  /** `options`, or the deprecated `init("token@https://host", options)`: see `startOptions`. */
  constructor(
    start: TracewayReactNativeOptions | string,
    options?: TracewayReactNativeOptions,
  ) {
    options = startOptions(start, options);
    setGuardedDebug(options.debug === true);
    const token = options.token;
    if (!token)
      throw new Error(
        'init() needs a token, as in init({ token: "YOUR_TOKEN" }): the React Native SDK sends to Traceway only',
      );
    for (const name of [
      "debounceMs",
      "retryDelayMs",
      "eventsWindowMs",
      "eventsMaxCount",
      "captureDeviceInfo",
    ] as const) {
      if (options[name] !== undefined)
        setupWarning(
          `the ${name} option belongs to the 1.x SDK and is ignored: telemetry is sent as OpenTelemetry now`,
        );
    }
    this.token = token;
    this.options = options;
    this.errorLimiter = new ErrorLimiter(options.errorLimits);
    this.endpoints = resolveEndpoints(options.baseUrl);
    this.ownUrls = [
      this.endpoints.logs,
      this.endpoints.traces,
      this.endpoints.metrics,
      this.endpoints.opamp,
      this.endpoints.recordings,
    ].map((url) => url.toLowerCase());
    this.native = nativeModule();
    this.store = this.native ? new NativeStore(this.native) : new MemoryStore();

    const instanceKey = `traceway:instance:${token}`;
    const storedInstanceId = this.store.get(instanceKey);
    this.instanceId =
      storedInstanceId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        storedInstanceId,
      )
        ? storedInstanceId
        : uuidv7();
    if (this.instanceId !== storedInstanceId)
      this.store.set(instanceKey, this.instanceId);
    this.ignoreErrors = Array.isArray(options.ignoreErrors)
      ? options.ignoreErrors
      : DEFAULT_IGNORE_PATTERNS;
    this.globalAttributes = { ...options.attributes };
    this.propagateTo = propagationPatterns(options);

    const local = parseSettingsDocument(
      JSON.stringify(options.collection ?? {}),
    );
    if (
      options.replayImages != null &&
      !IMAGE_POLICIES.includes(options.replayImages)
    )
      setupWarning(
        'replayImages must be "off", "wifi" or "always"; the replay records no pictures',
      );
    this.control = new ControlState(
      applyOverlay(
        defaultSettings({
          recordAllSessions: options.recordAllSessions,
          baselineSampleRate: options.baselineSampleRate,
        }),
        local,
      ),
      ceilingsFrom({
        // Without the native module there is no recorder, whatever the settings ask for.
        sessionRecording:
          options.sessionRecording !== false && this.native !== null,
        captureLogs: options.captureLogs,
        captureNetwork: options.captureNetwork,
        captureNavigation: options.captureNavigation,
        captureUserActions: options.captureUserActions,
        // Browser measurements, which React Native has none of.
        captureWebVitals: false,
        captureResourceTiming: false,
        captureLongTasks: false,
        captureRouteTiming: false,
        captureMetrics: options.captureMetrics,
        sessions: options.sessions,
        replayImages: options.replayImages,
        maskAllInputs:
          (local.replay as { maskAllInputs?: unknown } | null | undefined)
            ?.maskAllInputs === true,
      }),
    );
    const settings = this.control.settings();
    this.buffer = new RingBuffer<BufferedItem>({
      maxBytes: settings.buffer.maxBytes,
      maxAgeMs: settings.buffer.maxAgeSeconds * 1000,
    });
    this.sessions = new SessionManager({
      store: this.store,
      storeKey: `traceway:session:${token}`,
      reportedAttributes: () =>
        this.control.settings().sessions.enabled
          ? Object.fromEntries(
              Object.entries(this.globalAttributes).filter(
                ([, value]) => typeof value === "string",
              ),
            )
          : null,
      inactivityMs: options.sessionTimeoutMs,
      foreground: () => appState() === "active",
      onStart: (session, resumed) => this.onSessionStart(session, resumed),
      onEnd: (session, endedAtMs, earlierRun) =>
        this.onSessionEnd(session, endedAtMs, earlierRun),
    });
    this.replay = new NativeReplayController(this.native, {
      token,
      url: this.endpoints.recordings,
      debug: options.debug === true,
      fps: options.fps,
      maxBufferFrames: options.maxBufferFrames,
    });

    const headers = () => ({ Authorization: `Bearer ${token}` });
    const sender = (url: string) =>
      new OtlpHttpSender(url, headers, undefined, compressesRequestBodies());
    this.logSender = sender(this.endpoints.logs);
    this.spanSender = sender(this.endpoints.traces);
    this.metricsSender = sender(this.endpoints.metrics);
    const exportDelay = options.exportDelayMs ?? 1000;
    this.logSink = new BatchLogRecordProcessor({
      exporter:
        options.logExporter ??
        new OtlpLogExporter(this.logSender, (name) => this.canExportLog(name)),
      scheduledDelayMillis: exportDelay,
      maxQueueSize: FLUSH_QUEUE_SIZE,
    });
    this.spanSink = new BatchSpanProcessor({
      exporter:
        options.spanExporter ??
        new OtlpSpanExporter(this.spanSender, () =>
          this.control.canExport("network"),
        ),
      scheduledDelayMillis: exportDelay,
      maxQueueSize: FLUSH_QUEUE_SIZE,
    });
    this.metrics = new MetricsRecorder({
      control: this.control,
      sessionId: () => this.sessions.currentId(),
      resource: () => this.resourceAttributes,
      send: (body, again) => this.metricsSender.send(body, again),
      scope: { name: SCOPE_NAME, version: SDK_VERSION },
      dimensions: options.metricDimensions,
      // Users are counted once a day, which only a store that outlives the run can know.
      storage: this.native
        ? {
            get: () => this.store.get(`traceway:metrics:user:${token}`),
            set: (value) => this.store.set(`traceway:metrics:user:${token}`, value),
          }
        : undefined,
      installationId: () => this.instanceId,
    });
    this.control.onChange(() => this.applySettings());
    if (options.remoteConfig !== false) this.applyCachedConfig();
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.router = new TelemetryRouter(
      this.control,
      this.buffer,
      { logs: this.logSink, spans: this.spanSink },
      {
        sessionId: () => this.sessions.currentId(),
        globalAttribute: (key) => this.globalAttributes[key],
        enrichLog: (record, signal) => this.enrichLog(record, signal),
        admit: (item) => this.admit(item),
        observe: (observed) => this.observe(observed),
        // Only a page restored from storage hands the router stored batches; React Native keeps none.
        sendStored: (batch) =>
          void (batch.kind === "logs" ? this.logSender : this.spanSender).send(
            batch.body,
          ),
      },
    );

    const constants = nativeConstants(this.native);
    const attributes: Record<string, string> = {
      "os.name": osName(),
      "os.version": osVersion(),
      ...screenInfo(),
      "runtime.engine":
        (globalThis as { HermesInternal?: unknown }).HermesInternal != null
          ? "hermes"
          : "javascriptcore",
      ...constants.device,
      "service.name":
        this.options.serviceName || constants.appId || "react-native",
      "service.instance.id": this.instanceId,
      "traceway.sdk.name": SCOPE_NAME,
      "traceway.sdk.version": SDK_VERSION,
    };
    const version = this.options.version || constants.appVersion;
    if (version) attributes["service.version"] = version;
    if (constants.appBuild) attributes["app.build_id"] = constants.appBuild;
    if (constants.nativeSdkVersion)
      attributes["traceway.replay.sdk.version"] = constants.nativeSdkVersion;
    if (this.options.environment)
      attributes["deployment.environment.name"] = this.options.environment;
    // Tells the server that request numbers arrive as aggregates, so it does not count a span a second time.
    if (this.options.captureMetrics !== false)
      attributes["traceway.metrics"] = "aggregated";
    const resource = defaultResource().merge(
      resourceFromAttributes(attributes),
    );
    this.resourceAttributes = { ...resource.attributes };

    // Providers of the SDK's own: an app that runs its own OpenTelemetry keeps its globals.
    this.loggerProvider = new LoggerProvider({
      resource,
      logRecordLimits: { attributeValueLengthLimit: MAX_ATTRIBUTE_CHARS },
      processors: [new ControlLogProcessor(() => this.router, this.logSink)],
    });
    this.tracerProvider = new TracerProvider({
      resource,
      spanProcessors: [
        new ControlSpanProcessor(
          () => this.router,
          this.spanSink,
          () => null,
          (span) => this.metrics.onRequest(span),
        ),
      ],
    });
    this.logger = this.loggerProvider.getLogger(SCOPE_NAME, SDK_VERSION);

    if (this.options.sessionRecording !== false)
      void this.replay.start().then((ok) => {
        if (ok) void this.replay.refreshStats();
      });
    this.sessions.start();

    this.undo.push(
      installErrorHandler({
        onError: (error, fatal) => {
          this.fatal = fatal;
          // In development the red box shows and the app lives on: no crash to count.
          if (fatal && (globalThis as { __DEV__?: boolean }).__DEV__ !== true)
            this.metrics.crash();
          try {
            this.captureException(error, fatal ? { "exception.fatal": "true" } : undefined);
          } finally {
            this.fatal = false;
          }
        },
        beforeFatalExit: () => this.flush(),
      }),
    );
    if (this.options.captureUnhandledRejections !== false)
      this.undo.push(
        installRejectionTracker((reason) =>
          this.captureException(reason, {
            "exception.mechanism": "unhandledrejection",
          }),
        ),
      );
    if (this.options.captureNetwork !== false)
      this.undo.push(
        installNetworkCapture({
          tracer: () => this.tracer(),
          ignore: (url) => this.isOwnUrl(url),
          propagate: (url) => this.propagateTo.some((p) => ((p.lastIndex = 0), p.test(url))),
          parent: () => activeContext(),
        }),
      );
    if (this.options.captureLogs !== false)
      this.undo.push(
        installConsoleCapture((level, message) =>
          this.logger?.emit({
            severityNumber: severityNumberOf(level),
            severityText: level.toUpperCase(),
            body: message,
            attributes: { [ATTR_LOG_SOURCE]: "console" },
          }),
        ),
      );
    if (this.native && this.options.captureUserActions !== false)
      guarded("taps", () =>
        this.undo.push(onNativeTap(this.native!, (tap) => guarded("tap", () => this.onTap(tap)))),
      );
    this.undo.push(
      onAppState((state) => guarded("app state", () => this.onAppState(state))),
    );
    this.metrics.start();

    this.applySettings();
    if (this.options.remoteConfig !== false) this.startOpamp();
    if (!this.opamp) this.confirmCaptures();
    for (const capture of this.readLocalCaptures()) {
      this.streamFor(
        capture.signals,
        capture.replay,
        capture.untilMs,
        true,
        `local:${capture.triggerId}`,
      );
    }
    debugLog(
      `started (${this.endpoints.logs}), session ${this.sessions.currentId()}, replay ${
        this.native ? "native" : "unavailable"
      }`,
    );
  }

  startInteraction(
    name: string,
    attributes?: Record<string, string | number | boolean>,
  ): TracewayInteraction {
    return interactionOf(
      this.tracer()?.startSpan(
        name,
        {
          startTime: Date.now(),
          attributes: { ...attributes, "traceway.interaction": true },
        },
        activeContext(),
      ),
      (error, attributes) => this.captureException(error, attributes),
    );
  }

  /**
   * The SDK's OpenTelemetry tracer, for spans of the app's own. They are exported with the session id and handled
   * like the SDK's request spans (signal `network`).
   */
  tracer(): Tracer | undefined {
    return this.tracerProvider?.getTracer(SCOPE_NAME, SDK_VERSION);
  }

  captureException(error: unknown, attributes?: Record<string, string>): void {
    let err: Error;
    if (error instanceof Error) err = error;
    else {
      // Written without running the value's code (`toJSON`, getters), and bounded.
      err = new Error(cut(typeof error === "string" ? error : safeJson(error)));
    }
    this.thrown = error;
    this.logger?.emit({
      eventName: EVENT_EXCEPTION,
      severityNumber: SeverityNumber.ERROR,
      severityText: "ERROR",
      attributes: {
        "exception.type": err.name,
        "exception.message": err.message,
        "exception.stacktrace": err.stack || `${err.name}: ${err.message}`,
        ...attributes,
      },
    });
  }

  captureMessage(message: string, attributes?: Record<string, string>): void {
    this.logger?.emit({
      eventName: EVENT_MESSAGE,
      severityNumber: SeverityNumber.INFO,
      severityText: "INFO",
      body: cut(message),
      attributes: { ...attributes },
    });
  }

  /** A console-signal record with `log.source = "api"`; see the top-level `log()`. */
  log(
    message: string,
    level: TracewayLogLevel = "info",
    attributes?: Record<string, string | number | boolean>,
  ): void {
    const severity = SEVERITIES.includes(level) ? level : "info";
    this.logger?.emit({
      severityNumber: severityNumberOf(severity),
      severityText: severity.toUpperCase(),
      body: cut(message),
      attributes: {
        ...this.globalAttributes,
        ...attributes,
        [ATTR_LOG_SOURCE]: "api",
      },
    });
  }

  /** A breadcrumb the replay player shows next to the recording, and an event triggers can match. */
  recordAction(
    category: string,
    name: string,
    data?: Record<string, unknown>,
  ): void {
    const attributes: Record<string, string> = {
      "traceway.action.category": category,
      "traceway.action.name": name,
    };
    if (data !== undefined) attributes["traceway.action.data"] = safeJson(data);
    this.logger?.emit({
      eventName: EVENT_ACTION,
      severityNumber: SeverityNumber.INFO,
      attributes,
    });
  }

  /** A named app event, e.g. `track("checkout_failed")`. Buffered by default; triggers can match it. */
  track(
    eventName: string,
    attributes?: Record<string, string | number | boolean>,
  ): void {
    if (!eventName) return;
    this.logger?.emit({
      eventName,
      severityNumber: SeverityNumber.INFO,
      attributes: { ...attributes },
    });
  }

  /**
   * The app shows the screen `path`. `action` is how it got there (`push`, `replace`, `pop`, ...), `from` the
   * screen it left, `route` the route template, which names the screen. `remove` takes a screen away without
   * arriving anywhere: the screen stays.
   */
  recordNavigation(
    path: string,
    action = "push",
    from?: string,
    route?: string,
  ): void {
    if (typeof path !== "string") return;
    action = String(action);
    const screen = this.screen;
    const arrived = action !== "remove";
    const attributes: Record<string, string> = {
      "url.full": arrived ? path : "",
      "navigation.action": action,
      // The session timeline labels a navigation by this.
      "browser.navigation.type": action,
    };
    if (arrived) {
      if (from == null && screen.name() && screen.path !== path)
        from = screen.name() ?? undefined;
      screen.navigated(path, Date.now(), route);
      attributes["navigation.to"] = path;
      this.replay.setScreen(screen.name());
      this.sessions.markActivity();
    }
    if (from != null) attributes["navigation.from"] = String(from);
    const name = screen.name();
    if (name) attributes["app.screen.name"] = name;
    if (screen.route) attributes["app.screen.route"] = screen.route;
    this.logger?.emit({
      eventName: "browser.navigation",
      severityNumber: SeverityNumber.INFO,
      attributes,
    });
  }

  /** The route template of the screen shown, e.g. `/orders/:id`; null takes it off. */
  setRoute(template: string | null): void {
    const route = routeTemplate(template);
    this.screen.route = route;
    if (route && this.screen.sinceMs === 0) this.screen.sinceMs = Date.now();
    this.replay.setScreen(this.screen.name());
  }

  metric(
    name: string,
    value: number,
    dims?: Record<string, string | number | boolean>,
  ): void {
    this.metrics.metric(name, value, dims);
  }

  count(
    name: string,
    n?: number,
    dims?: Record<string, string | number | boolean>,
  ): void {
    this.metrics.count(name, n, dims);
  }

  setMetricDimension(key: string, value: string | null): void {
    this.metrics.setDimension(key, value);
  }

  // An attribute set to the value it has changes nothing: no session update, no remote config poll. An app may
  // set its attributes on every render.
  setAttribute(key: string, value: string): void {
    if (!key || this.globalAttributes[key] === value) return;
    this.globalAttributes[key] = value;
    this.refreshSession();
  }

  setAttributes(attrs: Record<string, string>): void {
    let changed = false;
    for (const [key, value] of Object.entries(attrs ?? {})) {
      if (!key || this.globalAttributes[key] === value) continue;
      this.globalAttributes[key] = value;
      changed = true;
    }
    if (changed) this.refreshSession();
  }

  removeAttribute(key: string): void {
    if (!(key in this.globalAttributes)) return;
    delete this.globalAttributes[key];
    this.refreshSession();
  }

  clearAttributes(): void {
    if (Object.keys(this.globalAttributes).length === 0) return;
    this.globalAttributes = {};
    this.refreshSession();
  }

  currentAttributes(): Record<string, string> {
    return { ...this.globalAttributes };
  }

  currentSessionId(): string | null {
    return this.sessions.currentId();
  }

  /** Asks Traceway for this client's collection settings now, e.g. right after login set `user.id`. */
  async refreshConfig(): Promise<void> {
    await this.opamp?.refresh();
  }

  /** Sends everything queued for sending, replay clips included. Buffered telemetry stays on the device. */
  async flush(): Promise<void> {
    this.metrics.flush();
    const sinks = () =>
      Promise.all([
        this.logSink.forceFlush().catch(() => undefined),
        this.spanSink.forceFlush().catch(() => undefined),
      ]);
    // A flush already under way (the one going to the background started) is joined, not restarted, and
    // does not take what was recorded after it began: the second pass does.
    await sinks();
    await Promise.all([sinks(), this.metrics.settled()]);
    await Promise.all([
      this.logSender.flush(),
      this.spanSender.flush(),
      this.metricsSender.flush(),
      this.replay.drain(5_000),
    ]);
  }

  async shutdown(): Promise<void> {
    for (const name of ["healthTimer", "overrideTimer", "describeTimer"] as const) {
      const timer = this[name];
      if (timer !== null) clearTimeout(timer);
      this[name] = null;
    }
    // One by one: a step that fails must not leave the wrappers or timers of the others in place.
    for (const step of this.undo.splice(0)) guarded("shutdown", step);
    guarded("shutdown", () => this.opamp?.stop());
    this.opamp = null;
    guarded("shutdown", () => {
      this.sessions.check();
      const session = this.sessions.current();
      if (session) this.emitSessionEvent(EVENT_SESSION_UPDATE, session);
    });
    guarded("shutdown", () => this.sessions.stop());
    // Before anything is awaited: the process has one native recorder. Stopped after the flush, it would be the
    // one a client started in the meantime (`shutdown(); init()`) has taken over, which then records nothing.
    // The native side sends what the recorder holds, or keeps it for the next start, by itself.
    guarded("shutdown", () => this.replay.stop());
    await this.flush().catch(() => undefined);
    guarded("shutdown", () => this.metrics.stop());
    await Promise.all([
      this.loggerProvider?.shutdown().catch(() => undefined),
      this.tracerProvider?.shutdown().catch(() => undefined),
    ]);
    for (const sender of [this.logSender, this.spanSender, this.metricsSender])
      sender.stop();
    this.loggerProvider = this.tracerProvider = null;
    this.logger = null;
    this.router = null;
    this.started = false;
  }

  private isOwnUrl(url: string): boolean {
    const lower = String(url).toLowerCase();
    return this.ownUrls.some(
      (own) =>
        lower === own || lower.startsWith(`${own}?`) || lower.startsWith(`${own}#`),
    );
  }

  /** The session's upload budget for telemetry; issues and the SDK's own records always pass. */
  private admit(item: BufferedItem): boolean {
    if (
      item.kind === "log" &&
      ["errors", "control"].includes(classifyLog(item.record.eventName))
    )
      return true;
    this.budgetOf(this.sessions.currentId());
    const bytes = utf8Length(
      item.kind === "stored" ? item.batch.body : recordJson(item),
    );
    if (
      this.sessionBytes + bytes > MAX_SESSION_BYTES ||
      this.sessionEvents + 1 > MAX_SESSION_EVENTS
    ) {
      this.sessionDropped++;
      debugLog("session upload budget used up", undefined, true);
      this.scheduleHealth();
      return false;
    }
    this.sessionBytes += bytes;
    this.sessionEvents++;
    return true;
  }

  /** The upload budget counts one session: another session starts at zero. */
  private budgetOf(session: string | null): void {
    if (session === this.budgetSession) return;
    this.budgetSession = session;
    this.sessionBytes = this.sessionEvents = this.sessionDropped = 0;
  }

  /** What the session uploaded: its telemetry, counted here, plus the replay the native recorder counted. */
  private budgetSnapshot(): Record<string, number> {
    const replay = this.replay.stats();
    const add = (key: string, own: number) =>
      own + (typeof replay[key] === "number" ? replay[key]! : 0);
    return {
      "traceway.collection.bytes": add("traceway.collection.bytes", this.sessionBytes),
      "traceway.collection.events": add("traceway.collection.events", this.sessionEvents),
      "traceway.collection.dropped": add("traceway.collection.dropped", this.sessionDropped),
      "traceway.collection.max_bytes": MAX_SESSION_BYTES,
      "traceway.collection.max_events": MAX_SESSION_EVENTS,
    };
  }

  private applySettings(): void {
    const settings = this.control.settings();
    // First: what was measured under the previous sample rate is closed off before anything else is recorded.
    this.metrics.configure();
    this.runCaptures(settings);
    this.buffer.retain((entry) =>
      this.control.canExport(entry.signal as SignalName),
    );
    this.buffer.configure({
      maxBytes: settings.buffer.maxBytes,
      maxAgeMs: settings.buffer.maxAgeSeconds * 1000,
    });
    this.triggers.setTriggers(settings.triggers);
    this.restoreTriggerProgress();
    this.applyReplay();
  }

  /** The fields of an event the SDK reports itself, next to what every record can be matched on. */
  private eventLookup(fields: Record<string, unknown>): FieldLookup {
    return (key) => {
      if (Object.prototype.hasOwnProperty.call(fields, key)) return fields[key];
      if (key.startsWith("global."))
        return this.globalAttributes[key.slice("global.".length)];
      if (key.startsWith("resource."))
        return this.resourceAttributes[key.slice("resource.".length)];
      if (key === ATTR_SESSION_ID)
        return this.sessions.currentId() ?? undefined;
      return undefined;
    };
  }

  private saveTriggerProgress(): void {
    if (this.triggers.progressVersion === this.savedProgressVersion) return;
    this.savedProgressVersion = this.triggers.progressVersion;
    const progress = JSON.stringify({
      sessionId: this.sessions.currentId(),
      progress: this.triggers.snapshotProgress(),
    });
    if (progress === this.savedTriggerProgress) return;
    this.savedTriggerProgress = progress;
    this.store.set(`traceway:trigger-progress:${this.token}`, progress);
  }

  private restoreTriggerProgress(): void {
    try {
      const saved = JSON.parse(
        this.store.get(`traceway:trigger-progress:${this.token}`) ?? "{}",
      );
      if (saved.sessionId === this.sessions.currentId())
        this.triggers.restoreProgress(saved.progress);
    } catch {
      // Progress this SDK cannot read is forgotten.
    }
  }

  private saveTriggerLimits(): void {
    this.store.set(
      `traceway:trigger-limits:${this.token}`,
      JSON.stringify({
        sessionId: this.sessions.currentId(),
        limits: this.triggers.sessionLimits,
      }),
    );
  }

  private canExportLog(eventName: string | undefined): boolean {
    const signal = classifyLog(eventName);
    if (signal !== "control") return this.control.canExport(signal);
    if (!this.control.enabled()) return false;
    return (
      ![EVENT_SESSION_START, EVENT_SESSION_END, EVENT_SESSION_UPDATE].includes(
        eventName ?? "",
      ) || this.control.settings().sessions.enabled
    );
  }

  private configCacheKey(): string {
    return `traceway:config:${this.token}`;
  }

  private applyCachedConfig(): void {
    const raw = this.store.get(this.configCacheKey());
    if (!raw) return;
    try {
      const cached = JSON.parse(raw) as { hash?: string; body?: string };
      if (typeof cached.body !== "string" || typeof cached.hash !== "string")
        return;
      this.control.applyRemote(parseSettingsDocument(cached.body));
      this.appliedConfigHash = Uint8Array.from(
        cached.hash.match(/../g) ?? [],
        (b) => parseInt(b, 16),
      );
    } catch {
      // A cache this SDK cannot read is ignored; the first poll replaces it.
    }
  }

  private startOpamp(): void {
    const instanceUid = uuidToBytes(this.instanceId);
    if (!instanceUid) return;
    this.opamp = new OpampHttpClient({
      endpoint: this.endpoints.opamp,
      headers: { Authorization: `Bearer ${this.token}` },
      instanceUid,
      capabilities:
        AgentCapabilities.ReportsStatus |
        AgentCapabilities.AcceptsRemoteConfig |
        AgentCapabilities.ReportsRemoteConfig |
        AgentCapabilities.ReportsHeartbeat,
      customCapabilities: [
        "io.traceway.sdk.buffer/v1",
        "io.traceway.sdk.capture/v1",
        "io.traceway.sdk.sequence-triggers/v1",
      ],
      appliedConfigHash: this.appliedConfigHash,
      // React Native's fetch cannot hand a response over as bytes on every version; XMLHttpRequest can.
      fetchImpl: binaryFetch as unknown as typeof fetch,
      describe: () => this.describe(),
      onRemoteConfig: (config) => this.applyRemoteConfig(config),
      onConnected: () => this.confirmCaptures(),
      onUnavailable: () =>
        debugLog("remote config unavailable; local settings apply", undefined, true),
      // A server without remote config: the cached settings came from elsewhere.
      onUnsupported: () => {
        debugLog("this server has no remote config; local settings apply");
        this.store.set(this.configCacheKey(), null);
        this.control.applyRemote({});
        this.confirmCaptures();
      },
      onUnauthorized: () => {
        debugLog(
          "the server refused remote config for this project (its token, or a project type without it); local settings apply",
        );
        this.store.set(this.configCacheKey(), null);
        this.control.applyRemote({});
      },
    });
    this.opamp.start();
  }

  private confirmCaptures(): void {
    if (this.capturesConfirmed) return;
    this.capturesConfirmed = true;
    this.runCaptures(this.control.settings());
  }

  /**
   * What the server targets rules at: the resource (app, release, device, OS), the session and every global
   * attribute, such as `user.id`, set with setAttribute.
   */
  private describe(): {
    identifying: Record<string, AttributeValue>;
    nonIdentifying: Record<string, AttributeValue>;
  } {
    const nonIdentifying: Record<string, AttributeValue> = {};
    for (const [key, value] of Object.entries(this.resourceAttributes)) {
      if (key === "service.name" || key === "service.instance.id") continue;
      if (
        typeof value === "string" ||
        typeof value === "boolean" ||
        typeof value === "number"
      )
        nonIdentifying[key] = value;
      else if (Array.isArray(value)) nonIdentifying[key] = value.map(String);
    }
    let count = 0;
    // The server takes 64 KiB a poll and answers a larger one 413, every time: the app's attributes get 56 KiB of
    // it, the first ones set.
    let bytes = 0;
    for (const [key, value] of Object.entries(this.globalAttributes)) {
      if (count++ >= 64) break;
      // Set by the app without a type check, a value may be anything (`currentUser?.id` is undefined).
      if (
        key.length <= 128 &&
        (typeof value === "string"
          ? value.length <= 1024
          : ["number", "boolean"].includes(typeof value))
      ) {
        bytes += utf8Length(key + value);
        if (bytes > MAX_DESCRIBED_BYTES) break;
        nonIdentifying[key] = value;
      }
    }
    const sessionId = this.sessions.currentId();
    if (sessionId) nonIdentifying[ATTR_SESSION_ID] = sessionId;
    return {
      identifying: {
        "service.name": String(
          this.resourceAttributes["service.name"] ?? "react-native",
        ),
        "service.instance.id": this.instanceId,
      },
      nonIdentifying,
    };
  }

  private applyRemoteConfig(config: RemoteConfig) {
    const object = config.configMap.traceway;
    const body = object ? utf8Decode(object.body) : "{}";
    let overlay: Record<string, unknown>;
    try {
      overlay = parseSettingsDocument(body);
    } catch (err) {
      debugLog("remote config rejected", err);
      return {
        applied: false as const,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
    this.control.applyRemote(overlay);
    const hash = Array.from(config.configHash, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    this.store.set(this.configCacheKey(), JSON.stringify({ hash, body }));
    debugLog(`remote config applied (${hash})`);
    this.logger?.emit({
      eventName: EVENT_CONFIG_APPLIED,
      severityNumber: SeverityNumber.INFO,
      attributes: { "traceway.config.hash": hash },
    });
    return { applied: true as const };
  }

  /** A targeting attribute changed: ask for the matching settings soon, once for a burst of changes. */
  private describeChanged(): void {
    if (!this.opamp || this.describeTimer !== null) return;
    this.describeTimer = setTimeout(() => {
      this.describeTimer = null;
      // Not poll(): that joins a poll already under way, which described the client before the change.
      void this.opamp?.refresh();
    }, 2_000);
  }

  private capturesKey(): string {
    return `traceway:captures:${this.token}`;
  }

  /**
   * Starts the dashboard's captures aimed at this client. The lookback flush runs once per capture, remembered
   * across runs of the app; streaming lasts until the capture's end. A capture known only from the cached
   * settings keeps streaming, but starts nothing new until the server has answered: it may have been cancelled
   * while the device was away.
   */
  private runCaptures(settings: Settings): void {
    if (!this.started) return;
    this.control.setOverrides(
      "remote",
      settings.captures.map((capture) => ({
        signals: capture.signals ?? ["*"],
        replay: capture.replay === true,
        untilMs: Date.parse(capture.until),
        includeOff: true,
      })),
    );
    this.scheduleOverrideExpiry();
    if (!this.capturesConfirmed) return;
    const now = Date.now();
    let done: Array<{ id: string; untilMs: number }> = [];
    try {
      done = (
        JSON.parse(this.store.get(this.capturesKey()) ?? "[]") as Array<{
          id: string;
          untilMs: number;
        }>
      ).filter((c) => c.untilMs > now);
    } catch {
      done = [];
    }
    let changed = false;
    for (const capture of settings.captures) {
      const untilMs = Date.parse(capture.until);
      if (!(untilMs > now)) continue;
      if (done.some((c) => c.id === capture.id)) continue;
      const lookbackSeconds = capture.lookbackSeconds ?? 600;
      if (lookbackSeconds > 0)
        this.runAction({
          type: "flush",
          lookbackSeconds,
          signals: capture.signals ?? ["*"],
          replay: capture.replay === true,
        });
      this.logger?.emit({
        eventName: EVENT_CAPTURE_STARTED,
        severityNumber: SeverityNumber.INFO,
        attributes: { "traceway.capture.id": capture.id },
      });
      done.push({ id: capture.id, untilMs });
      changed = true;
    }
    if (changed) this.store.set(this.capturesKey(), JSON.stringify(done));
  }

  private applyReplay(): void {
    if (!this.started) return;
    const settings = this.control.settings();
    const session = this.sessions.current();
    this.replay.setSession(session?.id ?? null);
    this.replay.apply(this.control.replayMode(), {
      maskAllInputs: settings.replay.maskAllInputs,
      images: settings.replay.images,
      sessionSampled:
        this.control.hasReplayOverride() ||
        (session !== null &&
          unitHash(session.id) < settings.replay.sessionSampleRate),
      maxAgeMs: settings.buffer.maxAgeSeconds * 1000,
    });
  }

  private scheduleHealth(): void {
    if (this.healthTimer !== null) return;
    this.healthTimer = setTimeout(
      () =>
        guarded("health", () => {
          this.healthTimer = null;
          this.logger?.emit({
            eventName: "traceway.collection.health",
            severityNumber: SeverityNumber.INFO,
            attributes: {
              ...this.budgetSnapshot(),
              "traceway.error.suppressed_total":
                this.errorLimiter.totalSuppressed,
              "traceway.context.evicted": this.buffer.evictedCount,
              "traceway.replay.failed_segments":
                this.replay.stats()["traceway.replay.failed_segments"] ?? 0,
            },
          });
          // The session row needs to learn once that data was dropped; its closing event carries the totals.
          const session = this.sessions.current();
          if (session && !this.healthReported)
            this.emitSessionEvent(EVENT_SESSION_UPDATE, session);
          this.healthReported = true;
          this.healthDelayMs = Math.min(
            this.healthDelayMs * 2,
            MAX_HEALTH_DELAY_MS,
          );
        }),
      this.healthDelayMs,
    );
  }

  /** The mobile SDKs' screen keys: all of them, or only the name and route on a navigation. */
  private stampScreen(record: SdkLogRecord, navigation: boolean): void {
    const screen = this.screen;
    const attributes = navigation
      ? { "app.screen.name": screen.name(), "app.screen.route": screen.route }
      : { ...screen.context(Date.now()), viewport: viewport() };
    for (const [key, value] of Object.entries(attributes))
      if (value != null && record.attributes[key] === undefined)
        record.setAttribute(key, value);
  }

  private enrichLog(record: SdkLogRecord, signal: RecordSignal): boolean {
    if (
      ["errors", "messages", "console", "userActions", "navigation"].includes(
        signal,
      ) ||
      record.eventName === EVENT_ACTION
    )
      guarded("screen", () =>
        this.stampScreen(record, signal === "navigation"),
      );
    if (signal !== "errors" && signal !== "messages" && signal !== "custom")
      return true;
    for (const [key, value] of Object.entries(this.globalAttributes)) {
      if (record.attributes[key] === undefined) record.setAttribute(key, value);
    }
    if (signal === "custom") return true;

    const error = this.thrown;
    this.thrown = undefined;
    const attrs = record.attributes;
    const type =
      attrs["exception.type"] === undefined
        ? undefined
        : String(attrs["exception.type"]);
    const message =
      signal === "messages"
        ? typeof record.body === "string"
          ? record.body
          : String(attrs["exception.message"] ?? "")
        : attrs["exception.message"] === undefined
          ? undefined
          : String(attrs["exception.message"]);
    const stack =
      attrs["exception.stacktrace"] === undefined
        ? undefined
        : String(attrs["exception.stacktrace"]);
    // Patterns match the "Type: message" line only: matching stack frames would let a function named like a
    // pattern (any handleTimeout for the default /timeout/i) silence every error that passes through it.
    const line = type && message ? `${type}: ${message}` : (message ?? type ?? "");
    const drop = (by: string) => (debugLog(`dropped by ${by}: ${line}`), false);
    // An error that ends the process is always reported.
    const fatal = this.fatal && signal === "errors";
    if (!fatal && this.ignored(line)) return drop("ignoreErrors");
    if (!fatal && this.options.beforeCapture) {
      try {
        if (
          this.options.beforeCapture({
            error: signal === "errors" ? error : undefined,
            type,
            message,
            isMessage: signal === "messages",
            stack,
            attributes: { ...attrs },
          }) === false
        )
          return drop("beforeCapture");
      } catch (err) {
        debugLog("beforeCapture threw", err);
      }
    }
    if (signal === "messages" && attrs[ATTR_EXCEPTION_ID] === undefined)
      record.setAttribute(ATTR_EXCEPTION_ID, generateUUID());
    if (signal === "errors") {
      const suppressed = this.errorLimiter.accept(
        JSON.stringify([type, message, stack]),
      );
      if (suppressed === null && !fatal) {
        this.scheduleHealth();
        return drop("errorLimits");
      }
      if (suppressed !== null && suppressed > 0)
        record.setAttribute("traceway.error.suppressed_count", suppressed);
      guarded("interaction", () =>
        activeInteractionSpan()?.setStatus({ code: SpanStatusCode.ERROR }),
      );
      if (attrs[ATTR_EXCEPTION_ID] === undefined)
        record.setAttribute(ATTR_EXCEPTION_ID, generateUUID());
    }
    return true;
  }

  private ignored(text: string): boolean {
    for (const pattern of this.ignoreErrors) {
      if (typeof pattern === "string") {
        if (text.includes(pattern)) return true;
      } else if (pattern instanceof RegExp) {
        pattern.lastIndex = 0;
        if (pattern.test(text)) return true;
      }
    }
    return false;
  }

  private observe(observed: ObservedRecord): void {
    if (observed.signal === "control") return;
    if (this.options.captureHttpServerErrors && observed.item.kind === "span") {
      const status = observed.item.span.attributes["http.response.status_code"];
      if (typeof status === "number" && status >= 500) {
        const method = String(
          observed.item.span.attributes["http.request.method"] ?? "",
        );
        const url = String(observed.item.span.attributes["url.full"] ?? "");
        this.captureMessage(`HTTP ${status} ${method} ${url}`, {
          "http.request.method": method,
          "url.full": url,
          "http.response.status_code": String(status),
        });
      }
    }
    if (!this.control.enabled()) return;
    const fired = this.triggers.observe({
      timeMs: observed.timeMs,
      lookup: observed.lookup,
    });
    const record =
      observed.signal === "errors" && observed.item.kind === "log"
        ? (observed.item.record as SdkLogRecord)
        : null;
    let flushesBefore = 0;
    if (record) {
      const defaultTrigger = this.control
        .settings()
        .triggers.find((trigger) => trigger.id === "default-exception");
      const replayRequested = fired.some((trigger) =>
        trigger.actions.some((action) => "replay" in action && action.replay),
      );
      record.setAttribute(
        "traceway.replay.status",
        this.control.replayMode() === "off"
          ? "disabled"
          : replayRequested
            ? "requested"
            : (this.triggers.skipped.get("default-exception") ??
              (defaultTrigger?.enabled === false
                ? "trigger_disabled"
                : "not_triggered")),
      );
      const contextActions =
        defaultTrigger?.actions.filter(
          (action) => action.type === "flush" && !action.replay,
        ) ?? [];
      const skipped = this.triggers.skipped.get("default-exception");
      // A clip skipped for cooldown or the per-session limit still gets its breadcrumbs: only replay is rationed.
      if (skipped === "cooldown" || skipped === "session_clip_limit") {
        for (const action of contextActions) this.runAction(action);
      }
      record.setAttribute(
        "traceway.context.lookback_seconds",
        Math.max(
          0,
          ...contextActions.map((action) =>
            action.type === "flush" ? action.lookbackSeconds : 0,
          ),
        ),
      );
      record.setAttribute("traceway.context.evicted", this.buffer.evictedCount);
      for (const [key, value] of Object.entries(this.budgetSnapshot()))
        record.setAttribute(key, value);
      forgetJson(record);
      flushesBefore = this.replayFlushes;
    }
    for (const trigger of fired) this.runTrigger(trigger);
    if (fired.length > 0) this.saveTriggerLimits();
    if (record) {
      // The recorder was asked for a clip and could not be: it has not started, or the app has no native module.
      if (
        record.attributes["traceway.replay.status"] === "requested" &&
        this.replayFlushes === flushesBefore
      ) {
        record.setAttribute("traceway.replay.status", "buffer_unavailable");
        forgetJson(record);
      }
    }
    this.saveTriggerProgress();
    if (fired.length > 0) this.router?.sendIfStreaming(observed);
  }

  private replayFlushes = 0;

  private runTrigger(fired: FiredTrigger): void {
    const exceptionId = fired.cause.lookup(`attributes.${ATTR_EXCEPTION_ID}`);
    for (const action of fired.actions) {
      this.runAction(
        action,
        typeof exceptionId === "string" ? exceptionId : undefined,
        fired.trigger.id,
      );
    }
    const attributes: Record<string, string> = {
      "traceway.trigger.id": fired.trigger.id,
    };
    const wantsReplay = fired.actions.some(
      (a) => a.type === "startReplay" || ("replay" in a && a.replay),
    );
    if (wantsReplay && this.control.replayMode() !== "off") {
      attributes["traceway.trigger.replay"] = "true";
      attributes["traceway.trigger.steps"] = JSON.stringify(
        fired.trigger.steps,
      );
    }
    if (fired.trigger.name)
      attributes["traceway.trigger.name"] = fired.trigger.name;
    this.logger?.emit({
      eventName: EVENT_TRIGGER_FIRED,
      severityNumber: SeverityNumber.INFO,
      attributes,
    });
  }

  runAction(
    action: TriggerAction,
    exceptionId?: string,
    triggerId?: string,
  ): void {
    const now = Date.now();
    switch (action.type) {
      case "flush":
        this.router?.flushBuffered(
          now - action.lookbackSeconds * 1000,
          selectorSet(action.signals),
          now,
        );
        if (
          action.replay &&
          this.replay.flush(action.lookbackSeconds * 1000, exceptionId, this.fatal)
        )
          this.replayFlushes++;
        return;
      case "stream":
        this.streamFor(
          action.signals ?? ["*"],
          action.replay === true,
          now + action.durationSeconds * 1000,
        );
        return;
      case "startReplay":
        this.streamFor([], true, now + action.durationSeconds * 1000);
        return;
      case "emit":
        // The marker event may fire a trigger itself, even the one that emitted it: a few rounds, not without end.
        if (this.emitDepth >= MAX_EMIT_DEPTH) return;
        this.emitDepth++;
        try {
          this.logger?.emit({
            eventName: action.eventName,
            severityNumber: SeverityNumber.INFO,
            attributes: { ...action.attributes },
          });
        } finally {
          this.emitDepth--;
        }
        return;
      case "capture":
        this.startLocalCapture(action, exceptionId, triggerId ?? "local");
        return;
    }
  }

  private localCapturesKey(): string {
    return `traceway:local-captures:${this.token}`;
  }

  private readLocalCaptures(): LocalCapture[] {
    try {
      const now = Date.now();
      return (
        JSON.parse(this.store.get(this.localCapturesKey()) ?? "[]") as LocalCapture[]
      ).filter((c) => c.untilMs > now);
    } catch {
      return [];
    }
  }

  /**
   * A capture a trigger started on this device. It is kept in the store, so the next run of the app keeps
   * streaming until it ends; while it runs, the same trigger only extends it instead of uploading the lookback
   * again.
   */
  private startLocalCapture(
    action: Extract<TriggerAction, { type: "capture" }>,
    exceptionId: string | undefined,
    triggerId: string,
  ): void {
    const now = Date.now();
    const untilMs = now + action.durationSeconds * 1000;
    const signals = action.signals ?? ["*"];
    const replay = action.replay === true;
    const captures = this.readLocalCaptures();
    const running = captures.find((c) => c.triggerId === triggerId);
    if (running) {
      running.untilMs = Math.max(running.untilMs, untilMs);
    } else {
      captures.push({
        id: `${triggerId}:${now}`,
        triggerId,
        untilMs,
        signals,
        replay,
      });
      this.runAction(
        {
          type: "flush",
          lookbackSeconds: action.lookbackSeconds ?? 60,
          signals,
          replay,
        },
        exceptionId,
      );
      this.logger?.emit({
        eventName: EVENT_CAPTURE_STARTED,
        severityNumber: SeverityNumber.INFO,
        attributes: {
          "traceway.capture.id": `${triggerId}:${now}`,
          "traceway.capture.source": "trigger",
          "traceway.trigger.id": triggerId,
          "traceway.capture.until": new Date(untilMs).toISOString(),
        },
      });
    }
    this.streamFor(
      signals,
      replay,
      running?.untilMs ?? untilMs,
      true,
      `local:${triggerId}`,
    );
    this.store.set(this.localCapturesKey(), JSON.stringify(captures));
  }

  /** `capture` brings back signals rules switched off, see `StreamOverride.includeOff`. */
  private streamFor(
    signals: SignalSelector,
    replay: boolean,
    untilMs: number,
    capture = false,
    owner?: string,
  ): void {
    const override = { signals, replay, untilMs, includeOff: capture };
    if (owner) this.control.setOverrides(owner, [override]);
    else this.control.addOverride(override);
    this.applyReplay();
    this.scheduleOverrideExpiry();
  }

  private scheduleOverrideExpiry(): void {
    if (this.overrideTimer !== null) clearTimeout(this.overrideTimer);
    this.overrideTimer = null;
    const expiry = this.control.nextOverrideExpiry();
    if (expiry === undefined) return;
    this.overrideTimer = setTimeout(
      () => {
        this.overrideTimer = null;
        guarded("override", () => this.applyReplay());
        this.scheduleOverrideExpiry();
      },
      // A timer runs a longer delay than 2^31 - 1 ms at once; a capture that far off is looked at again later.
      Math.min(Math.max(0, expiry - Date.now()) + 1, 2 ** 31 - 1),
    );
  }

  /** `live`: a session of this run, whose counters this client holds; false for one an earlier run left open. */
  private emitSessionEvent(
    eventName: string,
    session: SessionInfo,
    timestampMs?: number,
    live = true,
  ): void {
    if (
      session.reportedAttributes === null ||
      !this.control.settings().sessions.enabled
    )
      return;
    const attributes: Record<string, string | number> = {
      ...(live ? this.globalAttributes : session.reportedAttributes),
      [ATTR_SESSION_ID]: session.id,
      [ATTR_SESSION_STARTED_AT]: session.startedAtMs,
    };
    if (live)
      Object.assign(attributes, this.replay.stats(), this.budgetSnapshot(), {
        "traceway.error.suppressed_total": this.errorLimiter.totalSuppressed,
        "traceway.context.evicted": this.buffer.evictedCount,
        "traceway.replay.failed_segments":
          this.replay.stats()["traceway.replay.failed_segments"] ?? 0,
        "traceway.replay.images": this.control.settings().replay.images,
      });
    this.logger?.emit({
      eventName,
      severityNumber: SeverityNumber.INFO,
      timestamp: timestampMs,
      attributes,
    });
  }

  private refreshSession(): void {
    this.sessions.refreshAttributes();
    const session = this.sessions.current();
    if (session) this.emitSessionEvent(EVENT_SESSION_UPDATE, session);
    this.describeChanged();
  }

  private onSessionStart(session: SessionInfo, resumed: boolean): void {
    // First: the session's own start event and an error right after it state the budget, and neither is counted
    // against it, so nothing else would have reset the session before's numbers yet.
    this.budgetOf(session.id);
    this.healthDelayMs = HEALTH_DELAY_MS;
    this.healthReported = false;
    this.triggers.resetSession();
    try {
      const saved = JSON.parse(
        this.store.get(`traceway:trigger-limits:${this.token}`) ?? "{}",
      );
      if (saved.sessionId === session.id)
        this.triggers.restoreSessionLimits(saved.limits);
    } catch {
      // Limits this SDK cannot read start again.
    }
    this.restoreTriggerProgress();
    this.emitSessionEvent(
      resumed ? EVENT_SESSION_UPDATE : EVENT_SESSION_START,
      session,
    );
    this.applyReplay();
    this.describeChanged();
    this.metrics.sessionStarted(session.id, resumed);
  }

  private onSessionEnd(
    session: SessionInfo,
    endedAtMs: number,
    earlierRun: boolean,
  ): void {
    // Before the session id changes: a batch carries one session's sample rate.
    if (!earlierRun) this.metrics.flush();
    this.emitSessionEvent(EVENT_SESSION_END, session, endedAtMs, !earlierRun);
    // The recorder closes the ended session's last segment when it is told the next one, or none.
    if (!earlierRun) this.replay.setSession(null);
  }

  private onAppState(state: string): void {
    if (state === "active") {
      this.sessions.resume();
      if (
        this.opamp &&
        this.opamp.millisSinceLastPoll() >= this.opamp.pollIntervalMs()
      )
        void this.opamp.poll();
      void this.logSender.flush();
      void this.spanSender.flush();
      void this.metricsSender.flush();
      return;
    }
    if (state !== "background") return;
    // The app may be killed in the background without another line of JavaScript running: what the session
    // has leaves now. The native recorder cuts its own segment when the app is paused.
    this.sessions.leave();
    void this.flush().catch(() => undefined);
    // The session's counters as the recorder has them once its segment is cut.
    void this.replay.refreshStats().then(() =>
      guarded("background", () => {
        const session = this.sessions.current();
        if (!session) return;
        this.emitSessionEvent(EVENT_SESSION_UPDATE, session);
        void this.logSink.forceFlush().catch(() => undefined);
      }),
    );
  }

  /** A tap the native touch tracker reported: the record the Android and iOS SDKs emit for it. */
  private onTap(tap: NativeTap): void {
    this.sessions.markActivity();
    const attributes: Record<string, string | number> = {};
    if (tap.selector) attributes["browser.css_selector"] = tap.selector;
    if (tap.tag) {
      attributes["browser.tag_name"] = tap.tag;
      attributes["app.widget.name"] = tap.tag;
    }
    if (tap.id) attributes["app.widget.id"] = tap.id;
    if (tap.text) attributes["app.widget.text"] = tap.text;
    if (tap.label) attributes["app.widget.label"] = tap.label;
    if (Number.isFinite(tap.x)) attributes["app.screen.coordinate.x"] = Math.round(tap.x);
    if (Number.isFinite(tap.y)) attributes["app.screen.coordinate.y"] = Math.round(tap.y);
    this.logger?.emit({
      eventName: "browser.user_action.click",
      severityNumber: SeverityNumber.INFO,
      attributes,
    });
    if (!this.control.enabled()) return;
    const fired = this.triggers.observe({
      timeMs: Date.now(),
      lookup: this.eventLookup({
        "browser.action": "click",
        "browser.target.matches": (selector: string) =>
          selectorMatches(tap.selector, selector),
      }),
      sequence: "click",
    });
    this.saveTriggerProgress();
    if (fired.length === 0) return;
    for (const trigger of fired) this.runTrigger(trigger);
    this.saveTriggerLimits();
  }
}

/**
 * Whether a trigger's selector names the tapped view. JavaScript has the selector the native side made for the
 * tap, not the view tree, so a selector matches when it is that selector, its end, or one of its parts.
 */
export function selectorMatches(
  tapped: string | undefined,
  selector: string,
): boolean {
  if (typeof tapped !== "string" || typeof selector !== "string") return false;
  const wanted = selector.trim();
  if (!wanted || wanted.length > 256) return false;
  if (tapped === wanted || tapped.endsWith(` ${wanted}`)) return true;
  return tapped.split(/\s*>\s*|\s+/).includes(wanted);
}

/** The URLs that get `traceparent`: the 2.x option, plus the hosts of the 1.x `distributedTraceHosts`. */
function propagationPatterns(options: TracewayReactNativeOptions): RegExp[] {
  const patterns: RegExp[] = [];
  const urls = options.propagateTraceHeaderCorsUrls;
  for (const url of Array.isArray(urls) ? urls : []) {
    if (url instanceof RegExp) patterns.push(url);
    else if (typeof url === "string" && url) patterns.push(traceHeaderUrlPattern(url));
  }
  const hosts = options.distributedTraceHosts;
  if (Array.isArray(hosts) && hosts.length > 0) {
    setupWarning(
      "distributedTraceHosts is deprecated: use propagateTraceHeaderCorsUrls. The hosts it names get the W3C traceparent header; the traceway-trace-id header is no longer sent",
    );
    for (const host of hosts) {
      if (host instanceof RegExp)
        patterns.push(new RegExp(`^[a-z][a-z\\d+.-]*://(?:[^/?#@]*@)?(?:${host.source})(?::\\d+)?(?:[/?#]|$)`, "i"));
      else if (typeof host === "string" && host)
        patterns.push(
          new RegExp(
            `^[a-z][a-z\\d+.-]*://(?:[^/?#@]*@)?${escapeRegExp(host)}(?::\\d+)?(?:[/?#]|$)`,
            "i",
          ),
        );
    }
  }
  return patterns;
}

// The public methods run contained: an argument the SDK cannot use or a getter of the app's that throws never
// reaches the caller. What they would return is then undefined.
for (const name of [
  "captureException",
  "captureMessage",
  "log",
  "recordAction",
  "track",
  "setAttribute",
  "setAttributes",
  "removeAttribute",
  "clearAttributes",
  "currentSessionId",
  "setMetricDimension",
  "setRoute",
  "metric",
  "count",
  "recordNavigation",
  "tracer",
] as const) {
  const method = TracewayReactNativeClient.prototype[name] as Function;
  TracewayReactNativeClient.prototype[name] = function (
    this: TracewayReactNativeClient,
    ...args: unknown[]
  ) {
    return guarded(name, () => method.apply(this, args));
  } as never;
}
