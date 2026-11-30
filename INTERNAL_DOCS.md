# Traceway JavaScript Client

## Version 2

2.x rebuilds the browser SDK (`@tracewayapp/frontend`) on OpenTelemetry and lets the Traceway server decide, per group
of clients, what each one sends. Since 2.1 `@tracewayapp/react-native` runs the same pipeline, with session replay from
the native Android and iOS SDKs; see [React Native](#react-native-21). Everything below this section describes 1.x.

### Transport

| What | Endpoint | Format |
|------|----------|--------|
| Exceptions, messages, console and `log()` lines, navigation, user actions, web vitals, resource timing, long tasks, route timing, custom events, session lifecycle | `POST /api/otel/v1/logs` | OTLP/HTTP JSON log records, told apart by `eventName` |
| fetch / XHR | `POST /api/otel/v1/traces` | OTLP/HTTP JSON CLIENT spans; W3C `traceparent` to same-origin URLs and `propagateTraceHeaderCorsUrls` |
| Session replay | `POST /api/recordings` | `{segments, debugIds?}`, gzipped JSON, not OTLP |
| Remote config | `POST /api/otel/v1/opamp` | OpAMP over plain HTTP (protobuf) |

`init({ token, baseUrl, ...options })` starts the SDK (CONTRACT §16). `baseUrl` defaults to Traceway Cloud
(`DEFAULT_BASE_URL`, `https://cloud.tracewayapp.com`), and `resolveEndpoints` in `core` derives every URL from it.
`startOptions` (`core/src/connection.ts`) turns the deprecated forms, `init("token@https://host", options)` and the
wrappers' `connectionString`, into the same options and logs one deprecation warning that names the new form
(`setupWarning`, never the token). All requests carry `Authorization: Bearer <project token>`.

The SDK always sends OTLP; `/api/report` is never called (2.0's legacy transport and its auto-probe are removed), and
the `transport` option is ignored with one warning. A server without OpAMP (404, 405 or 501) turns remote config off
and the local settings apply; telemetry is still sent. 401 or 403 stops the polling as well.

Event names the backend acts on: `exception` (an issue; `traceway.exception.id` is a client UUID the replay clip uses,
`traceway.debug_ids` a JSON map for source maps), `traceway.message` (a message issue), `session.start`,
`session.end`, `traceway.session.update` (session rows; every one carries `traceway.session.started_at` in Unix ms and
the full attribute snapshot). `session.id` is a UUID on every record and span.

### Pipeline

The SDK builds its own `LoggerProvider` and `TracerProvider` (never the global ones, so an app's own OpenTelemetry is
untouched) and registers the Browser SIG instrumentations from `@opentelemetry/browser-instrumentation` against them.
No OpenTelemetry global is registered: the API refuses a second registration, so an app that set up its own
OpenTelemetry after `init()` would lose its propagator and context manager. While the page has none, a W3C propagator
and a stack context manager stand in for the API's no-op ones (`standInForGlobals` in `frontend/src/otel/instrumentations.ts`);
once the app registers its own, the API uses those. The fetch instrumentation is subclassed so its span ends when the
response arrives instead of after teeing and reading the body, and the app's `Request` is copied, not given a header.

Crash safety (CONTRACT §13): SDK code in the page's control flow (public functions, listeners, timers, observers,
the patched `console`/`fetch`/`history`, rrweb's `emit`) runs inside `guarded(where, fn, fallback?)` from
`core/src/guarded.ts`, which contains a failure, logs one line per `where` with `debug`, and never reports it through
Traceway. Tests: `crash-safety.test.ts(x)` in frontend, react, vue, svelte and jquery. Versions are pinned
exactly to the line `browser-instrumentation` 0.9.0 uses (api 1.9.1, core/sdk-trace 2.12.0, sdk-logs/exporters
0.223.0); mixing in OTel JS 3.0 would duplicate the API singletons.

Every record passes `TelemetryRouter` (`frontend/src/otel/router.ts`): stamp `session.id`, enrich exceptions (id,
debug ids, default and global attributes, `ignoreErrors` on the `Type: message` line, `beforeCapture`), classify the
signal, then route by the effective mode: **stream** to the OTLP batch exporter, **buffer** into the in-memory
`RingBuffer`, **off** dropped. After routing, the trigger engine sees the record, so a flush it causes includes it.

Screen context (CONTRACT §14.4): `enrichLog` stamps exceptions, messages, console lines, clicks and `traceway.action`
records with the mobile `ScreenState` keys (`app.screen.name`, `.route`, `.previous`, `.duration_ms`, `viewport`) and
navigation records with the name and route of the screen they arrive at, inside its own `guarded` so a failure only
loses the keys. `ScreenState` (`frontend/src/screen-state.ts`) follows `location.pathname` lazily (each stamp, each
`setRoute`, `recordNavigation`): a new path is a new screen whose route comes from a settled `findRoute`, `setRoute`
or `recordNavigation`'s `route`; the name is the route, else the path. `recordNavigation` sets a screen that lasts
until the address path changes, and `MetricsRecorder.navigated` starts a metrics view for every arrival but a
`replace` of the same path. `remove` is no arrival (no `navigation.to`, the screen stays). A report is merged into the
current automatic view (it renames the view; no extra page view) when that view has not been reported yet, is under
1 s old, and either the reported path equals the view's address path (an address change the SDK follows, reported
as well) or the view is the page's initial (load) view and `location.pathname` still equals the view's address path
(a hash or memory router naming its landing screen, which so gets one page view per load, filed under the reported
route with the load's vitals). Any other report closes the current view and starts a new one, so a real address
change in the first second counts both pages. Hash-only changes are not followed, so hash and memory routers count
views only through `recordNavigation`. `tracer()` is `tracerProvider.getTracer(SCOPE_NAME, SDK_VERSION)` of the SDK's own
provider: its spans pass `ControlSpanProcessor` (session id, `network` routing) like interaction spans.

Build: `scripts/strip-comments.mjs` is a tsup `renderChunk` plugin of every browser package. It removes the comments
esbuild keeps in unminified output (doc comments of class members, `// src/…` markers) when nothing follows them on
their line, leaving their line breaks so the source maps stay valid; legal comments, `@__PURE__` and bundler hints
stay. The `.d.ts` files are built from the sources and keep every comment.

`log(message, level?, attributes?)` emits a record without an event name, which `classifyLog` files under
`console`, so the console mode, sample rate, `minSeverity` and the `captureLogs` ceiling apply to it exactly as to
the patched `console.*` lines. Its severity number comes from the level through `severityNumberOf` (the numbers
`minSeverity` compares against: trace 1, debug 5, info 9, warn 13, error 17, fatal 21) and its severity text is the
level in upper case; its attributes are the global attributes, then the caller's, then `log.source = "api"`, the value
the app SDKs' `log()` sets too.

### Performance signals

Resource and navigation timing (`resourceTiming`, off by default) come from the Browser SIG instrumentations. Web
vitals (`browser.web_vital`: LCP, INP, CLS, FCP, TTFB; buffered by default since 2.1, because their numbers travel as
metrics, see below) come from the SDK's own `WebVitalsInstrumentation` (`otel/web-vitals.ts`), which emits the Browser
SIG record (same event name, attributes and timestamp rule) and adds the attribution described under Performance
metrics; the Browser SIG class forwards only `reportAllChanges` to the web-vitals library, so it cannot pass
`generateTarget`. `web-vitals` is a direct dependency with the same range as `browser-instrumentation` (`^6.2.3`), not
an exact pin, so an app that already uses web-vitals 6 bundles one copy. Two more are the SDK's own, built on
`LogInstrumentation`
(`frontend/src/otel/performance-instrumentation.ts`), each its own signal and off by default:

- `longTasks` (`otel/long-tasks.ts`, event `browser.long_task`): main-thread blocks of 50 ms or more. It observes
  both `long-animation-frame` and `longtask` and reports each block once. Frames are preferred because they name the
  blocking script, but Chromium drops a frame's entry when a history change runs in the same task (every route
  change that renders synchronously), so a long task no frame covers within a second is reported on its own. At
  most 30 per minute. Chromium only.
- `routeTiming` (`otel/route-timing.ts`, event `browser.route_timing`): from a History API change of path or query
  until the page is quiet, meaning no DOM mutation, finished resource or traced request in flight for 500 ms; the
  duration ends at the last activity. `ControlSpanProcessor` reports CLIENT spans to it (`RequestActivity`), so only
  requests the SDK traces and that started after the route change are waited for. Outcome `settled`, `timeout`
  (30 s) or `interrupted` (the next route change); a tab going hidden discards the measurement. A load still in
  flight that has not touched the DOM (a lazy chunk, an image) is not visible to it.

Both instrumentations run whenever the `init()` ceiling allows (`captureLongTasks`, `captureRouteTiming`), also
while their signal is off: that is what lets a trigger match `signal eq longTasks` with
`attributes.browser.long_task.duration gte 1000` on a device that uploads none of it. Turning one on is a rule
(`signals.longTasks.mode`, for everyone or for the clients its conditions match), or a `stream`/`capture` action or
a dashboard capture that names the signal; `"*"` does not include them, as with resource timing. Adding a signal
means `SIGNALS` and `defaultSettings`/`ceilingsFrom` in `core`, `classifyLog` in `otel/events.ts`, and the server's
`sdkconfig` package and dashboard list.

### Performance metrics (2.1)

Every measurement has two outputs. The event above goes through the router, where its signal's mode decides. The
number also goes into a device aggregate that is uploaded whatever the signal's mode is: aggregates always travel,
events only when a rule, trigger or capture asks.

- `core/src/metrics/`: `Histogram` (base-2 exponential buckets at scale 3, about 4.5% relative error),
  `MetricAggregator` (one cell per metric and dimension set; at most 200 cells, past which `url.path` folds to
  `other`; up to 3 exemplars per cell, each a session id and, when known, the culprit as `traceway.target`),
  `encodeMetrics` (a hand-written OTLP JSON encoder: delta
  `exponentialHistogram` and delta `sum`; `@opentelemetry/sdk-metrics` would not fit the bundle budget) and
  `normalizePath`. No dependencies, so another SDK can reuse it.
- `frontend/src/otel/metrics-recorder.ts` (`MetricsRecorder`): long tasks and route timing call it directly through
  `LogInstrumentation.sink`, before the 30-a-minute cap of the event. Web vitals, navigation timing, errors and
  clicks are read from the log records in `client.observe`, since all but web vitals come from third-party
  instrumentations.
  Requests come from CLIENT spans (`ControlSpanProcessor`).
- A web vital can be reported more than once per page (CLS and INP grow) and an uploaded histogram cannot be taken
  back: the latest value waits in the recorder until the next flush, and each vital instance is counted once.
- A page view is counted when its view ends, so a route template that arrives after the history change still
  names it. A view's name is, in this order: `setRoute(template)` (`useTracewayRoute`, `trackRoute` in the
  framework packages), the template read from the app's router, the normalized path (`/orders/8841` becomes
  `/orders/:id`, and so does a segment with a percent-encoded ASCII character). The server applies the same
  normalization (`backend/app/clientmetrics/route.go`), so the two tables of test cases must stay equal. The
  server normalizes whatever it gets, a template included, so a template must pass unchanged: a `?` that ends an
  optional parameter before another segment (`/:lang?/about`, Nuxt's `[[lang]]`, Remix's `($lang)`) is not the
  start of a query (`queryStart`).
