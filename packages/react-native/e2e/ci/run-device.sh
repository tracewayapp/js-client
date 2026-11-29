#!/usr/bin/env bash
# Plays the journey on the device that is running and checks what arrived.
#
#   run-device.sh <android|ios> <out dir> <app binary: .apk or .app>
set -euo pipefail

PLATFORM=$1
OUT=$(cd "$2" && pwd)
APP_BINARY=$3
HERE=$(cd "$(dirname "$0")" && pwd)
E2E=$(cd "$HERE/.." && pwd)
# shellcheck disable=SC1091
source "$OUT/env.sh"
export PATH="$HOME/.maestro/bin:$PATH"
export MAESTRO_CLI_NO_ANALYTICS=1

if [ "$PLATFORM" = android ]; then
  adb install -r "$APP_BINARY"
  adb logcat -c || true
else
  xcrun simctl install booted "$APP_BINARY"
fi

# Maestro saves the flow's screenshots under the directory it runs in.
mkdir -p "$OUT/screens"
status=0
(cd "$OUT" && maestro test --format junit --output "$OUT/maestro.xml" "$E2E/flow.yaml") || status=$?
crash=0
if [ "$status" -eq 0 ]; then
  (cd "$OUT" && maestro test --format junit --output "$OUT/maestro-crash.xml" "$E2E/flow-crash.yaml") || crash=$?
fi

if [ "$PLATFORM" = android ]; then
  adb logcat -d -t 4000 > "$OUT/logcat.txt" 2>/dev/null || true
  adb exec-out screencap -p > "$OUT/last-screen.png" 2>/dev/null || true
else
  xcrun simctl io booted screenshot "$OUT/last-screen.png" 2>/dev/null || true
  xcrun simctl spawn booted log show --last 5m --predicate 'process CONTAINS "Traceway"' > "$OUT/device.log" 2>/dev/null || true
fi

# The app is in the background now: its last segment and its session update are on their way.
sleep 20

verify=0
expect="replay,taps,clip,traceparent,masks,metrics"
if [ "$status" -eq 0 ]; then expect="$expect,journey"; fi
if [ "$status" -eq 0 ] && [ "$crash" -eq 0 ]; then expect="$expect,crash"; fi
if [ "${E2E_RULE:-}" = 1 ]; then expect="$expect,rule"; fi
node "$E2E/verify.mjs" --api "$TRACEWAY_API" --project "$TRACEWAY_PROJECT" --run "$E2E_RUN" \
  --platform "$PLATFORM" --out "$OUT/report.json" --fixture-log "$OUT/fixture.jsonl" --expect "$expect" || verify=$?

if [ -s "$OUT/recording.json" ]; then
  node "$E2E/render-replay.mjs" --recording "$OUT/recording.json" --real "$OUT/screens" --out "$OUT/review" || true
fi

if [ "$status" -ne 0 ]; then echo "the journey failed (maestro exit $status)"; fi
if [ "$crash" -ne 0 ]; then echo "the crash flow failed (maestro exit $crash)"; fi
if [ "$verify" -ne 0 ]; then echo "the checks failed (verify exit $verify)"; fi
[ "$status" -eq 0 ] && [ "$crash" -eq 0 ] && [ "$verify" -eq 0 ]
