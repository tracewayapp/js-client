#!/usr/bin/env bash
# Builds the Traceway server from a checkout, starts it on this machine with a fresh storage directory, creates
# the project the run sends to, and starts the demo's fixture server. Writes what the next steps need to
# $OUT/env.sh: TRACEWAY_API, TRACEWAY_TOKEN, TRACEWAY_PROJECT, E2E_RUN.
#
#   start-server.sh <traceway checkout> <out dir>
set -euo pipefail

SERVER_DIR=$(cd "$1" && pwd)
OUT=$(mkdir -p "$2" && cd "$2" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${TRACEWAY_PORT:-18282}
APP_PORT=${TRACEWAY_APP_PORT:-18280}
FIXTURE_PORT=${FIXTURE_PORT:-18390}
PROJECT=${TRACEWAY_PROJECT:-React Native E2E}

echo "building the Traceway server"
(cd "$SERVER_DIR/examples/devtesting-embedded" && go build -o "$OUT/traceway-server" .)

mkdir -p "$OUT/storage"
(
  cd "$OUT/storage"
  DEVTESTING_APP_PORT=$APP_PORT DEVTESTING_TRACEWAY_PORT=$PORT nohup "$OUT/traceway-server" > "$OUT/server.log" 2>&1 &
  echo $! > "$OUT/server.pid"
)
for _ in $(seq 1 90); do
  curl -fs -o /dev/null -m 3 "http://127.0.0.1:$PORT/health" && break
  sleep 1
done
curl -fs -o /dev/null -m 3 "http://127.0.0.1:$PORT/health" || { tail -40 "$OUT/server.log"; echo "the server did not come up"; exit 1; }

login=$(curl -fs -X POST "http://127.0.0.1:$PORT/api/login" -H 'Content-Type: application/json' \
  -d '{"email":"admin@localhost.com","password":"admin"}')
jwt=$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$login")
any=$(node -e 'console.log(JSON.parse(process.argv[1]).projects[0].id)' "$login")
created=$(curl -fs -X POST "http://127.0.0.1:$PORT/api/projects?projectId=$any" \
  -H "Authorization: Bearer $jwt" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$PROJECT\",\"framework\":\"react-native\"}")
token=$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$created")

nohup node "$HERE/../fixture-server.mjs" "$FIXTURE_PORT" "$OUT/fixture.jsonl" > "$OUT/fixture.log" 2>&1 &
echo $! > "$OUT/fixture.pid"

cat > "$OUT/env.sh" <<ENV
export TRACEWAY_API=http://127.0.0.1:$PORT
export TRACEWAY_PORT=$PORT
export FIXTURE_PORT=$FIXTURE_PORT
export TRACEWAY_TOKEN=$token
export TRACEWAY_PROJECT="$PROJECT"
export E2E_RUN=run-$(date +%s)-$RANDOM
ENV
echo "server on :$PORT, fixture on :$FIXTURE_PORT, project \"$PROJECT\""
