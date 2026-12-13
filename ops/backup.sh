#!/usr/bin/env bash
# Back up the ledger and the pepper. Run before every daily cycle, or by cron.
#
#   ops/backup.sh [target dir]        # default ./backups/<timestamp>
#
# The pepper file is what links a person to their MDOC number. Lose it and the history
# cannot be joined; leak it and the short MDOC numbers are brute-forceable. It is copied
# with mode 600 and its hash is written next to it. Keep this directory off the web root.
set -euo pipefail

cd "$(dirname "$0")/.."
DEST=${1:-./backups}
DB=${LEDGER_DB:-data/ledger.db}

if [ ! -f "$DB" ]; then echo "no ledger at $DB"; exit 1; fi

mkdir -p "$DEST"
dest_real=$(realpath -m "$DEST")
data_real=$(realpath -m data)
case "$dest_real/" in
  "$data_real"/*) echo "refusing to back up inside data/ ($dest_real). Pick another path."; exit 1 ;;
esac

TS=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$DEST/$TS"
mkdir -p "$OUT"

# Fold the write-ahead log into the main file so the copy is one consistent file.
# If the database is busy the checkpoint is skipped and the -wal file is copied as well.
node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("pragma wal_checkpoint(truncate)");' "$DB" \
  || echo "checkpoint skipped (database busy): copying the -wal file too"

cp "$DB" "$OUT/ledger.db"
# The -shm file is shared memory and is rebuilt on open; it is not part of a backup.
if [ -f "$DB-wal" ] && [ -s "$DB-wal" ]; then cp "$DB-wal" "$OUT/ledger.db-wal"; fi

if [ -f data/pepper.txt ]; then
  cp data/pepper.txt "$OUT/pepper.txt"
  chmod 600 "$OUT/pepper.txt"
else
  echo "warning: no data/pepper.txt to back up"
fi

( cd "$OUT" && sha256sum * > SHA256SUMS.txt )

echo "wrote $OUT"
ls -l "$OUT"
