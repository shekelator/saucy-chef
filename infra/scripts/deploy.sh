#!/usr/bin/env bash
# Two-phase deploy of the saucy-chef stack (see ../README.md).
#
# Phase 1 creates everything, including Amplify::App + Branch, but the branch
# URL is only known after the Amplify app is created, so CORS sits on "*"
# until phase 2 locks it to the real branch origin.
set -euo pipefail
cd "$(dirname "$0")/.."

STACK=saucy-chef-mvp

echo "== phase 1: deploy (CORS temporarily \"*\", Amplify branch URL not yet known)"
npx cdk deploy "$STACK" --require-approval never --outputs-file cdk-outputs.json -c webOrigin= "$@" 2>&1 | tail -25

node scripts/write-outputs.mjs
WEB_ORIGIN="$(node -p "require('./outputs.json').webOrigin")"
# Extra allowed CORS origins (comma-separated, e.g. a custom domain):
#   CUSTOM_WEB_ORIGIN=https://saucy-chef.dnix.us ./scripts/deploy.sh
CORS_ORIGINS="$WEB_ORIGIN"
if [ -n "${CUSTOM_WEB_ORIGIN:-}" ]; then
  CORS_ORIGINS="$WEB_ORIGIN,$CUSTOM_WEB_ORIGIN"
fi

echo "== phase 2: re-deploy with CORS locked to $CORS_ORIGINS"
npx cdk deploy "$STACK" --require-approval never --outputs-file cdk-outputs.json -c webOrigin="$CORS_ORIGINS" "$@" 2>&1 | tail -25

node scripts/write-outputs.mjs
echo "== done; deploy state:"
"$(dirname "$0")/status.sh" || true