- Reading the router (`otel/route-detect.ts`, `detectRoutes` in `init()`, default on): `detectRoute(pathname)` asks
  the routers handed over with `trackRouter` (the `router` prop of the React provider, `$router` in the Vue
  plugin) and the ones frameworks leave on the page: `__reactRouterDataRouter` (React Router framework mode),
  `__remixRouter`, `__TSR_ROUTER__` (TanStack), `next.router` (Pages Router) and `__vue_app__` on a child of
  `<body>` (Vue Router, Nuxt). Nothing is imported from a router package; `route-detect.test.ts` runs against the
  real React Router, TanStack Router and Vue Router, so a shape change in one of them fails there. The Next.js App
  Router (its `window.nd` is development only), `<BrowserRouter>` and SvelteKit leave nothing to read; they use
  `useTracewayRoute(pathname, params)` (`routeFromParams` in `core`; its effect depends on the path as well as
  the template, since two pages of one route give the same template and each starts an unnamed view) and
  `trackRoute`. A template is only taken
  from a router that is showing the view's own path (its deepest match's path, with the base), because a router
  commits a navigation just before or some time after the address changes: the recorder asks when a view is
  used, when it ends, and on a short schedule after it starts (`ROUTE_DETECT_DELAYS_MS`), and keeps the first
  answer of a router showing the whole path. A router whose path is only the end of the address (`findRoute`,
  `settled: false`) has a prefix it does not report, a locale or an unknown base, or is still on the page before
  (`/settings` while the address is already `/acme/settings`, TanStack Router during a loader): that answer is
  used and asked for again, so the view is counted under what the router shows when the view ends. The numbers of the page load (the web vitals, navigation timing, the session count) are filed under the
  landing view's name at the flush and not on arrival, since TTFB and FCP are there before the app's router is.
- Upload: one `fetch` to `/api/otel/v1/metrics` per flush, `keepalive` when the page is hidden or unloading, never
  through the outbox. One bounded retry (`otel/metrics-pending.ts`, localStorage key
  `traceway:metrics:pending:<token>`, 3 payloads, 64 KB, 24 h, oldest dropped first): a hidden-page payload is stored
  before it is sent and removed when the answer is a 2xx or a permanent 4xx (400, 401, 403, 404, 413, 422), since a page
  that dies never sees the answer; any other payload is stored only after a known failure (no answer, 429, 5xx).
  Stored payloads are resent once, at `start()` and after an interval flush that worked, with `traceway.retry: true`
  and a new `traceway.sent_at` (data point times unchanged), and are removed before the resend whatever its result.
  Every payload carries a random `traceway.batch_id` (32 hex), by which the server drops a resend it already has;
  two tabs resending the same payload is covered by the same rule. The recorder registers its own `visibilitychange` and `pagehide` listeners
  after the instrumentations, because the web vitals library reports its final values from its own listeners on the
  same events. The session ends on `pagehide` before those arrive, so the recorder keeps the last session id.
- The resource carries only the dimension attributes (no session, user or instance id), `traceway.sample_rate`
  (the server weights counts by 1/rate), `traceway.sent_at` (the server corrects the device clock with it) and
  `traceway.metrics: aggregated`. The same marker is on the log resource, so a server does not count an uploaded
  performance event a second time.
- Users (`browser.user`, `browser.user.affected{issue}`): the device counts its browser profile once per UTC day,
  and once per day per issue (`js_error`, `poor_lcp`, `poor_inp`, `poor_cls`, `rage_click`, `failed_request`), from
  a record in localStorage (`traceway:metrics:user:<token>`, `{d, i}`), so "users affected" is a ratio of two
  counters and no id is sent. Without working storage these are not counted at all. They are sampled by the profile
  (`unitHash(instanceId)`, the id itself never leaves in a metrics payload) and not by the session, and carry no
  point dimensions.
