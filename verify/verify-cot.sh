#!/usr/bin/env bash
# Verify that 9router lifts OpenRouter-style reasoning aliases into
# `reasoning_content` for a custom openai-compatible-* connection.
#
# Usage:
#   BASE=http://127.0.0.1:20128 KEY=sk-... MODEL=amr-link/your-model ./verify-cot.sh
#
# Exit codes: 0 = CoT visible, 1 = CoT missing, missing KEY/MODEL, or invalid KEY,
#             2 = curl transport error or invalid MODEL, 3 = non-2xx HTTP response.

set -uo pipefail

BASE="${BASE:-http://127.0.0.1:20128}"
CONTAINER="${CONTAINER:-9router}"
# Explicit guards rather than `: "${KEY:?...}"` expansions: under `set -u` a
# failing `:?` aborts with status 127, but the contract documented in the header
# above (and relied on by callers) is exit 1 for missing KEY/MODEL.
[ -n "${KEY:-}" ] || { echo "FAIL - KEY not set (set KEY to a 9router API key)" >&2; exit 1; }
[ -n "${MODEL:-}" ] || { echo "FAIL - MODEL not set (set MODEL to a model on an openai-compatible-* connection)" >&2; exit 1; }

# KEY is sent as an HTTP header, where control characters (including CR/LF
# from a CRLF-pasted key) can truncate or inject headers. Reject them up front
# under the documented exit-1 contract for an unusable KEY.
case "$KEY" in
  *[$'\001'-$'\037'$'\177']*)
    echo "FAIL - KEY contains characters that cannot be used in an HTTP header (control characters)." >&2
    exit 1
    ;;
esac

# MODEL is interpolated into a double-quoted shell argument below, so shell
# metacharacters would be interpreted while building the body, and then into
# the JSON request body itself. Reject characters that would make either step
# unsafe or malformed before blaming the server for a 4xx.
case "$MODEL" in
  *[\"\\]*|*[\$\`]*|*[$'\001'-$'\037'$'\177']*)
    echo "FAIL - MODEL contains characters that cannot be safely encoded in a JSON request (quotes, backslashes, dollar signs, backticks, or control characters)." >&2
    exit 2
    ;;
esac

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

echo "== streaming: $MODEL"
curl_exit=0
curl -sS -N -X POST "$BASE/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $KEY" \
  -d "{\"model\":\"$MODEL\",\"stream\":true,\"max_tokens\":60,
       \"messages\":[{\"role\":\"user\",\"content\":\"What is 17*23? Think briefly.\"}]}" \
  -m 90 -w "\n__HTTP_STATUS__:%{http_code}" > "$tmp" || curl_exit=$?

if [ "$curl_exit" -ne 0 ]; then
  echo "FAIL - curl transport/request error (exit $curl_exit). Check BASE/KEY/network and that the server is reachable."
  exit 2
fi

http_status=$(grep -oE '__HTTP_STATUS__:[0-9]+' "$tmp" | tail -1 | cut -d: -f2 || true)
# strip status marker line from tmp for content checks
if [ -n "$http_status" ]; then
  grep -v '__HTTP_STATUS__:' "$tmp" > "$tmp.body" 2>/dev/null || true
  mv "$tmp.body" "$tmp"
fi

if [ -z "$http_status" ]; then
  echo "WARN - could not parse HTTP status; continuing with body checks."
elif [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
  echo "FAIL - HTTP $http_status (not 2xx). Response body (first 300 chars):"
  tr -d '\r' < "$tmp" | head -c 300 | sed 's/^/  /'
  echo ""
  echo "Fix the request/server/auth/model first; patch cannot be evaluated on a failed HTTP response."
  exit 3
fi

reason_value='"reasoning_content"[[:space:]]*:[[:space:]]*"[^"]+"'
# Count only over SSE data lines (same filter as the display sample below), so a
# field name appearing elsewhere in the body cannot fake a PASS.
n=$(tr -d '\r' < "$tmp" | grep '^data:' | grep -oE "$reason_value" | wc -l | tr -d '[:space:]')
null_n=$(tr -d '\r' < "$tmp" | grep '^data:' | grep -oE '"reasoning_content"[[:space:]]*:[[:space:]]*null' | wc -l | tr -d '[:space:]')
empty_n=$(tr -d '\r' < "$tmp" | grep '^data:' | grep -oE '"reasoning_content"[[:space:]]*:[[:space:]]*""' | wc -l | tr -d '[:space:]')
echo "   reasoning_content string deltas: $n"
if [ "$((null_n + empty_n))" -gt 0 ]; then
  echo "   ignored null/empty reasoning_content occurrences: $((null_n + empty_n))"
fi

if [ "$n" -gt 0 ]; then
  echo "   first value-bearing delta:"
  tr -d '\r' < "$tmp" | grep '^data:' | grep -oE "$reason_value" | head -1 | cut -c1-200 | sed 's/^/     /'
  echo "PASS - CoT is reaching the client."
  exit 0
fi

echo "FAIL - no non-empty reasoning_content value in a successful (2xx) streamed response. Is the boot patch applied?"
echo "       docker logs $CONTAINER | grep cot-patch"
exit 1
