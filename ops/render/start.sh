#!/bin/sh
# One Render container, two jobs.
#
# Render attaches a disk to one service, so the API and the daily cycle must run in
# the same container, on the same ledger. The API stays in the foreground; the timer
# is a background loop inside the same shell.
#
#   DAILY_AT=03:15          HH:MM in UTC
#   DAILY_SCHEDULE=0        turns the timer off
#   DAILY_FLAGS=--no-send   dry run: builds and checks, sends nothing
set -u

DATA_DIR=${DATA_DIR:-/app/data}
DAILY_AT=${DAILY_AT:-03:15}
DAILY_SCHEDULE=${DAILY_SCHEDULE:-1}
DAILY_FLAGS=${DAILY_FLAGS:---no-send}

mkdir -p "$DATA_DIR"

# Copy, or if needed restore, the ledger before the API opens it. The entrypoint runs the same
# guard; it makes one copy per start, so this line is safe to keep here too.
HERE=$(cd "$(dirname "$0")" && pwd)
GUARD="$HERE/../docker/ledger-guard.sh"
[ -f "$GUARD" ] && sh "$GUARD"

# Say where the ledger is, so the Render log shows the guard ran against the code in this image.
echo "[start] data $DATA_DIR ledger ${LEDGER_DB:-$DATA_DIR/ledger.db}"
echo "[start] vault ${WALLET_VAULT:-$DATA_DIR/wallets.vault.json}"
echo "[start] daily ${DAILY_SCHEDULE} at ${DAILY_AT} UTC, flags: ${DAILY_FLAGS}"

node api/server.mjs &
api=$!

if [ "$DAILY_SCHEDULE" = "1" ]; then
  (
    last=""
    while true; do
      now=$(date -u +%H:%M)
      today=$(date -u +%F)
      if [ "$now" = "$DAILY_AT" ] && [ "$last" != "$today" ]; then
        last=$today
        echo "[daily] $today start"
        # Write to a file first: in a pipe, $? would be sed's status, not node's.
        # shellcheck disable=SC2086
        node engine/daily.mjs $DAILY_FLAGS > /tmp/jailcoin-daily.log 2>&1
        rc=$?
        sed 's/^/[daily] /' /tmp/jailcoin-daily.log
        echo "[daily] done, exit $rc"
      fi
      sleep 30
    done
  ) &
fi

trap 'kill "$api" 2>/dev/null' TERM INT
wait "$api"
code=$?
echo "[start] api exited $code"
exit "$code"
