#!/usr/bin/env bash
# MDMLens quick install: downloads the compose file and starts the published
# Docker image.
#
#   curl -fsSL https://github.com/DevScape-io/MDMLens/releases/latest/download/install.sh | bash
#
# Options (environment variables):
#   MDMLENS_DIR      where to keep the compose file   (default: ~/mdmlens)
#   MDMLENS_PORT     port to serve the dashboard on   (default: 3000)
#   MDMLENS_VERSION  image tag to run, e.g. 1.0.0     (default: latest)
#
# An existing docker-compose.yml in MDMLENS_DIR is kept, not replaced.
#
# Not to be confused with deploy/install.sh, which sets up the build-on-host
# deploy workflow.
set -euo pipefail

DIR=${MDMLENS_DIR:-$HOME/mdmlens}
PORT=${MDMLENS_PORT:-3000}
VERSION=${MDMLENS_VERSION:-latest}
BASE=https://github.com/DevScape-io/MDMLens/releases/latest/download

die() { echo "install: $*" >&2; exit 1; }
command -v docker >/dev/null || die "Docker is required: https://docs.docker.com/get-docker/"
docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is required: https://docs.docker.com/compose/install/"
command -v curl >/dev/null || die "curl is required"

mkdir -p "$DIR"
cd "$DIR"
# An existing compose file may carry your own settings (environment, ports):
# keep it. Delete it and run this again to get the latest one.
if [[ -f docker-compose.yml ]]; then
  echo "Keeping the existing $DIR/docker-compose.yml"
else
  curl -fsSL -o docker-compose.yml "$BASE/docker-compose.yml"
fi
printf 'MDMLENS_PORT=%s\nMDMLENS_VERSION=%s\n' "$PORT" "$VERSION" > .env

docker compose pull
docker compose up -d

echo "Waiting for MDMLens to start..."
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null "http://localhost:$PORT/api/status" 2>/dev/null; then
    echo
    echo "MDMLens is running on port $PORT."
    echo
    echo "Next: create the first owner account and connect Jamf Pro."
    echo " - Signing in needs https or http://localhost. On this machine open"
    echo "   http://localhost:$PORT; from another one, either put MDMLens behind an"
    echo "   https reverse proxy or tunnel: ssh -L $PORT:localhost:$PORT <this server>"
    echo " - Setup asks for a one-time setup code. Show it with:"
    echo "     cd $DIR && docker compose logs mdmlens | grep 'Setup code'"
    echo
    echo "Update later with: cd $DIR && docker compose pull && docker compose up -d"
    exit 0
  fi
  sleep 2
done
die "MDMLens did not answer in time. Check: cd $DIR && docker compose logs"
