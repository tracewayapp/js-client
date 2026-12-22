<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo%20White.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo.png" />
    <img src="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo.png" alt="Traceway" width="200" />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@tracewayapp/react-native"><img src="https://img.shields.io/npm/v/@tracewayapp/react-native.svg" alt="npm"></a>
  <a href="https://opensource.org/license/mit"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
</p>

# Traceway React Native SDK

Errors, logs, requests and sessions of a React Native or Expo app, sent as OpenTelemetry from JavaScript, with session replay recorded by the native Traceway [Android](https://github.com/tracewayapp/traceway-android) and [iOS](https://github.com/tracewayapp/traceway-ios) SDKs.

[Traceway](https://tracewayapp.com) is a completely open-source error tracking platform. You can [self-host](https://docs.tracewayapp.com/server) it or use [Traceway Cloud](https://tracewayapp.com).

> **Version 2.3.0** preserves strict session opt-in boundaries and previous-user attribution across restarts (with a 1 MiB iOS `UserDefaults` guard), clears stale cached OpAMP settings on 401/403/404, and checks session expiry on shutdown. Since 2.1.0, the SDK uses the [browser SDK's](https://www.npmjs.com/package/@tracewayapp/frontend) telemetry pipeline for OTLP logs, traces and metrics, sessions, remote collection settings, triggers and captures. The native SDKs record wireframe replays. Versions 1.x and 2.0 posted reports to `/api/report` and recorded no screen. The 1.x calls still work. See [Upgrading from 1.x](#upgrading-from-1x).

## How it is built

| Part | Where it runs | What it does |
|---|---|---|
| Telemetry | JavaScript | Exceptions, messages, console and `log()` lines, navigation, taps, custom events and session events as OTLP logs; requests as OTLP CLIENT spans; aggregates as OTLP metrics. The same router, settings, trigger engine and OpAMP client as the browser SDK, so a rule, trigger or capture means the same on both. |
| Session replay | Native (Kotlin, Swift) | The wireframe recorder of the Traceway Android and iOS SDKs reads the native view tree React Native renders to, turns it into rrweb events and uploads them to `/api/recordings` itself. JavaScript only tells it the session, the settings and when an exception needs a clip. No screenshot of the screen is ever taken. |

The recorder is a native module of this package. Without it (Expo Go, or a binary built before the package was installed) the SDK sends all of its telemetry and records no screen.

### How it works

Telemetry and replay leave the device on separate paths. JavaScript never sees the recording, and native code never sees a log line. The session id ties them together: JavaScript names the session, the recorder stamps every segment with it, and an exception's clip carries the exception's id.

```
 JavaScript (your bundle)               Native (Kotlin / Swift)            Traceway server

 instrumentation                        touch tracker
 (errors, requests, console,                  │ taps
  your own calls)                             ▼
        │                               TracewayReactNative module
        ▼                               (device details, key-value
 router, buffer, triggers ◄──── taps ──  store, recorder controls)
        │                                     │
        ▼                                     │
 OTLP transport ───────────────────────────────────────────────►  /api/otel/v1/logs, /traces, /metrics
 sessions, OpAMP client ◄──────────────────────────────────────►  /api/otel/v1/opamp
                                              │ session, settings,
 replay controller ───────────────────────►   │ "upload a clip"
                                              ▼
                                        wireframe recorder ────►  /api/recordings
```

| Thing | Owner | Notes |
|---|---|---|
| Exceptions, messages, logs | JavaScript | `ErrorUtils`, Hermes's promise-rejection tracker, render errors under `TracewayProvider`, `console.*`, and the capture calls |
| Requests | JavaScript | One wrapper on `XMLHttpRequest`, which `fetch`, axios and the others are built on, so each request is seen once |
| Screens | JavaScript | The app reports them with `recordNavigation` |
| Taps | Native | Seen by the native touch tracker, handed to JavaScript as an event and recorded there like any other breadcrumb |
| Sessions | JavaScript | Start, end and timeout; stored through the native module, so a session survives a restart |
| Rules, triggers, captures | JavaScript | Polled over OpAMP and applied by the same engine as in the browser |
| Recording the screen | Native | The wireframe recorder, with a describer that tells it what React Native's own views show |
| Replay upload and budgets | Native | Segments, pictures, the per-session budget and the upload to `/api/recordings` |
| When to upload replay | JavaScript | It tells the recorder the mode and asks for a clip when a trigger fires |

**At start**, in this order:

1. `TracewayProvider` (or `init`) starts the SDK before the app's components render. A start that cannot work logs one warning and leaves the SDK off; it never throws.
2. It reads what earlier runs left through the native store: the installation's id, the last settings the server sent and the session. A session still inside its timeout goes on; one that ran out while the app was killed is ended first.
3. It installs its hooks: the global error handler, the rejection tracker, the request and console wrappers. Each hands on to what was there before.
4. It starts the native recorder with the token and the recordings address, then tells it the session and the replay settings. Without the native module this step does nothing.
5. It subscribes to taps and to the app going to the background, applies the cached settings and polls the server for current ones.

**When the app throws:**

1. The exception becomes an OTLP log record and is sent at once.
2. The built-in trigger fires, and JavaScript uploads the breadcrumbs it kept (up to the last 10 minutes).
3. JavaScript asks the recorder for the last 30 seconds, with the exception's id. The recorder assembles the clip from the frames it holds and uploads it; the issue page plays it next to the error.
4. A fatal error keeps that order: the clip is requested, the exception is sent, and only then is the error handed to React Native, which ends the app (after two seconds, whatever was sent). On Android the clip is written to disk first and uploaded at the next start if the process died.

Nothing crosses the bridge per frame: JavaScript sends a handful of control calls, and native sends taps.

## Installation

```bash
npm install @tracewayapp/react-native
cd ios && USE_FRAMEWORKS=dynamic pod install
```

- **React Native 0.76 or later**, new architecture or old. The native module is found by autolinking; there is nothing to add to `MainApplication` or `AppDelegate`.
- **Android**: the module depends on `com.tracewayapp:traceway` 2.1.0 from Maven Central. `minSdk` as React Native itself (24). The SDK's OpenTelemetry jars and `jspecify`, which React Native brings, carry the same OSGi metadata file, and the Android Gradle plugin refuses to package two: leave it out in `android/app/build.gradle`:

  ```groovy
  android {
      packaging { resources { excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF" } }
  }
  ```
- **iOS**: the module's pod depends on the [Traceway iOS SDK](https://github.com/tracewayapp/traceway-ios) 2.1.0, a Swift package, which `pod install` adds to the Pods project. React Native links a Swift package only when pods are built as dynamic frameworks, so install them with `USE_FRAMEWORKS=dynamic pod install`. Xcode 26.4 or later, which the iOS SDK needs; iOS 15.1, as React Native itself. Details in [`ios/README.md`](ios/README.md).
- **Expo**: add the package's config plugin, `"plugins": ["@tracewayapp/react-native"]` in `app.json`, which applies both settings above (dynamic frameworks on iOS, the excluded file on Android), and use a [development build](https://docs.expo.dev/develop/development-builds/introduction/) (`npx expo run:android`, `npx expo run:ios`, or EAS Build). Expo Go cannot load native modules, so there the screen is not recorded.

## Quick Start

Wrap your app in `TracewayProvider`. It starts the SDK before its children render and reports what they throw while rendering.

```tsx
import { TracewayProvider } from "@tracewayapp/react-native";

export default function App() {
  return (
    <TracewayProvider token="YOUR_TOKEN">
      <RootNavigator />
    </TracewayProvider>
  );
}
```

`token` is the project token from the **Connection** page of the dashboard. A self-hosted server is named with `baseUrl="https://traceway.example.org"`; without it the SDK sends to Traceway Cloud, `https://cloud.tracewayapp.com`.

Outside React, `init({ token: "YOUR_TOKEN" })` does the same. A start that cannot work (no token, a URL that is none) logs one warning and leaves the SDK off; it never throws.

Then tell the SDK which screen is shown, from whatever navigation library the app uses (see [Navigation](#navigation)):

```ts
import { recordNavigation } from "@tracewayapp/react-native";

recordNavigation("/orders/42", "push", "/orders", "/orders/:id");
```

## What is collected

| Signal | Source | Default |
|---|---|---|
| Exceptions | `ErrorUtils` global handler, unhandled promise rejections (Hermes), render errors under `TracewayProvider`, `captureException` | sent at once |
| Messages | `captureMessage` | sent at once |
| Console | `console.debug/log/info/warn/error`, `log()` | kept on the device; uploaded with the next exception |
| Requests | every `XMLHttpRequest`, which is what `fetch`, axios and the other clients are built on in React Native | kept; uploaded with the next exception |
| Navigation | `recordNavigation` | kept; uploaded with the next exception |
| Taps | the native touch tracker: where, and which view (its `testID`, text, label) | kept; uploaded with the next exception |
| Custom | `track`, `recordAction` | kept; uploaded with the next exception |
| Sessions | start, end and updates, with the app's attributes | sent at once |
| Metrics | `app.session`, `app.user` and `app.user.affected` (counted once a day per installation, no id is sent), `app.crash` (a fatal JavaScript error in a release build), `app.request.duration`, `app.request.failed`, `app.request.bytes` by host, your own `metric()` and `count()` | uploaded every 5 minutes and when the app goes to the background |
| Session replay | the native wireframe recorder | the last 30 seconds are uploaded as the clip of an exception |

"Kept on the device" is the buffer mode of the browser SDK: the last 10 minutes (2 MB at most) stay in memory and are uploaded when a trigger fires, by default an exception. `recordAllSessions: true` streams the breadcrumbs and the replay of every session instead. A project's **Data Collection** rules change any of this per group of clients, without a release.

## Session replay

The recorder captures the native views React Native renders to, at most 5 times a second and only when the screen changed, and replays them as HTML in the dashboard: boxes with their colours, borders and radii, text as text, pictures as placeholders or small copies, scrolling as scrolling. Touches are shown as they happened.

- **In buffer mode** (the default) the recorder keeps the last frames in memory. An exception uploads the last 30 seconds as its clip.
- **In stream mode** (`recordAllSessions`, a rule, a trigger or a capture from the dashboard) the session is uploaded as consecutive segments of about 10 seconds.
- **When the app goes to the background** a streaming session uploads what it has, and the replay shows "App in the background" until the app returns.
- **A fatal JavaScript error**: the SDK asks for the clip, sends the exception and only then hands the error to React Native, which ends the app; after two seconds it is handed on whatever was sent. On Android the clip is written to disk first and uploaded at the next start if the process died before it left.

### Hiding content

Typed text is always masked (`replay.maskAllInputs`, on by default). To hide anything else, wrap it:

```tsx
import { TracewayMask } from "@tracewayapp/react-native";

<TracewayMask>
  <Text>{user.iban}</Text>         {/* text becomes *, pictures become placeholders; the layout stays */}
</TracewayMask>

<TracewayMask mode="blank">
  <CardPreview card={card} />      {/* an empty box of the same size */}
</TracewayMask>
```

`TracewayMask` is a `View` that carries the marker the native recorders look for and that React Native keeps as the native parent of its children. The marker alone, `testID="traceway-mask"` or `testID="traceway-blank"`, masks the element that carries it (a `Text`, an `Image`, a `TextInput`). On a plain `View` it does not reach the children, because React Native mounts them beside that view, not inside it: wrap them in `TracewayMask`. A tap inside a mask is recorded without the view's text.

### Pictures

`replay.images` decides what the recording keeps of the pictures image views show: `off` (placeholders), `wifi` (small copies, only on an unmetered connection; the default) or `always`. Copies are downscaled JPEGs, at most 128 KiB per segment and 4 MiB per session; past that the segment is recorded with placeholders. The `replayImages` option is a ceiling no remote setting goes past.

### What the wireframe shows of React Native's views

| View | Android | iOS |
|---|---|---|
| `View` | box with background, borders and radii per side and corner, `overflow: hidden`; dashed and dotted borders are drawn solid | the same |
| `Text` | text with size, colour, weight, style and line height | text with font, colour, letter spacing, line height and alignment; padding inside a `Text` is not shown before React Native 0.87 |
| `Image` | placeholder, or the picture where `resizeMode` draws it when `replay.images` allows; animated images are placeholders | the same; an animated image is one picture per frame within the limits |
| `TextInput` | field with masked text and its placeholder | the same |
| `ScrollView`, `FlatList` | scrolled content, clipped | the same |
| `Switch` | a switch in its state | the same |
| `Modal` | above the screen, with its dim | the same |
| Views that draw themselves (`react-native-svg`, charts, maps, video, camera, web views) | a labelled placeholder or an outline | the same |

Gradients, text shadows and, on Android, `boxShadow` are not recorded. The replay uses the dashboard's fonts, not the device's, so text can wrap differently. The keyboard is a neutral box.

## Capturing by hand

```tsx
import {
  captureException,
  captureMessage,
  log,
  recordAction,
  track,
  startInteraction,
  flush,
} from "@tracewayapp/react-native";

try {
  await submitOrder(order);
} catch (error) {
  captureException(error, { "order.id": order.id });
}

captureMessage("Checkout abandoned", { step: "payment" });
log("cart restored", "info", { items: 3 });
recordAction("cart", "item_added", { sku: "SKU-123" });
track("checkout_failed", { step: "payment" });

// One user action from start to end: requests started inside run() are its children.
const checkout = startInteraction("checkout");
await checkout.run(() => api.pay(order)).finally(() => checkout.end());

await flush(5000); // sends what is queued; resolves after 5 s at the latest
```

Inside components, `useTraceway()` returns the same functions and throws outside a `TracewayProvider`. Before `init()` and after `shutdown()` every function does nothing.

`TracewayErrorBoundary` shows a `fallback` in place of a part of the screen that threw, and reports the error. `TracewayProvider` itself reports render errors and throws them on, so an error boundary of your own still sees them.

## Options

Pass them as the `options` prop of `TracewayProvider`, or in the object given to `init()`.

| Option | Default | Description |
|---|---|---|
| `token` | — | The project token |
| `baseUrl` | Traceway Cloud | The Traceway server |
| `version` | the installed app's version | `service.version` of every record |
| `environment` | — | `deployment.environment.name` |
| `serviceName` | the bundle or application id | `service.name` |
| `attributes` | `{}` | Attributes of every session and issue from the start, e.g. `{ "user.id": "42" }` |
| `debug` | `false` | Logs what the SDK starts with, drops and fails at, with the app's own `console.warn` |
| `ignoreErrors` | `DEFAULT_IGNORE_PATTERNS` | `string \| RegExp` patterns; a report whose `Type: message` line matches one is dropped. A list replaces the defaults |
| `beforeCapture` | — | `(captured) => boolean`; `false` drops the exception or message |
| `sessionRecording` | `true` | `false` never starts the recorder |
| `recordAllSessions` | `false` | Stream every session's replay and breadcrumbs |
| `replayImages` | `"always"` | The most `replay.images` may allow: `"off"`, `"wifi"` or `"always"` |
| `fps` | `5` | Captures per second at most |
| `maxBufferFrames` | `150` | Frames the recorder keeps for a clip: 30 seconds at 5 a second |
| `sessions` | `true` | `false` sends no session events |
| `sessionTimeoutMs` | 15 minutes | A session ends after this long in the background; an hour at the longest |
| `captureLogs`, `captureNetwork`, `captureNavigation`, `captureUserActions`, `captureMetrics` | `true` | `false` turns the signal off for good; no remote setting turns it back on |
| `captureUnhandledRejections` | `true` | Report promises rejected with nothing handling them |
| `captureHttpServerErrors` | `false` | Also report every response with status 500 or more as a message issue |
| `propagateTraceHeaderCorsUrls` | `[]` | URLs whose requests carry the W3C `traceparent` header; see [Distributed tracing](#distributed-tracing) |
| `collection` | `{}` | Collection settings of the app's own (signals, replay, buffer, triggers), laid over the defaults and under the server's rules |
| `remoteConfig` | `true` | `false` never asks the server for collection settings |
| `metricDimensions` | `{}` | Up to two dimensions on every metric |
| `errorLimits` | 60 a minute, duplicates within 1 s | Limits on identical and total errors |

A crash (a fatal JavaScript error) is reported whatever `ignoreErrors`, `beforeCapture` and `errorLimits` say.

## Navigation

React Native has no address to follow, so the app reports its screens. `recordNavigation(path, action?, from?, route?)`: `path` is the screen shown, `action` how it got there (`push`, `replace`, `pop`, ...), `from` the screen left (by default the one reported before), `route` the route template, which names the screen in the dashboard.

With [React Navigation](https://reactnavigation.org):

```tsx
import { NavigationContainer, useNavigationContainerRef } from "@react-navigation/native";
import { recordNavigation } from "@tracewayapp/react-native";

const navigationRef = useNavigationContainerRef();

<NavigationContainer
  ref={navigationRef}
  onReady={() => recordNavigation(navigationRef.getCurrentRoute()?.name ?? "unknown")}
  onStateChange={() => recordNavigation(navigationRef.getCurrentRoute()?.name ?? "unknown")}
>
  {/* ... */}
</NavigationContainer>
```

With [Expo Router](https://docs.expo.dev/router/introduction/), in the root layout:

```tsx
import { usePathname, useSegments } from "expo-router";
import { recordNavigation } from "@tracewayapp/react-native";

const pathname = usePathname();
const segments = useSegments();
useEffect(() => {
  recordNavigation(pathname, "push", undefined, "/" + segments.join("/"));
}, [pathname]);
```

Issues, log lines and taps carry the screen (`app.screen.name`, `app.screen.route`, `app.screen.previous`, `app.screen.duration_ms`), and the replay shows it as its address.

## Attributes

```tsx
import { setAttribute, setAttributes, removeAttribute, clearAttributes } from "@tracewayapp/react-native";

setAttribute("user.id", "42");
setAttributes({ tenant: "acme", plan: "pro" });
clearAttributes(); // on logout
```

They are on every session and issue from then on, an open session is updated at once, and **Data Collection** rules can target them. `<TracewayAttributes attributes={{ ... }} />` and `useTracewayAttributes({ ... })` bind a map to a component: keys are set while it is mounted and removed when it unmounts.

With session reporting enabled, the SDK saves the current session’s string attributes in the native module’s app storage. If the process dies and the session expires, the next launch uses that snapshot to close it. If the record would exceed the iOS bridge’s 1 MiB limit, the recovery snapshot keeps up to 64 string attributes with keys up to 128 and values up to 1,024 UTF-16 code units. Keep secrets out of attributes and clear them on logout. The saved session is replaced on a new launch or cleared at expiry.

With `sessions: false`, the SDK keeps a correlation ID for independent signals but saves no session attributes. Turning reporting back on at a later launch starts a new session. A session opened with reporting off stays unreported if a remote rule enables reporting partway through it. Replay and error reports have their own settings.

The device and the app are described by the resource of every record, with the keys of the native SDKs: `os.name`, `os.version`, `device.model.identifier`, `device.manufacturer`, `screen.resolution`, `screen.density`, `service.version` and more. Without the native module only what React Native itself knows is there (`os.name`, `os.version`, the screen).

## Distributed tracing

Every request is a CLIENT span with `http.request.method`, `url.full`, `server.address`, `http.response.status_code` and its duration. To link it to the spans of your backend, name the URLs that should receive the W3C `traceparent` header:

```tsx
<TracewayProvider token="YOUR_TOKEN" options={{ propagateTraceHeaderCorsUrls: ["https://api.example.com"] }}>
```

A string names the URLs that start with it, a `RegExp` those it matches. An entry that names a host, as above, names that host only, on any port unless it names one: not `api.example.com.other.net`, and not a URL that has it before an `@`. No URL gets the header unless it is named, because a React Native app has no origin of its own.

## Metrics

```ts
import { metric, count, setMetricDimension } from "@tracewayapp/react-native";

metric("checkout.duration", 840, { plan: "pro" });
count("cart.item_added");
setMetricDimension("plan", "pro");
```

Names are lowercase and dotted and cannot start with `app.`, `browser.`, `traceway.` or `custom.`; two dimensions at most. Aggregates are uploaded whatever the mode of the events they were measured from, and carry no session, user or instance id.

## Upgrading from 1.x

Nothing has to change for an app to keep working: the 1.x calls are still there.

| 1.x | 2.1 |
|---|---|
| `connectionString="token@https://host/api/report"` | `token="token"` (and `baseUrl="https://host"` for your own server). The connection string still works, with one deprecation warning |
| `captureExceptionWithAttributes(error, attrs)` | `captureException(error, attrs)`; the old name is an alias |
| `recordNavigation(from, to)` | `recordNavigation(to, "push", from)`. A call with two arguments whose second is not a navigation action (`push`, `pop`, `replace`, ...) is still read the 1.x way, with one deprecation warning |
| `setDeviceAttributes(map)` | `setAttributes(map)`; device attributes are part of the resource |
| `distributedTraceHosts: ["api.example.com"]` | `propagateTraceHeaderCorsUrls: ["https://api.example.com"]`. The old option still names hosts, which now get `traceparent`; the `traceway-trace-id` header is gone |
| `debounceMs`, `retryDelayMs`, `eventsWindowMs`, `eventsMaxCount`, `captureDeviceInfo` | ignored, with one warning each |
| `collectSyncDeviceInfo`, `DISTRIBUTED_TRACE_HEADER`, `getActiveDistributedTraceId` | removed |

What changes without a code change: reports go to the OTLP endpoints instead of `/api/report`; breadcrumbs are no longer copied into every report but stored once per session; unhandled promise rejections are reported; the package has native code, so the app has to be rebuilt (`pod install`, a new development build for Expo).

## Release builds and source maps

A release build ships one minified bundle (`index.android.bundle`, `main.jsbundle`), so its stack frames point into that bundle instead of your source files. Traceway resolves a frame against an uploaded source map by the frame's file name: frames in `index.android.bundle` are looked up in an upload named `index.android.bundle.map`. Upload the map of every release build, keeping the file name the build produced.

Uploads use a dedicated **upload token**, not the project token. Open the project's **Connection** page, find the **Source Map Upload** card and click **Generate Upload Token**.

```bash
npm install -D @tracewayapp/sourcemap-upload

export TRACEWAY_URL="https://cloud.tracewayapp.com"
export TRACEWAY_SOURCEMAP_TOKEN="your-upload-token"

npx traceway-sourcemaps --directory android/app/build/generated/sourcemaps/react/release
```

See the [React Native guide](https://docs.tracewayapp.com/client/react-native) for how Android and iOS release builds emit the map, and the [source map upload reference](https://docs.tracewayapp.com/client/js-sdk/sourcemap-upload).

## Platform support

| Platform | Telemetry | Session replay |
|---|---|---|
| Android (React Native ≥ 0.76) | Yes | Yes |
| iOS (React Native ≥ 0.76) | Yes | Yes |
| Expo development and EAS builds | Yes | Yes |
| Expo Go | Yes | No: Expo Go cannot load the native module |
| React Native Web | No: use [`@tracewayapp/react`](https://www.npmjs.com/package/@tracewayapp/react) | |

Limits worth knowing:

- Telemetry waiting to be sent is kept in memory (at most 50 requests and 4 MiB per signal; the oldest go first). What is queued when the app is killed is lost. While the app runs, an upload that got no answer (no connection, or none within 30 seconds) is tried again after 5 seconds, then 10, 20 and so on up to every 5 minutes, until the server answers. An upload the server answered with a 429 or 5xx is retried after 5, 30 and 120 seconds, then dropped.
- A server that refuses the token or the address (a 401, 403 or 404) is not asked again with every batch: what is queued for that signal is dropped and nothing is sent to it for a minute, then one request is tried; each further refusal doubles the pause, up to 30 minutes, and the first upload the server takes ends it. With `debug: true` the refusal is logged once.
- A React Native app must not also start the native Traceway Android or iOS SDK with `screenCapture` on: one recorder runs per process, and the first to start keeps the screen.
- Native crashes (a crash outside JavaScript) are not reported by this package, and it has none of the native SDKs' app vitals: app start, time to display, slow and frozen frames, hangs, memory.
- An app built with React Native's legacy-module interop compiled out has no native module, and so no replay.
- Remote collection settings need a Traceway server that serves them to React Native projects; against an older server the SDK logs one line with `debug` and runs on its local settings.

## Running the example app

[`examples/expo-demo`](examples/expo-demo) is a small shop that exercises every signal and every kind of view the replay handles. Its README has the commands.

## Running the tests

From the monorepo root:

```bash
npm test -- --project react-native
```

`e2e/` holds the end-to-end run: the demo app on an Android emulator and an iOS simulator against a Traceway instance, checked by `e2e/verify.mjs` (see [`e2e/README.md`](e2e/README.md)).

## Links

- [Traceway Website](https://tracewayapp.com)
- [Documentation](https://docs.tracewayapp.com/client/react-native)
- [Android SDK](https://github.com/tracewayapp/traceway-android) · [iOS SDK](https://github.com/tracewayapp/traceway-ios)
- [Source on GitHub](https://github.com/tracewayapp/js-client/tree/main/packages/react-native)

## License

MIT
