#!/bin/sh
# Starts MDMLens as the unprivileged "node" user. The container starts as root
# only to make the data folder that user's (a /data volume written by an earlier
# image belongs to root), then hands over. Commands run with their own
# --entrypoint (the deploy helper's backup, for one) stay root as before.
set -eu
DATA_DIR="${DATA_DIR:-/data}"
if [ "$(id -u)" = 0 ]; then
  if command -v setpriv >/dev/null 2>&1; then
    mkdir -p "$DATA_DIR"
    find "$DATA_DIR" ! -user node -exec chown node:node {} +
    exec setpriv --reuid=node --regid=node --init-groups -- env HOME=/home/node "$@"
  fi
  echo "[start] setpriv not found: running as root" >&2
fi
exec "$@"