- Attribution: the web vitals instrumentation passes `generateTarget` to the library, and the element behind a value
  is the event attribute `browser.web_vital.target`. Element selectors (`otel/selector.ts`, shared with the per-view
  vitals) must stay the same across renders: at most 3 elements and 100 characters; an id only when it does not
  look generated (bits-ui, Radix, React `useId`, runs of digits, hex tokens), else the first short safe value of
  `data-testid`, `data-test`, `data-cy`, `data-slot`, `name` or `role` (a test id ends the walk), else up to two
  plain class names (Tailwind variants and arbitrary values are dropped); never `aria-label`, text, `href` or `value`.
  web-vitals does not call `generateTarget` for an element that has left the page: it reports `#id` (LCP) or the
  browser's positional `targetSelector` (INP, e.g. `BODY > DIV:nth-child(2)`) instead, so a target that is not in the
  shape `selectorOf` writes (`isStableSelector`) is dropped. The element of a slow click whose handler removes it (a
  deleted row, a menu item, a submit that leaves the view) is still named: `otel/interaction-targets.ts` names the
  target of every `pointerdown`, `pointerup`, `click`, `keydown` and `keyup` in a window capture listener, before
  any handler runs, and pairs it with the entry by time (an entry's `startTime` is its event's `timeStamp`; the
  latest 64 are kept). Per-view INP reads it when the entry arrives. web-vitals reports INP only when the page is
  hidden, so the instrumentation keeps the names of the ten slowest interactions (its own `event` observer, 40 ms
  like web-vitals, reset on a back/forward cache restore) and uses one when web-vitals has no stable target.
  INP events also carry `browser.web_vital.inp.input_delay`, `.processing_duration`, `.presentation_delay` (ms),
  `.phase` (the largest: `input_delay`, `processing` or `presentation`), `.interaction_type` and `.script` (file
  name and function of the longest script, when the Long Animation Frame API names one). Long INP values are not
  capped: a paused debugger and a real freeze cannot be told apart, so the phases say where the time went instead.
  A non-good LCP, INP or CLS with a target counts `browser.web_vital.attribution{vital, rating, target}` (INP adds
  `phase`; a target too long for a dimension loses its outer ancestors first), and a poor one puts the target on its
  exemplar.
  `browser.long_task.script_time{script}` is the time per script (origin + path) of a long animation frame.
- Per-view vitals (`otel/view-vitals.ts`): `browser.view.inp` and `browser.view.cls` with `view_type: load | soft`,
  measured with the recorder's own `event` (40 ms threshold) and `layout-shift` observers and the page rules (the
  worst interaction, one forgiven per 50; the largest 1 s gap / 5 s shift window). Recorded when the view ends.
  Entries are assigned by arrival, so the click that causes a route change counts for the view it leads to. A view
  that is hidden and shown again is measured once per visible stretch, because an uploaded value cannot be taken
  back; a later stretch without a shift adds no second zero. Interactions under 16 ms (the lowest threshold a
  browser accepts) are not reported, only counted in `performance.interactionCount`: a view whose interactions were
  all that fast records the threshold as its INP, so fast views are not missing from the distribution. A
  `replaceState` that keeps the normalized path (a search box rewriting the query string) stays the same view. Views
  are split on route changes even when `captureRouteTiming` is off (`RouteTimingInstrumentation(measure = false)`).
- Global dimensions: `metricDimensions` in `init()` and `setMetricDimension(key, value | null)`, two keys at most
  (`[a-z][a-z0-9_]{0,31}`), sent as resource attributes `custom.<key>`.
- Settings: top-level `metrics: {enabled, sampleRate, flushSeconds}` (defaults true, 1, 300; flush at least 30 s),
  ceiling `captureMetrics`, plan limit `limits.metrics: "off"`. Sampling is per session (`unitHash(session.id)`).
  A payload states one sample rate and the server weights all of it by 1/rate, so `MetricsRecorder.configure()`
  uploads what was recorded under the old rate (`batchRate`) before it adopts a new one: a device without cached
  settings counts its session and user at rate 1 before the first poll answers, and those must not be multiplied
  by a later 1/rate. A new rate of 0 discards instead. A payload over 60 KB (UTF-8 bytes) is split in halves
  (`sendBatch`), each with its own batch id. `browser.session` is counted when the session starts, not when a later
  page of it resumes (`sessionStarted(id, resumed)`).
- Public API: `metric(name, value, dims?)`, `count(name, n?, dims?)`, `setRoute(template)`,
  `setMetricDimension(key, value)`. Custom names are
  lowercase dotted and cannot start with `browser.`, `app.`, `traceway.` or `custom.`; two dimensions at most.

