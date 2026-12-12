#!/usr/bin/env bash
# Run a Cloudflare Tunnel connector next to MDMLens, so Jamf Cloud can deliver
# webhooks to /in/jamf without any port open to the internet: cloudflared dials
# OUT to Cloudflare, and Cloudflare forwards only the public hostname and path
# you route to it (see SETUP.md, "Receiving Jamf webhooks through Cloudflare").
#
#   sudo bash deploy/cloudflared.sh setup    ask for the tunnel token, save it root-only, start the connector
#   sudo bash deploy/cloudflared.sh status   is the connector running and connected
#   sudo bash deploy/cloudflared.sh logs     the connector's recent log
#   sudo bash deploy/cloudflared.sh update   pull a newer image and restart (the token is kept)
#   sudo bash deploy/cloudflared.sh remove   stop and remove the connector (the token file is kept)
#
# The token is read from the terminal (never from the command line, so it stays
# out of shell history) and kept in /etc/mdmlens/cloudflared.env, mode 600.
# The connector uses the host's network and reaches MDMLens at 127.0.0.1:3000,
# which the port guard (restrict-port.sh) always allows.
# Set CLOUDFLARED_TAG to pin a release, e.g. CLOUDFLARED_TAG=2026.11.1.
set -euo pipefail
umask 077

NAME=cloudflared
ENV_FILE=/etc/mdmlens/cloudflared.env
IMAGE="cloudflare/cloudflared:${CLOUDFLARED_TAG:-latest}"
die() { echo "cloudflared: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root: sudo bash $0 ${1:-status}"
command -v docker >/dev/null || die "docker is not installed"

exists() { docker inspect "$NAME" >/dev/null 2>&1; }

start() {
  [[ -f $ENV_FILE ]] || die "no token yet; run: sudo bash $0 setup"
  docker pull -q "$IMAGE" >/dev/null
  if exists; then docker rm -f "$NAME" >/dev/null; fi
  docker run -d --name "$NAME" --restart unless-stopped --network host \
    --env-file "$ENV_FILE" "$IMAGE" tunnel --no-autoupdate run >/dev/null
  echo "Started $NAME ($IMAGE). Waiting for it to connect…"
  for _ in $(seq 1 20); do
    if docker logs "$NAME" 2>&1 | grep -q 'Registered tunnel connection'; then
      echo "Connected. The tunnel shows as Healthy in Cloudflare (Zero Trust › Networks › Tunnels)."
      return 0
    fi
    sleep 2
  done
  echo "Not connected after 40 seconds. Recent log:"; docker logs --tail 20 "$NAME" 2>&1
  echo "Check the token, and that this host can reach Cloudflare on port 7844 (TCP and UDP)."
  return 1
}

case ${1:-status} in
  setup)
    install -d -m 700 -o root -g root /etc/mdmlens
    if [[ -f $ENV_FILE ]]; then
      read -r -p "A token is already saved. Replace it? [y/N] " ans
      [[ $ans == [yY]* ]] || { start; exit; }
    fi
    read -r -s -p "Paste the tunnel token (input hidden): " token; echo
    token=${token//[[:space:]]/}
    [[ ${#token} -gt 100 && $token =~ ^[A-Za-z0-9+/=_-]+$ ]] || die "that does not look like a tunnel token (the long text after --token in Cloudflare's install command)"
    printf 'TUNNEL_TOKEN=%s\n' "$token" > "$ENV_FILE.tmp"
    chown root:root "$ENV_FILE.tmp"; chmod 600 "$ENV_FILE.tmp"; mv "$ENV_FILE.tmp" "$ENV_FILE"
    unset token
    echo "Token saved to $ENV_FILE (root only)."
    start
    ;;
  status)
    if exists; then
      docker ps -a --filter "name=^${NAME}$" --format 'Container: {{.Names}}  {{.Image}}  {{.Status}}'
      n=$(docker logs --since 24h "$NAME" 2>&1 | grep -c 'Registered tunnel connection' || true)
      echo "Connections registered in the last 24 h: $n"
    else
      echo "Container: not running"
    fi
    [[ -f $ENV_FILE ]] && echo "Token:     saved in $ENV_FILE" || echo "Token:     none"
    ;;
  logs)   exists || die "not running"; docker logs --tail "${2:-50}" "$NAME" 2>&1 ;;
  update) start ;;
  remove) exists && docker rm -f "$NAME" >/dev/null; echo "Removed $NAME. The token is still in $ENV_FILE." ;;
  *) die "usage: sudo bash $0 setup|status|logs|update|remove" ;;
esac
