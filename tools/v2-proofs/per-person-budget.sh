#!/bin/sh
# PROOF SCRIPT, NOT RUN YET (written for the stack slot of the Plaud re-run). It shows that a PER-PERSON budget stops one person and not another.
# Only a turn names a person (payload.user), so a per-person budget counts turns only (docs/v2/contract.md, "Budgets: what is counted").
#
# Needs a stack whose runtime-api has a small per-person budget, for example
#   TONOMAN_BUDGET_DEFAULT={"unit":"tokens","perUser":{"day":50}}
# and an agent that can take turns on a channel the runtime serves (the Hub chat, or Slack with a fake). It sends messages through runtime-api
# (POST /v1/messages with the pool's app token), waits for each turn, and reads `gateway_call` in the runtime's database.
#
# Usage:  API=http://127.0.0.1:18850 APP_TOKEN=... AGENT=<agent id> CHANNEL=slack PGEXEC="podman exec <postgres container> psql -U postgres -d tonoman_runtime -Atc" \
#         sh tools/v2-proofs/per-person-budget.sh
# It prints PASS or FAIL for each step, and the rows. It sends nothing to any model server of its own: the stack's agent answers.
set -u
: "${API:?set API (runtime-api address)}"
: "${APP_TOKEN:?set APP_TOKEN (the pool's app token)}"
: "${AGENT:?set AGENT (an agent id of the pool)}"
: "${PGEXEC:?set PGEXEC (a command that runs one SQL text against the runtime database, printing rows)}"
CHANNEL="${CHANNEL:-slack}"
A="${PERSON_A:-UBUDGETA}"
B="${PERSON_B:-UBUDGETB}"
RUN="proof-$(date +%s)"

say() { printf '%s\n' "$*"; }
send() { # person text
  curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$API/v1/messages" \
    -H "authorization: Bearer $APP_TOKEN" -H 'content-type: application/json' \
    -d "{\"agent\":\"$AGENT\",\"conversation\":\"$RUN-$1\",\"channel\":\"$CHANNEL\",\"user\":\"$1\",\"text\":\"$2\"}"
}
rows() { $PGEXEC "select coalesce(user_id,'-'), status, coalesce(input_tokens,0)+coalesce(output_tokens,0) from gateway_call where agent_id = '$AGENT' order by at"; }
wait_rows() { # at least $1 rows, up to 90 s
  i=0
  while [ "$i" -lt 45 ]; do
    n=$($PGEXEC "select count(*) from gateway_call where agent_id = '$AGENT'")
    [ "${n:-0}" -ge "$1" ] && return 0
    i=$((i + 1))
    sleep 2
  done
  return 1
}

say "1. person A sends a message: a turn runs and uses more than the budget"
[ "$(send "$A" 'Say hello in one short sentence.')" = "202" ] && say "   PASS accepted" || say "   FAIL not accepted"
wait_rows 1 && say "   PASS a model call was counted for the agent" || say "   FAIL no model call after 90 s"

say "2. person A sends a second message: the gateway refuses it (402), and A is told the gateway's sentence"
before=$($PGEXEC "select count(*) from gateway_call where agent_id = '$AGENT' and status = 402")
send "$A" 'Say hello again.' >/dev/null
wait_rows 2 || true
after=$($PGEXEC "select count(*) from gateway_call where agent_id = '$AGENT' and status = 402 and user_id = '$A'")
[ "${after:-0}" -gt "${before:-0}" ] && say "   PASS a 402 row for A" || say "   FAIL no 402 row for A"

say "3. person B sends a message: it is NOT refused (B has used nothing; the per-person budget is B's own)"
send "$B" 'Say hello in one short sentence.' >/dev/null
sleep 20
okB=$($PGEXEC "select count(*) from gateway_call where agent_id = '$AGENT' and user_id = '$B' and status = 200")
[ "${okB:-0}" -ge 1 ] && say "   PASS B was answered (200 row for B)" || say "   FAIL no 200 row for B"

say "rows (user, status, tokens):"
rows
say "Also read: what A saw in the chat (the notice must be the gateway's sentence, not 'I hit an error ... API Error: 402 {json}'), and the Hub trace error event."
