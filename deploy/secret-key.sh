#!/usr/bin/env bash
# Make and mount the key that encrypts the secrets MDMLens stores in /data
# (destination passwords, keys and webhook addresses).
#
# The key is kept OUTSIDE the data volume, root-only, at /etc/mdmlens/secret.key,
# so a copy of /data or of a backup cannot be decrypted on its own. The live
# container gets it as a read-only file at /run/secrets/mdmlens_key; its start
# script reads it as root and passes it to the server (see docker-entrypoint.sh).
#
#   sudo bash deploy/secret-key.sh setup    make the key if there is none, and mount it from the next deploy on
#   sudo bash deploy/secret-key.sh status   is there a key, is it mounted, its fingerprint
#   sudo bash deploy/secret-key.sh show     print the key, to keep a copy in your password manager
#
# The server log says "[secrets] Encryption key loaded (fingerprint xxxxxxxx)";
# `status` prints the same fingerprint, so you can see the two match.
#
# Losing the key means re-entering every destination secret. Keep a copy
# somewhere other than this host (a password manager), never next to the backups.
set -euo pipefail
umask 077

KEY=/etc/mdmlens/secret.key
CONF=/etc/mdmlens/deploy.env
MOUNT="$KEY:/run/secrets/mdmlens_key:ro"
die() { echo "secret-key: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root: sudo bash $0 ${1:-status}"
[[ -f $CONF ]] || die "$CONF not found; run deploy/install.sh first"

fingerprint() { base64 -d "$KEY" | sha256sum | cut -c1-8; }
mounted() { grep -qF -- "$MOUNT" "$CONF"; }

status() {
  if [[ -f $KEY ]]; then
    echo "Key:        $KEY ($(stat -c '%U:%G %a' "$KEY")), fingerprint $(fingerprint)"
  else
    echo "Key:        none"
  fi
  if mounted; then echo "Mounted:    yes, from the next deploy on (in $CONF)"; else echo "Mounted:    no"; fi
  local live
  live=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/run/secrets/mdmlens_key"}}yes{{end}}{{end}}' "$(. "$CONF"; echo "$CONTAINER")" 2>/dev/null || true)
  if [[ $live == yes ]]; then echo "Live:       the running container has the key"
  else echo "Live:       the running container does not have the key yet (it will after the next deploy)"; fi
}

case ${1:-status} in
  setup)
    if [[ -f $KEY ]]; then
      echo "A key already exists; keeping it."
    else
      head -c 32 /dev/urandom | base64 > "$KEY.tmp"
      chown root:root "$KEY.tmp"; chmod 400 "$KEY.tmp"; mv "$KEY.tmp" "$KEY"
      echo "Made a new key: $KEY"
    fi
    [[ $(base64 -d "$KEY" | wc -c) -eq 32 ]] || die "$KEY is not 32 bytes of base64; move it away and run setup again"
    if mounted; then
      echo "Already mounted in $CONF."
    else
      cp -p "$CONF" "$CONF.bak.$(date +%Y%m%d%H%M%S)"
      printf '# Encryption key for stored secrets (deploy/secret-key.sh)\nRUN_ARGS+=( -v %q )\n' "$MOUNT" >> "$CONF"
      echo "Added the key mount to $CONF (previous copy kept next to it)."
    fi
    echo
    status
    echo
    echo "Next: deploy as usual. Then check the log shows the same fingerprint:"
    echo "  sudo -n /usr/local/sbin/mdmlens-deploy logs 200 | grep '\[secrets\]'"
    echo "And keep a copy of the key off this host:  sudo bash $0 show"
    ;;
  status) status ;;
  show)
    [[ -f $KEY ]] || die "no key yet; run: sudo bash $0 setup"
    echo "Fingerprint $(fingerprint). Keep this line somewhere safe, away from the backups:"
    cat "$KEY"
    ;;
  *) die "usage: sudo bash $0 setup|status|show" ;;
esac
