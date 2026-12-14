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

# Two more files matter as much as the ledger: a ledger without its pepper cannot match a person
# again, and a vault without its file strands every wallet it made.
DB_DIR=$(dirname "$DB")
PROTECTED="pepper.txt wallets.vault.json wallets.known.json"

protect() {
  mkdir -p "$BACKUPS" || return 0
  for f in $PROTECTED; do
    [ -f "$DB_DIR/$f" ] || continue
    if cp "$DB_DIR/$f" "$BACKUPS/$f-$STAMP"; then
      say "copied $f to $BACKUPS/$f-$STAMP"
      ls -1t "$BACKUPS/$f"-* 2>/dev/null | tail -n "+$((KEEP + 1))" | while read -r old; do
        rm -f "$old"
        say "removed old copy $old"
      done
    else
      say "could not copy $f"
    fi
  done
}

restore_protected() {
  for f in $PROTECTED; do
    [ -f "$DB_DIR/$f" ] && continue
    newest=$(ls -1t "$BACKUPS/$f"-* 2>/dev/null | head -1)
    [ -n "${newest:-}" ] || continue
    if cp "$newest" "$DB_DIR/$f"; then
      chmod 600 "$DB_DIR/$f" 2>/dev/null || true
      say "restored $f from $newest"
    fi
  done
}

# --wal holds writes that are not in the main file yet, so a copy is only a real copy with it.
copy_db() {
  from=$1
  to=$2
  cp "$from" "$to" || return 1
  if [ -f "$from-wal" ] && [ -s "$from-wal" ]; then cp "$from-wal" "$to-wal" || return 1; fi
  if [ -f "$to-wal" ] && [ ! -f "$from-wal" ]; then rm -f "$to-wal"; fi
  return 0
}

# Is the data directory a mounted disk, or just a folder inside the image? A folder inside the
# image is empty again on every deploy, and that looks exactly like "the wallets went away".
# The device number is the test: a separate filesystem has its own.
check_disk() {
  [ -d "$DATA_DIR" ] || return 0
  dev_data=$(stat -c %d "$DATA_DIR" 2>/dev/null || echo "")
  dev_root=$(stat -c %d / 2>/dev/null || echo "")
  files=$(ls -A "$DATA_DIR" 2>/dev/null | tr '\n' ' ')
  if [ -n "$dev_data" ] && [ "$dev_data" = "$dev_root" ]; then
    say "WARNING: $DATA_DIR is not a mounted disk (same filesystem as /), so a deploy wipes it. Mount a disk at $DATA_DIR."
  else
    say "disk $DATA_DIR is mounted (device $dev_data); it holds: ${files:-nothing yet}"
  fi
}

check_disk

if [ -f "$DB" ]; then
  say "ledger $DB ($(wc -c <"$DB" | tr -d ' ') bytes)"

  # A ledger outside the disk is gone on the next deploy. Say it once, in the log.
  case "$DB" in
    "$DATA_DIR"/*) ;;
    *) say "WARNING: $DB is not under the data disk $DATA_DIR, so a deploy will lose it." ;;
  esac

  # The vault is named too, for the same reason: a WALLET_VAULT outside the disk looks fine in
  # the panel and is gone after the next deploy.
  VAULT=${WALLET_VAULT:-$DB_DIR/wallets.vault.json}
  if [ -f "$VAULT" ]; then
    say "vault $VAULT ($(wc -c <"$VAULT" | tr -d ' ') bytes)"
    case "$VAULT" in
      "$DATA_DIR"/*) ;;
      *) say "WARNING: the vault $VAULT is not under the data disk $DATA_DIR, so a deploy will lose it." ;;
    esac
  fi

  # The pepper or the vault can go missing while the ledger stays, so restore them here too.
  # The restore at the bottom only runs when the whole ledger is gone.
  if [ "$RESTORE" = "1" ]; then
    restore_protected
  fi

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
    protect
  fi
  exit 0
fi

# No ledger at this path. Put the newest copy back if this was a restore-based start.
NEWEST=$(ls -1t "$BACKUPS"/ledger-*.db 2>/dev/null | head -1)

# The pepper and the vault go back first and on their own: a ledger restore that fails must not
# leave the other two missing.
if [ "$RESTORE" = "1" ]; then
  restore_protected
fi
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
