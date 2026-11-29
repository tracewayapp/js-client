# End-to-end run

The demo app (`examples/expo-demo`) on a device, against a Traceway instance, checked from the instance's API.
It answers one question: does what the app shows and does arrive, and can it be played back?

| File | What it is |
|---|---|
| `flow.yaml` | The journey, for [Maestro](https://maestro.mobile.dev): the same taps and typing on Android and iOS, with a device screenshot per screen |
| `fixture-server.mjs` | The demo's backend during a run (`GET /status/<code>`), which also logs the headers it received |
| `verify.mjs` | Reads the run back from Traceway and checks it; writes `report.json` and what it read |
| `mirror.mjs` | A strict rrweb player: every mutation has to apply to the page the events before it built |
| `render-replay.mjs` | Renders the stored replay in Chromium at the moments of the journey, next to the device screenshots |
| `node-smoke/` | The JavaScript half without a device: the built SDK in Node with a stand-in for React Native and its recorder |

## What is checked

| Id | Check |
|---|---|
| E-02, E-03 | The session exists, is found by the run id, and names the platform and the app |
| E-09, E-10, E-12 | Navigation, taps and log lines are stored |
| E-11, E-11b | The app's requests are client spans; the request to the app's own backend carried `traceparent` |
| E-22 | The handled error is an issue of the session and has a replay clip that starts with Meta and a full snapshot |
| E-05 | The session has a stored replay |
| R-01, R-02, R-03 | The recording is well formed: its order, every mutation, the device's size |
| R-10 | The text of every screen of the journey is in the replay |
| R-11, R-12 | The masked card number, the blank security code and what was typed never left the device; the blank mask is a box |
| R-15, R-16 | Pictures by kind; touches are in the recording |

## On a device (CI)

`.github/workflows/react-native-e2e.yml` runs it on an Android emulator and an iOS Simulator: it builds the
Traceway server and starts it on the runner, creates a `react-native` project, builds the demo app in release
mode against the SDK packages of the checkout (packed with `npm pack`, as an app would install them), plays
`flow.yaml`, and runs `verify.mjs` and `render-replay.mjs`. The report, the recording and the side-by-side
pictures are the job's artifact. Nothing leaves the runner.

By hand, with a device or emulator attached and a Traceway instance at `$TRACEWAY_URL`:

```sh
node e2e/fixture-server.mjs 18390 out/fixture.jsonl &
cd examples/expo-demo
TRACEWAY_TOKEN=<project token> TRACEWAY_URL=http://10.0.2.2:8082 TRACEWAY_ALLOW_HTTP=1 \
  TRACEWAY_RECORD_ALL=1 TRACEWAY_E2E_RUN=run-1 TRACEWAY_DEMO_FIXTURE_URL=http://10.0.2.2:18390 \
  npx expo run:android --variant release
maestro test --output ../../e2e/out ../../e2e/flow.yaml
cd ../../e2e
node verify.mjs --api http://127.0.0.1:8082 --project "<project name>" --run run-1 --platform android \
  --out out/report.json --fixture-log out/fixture.jsonl
node render-replay.mjs --recording out/recording.json --real out/screens --out out/review
```

`10.0.2.2` is the host as an Android emulator sees it; an iOS Simulator uses `127.0.0.1`.

## Without a device

```sh
npm run build --workspace @tracewayapp/core --workspace @tracewayapp/opamp --workspace @tracewayapp/react-native
node e2e/fixture-server.mjs 18390 out/fixture.jsonl &
node --import ./e2e/node-smoke/register.mjs e2e/node-smoke/run.mjs \
  --url http://127.0.0.1:8082 --token <project token> --run smoke-1 --fixture http://127.0.0.1:18390
node e2e/verify.mjs --api http://127.0.0.1:8082 --project "<project name>" --run smoke-1 --platform android \
  --out out/report.json --fixture-log out/fixture.jsonl --expect replay,taps,clip,traceparent
```

This runs everything on the JavaScript side against a real server: the session, the breadcrumbs, the spans, the
issue and the link from the issue to its clip by exception id. The recorder is a stand-in that uploads
hand-made events, so the run says nothing about what the Android and iOS recorders capture.
