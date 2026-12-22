# Changelog

## 2.3.0

All ten active npm packages share this version. Applications using 2.2 can keep their existing configuration.

- **Browser replay reliability & consent**: revoking or disabling replay invalidates work still compressing in the Worker; `Retry-After` deadlines are honored across flushes, `pagehide`, `discard()`, and shutdown (capped at one day); retries respect the upload queue limit; `RefusalGate` is rechecked after async compression; oversized closing-tab segments strip inline `rr_dataURL` copies (including 528–1,056 KiB batches) so final layout and events still leave via `keepalive`.
- **Session boundaries & privacy**: browser and React Native sessions stay within opt-in boundaries without backdating to unreported launches or leaking pre-opt-in referrers; `pagehide`/`shutdown()` check for inactivity expiry and clamp `maxDurationMs`; stored sessions reject invalid segment indices and future timestamps; React Native snapshots reported user attributes (respecting the 1 MiB iOS `UserDefaults` limit) so recovered session ends never inherit the next user.
- **Remote config & OpAMP**: active capture and trigger overrides bypass `replay.sessionSampleRate`; cached captures wait for OpAMP confirmation; 401/403/404 clears stale cached config from persistent storage; `onConnected` does not fire when `onRemoteConfig` fails.
- **Symbolication, bundler & tooling**: Rollup plugin tolerates malformed `.map` JSON and uppercase debug IDs; shared `TextEncoder` reduces hot-path allocations; web store test harnesses strip authorization headers from exports and keep WebM fallbacks when MP4 conversion is unavailable.

The Git tag also includes shutdown/concurrency and middleware fixes in the deprecated backend and NestJS packages. Neither package is part of the npm release.

## 2.2.0

All ten active npm packages share this version. Applications using 2.1 can keep their existing configuration.

- Metrics keep units and dimensions distinct and continue counting known overflow groups at the limit.
  Wildcard triggers match redacted log text that starts with an asterisk.
- The browser SDK checks for session expiry before accepting new input. Replay event types now match rrweb.
- OpAMP cancels pending polls on stop, ignores late responses and recovers when a request or its response body stalls.
- React, React Native, Vue and Svelte remove stale attributes correctly, including keys such as `constructor`.
  Vue keeps the current route when a navigation guard cancels a transition. jQuery can retry a failed AJAX handler installation.
- React Native measures string request bodies in UTF-8 bytes.
- Debug ID injection preserves directives such as `"use strict"` and leaves string expressions intact.
  The source map uploader traverses directories ending in `.js` or `.map` without trying to upload the directories themselves.

The Git tag also includes fixes for forked spans in the deprecated backend SDK and error responses in the deprecated NestJS SDK. Neither package is part of the npm release.

## 2.1.0 — 2026-11-30

