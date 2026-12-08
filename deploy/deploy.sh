#!/usr/bin/env bash
# Ship the committed HEAD of this repo to the live dashboard.
#
#   deploy/deploy.sh            check, package, build, smoke-test, go live
#   deploy/deploy.sh rollback   return to the previous release
#   deploy/deploy.sh status     show what's live
#   deploy/deploy.sh logs [n]   tail the live container's logs
#
# Only committed code ships, so every release maps to a git sha and can be
# rolled back. Requires the one-time `sudo bash deploy/install.sh`.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
DEPLOY=/usr/local/sbin/mdmlens-deploy
STAGE=$HOME/.cache/mdmlens-deploy

die() { echo "deploy: $*" >&2; exit 1; }
[[ -x $DEPLOY ]] || die "deploy helper not installed. Run once in a terminal: sudo bash deploy/install.sh"

case ${1:-deploy} in
  rollback|status) exec sudo -n "$DEPLOY" "$1" ;;
  logs)            exec sudo -n "$DEPLOY" logs "${2:-200}" ;;
  deploy)          ;;
  *)               sed -n '4,7p' "$0"; exit 2 ;;
esac

[[ -z $(git status --porcelain) ]] || die "working tree has uncommitted changes; commit them first"
sha=$(git rev-parse --short=12 HEAD)

# ── Pre-flight checks (cheap; the image build + smoke test run on top) ──────
echo "deploy: checking $sha"
if command -v node >/dev/null; then
  node --check server.js
  for f in lib/*.js; do node --check "$f" || die "JavaScript syntax error in $f"; done
  node --check report_download/build-report.js
  node --check public/shared/fleet.js
  for f in public/v2/*.js public/v2/pages/*.js; do node --check "$f" || die "JavaScript syntax error in $f"; done
else
  echo "deploy: node not on PATH; skipping JS syntax checks (smoke test still runs)"
fi
python3 -I -m py_compile report_download/render-doc.py

# ── Package + hand off to the root helper ───────────────────────────────────
mkdir -p "$STAGE"
find "$STAGE" -maxdepth 1 -name "*.tar.gz" -printf "%T@ %p\n" | sort -rn | tail -n +6 | cut -d" " -f2- | xargs -r rm -f
git archive --format=tar.gz -o "$STAGE/$sha.tar.gz" HEAD
exec sudo -n "$DEPLOY" deploy "$STAGE/$sha.tar.gz" "$sha"
