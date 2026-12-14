#!/bin/sh
# Container entrypoint. One job: make sure the data directory exists, then run the command.
# The image already creates /app/data; this also covers a bind mount that is not there yet.
set -eu

DATA_DIR=${DATA_DIR:-/app/data}

i=0
while [ ! -d "$DATA_DIR" ]; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then
    echo "entrypoint: $DATA_DIR is not a directory after 30 tries" >&2
    exit 1
  fi
  sleep 1
done

if [ ! -w "$DATA_DIR" ]; then
  echo "entrypoint: $DATA_DIR is not writable by uid $(id -u)" >&2
  exit 1
fi

# Copy, or if needed restore, the ledger before the app opens it. Never fatal: a failed copy
# must not stop the service.
if [ -f /app/ops/docker/ledger-guard.sh ]; then
  sh /app/ops/docker/ledger-guard.sh || echo "entrypoint: ledger guard failed, continuing" >&2
fi

exec "$@"