All ten workspace packages move to 2.1.0 together, as the repo releases them: the browser packages (`core`,
`opamp`, `frontend`, `react`, `vue`, `svelte`, `jquery`) and `react-native`, `sourcemap-upload` and
`bundler-plugin`. `@tracewayapp/react-native` is rebuilt in this release: see
[React Native](#react-native-tracewayappreact-native-opentelemetry-from-javascript-session-replay-from-the-native-sdks) below.

### New start API (`@tracewayapp/frontend`, React, Vue, Svelte, jQuery)

- `init({ token: "YOUR_TOKEN" })` starts the SDK: `token` is the project token, `baseUrl` (default
  `https://cloud.tracewayapp.com`) is only needed for a self-hosted server, and every other option goes in the same
  object. React `<TracewayProvider token={…} baseUrl={…} options={…}>`, Vue `createTracewayPlugin({ token, baseUrl,
  options })`, Svelte `setupTraceway({ token, baseUrl, options })`, jQuery `init({ token, … })`.
- The 2.0 form `init("token@https://host", options)` and the wrappers' `connectionString` prop or field still work,
  deprecated, with one console warning that names the new form (never the token). Every variation is read the same
  way (CONTRACT §16.1): with or without `/api` or `/api/report`, trailing slashes, a query string or whitespace;
  without a scheme `https://` is added (`http://` for `localhost`, `127.0.0.1`, `10.0.2.2` and `[::1]`); a server
  under a sub-path keeps its path. A `baseUrl` passed alone is normalized by the same rules. A string or URL the SDK
  cannot use leaves it off with one warning; `init()` never throws.
- Without a token and without a `telemetry` destination, the warning says what to pass and asks whether the
  environment variable is set in this build, instead of a message about standalone telemetry.
- `telemetry` (an OTLP/HTTP `url`, `headers`, per-signal `logs`/`traces`/`metrics`) sends logs, traces and metrics
  to another OpenTelemetry provider; with a token, errors, replay, captures and remote config stay on Traceway;
  without one the SDK runs standalone.

### Browser (`@tracewayapp/frontend`, re-exported by the React, Vue, Svelte and jQuery packages)

- `log(message, level?, attributes?)` records a log line (`TracewayLogLevel`), a console-signal record with
  `log.source = "api"`, like the mobile SDKs' `log`.
- New in this release: the `traceway-mask` class hides text (`*`) and pictures (placeholder boxes) in the replay, and
  `traceway-blank` records an empty box of the element's size. Inside them it also hides attribute values that carry
  text (`title`, `alt`, `aria-*`, `data-*`, `placeholder`, `label`, `href`, `value`), what is typed into fields with
  `maskAllInputs` off, `src`/`srcset`/`poster`, the address of an iframe of another origin and pictures in `style`
  attributes, and text that shadow roots and same-origin frames inside them render or change after recording
  started. rrweb's `rr-mask`, `rr-block` and
  `rr-ignore` keep working.
- Exceptions, messages, log lines (`console.*`, `log()`) and actions (`recordAction`, clicks) carry the screen keys of
  the mobile SDKs: `app.screen.name` (the route template, else the path), `app.screen.route`, `app.screen.previous`,
  `app.screen.duration_ms` and `viewport`. History navigations carry the name and route template of the screen they
  arrive at.
- `recordNavigation(path, action = "push", from?, route?)` records a navigation the address does not show, with the
  mobile SDKs' record (`url.full`, `navigation.action`, `browser.navigation.type`, `navigation.to`,
  `navigation.from`, `app.screen.name`, `app.screen.route`). Each arrival is a page view of the performance metrics
  (memory and hash routers, modals, wizard steps), `"replace"` of the same path is not, and `"remove"` is not an
  arrival: no `navigation.to`, the screen stays, as on Android. A route change the SDK follows from the address that
  the app also reports counts once, and the first screen a hash or memory router reports within a second of the page
  load names the landing view (one page view per load, filed under the reported route with the load's web vitals).
  When the address really changes in the first second, both pages are counted.
- `tracer()` returns the SDK's OpenTelemetry tracer for spans of your own (`undefined` before `init()`); they carry the
  session id and nest under the interaction whose `run()` they start in. The SDK still registers no OpenTelemetry
  globals.
- `startInteraction(name, attributes?)` returns a `TracewayInteraction` with the mobile SDKs' members: `traceId`,
  `spanId`, `isEnded`, `run`, `bind`, `setAttribute(key, value)`, `captureException` and `end(failed?)`
  (`end(true)` marks it failed without an exception). Before `init()` the same members exist and only run the work.
- `beforeCapture` receives `TracewayCapturedError` (`CapturedException` stays as a deprecated alias) with the mobile
  SDKs' `error`, the value thrown or passed to `captureException` (undefined for a message), and `isMessage`, so
  `beforeCapture: (e) => !(e.error instanceof PaymentDeclined)` works.
- The replay honours `replay.images` (default `"wifi"`): `"off"` records pictures as empty boxes of their size,
  `"wifi"` keeps URL references, `"always"` also adds small copies of the `<img>` pictures the SDK may read to the
  replay's full snapshots (displayed size, at most 384 px, JPEG 0.45, at most 48 KiB each, 128 kept, 4 MiB per
  session) without touching the page's own `<img>` elements. That is a picture of the page's origin, and one of another origin (a CDN) whose server allows
  CORS: the SDK loads it once more, in CORS mode, into an image of its own, and uses that copy. A server without CORS
  headers keeps its pictures as URLs; the browser logs one CORS error for its origin, which the SDK asks no more. A picture with transparency is never JPEG, which would replay it as a black box: it is PNG at
  most 192 px. A replay segment holds at most 128 KiB (131,072 characters) of copies: a segment that would go over
  it loses its copies and keeps the URL references (`src`, `srcset`, `poster`, SVG `href`), so it replays exactly as
  under `"wifi"`, and the next segment starts with its own allowance. `"always"` never shows fewer pictures than
  `"wifi"`. The 4 MiB count the copies a session's uploads have carried. Session events carry
  `traceway.replay.images` and `traceway.replay.image_bytes`.
- `replayImages` (`"off" | "wifi" | "always"`, `TracewayImagePolicy`, default `"always"`; in the React, Vue, Svelte
  and jQuery options too) is the ceiling of `replay.images`, as on the mobile SDKs: the lower of the two applies
  (`off` < `wifi` < `always`), so no Data Collection rule can put pictures into the replay that the code ruled out.
  A value that is not one of the three counts as `"off"`, with one warning; without replay the policy is `"off"`.
  `collection.replay.maskAllInputs: true` is a floor: a rule's `maskAllInputs: false` leaves the inputs masked.
  Session events report the policy that applies.
