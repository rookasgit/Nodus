#!/usr/bin/env bash
# Gemini build: start server.ts with the SDK mocked (no key, no network), then
# exercise the browser client (src/lib/gemini.ts) against it.
set -euo pipefail
cd "$(dirname "$0")/.."
export PORT="${PORT:-3123}" GEMINI_API_KEY=fake NODE_ENV=production MOCK_LOG="$(mktemp)"
npx tsx --import ./tests/mock-genai.mjs server.ts > "$MOCK_LOG.server" 2>&1 &
SERVER=$!
kill_tree() { for c in $(pgrep -P "$1"); do kill_tree "$c"; done; kill "$1" 2>/dev/null || true; }
trap 'kill_tree $SERVER' EXIT
for _ in $(seq 1 30); do curl -sf "localhost:$PORT/api/health" >/dev/null && break; sleep 1; done
npx tsx tests/gemini-client.test.mts
