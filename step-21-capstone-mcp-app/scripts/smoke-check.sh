#!/usr/bin/env bash
# Step 19 smoke check (reused in step 21), run after every deploy (by hand or by CI):
#   bash scripts/smoke-check.sh https://learn-mcp-step-21.<you>.workers.dev
#
# Unsigned, so it needs no token and changes nothing:
#   1. POST /mcp without a token -> 401 with a WWW-Authenticate Bearer challenge
#      that names resource_metadata and the stockroom scopes.
#   2. /.well-known/oauth-protected-resource/mcp  -> 200
#   3. /.well-known/oauth-authorization-server     -> 200
# It does NOT sign in or call a tool: that is the cross-client test plan
# (TEST-PLAN.md) and the eval gate.
# Exit code: 0 all good, 1 a check failed.
set -u
BASE="${1:?usage: smoke-check.sh <base url>}"
BASE="${BASE%/}"
fail=0

headers="$(curl -s -o /dev/null -D - -X POST "$BASE/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' --max-time 30)"
status="$(printf '%s' "$headers" | head -1 | awk '{print $2}')"
challenge="$(printf '%s' "$headers" | grep -i '^www-authenticate:' | tr -d '\r')"
if [ "$status" = "401" ] && printf '%s' "$challenge" | grep -q 'resource_metadata=' && printf '%s' "$challenge" | grep -q 'scope="stockroom:read stockroom:write"'; then
  echo "PASS /mcp unsigned -> 401 with scope challenge"
else
  echo "FAIL /mcp unsigned -> $status ($challenge)"; fail=1
fi

for path in /.well-known/oauth-protected-resource/mcp /.well-known/oauth-authorization-server; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE$path" --max-time 30)"
  if [ "$code" = "200" ]; then echo "PASS $path -> 200"; else echo "FAIL $path -> $code"; fail=1; fi
done

exit $fail