- `debug: true` explains what is captured and why something is dropped, with the page's own `console.warn` (Traceway
  never records these lines): the start (`Traceway: started (…/api/otel/v1/logs), session …`), remote config
  applied, rejected or unavailable, every exception or message dropped and why (`ignoreErrors`, `beforeCapture`,
  `errorLimits`, the session upload budget), a repeated `init()`, and SDK failures it contained.
- Crash safety (CONTRACT §13): every public function, hook, listener, timer and wrapped browser method runs inside
  one guard (`guarded` of `@tracewayapp/core`). An SDK failure, a garbage argument or a call before `init()` or after
  `shutdown()` never reaches the app; the page's own errors still reach its handlers unchanged. `init()` never
  throws and logs one warning when it cannot start.
- Server-side rendering: `init()` does nothing without `window`, so `getClient()` stays `null` on the server, no
  attributes are shared between requests, and a server build without its token warns nothing per request.
- `ErrorLimits` and `CollectionLimits`, the types of the `errorLimits` and `collectionLimits` options, are exported.
- The SDK no longer records its own uploads as resource timing entries, which kept a streaming `resourceTiming`
  signal sending a batch a second.
- The published JavaScript no longer contains comments (the `.d.ts` files keep the documentation). The ESM file
  (`dist/index.mjs`, not minified, without its dependencies) is 50 KB gzipped. What an app ships is larger, because
  it includes the dependencies: bundled and minified with esbuild, the SDK is about 87 KB gzipped (75 KB with
  brotli), and rrweb, which loads only when replay is on, another 23 KB.

### Wrappers

- React, Vue, Svelte and jQuery re-export every value and type of `@tracewayapp/frontend` (new: `getClient`,
  `SDK_VERSION`, `TracewayInteraction`, `TracewayCapturedError`, `ErrorLimits`, `CollectionLimits`, `Settings`,
  `Trigger`, `TriggerAction`, `Capture`, `Mode`, `SignalName` and the event types), except `init` and
  `TracewayFrontendClient`; Vue keeps its own `trackRouter` and Svelte has `trackRoute`. The wrappers depend on
  `@tracewayapp/core`.
- `@tracewayapp/react` ships with `"use client"`: in the Next.js App Router `<TracewayProvider>` goes straight into
  `app/layout.tsx`, without a wrapper file.
- `@tracewayapp/jquery`: a new `jQuery` option for a bundled jQuery (`import $ from "jquery"; init({ token, jQuery: $
  })`), which sets no `window.jQuery`; without it and without a global jQuery the SDK warns once instead of skipping
  failed `$.ajax` calls silently. It now also exports `recordAction`, `DEFAULT_IGNORE_PATTERNS`, `SDK_VERSION`,
  `getClient`, `routeFromParams`, `trackRouter` and the types, its CDN build (`TracewayJQuery`) too, and it no longer
  declares global `jQuery`/`$` types, which clashed with `@types/jquery` and made `$` `any`. The CDN build has a size
  budget (146 KB gzipped).
- Vue's `trackRouter()` of something that is not a router no longer throws into the app's setup.
- `useTracewayAttributes` (React, Vue, Svelte) no longer breaks the app's render or effect for a value it cannot
  write (a Symbol) or a non-object after an object; the Vue getter's own errors still reach Vue.
- The Vue plugin's debug lines go through the SDK's debug log (`console.warn`) instead of three `console.error`
  calls, so they are not recorded as the app's own logs.

### Behaviour changes

- The `/api/report` transport and its auto-probe are removed: the SDK never requests `/api/report`. It always sends
  OTLP; a server without OpAMP (404, 405, 501) turns remote config off and the local settings apply. The `transport`
  option is accepted and ignored, with one deprecation warning. Servers from before OpAMP need an upgrade.