React Native has none of the browser measurements. It uploads its own aggregates (`app.session`, `app.request.*` and
the app's `metric()`/`count()`), see [React Native](#react-native-21).

### Settings, triggers and captures

`ControlState` (`core/src/control`) computes the effective settings: SDK defaults (`defaultSettings`, which reproduce
1.x: errors and messages stream, breadcrumbs and replay are buffered, the `default-exception` trigger uploads the last
600 s of breadcrumbs and a 30 s replay clip, with replay subject to a 5 s cooldown and 20 clips per session; `recordAllSessions` streams breadcrumbs and replay), then the remote overlay,
clamped to the ceilings from `init()` options lowered to the document's plan `limits`, then temporary stream overrides
from triggers and captures.

Triggers (`core/src/triggers`) are sequences of matcher steps with `withinSeconds` gaps, per-session state, sample
rate, cooldown and per-session cap. The engine follows every way a sequence could be under way, not one cursor: per
step it keeps when the steps before it last completed (for a `count` step up to 8 such moments and one hit list),
tries later steps first so one event advances a candidate by one step only, and clears everything when the last
step completes. The first step happening again therefore starts a second candidate and does not discard the first
(`A B A C` fires). Progress, the hits of a counting first step included, is saved to sessionStorage only when
`progressVersion` changed (format `v: 2`, older saves are ignored) and restored on the next page; a step without
`withinSeconds` is restored for as long as the session. The click and hover events the page feeds in directly carry
`sequence`, and only a step naming that event type can match them, so a negated condition does not match every
click. The page's own load is one navigation whichever arrives first, the navigation instrumentation's record at
`DOMContentLoaded` or the one `applySettings` makes up. Before routing errors, the frontend ErrorLimiter suppresses identical type/message/stack within 1 s and accepts at most 60 errors per rolling minute per running client. The next accepted error carries the aggregate suppressed count. Healthy lifecycle metadata and web vitals remain on. Optional sessions.baselineSampleRate (default 0) uses a session-ID hash to stream buffered breadcrumbs and request spans consistently across reloads; it never streams replay or overrides an off signal. A step can need `count` matching records within a sliding `periodSeconds` ("5 error
lines in a minute"). Actions: `flush` (lookback upload, optionally replay), `stream` (send the listed signals for N
seconds, this page only), `startReplay`, `emit`, and `capture` (lookback upload, then stream for `durationSeconds`;
kept in localStorage under `traceway:local-captures:<token>` so later pages keep streaming; while it runs the same
trigger only extends it). Every fire emits `traceway.trigger.fired`; a capture also emits `traceway.capture.started`
with `traceway.capture.source: trigger`.

Log lines are matched with `body` and the operators `icontains`, `starts_with` and `glob` (`*`/`?`, case-insensitive,
one backtrack point, at most 4 KB of the value looked at). There is no regex operator on purpose: a pattern from the server
would run with backtracking on the page's main thread. Matching sees every record, including those of a signal that
is off.

A capture, whether from the dashboard or the `capture` action, also brings back what rules switched off: its `"*"` is
every signal the defaults collect (resource timing, long tasks and route timing, off by default, have to be named), so `includeOff` on the override.
The record that fired a capture trigger is sent too when its signal was off (`TelemetryRouter.sendIfStreaming`), so the
log line that started a capture is in it. Nothing passes the `init()` ceilings, the `enabled` kill switch, or the plan
`limits` the server adds to the document (`applyLimits`: what the organization's plan drops at ingest). The `stream`
action keeps the narrower rule: `"*"` there covers only signals that are not off.

Captures arrive in the settings document from the dashboard. The lookback flush runs once per capture id (remembered
in sessionStorage per tab), streaming lasts until `until` on every page; `traceway.capture.started` marks the start.
A capture known only from the cached settings keeps streaming but flushes nothing until the first poll has answered
or failed (`capturesConfirmed`): it may have been cancelled while the device was away. What a lookback uploads was
recorded before the capture existed, so `TelemetryRouter.flushBuffered` adds the running capture ids to
`traceway.capture.ids` then; the server marks a capture as delivered by that attribute. A local capture another tab
started makes this tab upload its own lookback once (`traceway:local-captures-flushed:<token>` in sessionStorage).

### External telemetry destination

Browser options accept `telemetry: { url?, headers?, logs?, traces?, metrics? }`. A base URL appends `/v1/logs`, `/v1/traces`, and `/v1/metrics`; per-signal `{ url, headers }` overrides use complete URLs. Unspecified signals retain their Traceway destination. External requests never inherit the Traceway token. When logs are redirected, `RoutingLogExporter` partitions the final enriched records: exceptions, message issues, and control/session metadata use a separate Traceway batch processor and durable queue; ordinary logs use the external exporter. Restored batches follow the same routing. OpAMP and replay remain on the Traceway server (`baseUrl`). Instrumentation excludes both destinations. Log/span persistence and pending metric batches are scoped by destination, preventing a collector change from forwarding previously queued telemetry to the new platform.

`init({ telemetry, collection, ...options })` starts standalone mode, without a `token`. It requires a telemetry base or all three signal endpoints and forces OpAMP, replay uploads, and session metadata off. Local session IDs still support sampling and correlation. `collection` is merged into the built-in defaults before constructing `ControlState`; remote overlays, when enabled in connected mode, are applied on top, and developer ceilings are applied last. `remoteConfig: false` skips both cached configuration and polling. The browser framework wrappers run standalone the same way, with `telemetry` in their `options` and no `token`. React Native has no `telemetry` option: it sends to Traceway only.

### Breadcrumbs

Breadcrumbs are telemetry and nothing else: console lines, navigation, clicks, `recordAction` and `track` are log
records, fetch/XHR are CLIENT spans, all with `session.id`. Replay segments carry rrweb events only, so a breadcrumb is
stored once and its mode decides whether it is sent at all (1.x copied the last seconds of them into every segment).
The dashboard reads them back per session with `GET /api/sessions/:id/timeline`. `recordAllSessions` streams them by
default along with replay, so a fully recorded session also has its whole timeline.

### OpAMP

`@tracewayapp/opamp` is a spec-generic plain-HTTP OpAMP client with a hand-written protobuf codec for the ~15 fields
used (`messages.test.ts` checks it byte for byte against opamp-go). It sends full state on every poll, so the stateless
server never needs `ReportFullState` round trips; follows the server's heartbeat (min 30 s); reports
`RemoteConfigStatus` right after applying; backs off on errors and honours Retry-After; does not retry 413; stops on
401/403. The browser SDK polls at start, every heartbeat, when a tab becomes visible after an interval, and two seconds
after a global attribute or the session changes (`refreshConfig()` polls now). The last applied document is cached in
localStorage and applied synchronously at the next `init()`.

### Persistence

`TelemetryPersistence` owns restore/checkpoint/durable delivery. Restored OTLP requests enter the same `RingBuffer`
as live SDK records, so byte and age limits apply to the combined history. Whole serialized records are counted,
including log bodies. `BufferStore` updates IndexedDB snapshots atomically; a sessionStorage checkpoint covers
navigation because the browser may abandon asynchronous IndexedDB writes on pagehide. Replay is not persisted.

The buffer is written when the page is hidden or unloads, once, never on a timer: a save serializes the whole
buffer, which is a long task on a phone. A record's OTLP JSON is kept after it is first made (`recordJson` in
`otlp-json.ts`; `forgetJson` after anything changes the record), so sizing, saving and sending do not each
serialize it. Records restored from an earlier page are one request body each; a flush joins them into requests of
at most 512 KB (`mergeRequests`), not one POST per record. On unload `flushQueued` starts the exporters' flush
before it awaits the storage writes, which finish in a task an unloading page never runs, and the session's closing
event leaves before the replay, whose keepalive budget leaves it room. The IndexedDB connection is dropped and
reopened when the browser closes it (`onclose`, `onversionchange`, one retry).

`Outbox` retries with backoff while the page is open and drains on `online`, visibility recovery, and startup. Web
Locks serialize drains between tabs. Pruning on drain retains at most 200 batches and 8 MiB of them (the newest), at
most 24 hours old, below 8 attempts. A batch the server refused (a 4xx other than 408 and 429, `OtlpRefused`) never
enters it.

A 401, 403 or 404 pauses the endpoint that answered it (`RefusalGate` of `@tracewayapp/core`; the client keeps one
per URL in `gates`, so the exporter's transport and the outbox share the pause of the endpoint both post to): 1
minute, doubling with each further refusal in a row up to 30 minutes; a 2xx ends the doubling, and any other answer
or none changes nothing. A refusal that arrives during a pause answers a request sent before it and does not
lengthen it. During a pause `OtlpFetchTransport` gives a batch back as `OtlpRefused` without a request, so it never
enters the outbox; `sendOtlpJson` answers `paused`, on which the outbox leaves the batch as it is (no attempt
counted), goes on with the batches of other endpoints and looks again after 5 minutes, and a batch flushed from the
buffer is dropped; the metrics recorder drops what a flush collected without storing it and leaves its stored
payloads where they are; `RecordingsTransport` counts the batches queued behind the refused one, and each later
one, as failed. None of them makes a keepalive request to a paused endpoint. The batch the server refused is
dropped as before, also when it came from the outbox. The pauses are in memory: a new page starts without one. With
`debug` the refusal is logged once per endpoint and status.

The OTLP exporters send through `OtlpFetchTransport` (`transport/otlp-fetch.ts`), which takes the place of the
exporters' own transport (`sending()` in `client.ts` swaps it behind the exporter's private delegate, and a unit
test fails if an OpenTelemetry upgrade changes that shape). It gzips bodies of 1 KB and more with the browser's
`CompressionStream` for Traceway's own endpoints, never for a `telemetry` destination, and keeps the keepalive
accounting (60 KB and nine requests in flight), the timeout and the retries of the transport it replaces. `BodyEncoder`
also serves the outbox's and the metrics recorder's uploads. A hidden or closing page sends uncompressed: the client
calls `encoder.pageHidden()` from its hidden and unload hooks, which also lets a body that is still being compressed
leave at once. Export policy is rechecked for live batches and persisted JSON requests. Turning persistence off stops
its timers and clears stored telemetry; the remote-config cache is separate.

### Replay

rrweb (2.2) is imported lazily, so it loads only when replay is not off. `ReplayController` streams completed
segments, or keeps them in a byte- and age-bounded buffer. The server stores a session's segment under
`sessions/<id>/<index>.json`, so no index goes up twice with different events, as on the mobile SDKs. Buffering, a
flush uploads the buffered segments in the lookback window, which then leave the buffer, and ends the in-progress
segment: it goes up with `nextSegmentIndex()` as the clip of the triggering exception, and the next segment starts from
a new full snapshot. Streaming, the in-progress segment goes up as the exception's clip without a session or index:
the session gets the segment when it completes. Only a capture's flush while streaming sends the in-progress segment
under the index it will complete with, which the completed segment then replaces. A segment rotates on the first event at least
`segmentDuration` after its start, which is its last event; then `takeFullSnapshot()` starts the next one. rrweb
stamps that snapshot after serializing the page, so the event that filled the segment is older than it. A Meta or
FullSnapshot never rotates.

`SessionRecorder` turns the `maskAllInputs` setting into rrweb's `maskInputOptions` (`MASKED_INPUTS`: the types
rrweb's own `maskAllInputs: true` covers plus `hidden` and `file`, which that switch leaves out; unset when the
setting is off, so rrweb masks passwords only) and passes `maskTextSelector: ".traceway-mask"` and a
`blockSelector` of `.traceway-blank` plus the `img`, `picture`, `video`, `canvas` and `svg` elements inside or
carrying `.traceway-mask` (`BLOCK_SELECTOR` in `session-recorder.ts`). rrweb's `blockClass`, `maskTextClass` and
`ignoreClass` keep their defaults, so `rr-block`, `rr-mask` and `rr-ignore` still work. A blocked element is
serialized with only `class`, `rr_width` and `rr_height` and no children, and its input events are dropped; the
player draws an empty box of that size. These are the browser's equivalents of the mobile `traceway-mask` /
`traceway-blank` markers. Every event then goes through `maskEvent` (`replay/mask.ts`) before it is kept: inside
an element with class `traceway-mask` (found through the rrweb mirror, past shadow roots and same-origin frames) it
masks text-carrying attribute values, typed values and text that rrweb's own `closest()` check misses (added or
changed later in a shadow root or frame), drops `src`/`srcset`/`poster`/`rr_src` (where rrweb keeps the address of
a frame it cannot read) and turns `url()` in inline styles into `none`; an event it cannot mask is dropped, never
kept as it was. The text of a `<style>` is CSS, not text of the page: rrweb 2.1.7 puts no marker on a serialized
text node, so both `maskEvent` and the image sanitiser tell it by its parent. `replay.images` (core settings, default
`wifi`):
`off` adds `img, picture, image, input[type=image]` to the block selector; `wifi` keeps URL references
(`inlineImages` stays off); `always` runs `ImageInliner` (`replay/inline-images.ts`) on full snapshots, which sets
rrweb's `rr_dataURL` on serialized `<img>` nodes from an offscreen canvas (displayed size; alpha
scanned at every size, PNG ≤ 192 px with alpha, never JPEG, else JPEG 0.45 ≤ 384 px; ≤ 48 KiB after one half-size
retry, LRU of 128, 4 MiB per session, counted when a segment is taken for upload and kept in
sessionStorage across pages, 16 ms per event) and never touches the page's elements. A picture that taints the
canvas (another origin, loaded without `crossorigin`) is loaded again by `loadWithCors`: an `Image` of the SDK's own
with `crossOrigin = "anonymous"`, the page image's `referrerPolicy` and `fetchpriority=low`, at most 16 at a time.
Its copy goes into the nodes that wait for it while their `ReplaySegmentImages` is not `closed` (the recorder closes
a segment when it leaves `current`) and into the LRU for the next snapshots; a refused load marks the origin, which
is not asked again on that page. `replay/off-thread.ts` runs that work in a Worker of the SDK's own (inline
source from a `blob:` URL, started on first use), where the browser has `Worker`, `OffscreenCanvas` and
`createImageBitmap`: the main thread makes an `ImageBitmap` scaled to the copy's size and transfers it; the Worker
draws it, scans for alpha, encodes with `convertToBlob` under the same limits and answers a data URL, or `tainted`. A
picture of another origin the page loaded without `crossorigin` goes straight to its CORS copy. At most 16 copies are
in flight (`MAX_PENDING_COPIES`); past that a picture waits for the next snapshot. `RecordingsTransport` gzips each
batch in the same Worker with `CompressionStream`, else with `CompressionStream` on the main thread, else with
fflate; the keepalive path of a closing page stays synchronous (fflate). A Worker that cannot start (a CSP without
`blob:` in `worker-src`) or fails gives all of it back to the main thread for the page's life. Mutation adds are only sanitized, never given a copy: when rrweb 2.2's Replayer
seeks, it builds them into its virtual DOM (rrdom), and rrweb-snapshot's `buildNode` reads `currentSrc` of an `img`
with `rr_dataURL`, which an rrdom element does not have; the throw loses the rest of the mutation. `ReplaySegmentImages` holds a
segment's allowance of 131,072 characters of copies; the copy that would go over it removes every `rr_dataURL` the
segment has and stops the encoder until the next segment, and nothing else changes, so the segment is what `wifi`
records. Under every policy `ImageInliner.sanitize` removes page-supplied `data:image/` values from attributes,
`style`, `_cssText`, style text and CSSOM events, except `data:image/svg+xml` values of at most 4,096 characters;
an `<img>` left without `src` and `srcset` by that gets `rr_width`/`rr_height` and a sized inline style (taken back
by the attribute change that gives it a source again), and `srcdoc` and a `data:` `rr_src` are never kept. A policy
change restarts rrweb
like an input-masking change. `clampToCeilings` holds `replay.images` at the `replayImages` option
(`Ceilings.replayImages`, `off` when the replay ceiling is off) and keeps `maskAllInputs` on when the page set
`collection.replay.maskAllInputs: true` (`Ceilings.maskAllInputs`), so no remote overlay goes past either.

