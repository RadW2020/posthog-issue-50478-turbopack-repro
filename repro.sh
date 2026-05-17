#!/usr/bin/env bash
# One-shot driver for the PR #58562 / issue #50478 repro.
#
# Sequence:
#   1. npm install (idempotent, skipped if node_modules/.installed sentinel exists)
#   2. playwright install chromium (idempotent — playwright skips if already there)
#   3. start mock collector on :8000
#   4. production build (Turbopack) — fires posthog-cli sourcemap process
#   5. next start on :3000
#   6. drive playwright capture-runtime.mjs
#   7. print key diagnostics
#   8. tear down child processes
#
# Re-running is safe. Captured/ is rewritten each run (raw/ is fresh; the
# pristine reference captures committed to the repo are NOT touched).

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$ROOT_DIR/nextjs-app"

COLLECTOR_PORT="${COLLECTOR_PORT:-8000}"
APP_PORT="${APP_PORT:-3000}"
COLLECTOR_URL="http://127.0.0.1:${COLLECTOR_PORT}"
APP_URL="http://127.0.0.1:${APP_PORT}"

COLLECTOR_PID=""
NEXT_PID=""

preflight_port_free() {
    local port="$1" name="$2"
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
        local holder
        holder=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -F c 2>/dev/null | awk -F'c' '/^c/{print $2; exit}')
        echo "[repro.sh] ERROR: $name port :$port is already in use (process: ${holder:-unknown})." >&2
        echo "  This would silently make the repro test against the wrong server." >&2
        echo "  Either stop the other process, or rerun with overrides, e.g.:" >&2
        echo "    APP_PORT=3010 COLLECTOR_PORT=8010 $0" >&2
        exit 1
    fi
}

cleanup() {
    local rc=$?
    if [[ -n "$NEXT_PID" ]]; then kill "$NEXT_PID" 2>/dev/null || true; fi
    if [[ -n "$COLLECTOR_PID" ]]; then kill "$COLLECTOR_PID" 2>/dev/null || true; fi
    exit "$rc"
}
trap cleanup EXIT INT TERM

wait_for_port() {
    local port="$1" name="$2" tries=60
    while (( tries-- > 0 )); do
        if nc -z 127.0.0.1 "$port" 2>/dev/null; then return 0; fi
        sleep 0.5
    done
    echo "[repro.sh] timeout waiting for $name on :$port" >&2
    exit 1
}

echo "[repro.sh] step 0/7 — pre-flight: verifying ports :$COLLECTOR_PORT and :$APP_PORT are free"
preflight_port_free "$COLLECTOR_PORT" "mock-collector"
preflight_port_free "$APP_PORT" "next start"

echo "[repro.sh] step 1/7 — npm install"
cd "$APP_DIR"
if [[ ! -f node_modules/.installed ]]; then
    npm install
    touch node_modules/.installed
else
    echo "  (skipped — node_modules/.installed exists; rm it to force reinstall)"
fi

echo "[repro.sh] step 2/7 — playwright install chromium"
npx --no playwright install chromium

echo "[repro.sh] step 3/7 — start mock collector on :$COLLECTOR_PORT"
cd "$ROOT_DIR"
rm -rf captured/raw
node mock-collector/server.js --port="$COLLECTOR_PORT" >/tmp/repro-collector.log 2>&1 &
COLLECTOR_PID=$!
wait_for_port "$COLLECTOR_PORT" "mock collector"

echo "[repro.sh] step 4/7 — production build (Turbopack + posthog-cli sourcemap process)"
cd "$APP_DIR"
NEXT_PUBLIC_POSTHOG_HOST="$COLLECTOR_URL" \
NEXT_PUBLIC_POSTHOG_KEY=phc_repro_mock_key \
POSTHOG_HOST="$COLLECTOR_URL" \
POSTHOG_PROJECT_ID=1 \
POSTHOG_PERSONAL_API_KEY=phx_mock_personal_api_key_for_repro \
TURBOPACK=1 \
npm run build

echo "[repro.sh] step 5/7 — start next on :$APP_PORT"
NEXT_PUBLIC_POSTHOG_HOST="$COLLECTOR_URL" \
NEXT_PUBLIC_POSTHOG_KEY=phc_repro_mock_key \
PORT="$APP_PORT" \
node ./node_modules/.bin/next start >/tmp/repro-next.log 2>&1 &
NEXT_PID=$!
wait_for_port "$APP_PORT" "next start"

echo "[repro.sh] step 6/7 — playwright capture"
APP_URL="$APP_URL" node ./capture-runtime.mjs

echo "[repro.sh] step 7/7 — diagnostics"
cd "$ROOT_DIR"

RUNTIME_EVENTS=captured/runtime_events.json
if [[ ! -s "$RUNTIME_EVENTS" ]]; then
    echo "  ✗ runtime_events.json is empty — capture didn't observe any \$exception events" >&2
    exit 1
fi

TOP_FRAME=$(node -e "
const events = JSON.parse(require('fs').readFileSync('$RUNTIME_EVENTS','utf8'));
const ex = events.find(e => e.event === '\$exception');
if (!ex) { console.error('no \$exception event in capture'); process.exit(2); }
const list = ex.properties && ex.properties['\$exception_list'];
const frames = list && list[0] && list[0].stacktrace && list[0].stacktrace.frames;
if (!frames || !frames.length) { console.error('no frames in \$exception_list[0].stacktrace'); process.exit(2); }
console.log(JSON.stringify(frames[0], null, 2));
")
echo "  top frame:"
echo "$TOP_FRAME" | sed 's/^/    /'

RUNTIME_FILENAME=$(echo "$TOP_FRAME" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const f=JSON.parse(s);console.log(f.filename||'')})")
RUNTIME_CID=$(echo "$TOP_FRAME" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const f=JSON.parse(s);console.log(f.chunk_id||'')})")
RUNTIME_BASENAME=$(basename "$RUNTIME_FILENAME")

echo "  filename:  $RUNTIME_FILENAME"
echo "  chunk_id:  $RUNTIME_CID"
echo

if [[ -n "$RUNTIME_CID" && -f "$APP_DIR/.next/static/chunks/$RUNTIME_BASENAME" ]]; then
    if grep -q "$RUNTIME_CID" "$APP_DIR/.next/static/chunks/$RUNTIME_BASENAME"; then
        echo "  ✓ chunk_id present in built file .next/static/chunks/$RUNTIME_BASENAME"
    else
        echo "  ✗ chunk_id NOT found in built file .next/static/chunks/$RUNTIME_BASENAME"
    fi
fi

if [[ -n "$RUNTIME_CID" ]]; then
    UPLOADED_HIT=$(grep -l "$RUNTIME_CID" captured/raw/*bulk_start_upload*.json 2>/dev/null | head -1 || true)
    if [[ -n "$UPLOADED_HIT" ]]; then
        echo "  ✓ chunk_id also present in mock-collector upload payload: $UPLOADED_HIT"
    else
        echo "  ✗ chunk_id NOT found in any captured/raw/*bulk_start_upload*.json"
    fi
fi

echo
echo "[repro.sh] done. raw collector traffic in captured/raw/"