- No OpenTelemetry globals are registered (the propagator, context manager and providers are the SDK's own). An app
  whose own spans got W3C `traceparent` propagation from Traceway's global propagator registers its own.
- Fetch spans end when the response headers arrive, so request durations get shorter, and resource timing is no
  longer linked to fetch spans; the app's `body.cancel()` stops the download. `fetch(request)` sends a copy of the
  app's `Request`, which stays unread.
- The Vue plugin rethrows to Vue when the app has no `errorHandler`: development builds show the error the way Vue
  does without Traceway, production builds log it.
- `init()` never throws: what it cannot use is one warning and the SDK stays off. `debug` also logs contained SDK
  failures.
- `useTraceway()` and `getTraceway()` no longer throw outside the provider or plugin.
- jQuery no longer reports requests the app aborted (`jqXHR.abort()`).
- A click on an SVG is reported on the nearest HTML element.
- The event that fills a replay segment is its last one. It used to be stored after the snapshot that starts the next
  segment, which rrweb stamps once it has serialized the page, so the timestamps went back by that time (13–55 ms on
  a slow phone) at every segment start. A snapshot slower than the segment no longer starts another one.
- Streaming, an exception's replay clip is uploaded on its own, as on the mobile SDKs. It used to go up under the
  index of the segment in progress, which the server stored under the same name when the segment completed: the
  issue then showed the whole segment instead of its clip. The clip still counts against its session's
  `traceway.collection.*` budget. Buffering, a clip ends the segment in progress, which goes up as the session's
  next segment while the next one starts from a new snapshot, and a buffered segment goes up once: a second clip
  within the lookback used to send the first one's segment again under the same index, so the first exception's
  clip took the later events.
- With `replay.images: "always"`, picture copies go into full snapshots only. A copy in the nodes a change adds made
  rrweb's player, when it seeks (the dashboard opens a replay at its end), lose the rest of that change: what the
  page added after a segment started was missing from the replay. A picture added later keeps its URL until the
  next snapshot.
- The replay's own work around rrweb leaves the page's main thread where the browser allows it: a Worker of the
  SDK's own scales and encodes the picture copies (`OffscreenCanvas`) and gzips the segments (`CompressionStream`).
  At most 16 copies are made at a time; past that, a picture waits for the next snapshot. Without a Worker (a
  Content-Security-Policy without `blob:` workers, an older browser), the work stays on the main thread as before.
- The replay upload queue holds at most 20 batches; dropped ones are counted in `traceway.replay.failed_segments`.
  Checkpoints over 512 KiB go to IndexedDB only, not to session storage.
- `metric()` ignores NaN, negative and non-number values.
- The replay no longer records `data:image/...` values the page supplies, under any `replay.images` policy: they
  are removed from source attributes, source sets, `data-*` attributes, `style` attributes and stylesheets (also
  from CSS text and rules added later), because they are pixels the policy did not allow. `data:image/svg+xml`
  values of at most 4,096 characters are kept under every policy (vector icons: checkbox ticks, close buttons,
  select arrows). An `<img>` whose `data:` source is removed keeps its box size, so the layout does not shift.
- The replay never records an iframe's inline document: `srcdoc` and a `data:` URL as the frame's source are left
  out, inside a mask or outside one. A same-origin frame is still recorded through its own DOM, where masks apply;
  one the page cannot read (a sandboxed `srcdoc`, a `data:` document) replays empty.
- `maskAllInputs` also masks hidden inputs (CSRF tokens, view state) and the file name of a file input, in
  snapshots, attribute changes and input events; 2.0 recorded them as they were. Buttons keep their labels and
  checkboxes and radio buttons their checked state.
- A string in `propagateTraceHeaderCorsUrls` matches every URL that starts with it, as `propagateTraceHeaderUrls`
  does on the mobile SDKs; in 2.0 it had to equal the whole request URL, so `"https://api.example.com"` matched
  nothing. A `RegExp` works as before. An empty string matches nothing.
- A string in `propagateTraceHeaderCorsUrls` that names a host (`"https://api.example.com"`) matches that host
  only, in the browser and in React Native: after it the URL ends or goes on with `/`, `?` or `#`, or with a port
  when the entry names none. As a bare prefix it also matched `https://api.example.com.other.net/` and
  `https://api.example.com@other.host/`, and those hosts were sent the `traceparent` header. The scheme and the
  host compare without regard to case, the rest of the entry exactly. The pattern is `traceHeaderUrlPattern` in
  `@tracewayapp/core`.
- `console.error(err)` and other console calls with an Error are recorded with its name, message and stack (at most
  4,096 characters of it), not as `{}`.
- The SDK's own uploads are no longer traced as requests of the app when `baseUrl` is written with capital letters
  in the host or with the default port (an explicit `:443` or `:80`).
- `shutdown()` also removes the web vitals instrumentation's observer and listeners; the next `init()` adds them
  again.
- `trackRouter()` keeps nothing on the server, where the Vue plugin and the React provider's `router` prop handed it
  one router per rendered request.
- A rule with `replay.maskAllInputs: false` no longer unmasks the inputs of a page that set
  `collection.replay.maskAllInputs: true`. A page that leaves it out of `collection` is unchanged: masked by default,
  and a rule can switch it off.

### What the SDK costs the page (found in the release review, fixed before the release)

Main thread:

- A console line costs bounded work whatever is logged. The serializer listed every key of a logged value before it
  applied its limit of a thousand values, inside the app's `console.*` call: `console.log` of a 4-million-element
  `Uint8Array` took about 170 ms in Chrome, of a 1-million-element one about 40 ms. Of an array or a typed array the
  SDK now reads the first thousand items without listing the rest (0.2 ms). A console line keeps at most 16,384
  characters, as on Android; strings were not cut at all. A plain object with a very large number of keys still
  costs what listing its keys costs, which JavaScript cannot avoid.
- The window's size is read once and again after a resize. It was read with every console line, click and error,
  and on a phone, and in a frame, reading `window.innerWidth` makes the browser lay the page out first: 300 console
  lines between style changes forced 300 layouts (4.5 s against 7 ms without the SDK, Chrome with a phone viewport).
- Buffering, the size of a completed replay segment is added up from its strings instead of writing the segment as
  JSON to measure it (16 ms on the main thread for a 1.1 MB segment, every 30 seconds).
- A hidden page no longer gzips every queued replay batch in JavaScript to see whether it fits its last upload (44 ms
  per 1.1 MB batch, up to 20 of them, on every tab switch while uploads failed): it compresses about 1 MiB of input
  at most, and never again a batch it found too large.
- A replay Worker that does not answer within 10 seconds is given up, and the main thread takes its work back; a
  Worker that died silently left replay uploads and `flush()` waiting for good.
- `sessionRecordingSegmentDuration` is used within 5,000 to 300,000 ms (30,000 for what is not a number, with one
  warning): `30`, seconds taken for milliseconds, took a snapshot of the whole page with nearly every change, and
  `NaN` never ended the first segment. `exportDelayMs` is at least 100 ms: `0` sent every record on its own.
- A trigger whose `emit` action matches the event it emits ran until the stack overflowed (576 marker events for
  one). An `emit` now runs at most four deep.

Uploads:

- Logs, spans and metrics go to Traceway gzipped where the browser has `CompressionStream`: a session start is 1 KB
  instead of 4.8 KB, an error with 150 breadcrumbs 4 KB instead of 106 KB. Bodies under 1 KB, uploads of a hidden
  or closing page, and everything sent to another provider's endpoint (`telemetry`) stay uncompressed; a body still
  being compressed when the page is hidden leaves at once, uncompressed. The SDK's OTLP exporters send through a
  transport of its own for this, with the keepalive rules, timeout and retries of the one it replaces.
- A batch the server refuses (a 4xx other than 408 and 429) is sent once. It used to be kept and sent a second time
  by the outbox, for every batch while a token was revoked.
- A server that refuses the token or the address (a 401, 403 or 404) is not asked again with every batch. The
  endpoint that refused (logs, traces, metrics and replay each on their own) gets no request for one minute, then
  one upload is tried; each further refusal doubles the pause, up to 30 minutes, and the first upload the server
  takes ends it. What would have been sent during a pause is dropped as a refused batch is, a closing page's
  keepalive requests included; what waits in IndexedDB or `localStorage` is not sent during a pause and not deleted
  by it. A page with a wrong or revoked token used to post every batch of logs and spans, every metrics flush and
  every replay segment and have it refused, for as long as it stayed open, and the outbox posted and deleted each
  batch it held; a metrics upload answered with a 404 also sent the payloads that waited for their one retry, and
  forgot them. A 400, 413 or 422 still drops that batch only. With `debug: true` the refusal is logged once. The
  pause is kept in memory: the next page load asks again.
- `setAttribute` and `setAttributes` with the value an attribute already has send nothing. Every call used to send
  a session record of about 3 KB and ask for the remote config two seconds later, so a call in a render path did so
  on every render.
- One attribute value (an exception's message or stack, action data) keeps at most 65,536 characters, and the text
  of `captureMessage()` and `log()` 16,384. `captureException` of a value that is not an Error writes it without
  running its `toJSON` or getters.
- The outbox of batches that could not be sent keeps at most 8 MiB, the newest; it was limited by count (200) and
  age only.
- Remote config: a server that asks for the full state on every poll, or offers a config with a different hash
  every time, is polled twice at once and then at the heartbeat interval, not as fast as it answers. The app's
  attributes take at most 56 KiB of a poll, the first ones set: with more, every poll was larger than the 64 KiB
  the server takes, was answered 413 and sent again at the next interval, and no remote settings ever applied.

Size:

- The browser packages (`core`, `opamp`, `frontend`, `react`, `vue`, `svelte`, `jquery`) declare `"sideEffects":
  false`: an app that imports the SDK in a module where it ends up unused (a server build, a shared entry point)
  no longer ships it. With esbuild that was 85 KB gzipped for an unused import, and is now nothing.

Fixes:

- Older browsers. Where `Object.hasOwn` is missing (before Chrome 93, Firefox 92 and Safari 15.4) the SDK no longer
  wraps `fetch` and `XMLHttpRequest`: the instrumentations failed on every request there and recorded nothing, and
  a `fetch(request, init)` with a body failed in the app (`Cannot construct a Request with a Request object that
  has already been used`). Where `Array.prototype.findLast` is missing (before Chrome 97 and Firefox 104) web vitals
  are not measured: the largest contentful paint of a picture threw a `TypeError` there, which the SDK then reported
  as an issue of the app.
- `init()` after the page has loaded (a lazily loaded chunk, late hydration) records the landing page's navigation
  and its load timing, which feeds the page load metrics. Both were reported to a logger that was not the SDK's
  yet, and lost.
- Replay masking: a field the page rendered with a value (`<input value="…">`, `<textarea>text</textarea>`) and that
  is empty when a snapshot is taken (the user cleared it, or script did) was recorded with the rendered value in
  clear, with `maskAllInputs` on, and a password field always. rrweb writes `*` only for a field that holds
  something. An empty masked field is now recorded empty, in snapshots and in fields added later.
- `shutdown()` followed by `init()` without awaiting it no longer leaves the new client without replay. The old
  client stopped rrweb only after its last flush, which switched off the recorder the new client had started in the
  meantime: no segment rotated and no clip could be taken until the page was reloaded. rrweb is now stopped before
  `shutdown()` first waits.
- A script in `<head>` (the CDN build, or any script that runs while the document is still loading): rrweb starts
  recording at the window's `load` event and throws when asked for a snapshot before it. Remote settings that
  switched the replay to streaming before `load` were then never applied, and the page was not streamed until a
  reload; an exception before `load` kept `traceway.replay.status: "requested"` and its trigger's event was not
  recorded; a dashboard capture with replay pending at start became an unhandled promise rejection, which the SDK
  reported as an error of the page. The SDK now leaves the first snapshot to rrweb in that window.
- An upload that is never answered (a stalled connection, a proxy that holds the request) no longer stops its
  sender for the life of the tab. A replay upload is given up after 30 seconds and retried by the usual rules;
  before, no later segment was uploaded. A metrics upload and a stored batch (the outbox, which also held its
  cross-tab lock) are given up after 10 seconds, as the OTLP exporters already were. `flush()` and `shutdown()`
  waited on all three and never resolved. A replay body that `CompressionStream` does not finish within 5 seconds
  is compressed in JavaScript. Requests of a closing page (keepalive) are unchanged.
- An exception's replay clip is no longer uploaded without a full snapshot. Streaming, after the tab was hidden
  (its segment leaves at once), and in either mode after the session ended for inactivity, the events recorded
  since have no snapshot: the issue showed "This replay cannot be played", while the exception said a replay was
  uploaded. Nothing is uploaded then, and the exception carries `traceway.replay.status: "buffer_unavailable"`.
- A hidden tab that the browser discards (no `pagehide`) continues its session when it is loaded again. The
  segment a streaming replay uploads when the tab is hidden, and a segment that fills up there, stored the session
  as open again, so the reload started a second session for the same visit.
- An uncaught value that is neither an Error nor a string (`Promise.reject({ code: "E_PAYMENT" })`, `throw 42`)
  is reported with the description `captureException` gives it (type `Error`, the value as bounded JSON). It was
  an exception without type, message or stack: all of them made one issue named "unknown exception", and a second
  one within a second was suppressed as a repeat of the first.
- `init()` that fails for the same reason again (no token: a provider that mounts again, a call in a render path)
  warns once, not on every call; also in `@tracewayapp/react-native`.
- `replay.images: "always"`: a session's 4 MiB of picture copies count what its uploads have carried. A copy was
  counted when it was made, so a session that buffers (nothing uploaded until an error) spent the 4 MiB on
  snapshots that never left the device: after about twenty minutes of pages with pictures, an exception's clip
  had none, and `traceway.replay.image_bytes` reported bytes that were never sent. A segment's copies now count
  when the segment is taken for upload; one the buffer lets go of counts nothing. A copy is added while the
  uploaded total, what its segment already holds and the copy fit in 4 MiB, so a streaming session ends within one
  segment (128 KiB) of where it did.

### React Native (`@tracewayapp/react-native`): OpenTelemetry from JavaScript, session replay from the native SDKs

2.0 and 1.x posted reports to `/api/report` and recorded no screen. 2.1.0 is a new SDK with the same package name.

- **Telemetry is the browser SDK's pipeline.** Exceptions, messages, console and `log()` lines, navigation, taps,
  `track`/`recordAction` and session events are OTLP log records; requests are OTLP CLIENT spans; aggregates are OTLP
  metrics. The router, the collection settings (`ControlState`), the trigger engine, captures and the OpAMP client
  are the ones `@tracewayapp/frontend` runs, built into this package from the same source files, so a rule, trigger
  or capture means the same on both. `/api/report` is no longer called.
- **Session replay** comes from the wireframe recorder of the Traceway Android and iOS SDKs 2.1.0, through a native
  module of this package (`android/`, `ios/`, autolinked): it reads the native views React Native renders to, turns
  them into rrweb events and uploads them to `/api/recordings` itself. JavaScript tells it the session, the replay
  settings and when an exception needs its clip (30 seconds by default); `recordAllSessions`, a rule, a trigger or a
  capture streams the session. Both SDKs are dependencies of the module: `com.tracewayapp:traceway` 2.1.0 from Maven
  on Android, the traceway-ios Swift package 2.1.0 on iOS. Without the native module (Expo Go) telemetry is sent and
  the screen is not recorded.
- **Start API**: `init({ token: "YOUR_TOKEN" })` and `<TracewayProvider token="…" baseUrl="…">`, as in the browser
  packages. `init("token@https://host/api/report", options)` and the `connectionString` prop still work, deprecated.
- **New**: `log`, `track`, `metric`, `count`, `setMetricDimension`, `setRoute`, `startInteraction`, `tracer`,
  `refreshConfig`, `shutdown`, `getInstanceId`, `currentSessionId`; `captureException(error, attributes)` and
  `captureMessage(message, attributes)`; `recordNavigation(path, action?, from?, route?)`; options `collection`,
  `remoteConfig`, `sessionRecording`, `recordAllSessions`, `replayImages`, `fps`, `maxBufferFrames`,
  `sessionTimeoutMs`, `captureUserActions`, `captureMetrics`, `captureUnhandledRejections`,
  `propagateTraceHeaderCorsUrls`, `environment`, `serviceName`, `attributes`, `errorLimits`.
- **`<TracewayMask>`** hides what it wraps from the replay (text as `*`, pictures as placeholders; `mode="blank"`
  records an empty box). It is a `View` with `testID="traceway-mask"` / `"traceway-blank"`, the marker the native
  recorders read, so the `testID` alone does the same.
- **Sessions** follow the mobile SDKs: one per run of the app, continued after a restart or a return from the
  background within 15 minutes (`sessionTimeoutMs`), an hour at the longest. A session an earlier run left open is
  ended at its last activity.
- **Metrics**, with the mobile SDKs' names: `app.session`, `app.user` and `app.user.affected` (`crash`,
  `failed_request`; once a day per installation), `app.crash` (a fatal JavaScript error in a release build),
  `app.request.duration`, `app.request.failed` and `app.request.bytes` by host, and the app's `metric()`/`count()`.
- **Taps** reported by the native touch tracker are `browser.user_action.click` records with the mobile attributes
  (`app.widget.*`, `app.screen.coordinate.*`).
- **Requests** are traced from `XMLHttpRequest`, which React Native's `fetch` is built on, so each request is one
  span. `traceparent` goes to the URLs named in `propagateTraceHeaderCorsUrls`; the `traceway-trace-id` header is
  gone, and `distributedTraceHosts` now names hosts that get `traceparent`.
- **Unhandled promise rejections** are reported on Hermes (`captureUnhandledRejections`, on by default).
- **A fatal JavaScript error** in a release build is handed to React Native's handler once its report was sent, or
  after two seconds; it is reported whatever `ignoreErrors`, `beforeCapture` and the error limits say.
- **Still working from 1.x**: `captureExceptionWithAttributes`, `setDeviceAttributes` (now `setAttributes`),
  `recordNavigation(from, to)` (read the 1.x way when its second argument is not a navigation action),
  `TracewayErrorBoundary`, `useTraceway`, `useTracewayAttributes`, `TracewayAttributes`, `formatStackTrace`,
  `DEFAULT_IGNORE_PATTERNS`. Ignored with one warning: `debounceMs`, `retryDelayMs`, `eventsWindowMs`,
  `eventsMaxCount`, `captureDeviceInfo`. Removed: `collectSyncDeviceInfo`, `DISTRIBUTED_TRACE_HEADER`,
  `getActiveDistributedTraceId`.
- **Expo config plugin**: `"plugins": ["@tracewayapp/react-native"]` builds pods as dynamic frameworks (React
  Native links the iOS SDK's Swift package only then) and leaves the OSGi metadata file out of the Android app that
  the SDK's OpenTelemetry jars and React Native's `jspecify` both carry. An app without Expo sets both by hand.
- **Requirements**: React Native 0.76 or later; the app has to be rebuilt (`pod install`; a development build for
  Expo). Remote collection settings need a Traceway server that serves them to React Native projects.
- **Uploads**: a request that is not answered within 30 seconds counts as failed and is tried again like one that
  found no connection. A connection that died without a reset used to leave the request pending for
  good: nothing more was sent until the app restarted, and `flush()` and `shutdown()` never resolved. A flush (the
  app going to the background or coming back, `flush()`) that tries a waiting batch before its retry is due no
  longer uses up one of its retries: a few switches without a connection used to drop a report within seconds.
- **Uploads without a connection**: an upload that got no answer (no connection, or none within 30 seconds) is
  tried again after 5 seconds, then 10, 20 and so on up to every 5 minutes, and stays queued until the server
  answers or the queue's bounds (50 requests, 4 MiB, the oldest first) push it out. It used to be dropped after
  three retries, 155 seconds without a connection: a report from a phone in a tunnel was lost. An upload the server
  answered with a 429 or 5xx is still retried after 5, 30 and 120 seconds and then dropped.
- **A refused token**: after a 401, 403 or 404 the sender of that signal pauses: what it has queued is dropped,
  and for one minute it takes nothing and makes no request. The request after the pause shows whether the server
  takes them again; each further refusal doubles the pause, up to 30 minutes, and a 2xx ends it. An app with a
  wrong or revoked token used to post every batch and have it refused, for as long as it ran. A 400, 413 or 422
  still drops that batch only. With `debug: true` the refusal is logged once.
- A trigger whose `emit` action emits the event the trigger itself matches stops after four rounds, as in the
  browser. It recursed until the stack overflowed: one tracked event became several hundred records, each with a
  write to native storage.
- `shutdown()` followed by `init()` without awaiting it (a logout, a consent change) no longer leaves the app
  without replay until it restarts: the old client stopped the native recorder after its last flush, by which time
  it was the one the new client had started. The recorder is now stopped before `shutdown()` first waits; the
  native SDK sends what it holds, or keeps it for the next start.
- A metrics payload that is sent again (after a failed upload) states the time of that attempt in
  `traceway.sent_at` and carries `traceway.retry`, as the browser's does. It went up unchanged: the server took
  the wait as an error of the device's clock and misdated the samples by it, and counted a payload twice when the
  first upload had arrived and only its answer was lost.
- The limits of the browser SDK apply: one attribute value (an exception's message or stack) keeps at most 65,536
  characters, the text of `captureMessage()` and `log()` 16,384, and `captureException` of a value that is not an
  Error writes it as bounded JSON without running its `toJSON` or getters. A 2 MB response passed as the error was
  serialized on the JavaScript thread, queued and uploaded whole.
- A new session's `session.start`, and an exception right after it, no longer carry the `traceway.collection.*`
  counters of the session before (its telemetry, and the recorder's counters as last read): a fresh session could
  say that data was dropped.
- `@tracewayapp/opamp`: the wire codec no longer needs `TextEncoder`/`TextDecoder` (Hermes got `TextDecoder` late);
  `utf8Encode` and `utf8Decode` are exported.

### Core (`@tracewayapp/core`)

- `safeJson` and `consoleText` read the first thousand items of an array or a typed array without listing its keys,
  keep at most 16,384 characters of strings, and leave out a property whose key is longer than 128 characters.
- `replay.images` in the collection settings (`TracewayImagePolicy`, `IMAGE_POLICIES`), default `"wifi"`.
- `Ceilings` and `CeilingOptions` take `replayImages` (default `"always"`) and `maskAllInputs` (a floor);
  `clampToCeilings` applies both, and `lowerImagePolicy(a, b)` is new.
- `parseConnectionString` reads every 2.0 variation by the rules of CONTRACT §16.1 and returns the normalized
  `baseUrl` next to `token` and `apiUrl`; `normalizeBaseUrl`, `DEFAULT_BASE_URL` and `startOptions` are new.
  `resolveEndpoints()` defaults to Traceway Cloud.
- `guarded`, `debugLog` and `setupWarning`: the one guard of the browser SDK and its two kinds of log line.
- `RefusalGate` and `RefusalGates`: the pause of an endpoint whose server refused the token or the address (401,
  403, 404), one gate per endpoint URL: 1 minute, doubling with each refusal in a row up to 30, ended by a 2xx.

### Source map upload (`@tracewayapp/sourcemap-upload`)

- `--url` / `TRACEWAY_URL` is optional: without it the maps go to Traceway Cloud (`https://cloud.tracewayapp.com`),
  so Cloud projects need only the upload token. A blank value (an unset CI secret) counts as not given, and the
  URL is read like the SDK's `baseUrl` (`https://` added without a scheme, a trailing `/api`
  dropped). The success line names the endpoint.


## 2.0.3

### Behaviour changes

- Web vitals name their element with a stable selector (`data-testid`, `data-slot`, `name`, `role`, plain classes;
  no generated ids or utility classes, nothing the user typed). Web vitals attributed to an element
  (`browser.web_vital.target`, `browser.web_vital.attribution`) start new groups once after the upgrade.
