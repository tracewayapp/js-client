<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo%20White.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo.png" />
    <img src="https://raw.githubusercontent.com/tracewayapp/traceway/main/Traceway%20Logo.png" alt="Traceway" width="200" />
  </picture>
</p>

# Traceway Expo Demo

A small shop that exercises [`@tracewayapp/react-native`](https://www.npmjs.com/package/@tracewayapp/react-native): a home screen, a scrolling catalog with pictures, a product page, a checkout form (text inputs, a switch, a dialog, masked content) and a diagnostics screen with one button per kind of telemetry. The same app is what the SDK's end-to-end run drives ([`e2e/`](../../e2e)).

Built against **Expo SDK 54** (React 19.1, React Native 0.81, new architecture). It depends on the workspace copy of the SDK (`file:../..`).

## Run it

Session replay is a native module, so the app needs a **development build**: Expo Go runs it too, but records no screen.

From the **monorepo root**, build the workspace packages the app loads:

```bash
npm install
npm run build --workspace=@tracewayapp/core --workspace=@tracewayapp/opamp --workspace=@tracewayapp/react-native
```

Then in this directory:

```bash
cd packages/react-native/examples/expo-demo
npm install
TRACEWAY_TOKEN="<your project token>" npx expo run:android     # or: npx expo run:ios
```

`TRACEWAY_TOKEN` is the token from your project's **Connection** page. `app.config.ts` reads the environment when the app is built and compiles the values in, so build again after changing them.

| Variable | What it does |
|---|---|
| `TRACEWAY_TOKEN` | The project token. Without it the app runs and sends nothing |
| `TRACEWAY_URL` | A Traceway server of your own, e.g. `http://10.0.2.2:8082` from an Android emulator or `http://127.0.0.1:8082` from an iOS Simulator. Empty: Traceway Cloud |
| `TRACEWAY_ALLOW_HTTP=1` | Lets a release build talk plain HTTP (a server on your workstation) |
| `TRACEWAY_RECORD_ALL=1` | Streams the replay and breadcrumbs of every session, instead of keeping them for errors |
| `TRACEWAY_DEMO_FIXTURE_URL` | Where the demo's own requests go; default `https://httpbin.org` |
| `TRACEWAY_E2E_RUN` | Sets the `e2e.run` attribute on the session, which the end-to-end run finds it by |
| `TRACEWAY_ANDROID_DIR` | A checkout of [traceway-android](https://github.com/tracewayapp/traceway-android) to build the recorder from, instead of `com.tracewayapp:traceway` from Maven Central: for a version that is not published yet. Set it for `expo prebuild` and for Gradle (see `plugins/with-local-traceway.js`) |

## What to look at

| Where | What it shows in Traceway |
|---|---|
| Home → Catalog → a product → Checkout | Navigation records with route templates (`/catalog/:id`), taps with the `testID` of what was hit, and in the replay: text, pictures, a scrolling list, a form |
| Checkout: the card number field and "Card on file" | Inside `<TracewayMask>`: `*` in the replay. What is typed in any field is masked too |
| Checkout: "Security code" | Inside `<TracewayMask mode="blank">`: an empty box |
| Checkout: Pay → Confirm | A dialog above the screen; an interaction span `checkout` whose child is the failing request; a reported exception with a 30 second replay clip |
| Diagnostics: Handled exception | `captureException` |
| Diagnostics: Uncaught error in a timer | The `ErrorUtils` handler. Fatal in a release build: the report and its clip leave before the app ends |
| Diagnostics: Unhandled promise rejection | Reported on Hermes |
| Diagnostics: Render error in a boundary | `TracewayErrorBoundary` reports it and shows its fallback |
| Diagnostics: Request (200), Request (500) | CLIENT spans, with `traceparent` sent to the fixture host |
| Diagnostics: Message, log line, action and event | `captureMessage`, `console.info`, `log()`, `recordAction`, `track` |
| Diagnostics: Flush | `flush()` |

The provider is mounted with `debug: true`, so the SDK says in the Metro console what it started with, what it dropped and what failed.

## Why a custom `metro.config.js`?

Metro is told about the monorepo root so it can resolve `@tracewayapp/react-native`, `@tracewayapp/core` and `@tracewayapp/opamp` to the local workspace packages — no `npm publish` needed during development.

It also pins `react` and `react-native` to this example's local copies via `resolveRequest`. Without that, when Metro bundles the SDK from `packages/react-native/dist/`, it would walk up and find the workspace root's older React, ending with two React instances in the bundle.

## Links

- [React Native SDK](https://www.npmjs.com/package/@tracewayapp/react-native)
- [React Native guide](https://docs.tracewayapp.com/client/react-native)
- [Traceway Website](https://tracewayapp.com)
