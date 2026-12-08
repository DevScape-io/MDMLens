#!/usr/bin/env bash
# One-time setup for the mdmlens deploy workflow. Run it in a real
# terminal (sudo needs to prompt):
#
#   sudo bash deploy/install.sh [container-name]
#
# It reads the settings of the container that is live right now (ports,
# volumes, env, restart policy, network) so new releases start exactly the same
# way, then installs:
#   /usr/local/sbin/mdmlens-deploy   root-owned deploy script
#   /etc/mdmlens/deploy.env          root-only run settings (may hold ADMIN_PASSWORD)
#   /etc/sudoers.d/mdmlens-deploy    lets the deploy user run ONLY that script
# and tags the current image as mdmlens:baseline so a rollback target exists.
#
# Re-run it after editing deploy/mdmlens-deploy, or to re-capture settings.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo bash $0" >&2; exit 1; }
DEPLOY_USER=${SUDO_USER:-}
[[ -n $DEPLOY_USER && $DEPLOY_USER != root ]] || { echo "Run via sudo from the deploy user's account." >&2; exit 1; }
USER_HOME=$(getent passwd "$DEPLOY_USER" | cut -d: -f6)
HERE=$(cd "$(dirname "$0")" && pwd)

IMAGE_REPO=mdmlens
CONF_DIR=/etc/mdmlens
CONF=$CONF_DIR/deploy.env
STAGING_DIR=$USER_HOME/.cache/mdmlens-deploy
STATE_DIR=/var/lib/mdmlens-deploy
BACKUP_DIR=/var/backups/mdmlens

# ── Upgrading from the project's old name ───────────────────────────────────
# The project used to be called jamf-dashboard. If that install is on this
# host, carry the live container, release images, release history and backups
# over to the new name. The container is renamed in place (no restart) and its
# /data volume is left exactly as it is. The old helper, sudoers rule and
# settings are removed at the end, once the new ones are in. Safe to re-run.
OLD=jamf-dashboard
MIGRATING=0
if [[ -f /etc/$OLD/deploy.env ]]; then
  MIGRATING=1
  echo "Found an existing $OLD install; moving it to $IMAGE_REPO"
  old_c=$(sed -n 's/^CONTAINER=//p' "/etc/$OLD/deploy.env" | head -n 1)
  if [[ -z ${1:-} && -n $old_c ]] && docker inspect "$old_c" >/dev/null 2>&1 && ! docker inspect "$IMAGE_REPO" >/dev/null 2>&1; then
    docker rename "$old_c" "$IMAGE_REPO"
    echo "  container $old_c → $IMAGE_REPO"
  fi
  docker inspect "$IMAGE_REPO" >/dev/null 2>&1 && [[ -z ${1:-} ]] && set -- "$IMAGE_REPO"
  while read -r tag; do
    [[ -n $tag && $tag != '<none>' ]] || continue
    docker tag "$OLD:$tag" "$IMAGE_REPO:$tag" && { docker rmi "$OLD:$tag" >/dev/null 2>&1 || true; }
  done < <(docker images --format '{{.Tag}}' "$OLD")
  echo "  release images retagged as $IMAGE_REPO:<sha>"
  if [[ -d /var/lib/$OLD-deploy && ! -e $STATE_DIR ]]; then mv "/var/lib/$OLD-deploy" "$STATE_DIR"; fi
  if [[ -d /var/backups/$OLD && ! -e $BACKUP_DIR ]]; then mv "/var/backups/$OLD" "$BACKUP_DIR"; echo "  backups → $BACKUP_DIR"; fi
fi

# ── Find the live container ─────────────────────────────────────────────────
C=${1:-}
if [[ -z $C ]]; then
  mapfile -t found < <(docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' |
                       awk -F'\t' '$1 ~ /mdmlens/ || $2 ~ /mdmlens|jamf/ || $3 ~ /->3000\/tcp/ {print $1}' | sort -u)
  if (( ${#found[@]} != 1 )); then
    echo "Couldn't pick the dashboard container automatically. Running containers:" >&2
    docker ps --format '  {{.Names}}  ({{.Image}})  {{.Ports}}' >&2
    echo "Re-run with its name: sudo bash $0 <container-name>" >&2
    exit 1
  fi
  C=${found[0]}
fi
docker inspect "$C" >/dev/null || { echo "No container named $C" >&2; exit 1; }
echo "Live container: $C ($(docker inspect -f '{{.Config.Image}}' "$C"))"

# ── Capture its run settings ────────────────────────────────────────────────
RUN_ARGS=()

# A plain `-p 3000:3000` shows up as two bindings (0.0.0.0 and ::); collapse
# wildcard addresses back to that, and bracket specific IPv6 addresses.
declare -A seen_ports=()
while IFS='|' read -r cport hip hport; do   # '|' keeps an empty HostIp field intact
  [[ -n $cport ]] || continue
  case $hip in
    ''|0.0.0.0|::) spec="$hport:$cport" ;;
    *:*)           spec="[$hip]:$hport:$cport" ;;
    *)             spec="$hip:$hport:$cport" ;;
  esac
  [[ -n ${seen_ports[$spec]:-} ]] && continue
  seen_ports[$spec]=1
  RUN_ARGS+=(-p "$spec")
