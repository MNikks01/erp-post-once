#!/usr/bin/env bash
# Staging smoke test against a running stack whose ERP is the mock (src/mock-erp).
# Usage: scripts/smoke.sh <base-url> <admin-key> <agent-key> <approver-key> <erp-url> <erp-token> <erp-admin-token>
set -euo pipefail
BASE="${1:?base url}"; ADMIN="${2:?admin key}"; AGENT="${3:?agent key}"; APPROVER="${4:?approver key}"
ERP="${5:?erp url}"; ERP_TOKEN="${6:?erp token}"; ERP_ADMIN="${7:?erp admin token}"
INV="SMOKE-$RANDOM$RANDOM"
fail() { echo "FAIL: $*" >&2; exit 1; }
api() { local key="$1"; shift; curl -sf -H "authorization: Bearer $key" -H "content-type: application/json" "$@"; }
field() { jq -r ".$1"; }
waitfor() { # id status
  for _ in $(seq 1 30); do [ "$(api "$AGENT" "$BASE/v1/decisions/$1" | field status)" = "$2" ] && return 0; sleep 1; done
  fail "decision $1 never reached $2"
}

curl -sf "$BASE/healthz" | grep -q ok || fail healthz
curl -sf "$BASE/readyz" | grep -q ready || fail readyz
api "$ADMIN" -X PUT "$BASE/v1/vendors/MAERSK" -d '{"name":"Maersk Line","currency":"USD"}' >/dev/null || fail vendor
api "$ADMIN" -X PUT "$BASE/v1/purchase-orders/PO-SMOKE" -d '{"vendor":"MAERSK","currency":"USD","amountMinor":100000000}' >/dev/null || fail po
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/decisions")" = 401 ] || fail "unauthenticated call accepted"

# The ERP commits the bill and then drops the connection: the worker must find it, not post it twice.
curl -sf -X PUT "$ERP/_faults" -H "x-erp-admin: $ERP_ADMIN" -H 'content-type: application/json' \
  -d '{"rules":[{"op":"create_bill","mode":"commit_then_reset","times":1}]}' >/dev/null || fail faults
body="{\"kind\":\"post_bill\",\"vendor\":\"MAERSK\",\"invoiceNumber\":\"$INV\",\"poNumber\":\"PO-SMOKE\",\"amountMinor\":$((100000 + RANDOM)),\"currency\":\"USD\",\"dueDate\":\"2027-01-31\",\"reason\":\"smoke\"}"
first="$(api "$AGENT" -X POST "$BASE/v1/decisions" -H "idempotency-key: smoke-$INV" -d "$body")" || fail submit
ID="$(echo "$first" | field id)"; EXT="$(echo "$first" | field externalId)"
[ "$(api "$AGENT" -X POST "$BASE/v1/decisions" -H "idempotency-key: smoke-$INV" -d "$body" | field id)" = "$ID" ] || fail "retry made a second decision"
waitfor "$ID" posted
api "$AGENT" "$BASE/v1/decisions/$ID" | grep -q '"postedBy":"lookup"' || fail "not confirmed by lookup after the dropped connection"
[ "$(curl -sf -H "authorization: Bearer $ERP_TOKEN" "$ERP/v1/bills?externalId=$EXT" | grep -o '"id":"VB-' | wc -l | tr -d ' ')" = 1 ] || fail "ERP does not have exactly one bill"

# Above the auto-approve limit: parked until a different key approves it.
BIG="$(api "$AGENT" -X POST "$BASE/v1/decisions" -H "idempotency-key: smoke-big2-$INV" \
  -d "{\"kind\":\"post_bill\",\"vendor\":\"MAERSK\",\"invoiceNumber\":\"$INV-BIG\",\"poNumber\":\"PO-SMOKE\",\"amountMinor\":9000000,\"currency\":\"USD\",\"dueDate\":\"2027-01-31\",\"reason\":\"smoke\"}" | field id)"
waitfor "$BIG" pending_approval
api "$APPROVER" -X POST "$BASE/v1/decisions/$BIG/approve" -d '{"note":"smoke"}' >/dev/null || fail approve
waitfor "$BIG" posted
api "$APPROVER" "$BASE/v1/audit/verify" | grep -q '"valid":true' || fail "audit chain does not verify"
curl -sf "$BASE/metrics" | grep -q decisions_total || fail metrics
echo "smoke ok: $ID posted once after a dropped connection; $BIG approved and posted; audit chain verifies"
