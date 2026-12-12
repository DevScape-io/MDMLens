#!/bin/sh
# Starts MDMLens as the unprivileged "node" user. The container starts as root
# only to make the data folder that user's (a /data volume written by an earlier
# image belongs to root), then hands over. Commands run with their own
# --entrypoint (the deploy helper's backup, for one) stay root as before.
set -eu
DATA_DIR="${DATA_DIR:-/data}"
# The encryption key for stored secrets lives in a root-only file mounted at
# /run/secrets/mdmlens_key (see deploy/secret-key.sh). Read it here, while still
# root, so the server gets the key but the "node" user cannot read the file.
KEY_FILE="${MDMLENS_SECRET_KEY_FILE:-/run/secrets/mdmlens_key}"
if [ -z "${MDMLENS_SECRET_KEY:-}" ] && [ -f "$KEY_FILE" ]; then
  if [ -r "$KEY_FILE" ]; then
    MDMLENS_SECRET_KEY=$(tr -d ' \r\n' < "$KEY_FILE")
    export MDMLENS_SECRET_KEY
    unset MDMLENS_SECRET_KEY_FILE
  else
    echo "[start] cannot read the encryption key file $KEY_FILE" >&2
  fi
fi
if [ "$(id -u)" = 0 ]; then
  if command -v setpriv >/dev/null 2>&1; then
    mkdir -p "$DATA_DIR"
    find "$DATA_DIR" ! -user node -exec chown node:node {} +
    exec setpriv --reuid=node --regid=node --init-groups -- env HOME=/home/node "$@"
  fi
  echo "[start] setpriv not found: running as root" >&2
fi
exec "$@"