done < <(docker inspect -f '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{$p}}|{{.HostIp}}|{{.HostPort}}{{"\n"}}{{end}}{{end}}' "$C")

has_data=0
while read -r type src dst rw; do
  [[ -n $type ]] || continue
  [[ $dst == /data ]] && has_data=1
  opt=""; [[ $rw == false ]] && opt=":ro"
  RUN_ARGS+=(-v "$src:$dst$opt")
done < <(docker inspect -f '{{range .Mounts}}{{.Type}} {{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}} {{.Destination}} {{.RW}}{{"\n"}}{{end}}' "$C")
if (( ! has_data )); then
  echo "NOTE: the live container has no volume at /data, so settings would be lost on every"
  echo "      deploy. New releases will use the named volume mdmlens-session:/data."
  RUN_ARGS+=(-v "mdmlens-session:/data")
fi

# Env vars set on the container that the image doesn't already define.
img_id=$(docker inspect -f '{{.Image}}' "$C")
mapfile -t extra_env < <(comm -23 \
  <(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | sed '/^$/d' | sort) \
  <(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$img_id" | sed '/^$/d' | sort))
for e in "${extra_env[@]}"; do RUN_ARGS+=(-e "$e"); done

restart=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$C")
if [[ -z $restart || $restart == no ]]; then
  echo "NOTE: the live container has no restart policy; new releases use --restart unless-stopped."
  restart=unless-stopped
fi
RUN_ARGS+=(--restart "$restart")

net=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$C")
[[ $net == default || $net == bridge ]] || RUN_ARGS+=(--network "$net")

# ── Install ─────────────────────────────────────────────────────────────────
install -d -m 700 -o root -g root "$CONF_DIR" "$STATE_DIR" "$BACKUP_DIR"
{
  echo "# Written by deploy/install.sh on $(date -Is). Root-only: may contain ADMIN_PASSWORD."
  printf 'CONTAINER=%q\n'   "$C"
  printf 'IMAGE_REPO=%q\n'  "$IMAGE_REPO"
  printf 'STAGING_DIR=%q\n' "$STAGING_DIR"
  printf 'STATE_DIR=%q\n'   "$STATE_DIR"
  printf 'BACKUP_DIR=%q\n'  "$BACKUP_DIR"
  echo 'KEEP_RELEASES=5'
  echo 'KEEP_BACKUPS=10'
  printf 'RUN_ARGS=('; printf ' %q' "${RUN_ARGS[@]}"; printf ' )\n'
} > "$CONF.tmp"
chmod 600 "$CONF.tmp"; mv "$CONF.tmp" "$CONF"

install -m 755 -o root -g root "$HERE/mdmlens-deploy" /usr/local/sbin/mdmlens-deploy
install -d -m 700 -o "$DEPLOY_USER" -g "$(id -gn "$DEPLOY_USER")" "$STAGING_DIR"

SUDOERS=/etc/sudoers.d/mdmlens-deploy
echo "$DEPLOY_USER ALL=(root) NOPASSWD: /usr/local/sbin/mdmlens-deploy" > "$SUDOERS.tmp"
chmod 440 "$SUDOERS.tmp"
visudo -cf "$SUDOERS.tmp" >/dev/null && mv "$SUDOERS.tmp" "$SUDOERS"

if (( MIGRATING )); then
  rm -f "/usr/local/sbin/$OLD-deploy" "/etc/sudoers.d/$OLD-deploy" "/run/$OLD-deploy.lock"
  rm -rf "/etc/$OLD" "$USER_HOME/.cache/$OLD-deploy"
  echo "Removed the old $OLD helper, sudoers rule and settings."
fi

# Rollback target for the very first deploy.
docker tag "$img_id" "$IMAGE_REPO:baseline"
grep -qx baseline "$STATE_DIR/history" 2>/dev/null || echo baseline >> "$STATE_DIR/history"

echo
echo "Installed. New releases will run with:"
cmdline=$(printf '  docker run -d --name %q' "$C"; printf ' %q' "${RUN_ARGS[@]}"; printf ' %s:<sha>' "$IMAGE_REPO")
sed -E 's/(ADMIN_PASSWORD=)[^ ]*/\1*****/' <<<"$cmdline"
echo "Current image tagged $IMAGE_REPO:baseline (rollback target)."
echo "Test it with:  sudo -n /usr/local/sbin/mdmlens-deploy status"
