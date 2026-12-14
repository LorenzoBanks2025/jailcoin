#!/bin/sh
# Ledger guard. Runs on every container start, before the API opens the database.
#
# The ledger lives on the data disk, so a new image never carries one and never replaces it.
# Two things can still lose it: a deploy that starts with the disk empty (a changed mount path,
# a recreated service) and a wrong LEDGER_DB. This guard makes that recoverable:
#
#   ledger.db present  -> copy it to $DATA_DIR/backups before the new code touches it
#   ledger.db missing  -> put the newest copy back, if there is one
#   no copy either     -> say so, and let the app create an empty ledger
#
# It never deletes a ledger, and it never blocks the start.
#
#   LEDGER_RESTORE=0        turns the restore off (a deliberate reset)
#   LEDGER_BACKUPS_KEEP=10  copies to keep
set -u

DATA_DIR=${DATA_DIR:-/app/data}
DB=${LEDGER_DB:-$DATA_DIR/ledger.db}
BACKUPS=${LEDGER_BACKUPS:-$DATA_DIR/backups}
KEEP=${LEDGER_BACKUPS_KEEP:-10}
RESTORE=${LEDGER_RESTORE:-1}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
# The entrypoint and start.sh both run the guard, so the same start makes one copy, not two.
# /tmp is per container, so a real restart starts clean.
MARK=${LEDGER_GUARD_MARK:-/tmp/jailcoin-ledger-guard.done}
DONE=$(cat "$MARK" 2>/dev/null || true)

say() { echo "[guard] $*"; }

# --wal holds writes that are not in the main file yet, so a copy is only a real copy with it.
copy_db() {
  from=$1
  to=$2
  cp "$from" "$to" || return 1
  if [ -f "$from-wal" ] && [ -s "$from-wal" ]; then cp "$from-wal" "$to-wal" || return 1; fi
  if [ -f "$to-wal" ] && [ ! -f "$from-wal" ]; then rm -f "$to-wal"; fi
  return 0
}

if [ -f "$DB" ]; then
  say "ledger $DB ($(wc -c <"$DB" | tr -d ' ') bytes)"

  # A ledger outside the disk is gone on the next deploy. Say it once, in the log.
  case "$DB" in
    "$DATA_DIR"/*) ;;
    *) say "WARNING: $DB is not under the data disk $DATA_DIR, so a deploy will lose it." ;;
  esac

  if [ "$RESTORE" = "1" ] && [ "$DONE" = "$DB" ]; then
    say "already copied in this start; skipping"
  elif [ "$RESTORE" = "1" ]; then
    if mkdir -p "$BACKUPS" && copy_db "$DB" "$BACKUPS/ledger-$STAMP.db"; then
      echo "$DB" >"$MARK" 2>/dev/null || true
      say "copied to $BACKUPS/ledger-$STAMP.db before this start"
      # Keep the newest $KEEP copies. Older ones are removed by name, never the file just made.
      ls -1t "$BACKUPS"/ledger-*.db 2>/dev/null | tail -n "+$((KEEP + 1))" | while read -r old; do
        rm -f "$old" "$old-wal" "$old-shm"
        say "removed old copy $old"
      done
    else
      say "could not copy the ledger to $BACKUPS; continuing without a copy"
    fi
  fi
  exit 0
fi

# No ledger at this path. Put the newest copy back if this was a restore-based start.
NEWEST=$(ls -1t "$BACKUPS"/ledger-*.db 2>/dev/null | head -1)
if [ "$RESTORE" = "1" ] && [ -n "${NEWEST:-}" ]; then
  if mkdir -p "$(dirname "$DB")" && copy_db "$NEWEST" "$DB"; then
    say "ledger was missing: restored $NEWEST to $DB"
    echo "$DB" >"$MARK" 2>/dev/null || true
    exit 0
  fi
  say "ledger was missing and $NEWEST could not be copied to $DB"
  exit 0
fi

if [ -n "${NEWEST:-}" ]; then
  say "ledger is missing at $DB. A copy exists at $NEWEST: set LEDGER_RESTORE=1 and restart to use it."
else
  say "no ledger at $DB and no copy in $BACKUPS: the app will create an empty ledger."
fi
exit 0