### React Native (2.1)

`@tracewayapp/react-native` is the browser pipeline with React Native's sources of telemetry in front of it and a
native recorder behind it.

**Shared code, not a copy.** `packages/react-native/src/pipeline.ts` re-exports the modules of `packages/frontend/src`
that need no browser: `otel/router.ts` (`TelemetryRouter`, `ControlLogProcessor`, `ControlSpanProcessor`),
`otel/events.ts`, `persistence/otlp-json.ts`, `error-limiter.ts`, `screen-state.ts`. tsup bundles them into the React
Native build, so a change to the router is a change to both SDKs; nothing of `frontend` is a dependency of the
published package. One module is swapped: `frontend/src/persistence/otlp-serialize.ts` turns records into OTLP JSON
through `@opentelemetry/otlp-transformer`'s index and a `TextDecoder`; `react-native/src/otel/otlp-serialize.ts` makes
the same JSON from the transformer's JSON half alone (deep imports of the exactly pinned version), without
`TextDecoder` and without the protobuf serializers. `build-plugins.ts` holds the one rule both the bundler (esbuild,
`tsup.config.ts`) and the tests (Vite, `vitest.config.ts`) apply; `otel/otlp-serialize.test.ts` asserts both
serializers produce the same JSON. A module added to `pipeline.ts` must not touch `window`, `document` or storage
at import time.

**What is React Native's own** (`packages/react-native/src`):

- `client.ts` (`TracewayReactNativeClient`): the orchestration `frontend/src/client.ts` does for a page, for an app:
  resource, providers, settings, triggers, captures (remote and local, kept across runs), OpAMP, health records,
  session events. Methods keep the browser client's names.
- `instrumentation/`: `errors.ts` (`ErrorUtils` handler; a fatal error in a release build waits for `flush()` up to
  2 s before the previous handler ends the app; Hermes' rejection tracker), `console.ts`, `network.ts` (CLIENT spans
  from `XMLHttpRequest.prototype.open/send`: React Native's `fetch` is a polyfill over it, so wrapping `fetch` too
  would record every request twice).
- `interaction.ts`: there is no context manager that follows promises in React Native, so "inside `run()`" is the
  synchronous part of the callback; a stack of running interaction spans gives request spans their parent.
- `session/session-manager.ts`: the mobile rules (Android's `SessionManager`): inactivity is counted while the app
  is in the background; in the foreground the 30 s check counts as activity.
- `otel/transport.ts`: OTLP/HTTP JSON over `fetch`, gzipped (with fflate on iOS; on Android React Native's networking
  compresses a text body that says `Content-Encoding: gzip` and takes that header off a binary one, so there it is
  handed the text), one request at a time per endpoint. No answer (no connection, none within 30 s): tried again
  after 5 s doubling to 5 min, never dropped for it. A 429 or 5xx: retried after 5/30/120 s, then dropped. A
  401, 403 or 404: the queue is dropped and the sender takes nothing for 1 min, doubling to 30 min with each
  further refusal; a 2xx ends it (each of the three senders on its own). 50 requests and 4 MiB kept in memory.
  There is no outbox on disk.
- `otel/binary-fetch.ts`: the OpAMP exchange over `XMLHttpRequest` with `responseType = "arraybuffer"`, because
  `Response.arrayBuffer()` is not there on every React Native version.
- `metrics/metrics-recorder.ts`: `core`'s `MetricAggregator` and `encodeMetrics` with the mobile metric names
  (`app.session`, `app.user`, `app.user.affected{issue}`, `app.crash`, `app.request.*`). Users are counted like
  Android's `MetricsRecorder.user`: once per UTC day from a record in the native store, sampled by installation.
- `storage.ts`: the instance id, the cached settings, the session, trigger progress and captures live in the native
  module's key-value store (SharedPreferences, UserDefaults), read synchronously once per key; in memory without the
  module.
- `platform.ts`: every use of `react-native`, and the native module's contract (`TracewayNativeModule`).

**Replay.** `replay/replay-controller.ts` (`NativeReplayController`) holds no frames. It tells the native module
(`TracewayReactNative`) the session (`replaySetSession`), the settings (`replayApply`: mode, `maxAgeMs`,
`sessionSampled`, `maskAllInputs`, `images`), the screen name (`replaySetScreen`) and when to upload a clip
(`replayFlush(lookbackMs, exceptionId, fatal)`); the state is held until `replayStart` has resolved and sent once.
The native side is the headless engine `TracewayReplay` both native SDKs expose in 2.1.0: their `WireframeRecorder`,
`ReplayController`, `RecordingsTransport` and `CollectionBudget`, without the rest of the SDK. It owns the segment
index per session, the upload to `/api/recordings`, the picture and collection budgets and the foreground/background
handling. `replayStats` returns its counters, which session events and `traceway.collection.health` add to the
JavaScript side's own. `traceway.replay.status` on an exception is `requested` when the recorder was asked for the
clip, `buffer_unavailable` when it was not running yet, `disabled` when replay is off or the module is missing.

- Android (`packages/react-native/android`): Kotlin module on `com.tracewayapp:traceway`; a `TracewayViewDescriber`
  tells the SDK's capture what React Native's own views show (text a view draws itself, Fresco's bitmaps, the
  backgrounds and clipping of `ReactViewGroup`).
- iOS (`packages/react-native/ios`): the module (`TracewayReactNative.swift`, `.m`) on the traceway-ios Swift
  package, which `TracewayReactNative.podspec` declares with React Native's `spm_dependency` (the SDK has no pod).
  The module uses the SDK's public API only. React Native's views are recognized by class name inside the SDK's
  `WireframeCapture`.
- Masks are the native markers: `testID` becomes the view tag on Android and `accessibilityIdentifier` on iOS, so
  `testID="traceway-mask"` is all `<TracewayMask>` renders.

**Tests.** `npm test -- --project react-native` runs the units in Node with `test/react-native-stub.ts` standing in
for `react-native` and `test/fake-native.ts` for the native module. `packages/react-native/e2e` is the device run:
`flow.yaml` (Maestro), `verify.mjs` (reads the run back from a Traceway instance), `render-replay.mjs` (the stored
replay in Chromium next to device screenshots), and `node-smoke/` (the built package in Node against a real server,
with a stand-in recorder). `.github/workflows/react-native-e2e.yml` runs it on an Android emulator and an iOS
Simulator.

### Tests

`npm run test:browser` builds the browser bundle and runs Chromium against a disposable local HTTP fixture. Install
the browser once with `npx playwright install chromium`. It covers remote cancellation, hard limits, real rrweb
masking changes, the `traceway-mask` / `traceway-blank` classes, navigation across three pages, final replay on pagehide, and outbox recovery. No cloud service is used.

`npm test` covers the units. `packages/frontend/src/e2e.live.test.ts` runs against a live server when
`TRACEWAY_E2E_CONNECTION`, `TRACEWAY_E2E_JWT` and `TRACEWAY_E2E_PROJECT` are set (the project needs a rule streaming
custom events for `user.id = e2e-user`).

---

# 1.x reference

The browser snippets below use the 2.1 start call (`init({ token })`, the `token` prop or field of the wrappers),
so they can be copied as they are; 1.x took a connection string. `@tracewayapp/backend` and `@tracewayapp/nestjs`
still take one, see [Connection String Format](#connection-string-format).

A monorepo containing JavaScript/TypeScript SDKs for Traceway error tracking.

## Packages

| Package | Description |
|---------|-------------|
| [`@tracewayapp/core`](./packages/core) | Core types and utilities |
| [`@tracewayapp/backend`](./packages/backend) | Node.js backend SDK with AsyncLocalStorage context |
| [`@tracewayapp/nestjs`](./packages/nestjs) | NestJS integration with module, middleware, and decorators |
| [`@tracewayapp/frontend`](./packages/frontend) | Browser SDK with global error handlers |
| [`@tracewayapp/react`](./packages/react) | React integration with Provider and ErrorBoundary |
| [`@tracewayapp/vue`](./packages/vue) | Vue.js integration with plugin and composable |
| [`@tracewayapp/svelte`](./packages/svelte) | Svelte integration with context setup |
| [`@tracewayapp/jquery`](./packages/jquery) | jQuery integration with automatic AJAX error capture |
| [`@tracewayapp/sourcemap-upload`](./packages/sourcemap-upload) | CLI tool for uploading source maps |

## Quick Start

### NestJS

```ts
// app.module.ts
import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import {
  TracewayModule,
  TracewayMiddleware,
  TracewayExceptionFilter,
} from "@tracewayapp/nestjs";

@Module({
  imports: [
    TracewayModule.forRoot({
      connectionString: "your-token@https://cloud.tracewayapp.com/api/report",
      debug: true,
      onErrorRecording: ["url", "query", "body", "headers"],
    }),
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: TracewayExceptionFilter,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TracewayMiddleware).forRoutes("*");
  }
}
```

```ts
// Using TracewayService and @Span decorator
import { Injectable } from "@nestjs/common";
import { TracewayService, Span } from "@tracewayapp/nestjs";

@Injectable()
export class UsersService {
  constructor(private readonly traceway: TracewayService) {}

  @Span("db.users.findAll")
  async findAll() {
    // Automatically creates a span for this method
    return this.userRepository.find();
  }

  async doSomething() {
    // Manual span creation
    const span = this.traceway.startSpan("custom.operation");
    try {
      await someOperation();
    } finally {
      this.traceway.endSpan(span);
    }

    // Manual exception capture
    this.traceway.captureException(new Error("Something went wrong"));

    // Set trace attributes
    this.traceway.setTraceAttribute("userId", "123");
  }
}
```

### React

```tsx
import { TracewayProvider, TracewayErrorBoundary, useTraceway } from "@tracewayapp/react";

function App() {
  return (
    <TracewayProvider token={import.meta.env.VITE_TRACEWAY_TOKEN}>
      <TracewayErrorBoundary fallback={<div>Something went wrong</div>}>
        <MyApp />
      </TracewayErrorBoundary>
    </TracewayProvider>
  );
}

function MyComponent() {
  const { captureException, captureMessage } = useTraceway();

  async function handleClick() {
    try {
      await doSomething();
    } catch (err) {
      captureException(err as Error);
    }
  }

  return <button onClick={handleClick}>Do Something</button>;
}
```

### Vue

```ts
// main.ts
import { createApp } from "vue";
import { createTracewayPlugin } from "@tracewayapp/vue";
import App from "./App.vue";

const app = createApp(App);

app.use(
  createTracewayPlugin({
    token: import.meta.env.VITE_TRACEWAY_TOKEN,
  })
);

app.mount("#app");
```

```vue
<!-- Component.vue -->
<script setup lang="ts">
import { useTraceway } from "@tracewayapp/vue";

const { captureException, captureMessage } = useTraceway();

function handleClick() {
  try {
    doSomething();
  } catch (err) {
    captureException(err as Error);
  }
}
</script>

<template>
  <button @click="handleClick">Do Something</button>
</template>
```

### Svelte

```svelte
<!-- App.svelte (root component) -->
<script>
  import { setupTraceway } from "@tracewayapp/svelte";

  setupTraceway({
    token: import.meta.env.VITE_TRACEWAY_TOKEN,
  });
</script>

<slot />
```

```svelte
<!-- Component.svelte -->
<script>
  import { getTraceway } from "@tracewayapp/svelte";

  const { captureException, captureMessage } = getTraceway();

  function handleClick() {
    try {
      doSomething();
    } catch (err) {
      captureException(err);
    }
  }
</script>

<button on:click={handleClick}>Do Something</button>
```

### Vanilla JavaScript

```ts
import * as traceway from "@tracewayapp/frontend";

// Initialize once at app startup
traceway.init({
  token: import.meta.env.VITE_TRACEWAY_TOKEN,
  debug: true, // optional: log captured errors to console
});

// Manual capture
try {
  doSomething();
} catch (err) {
  traceway.captureException(err);
}

// Capture with attributes
traceway.captureExceptionWithAttributes(error, {
  userId: "user-123",
  page: "/checkout",
});

// Capture a message
traceway.captureMessage("User completed checkout");

// Force flush (usually automatic)
await traceway.flush();
```

## Package Details

### @tracewayapp/core

Core types and utilities shared across all packages.

```ts
import { nowISO, type ExceptionStackTrace, type ReportRequest } from "@tracewayapp/core";
```

### @tracewayapp/backend

Node.js backend SDK with AsyncLocalStorage-based context propagation:

```ts
import {
  init,
  shutdown,
  captureException,
  captureMessage,
  captureMetric,
  captureMetricWithTags,
  startSpan,
  endSpan,
  measureTask,
  withTraceContext,
  setTraceAttribute,
  setTraceResponseInfo,
  captureCurrentTrace,
} from "@tracewayapp/backend";

// Initialize once at app startup
init("your-token@https://cloud.tracewayapp.com/api/report", {
  debug: true,
  version: "1.0.0",
  serverName: "api-server-1",
  sampleRate: 1.0,
  errorSampleRate: 1.0,
});

// Wrap HTTP requests with trace context
withTraceContext({ endpoint: "GET /api/users", clientIP: "127.0.0.1" }, async () => {
  // Create spans for operations
  const span = startSpan("db.query");
  await db.query("SELECT * FROM users");
  endSpan(span);

  // Set response info and capture trace
  setTraceResponseInfo(200, 1024);
  captureCurrentTrace();
});

// Measure background tasks
measureTask("process-emails", async () => {
  await processEmails();
});

// Graceful shutdown
await shutdown();
```

### @tracewayapp/nestjs

NestJS integration with module, middleware, exception filter, and decorators:

- `TracewayModule.forRoot(options)` - Initialize with static configuration
- `TracewayModule.forRootAsync(options)` - Initialize with async configuration
- `TracewayMiddleware` - Request tracing middleware
- `TracewayExceptionFilter` - Global exception filter with error recording
- `TracewayService` - Injectable service for manual operations
- `@Span(name?)` - Decorator for automatic span creation

**Configuration Options:**

```ts
interface TracewayModuleOptions {
  connectionString: string;        // Required: token@endpoint
  debug?: boolean;                 // Log debug info
  version?: string;                // App version
  serverName?: string;             // Server identifier
  sampleRate?: number;             // Trace sampling rate (0-1)
  errorSampleRate?: number;        // Error trace sampling rate (0-1)
  ignoredRoutes?: string[];        // Routes to skip tracing
  onErrorRecording?: Array<"url" | "query" | "body" | "headers">;
}
```

**Async Configuration:**

```ts
@Module({
  imports: [
    TracewayModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        connectionString: config.get("TRACEWAY_CONNECTION_STRING"),
        debug: config.get("NODE_ENV") !== "production",
      }),
      inject: [ConfigService],
    }),
  ],
})
export class AppModule {}
```

### @tracewayapp/frontend

Browser SDK that provides:
- `init(connectionString, options?)` - Initialize the SDK
- `captureException(error)` - Capture an error
- `captureExceptionWithAttributes(error, attributes)` - Capture with metadata
- `captureMessage(message)` - Capture a message
- `flush()` - Force send buffered events
- `createAxiosInterceptor()` - Returns an Axios request interceptor for distributed tracing
- `getActiveDistributedTraceId()` - Returns the active distributed trace ID (if a fetch is in-flight)
- `DISTRIBUTED_TRACE_HEADER` - The header name used for distributed tracing (`traceway-trace-id`)

Automatically installs global handlers for:
- `window.onerror` - Uncaught exceptions
- `window.onunhandledrejection` - Unhandled promise rejections

Automatically instruments:
- `window.fetch` - Injects `traceway-trace-id` header on same-origin requests for distributed tracing
- `XMLHttpRequest` - Injects `traceway-trace-id` header on same-origin XHR requests (covers `$.ajax()` and other XHR-based libraries)

#### Distributed Tracing (Frontend ↔ Backend)

The frontend SDK can correlate browser errors with the backend requests that caused them by propagating a `traceway-trace-id` header.

##### With fetch (automatic)

When you call `init()`, the SDK monkey-patches `window.fetch` to automatically inject a `traceway-trace-id` header on **same-origin** requests. Cross-origin requests are left untouched.

If an error occurs during the lifecycle of a fetch call (in a `.then()` handler or anywhere synchronously after), the SDK automatically tags the captured exception with the distributed trace ID.

```ts
import * as traceway from "@tracewayapp/frontend";

traceway.init({ token: "YOUR_TOKEN" });

// fetch calls are automatically instrumented — no extra code needed
const res = await fetch("/api/orders", { method: "POST", body: JSON.stringify(order) });
```

##### With Axios (manual interceptor)

For Axios, add the interceptor to your instance:

```ts
import axios from "axios";
import { createAxiosInterceptor } from "@tracewayapp/frontend";

const api = axios.create({ baseURL: "/api" });
api.interceptors.request.use(createAxiosInterceptor());

// All requests through this instance will include the traceway-trace-id header
const res = await api.post("/orders", order);
```

**Note:** The Axios interceptor injects the header but does not set the module-level active trace ID. Automatic exception correlation (for global error handlers) only works with `fetch`. For Axios, pass the distributed trace ID explicitly if needed:

```ts
try {
  await api.post("/orders", order);
} catch (err) {
  traceway.captureException(err, {
    distributedTraceId: err.config?.headers?.["traceway-trace-id"],
  });
}
```

##### Backend Setup

On the backend, the NestJS middleware (and any middleware using `@tracewayapp/backend`) automatically:
1. Reads the `traceway-trace-id` header from incoming requests
2. Echoes it back in the response header
3. Stores it in the trace context — all traces and exceptions captured during that request are tagged with the distributed trace ID

This lets you click on an error in the Traceway dashboard and see the corresponding backend request, or vice versa.

#### Session Replay

The frontend SDK includes built-in session replay powered by [rrweb](https://github.com/rrweb-io/rrweb) (`^2.0.0-alpha.18`).

- **Enabled by default** — controlled by the `sessionRecording` option (defaults to `true`). Only activates when `window` is available.
- **Segment rotation** — DOM events are recorded into segments that rotate every 30 seconds (configurable via `sessionRecordingSegmentDuration` in ms).
- **Always-on sessions** (`recordAllSessions: true`) — see the package README for the lifecycle. The session lives in `sessionStorage` (`src/session-store.ts`) so page loads of the same tab continue it; hidden-page and unload flushes go through `sendReportKeepalive` (`src/transport.ts`), which gzips synchronously with `fflate` and keeps every request within the browser's 64 KiB keepalive budget.
- **Buffering** — The recorder keeps at most 2 segments in memory (the current segment and the previous one).
- **Exception attachment** — When an exception is captured, the recorder's segments are automatically attached to it via a `sessionRecordingId` field, so the replay can be viewed alongside the error in the Traceway dashboard.
- **Flush behavior** — On sync, pending recordings are sent with the exception batch. Calling `flush()` stops the recorder and sends all remaining data.

```ts
traceway.init({
  token: "YOUR_TOKEN",
  sessionRecording: true,               // default
  sessionRecordingSegmentDuration: 30000, // default: 30s
});
```

### @tracewayapp/react

React-specific integration:
- `TracewayProvider` - Context provider that initializes the SDK
- `TracewayErrorBoundary` - Error boundary that auto-captures render errors
- `useTraceway()` - Hook to access capture methods

### @tracewayapp/vue

Vue.js integration:
- `createTracewayPlugin(options)` - Vue plugin for initialization
- `useTraceway()` - Composable to access capture methods
- Automatic `app.config.errorHandler` for Vue component errors

### @tracewayapp/svelte

Svelte integration:
- `setupTraceway(options)` - Initialize and provide context
- `getTraceway()` - Get capture methods from context

### @tracewayapp/jquery

jQuery integration with automatic AJAX error capture and distributed tracing:
- `init(connectionString, options?)` - Initialize the SDK and install jQuery error handlers
- `captureException(error)` - Capture an error
- `captureExceptionWithAttributes(error, attributes)` - Capture with metadata
- `captureMessage(message)` - Capture a message
- `flush()` - Force send buffered events

Calling `init()` automatically:
1. Initializes `@tracewayapp/frontend` (global handlers, fetch/XHR instrumentation, session recording)
2. Installs a global `$(document).ajaxError()` handler that captures AJAX failures with URL, method, status code, and distributed trace ID

```js
import { init } from "@tracewayapp/jquery";

init({ token: "YOUR_TOKEN" });

// AJAX errors are captured automatically — no extra code needed
$.ajax({ url: "/api/users", method: "GET" });
```

### @tracewayapp/sourcemap-upload

CLI tool for uploading JavaScript source maps to the Traceway backend so that stack traces can be deobfuscated.

**CLI command:** `traceway-sourcemaps`

**Flags:**

| Flag | Description | Required |
|------|-------------|----------|
| `--url <url>` | Traceway backend URL | Yes (or `TRACEWAY_URL` env var) |
| `--token <token>` | Source map upload token | Yes (or `TRACEWAY_SOURCEMAP_TOKEN` env var) |
| `--version <version>` | App version to associate with the maps | Yes |
| `--directory <dir>` | Directory to search for `.map` files (default: `.`) | No |

**How it works:**
- Recursively finds all `.map` files in the target directory using glob (`**/*.map`)
- Validates each file is under the **50 MB** size limit
- Uploads all files in a single multipart `POST` request to `{url}/api/sourcemaps/upload` with a `Bearer` token header
- The `version` field is included in the form data so the backend can associate maps with a release

**Usage example:**

```bash
# Using flags
traceway-sourcemaps \
  --url https://cloud.tracewayapp.com \
  --token sm_abc123 \
  --version 1.2.0 \
  --directory ./dist

# Using environment variables
TRACEWAY_URL=https://cloud.tracewayapp.com \
TRACEWAY_SOURCEMAP_TOKEN=sm_abc123 \
traceway-sourcemaps --version 1.2.0 --directory ./dist
```

## Error Handling Patterns

### React

```tsx
// Automatic via ErrorBoundary (render errors)
<TracewayErrorBoundary fallback={<ErrorUI />}>
  <MyComponent />
</TracewayErrorBoundary>

// Manual in event handlers
const { captureException } = useTraceway();
try {
  await riskyOperation();
} catch (err) {
  captureException(err as Error);
}
```

### Vue

```vue
<script setup>
// Automatic via errorHandler (component errors)
// Manual capture:
const { captureException } = useTraceway();

async function handleClick() {
  try {
    await riskyOperation();
  } catch (err) {
    captureException(err);
  }
}
</script>
```

### Svelte

```svelte
<script>
  // Manual capture:
  const { captureException } = getTraceway();

  function handleClick() {
    try {
      riskyOperation();
    } catch (err) {
      captureException(err);
    }
  }
</script>
```

### Global Errors (All Frameworks)

The SDK automatically captures:
- Uncaught exceptions (`window.onerror`)
- Unhandled promise rejections (`window.onunhandledrejection`)

## Flush & Shutdown Timeout

Both the frontend and backend SDKs expose a graceful-shutdown method that drains pending data before returning. Each accepts an optional `timeoutMs` parameter — when provided, the method races the upload against a `setTimeout` and resolves as soon as either completes (via `Promise.race`).

### Frontend — `flush(timeoutMs?)`

1. Clears the debounce timer and retry timer so no further delayed syncs fire.
2. Stops the session recorder (if active).
3. Sends all pending exceptions and session recordings in a single sync call.

**Default timers:**

| Option | Default | Description |
|--------|---------|-------------|
| `debounceMs` | `1500` | Delay before batching and sending exceptions |
| `retryDelayMs` | `10000` | Delay before the first retry of a failed sync; doubles up to 5 minutes |

```ts
// Wait for flush to complete (no timeout)
await traceway.flush();

// Wait at most 3 seconds, then give up
await traceway.flush(3000);
```

### Backend — `shutdown(timeoutMs?)`

1. Clears the collection interval and metrics interval timers.
2. Rotates the current collection frame into the send queue.
3. Gzips and uploads all remaining frames.

All background timers use `.unref()` so they do not prevent the Node.js process from exiting naturally.

**Default timers:**

| Option | Default | Description |
|--------|---------|-------------|
| `collectionInterval` | `5000` | How often frames are rotated and queued for upload |
| `uploadThrottle` | `2000` | Minimum interval between upload attempts |
| `metricsInterval` | `30000` | How often system metrics are collected |

```ts
// Wait for shutdown to complete (no timeout)
await shutdown();

// Wait at most 5 seconds, then give up
await shutdown(5000);
```

## Development

### Prerequisites

- Node.js >= 18
- npm >= 9

### Setup

```bash
npm install
```

### Build

```bash
npm run build
```

### Test

```bash
npm test
```

### Run Demo Apps

```bash
# React
cd packages/react/examples/react-demo && npm install && npm run dev

# Vue
cd packages/vue/examples/vue-demo && npm install && npm run dev

# Svelte
cd packages/svelte/examples/svelte-demo && npm install && npm run dev
```

## CDN Usage

The `frontend` and `jquery` packages include IIFE builds that work in plain `<script>` tags — no bundler required. These are served automatically by jsdelivr and unpkg after publishing to npm.

### Available CDN Bundles

| Package | Global Variable | CDN URL |
|---------|----------------|---------|
| `@tracewayapp/frontend` | `window.Traceway` | `https://cdn.jsdelivr.net/npm/@tracewayapp/frontend@2/dist/traceway.iife.global.js` |
| `@tracewayapp/jquery` | `window.TracewayJQuery` | `https://cdn.jsdelivr.net/npm/@tracewayapp/jquery@2/dist/traceway-jquery.iife.global.js` |

### Usage

```html
<!-- Framework-agnostic -->
<script src="https://cdn.jsdelivr.net/npm/@tracewayapp/frontend@2/dist/traceway.iife.global.js"></script>
<script>
  Traceway.init({ token: "YOUR_TOKEN" });
</script>
```

```html
<!-- jQuery -->
<script src="https://code.jquery.com/jquery-3.7.1.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@tracewayapp/jquery@2/dist/traceway-jquery.iife.global.js"></script>
<script>
  TracewayJQuery.init({ token: "YOUR_TOKEN" });
</script>
```

### How It Works

The IIFE builds are produced by tsup alongside the regular ESM/CJS builds. Each package's `package.json` has `unpkg` and `jsdelivr` fields pointing to the IIFE file, so the CDNs auto-serve them at the default URL. No separate CDN deployment step is needed — publishing to npm makes the files available on CDN within minutes.

## Publishing

Releases are made by the GitHub workflow `.github/workflows/publish.yml` (`scripts/release.mjs`), run by hand on
`main`: see [docs/releases.md](docs/releases.md). It builds, runs the unit, release, browser and bundle-size checks,
sets the version of all ten active packages and their internal dependencies in its own checkout (`core`, `opamp`,
`frontend`, `react`, `react-native`, `vue`, `svelte`, `jquery`, `sourcemap-upload`, `bundler-plugin`), publishes them
in dependency order with provenance and pushes the `vVERSION` tag. A dry run does everything but publish and tag.

`publish.sh` and `release-beta-2.0.0` are the scripts earlier releases were made with. They are kept for reference
and must not be used for a release: `publish.sh` knows nine packages (not `@tracewayapp/opamp`, which
`@tracewayapp/frontend` depends on at the exact version), runs no tests or size check, and its `npm version` step
stops when the version it is given is the one the tree already has.

## Connection String Format

The browser packages start with `token` and `baseUrl` (see Version 2 above). `@tracewayapp/backend`,
`@tracewayapp/nestjs` and `@tracewayapp/react-native` take a connection string:

```
<token>@<endpoint>
```

Example, in the form the dashboard's Connection page shows:
```
abc123@https://cloud.tracewayapp.com/api/report
```

The connection string is parsed into:
- **Token**: Authentication token for your project
- **Endpoint**: URL where error reports are sent (a self-hosted server's own address instead of Traceway Cloud's)

## License

MIT


## Diagnostic collection accounting

The frontend admission budget is shared by diagnostic logs/spans and replay segments: 50 MiB of serialized UTF-8 data and 10,000 events per session, persisted in sessionStorage. Error, lifecycle/control and web-vital logs are exempt; errors retain their separate limiter. Existing outbox batches were admitted before persistence and retries are not charged again. Replay counts rrweb events. Health events and session snapshots expose budget drops, error suppression, buffer evictions and terminal replay delivery failures. Limits are per session, not a project-wide wire-byte quota.

Trigger fire counts/cooldowns survive reloads for the same session. Non-replay flush actions on the default exception trigger may still run when its replay cooldown or clip cap blocks a new clip. Disabled or sampled-out triggers do not bypass their policy.

Explicit interaction handles activate an OTel span context through run/bind and captureException; they do not patch arbitrary async continuations. A failed interaction root streams when it ends after its error flush, respecting network ceilings. Browser diagnostic spans never produce endpoint/task/AI aggregate rows, including when the resource identifies the browser SDK in a mistakenly selected backend project.
