#!/usr/bin/env bash
# Builds the SPA (real config from ../infra/outputs.json), zips dist/ with
# index.html at the zip root, and deploys it to the Amplify `main` branch via
# create-deployment / start-deployment.
set -euo pipefail
INFRA="$(cd "$(dirname "$0")/.." && pwd)"
FRONTEND="$(dirname "$INFRA")/frontend"

test -f "$INFRA/outputs.json" || { echo "infra/outputs.json missing — run scripts/deploy.sh first"; exit 1; }

echo "== building SPA (config from outputs.json)"
cd "$FRONTEND"
npm run build

mkdir -p "$INFRA/build"
rm -f "$INFRA/build/web.zip"
(cd dist && zip -qr "$INFRA/build/web.zip" .)
echo "== dist contents at zip root (first entries):"
unzip -l "$INFRA/build/web.zip" | head -8

APP_ID="$(node -p "require('$INFRA/build/amplify.json').appId")"
BRANCH=main

echo "== creating Amplify deployment for app $APP_ID branch $BRANCH"
RESP="$(aws amplify create-deployment --app-id "$APP_ID" --branch-name "$BRANCH" --region us-east-1)"
JOB_ID="$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log(j.jobId)})' <<< "$RESP")"
UPLOAD_URL="$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log(j.zipUploadUrl ?? j.uploadUrl)})' <<< "$RESP")"

echo "== uploading zip:"
ls -l "$INFRA/build/web.zip"
curl -sS -X PUT -T "$INFRA/build/web.zip" "$UPLOAD_URL" -o /dev/null -w "upload HTTP %{http_code}\n"

echo "== starting deployment"
aws amplify start-deployment --app-id "$APP_ID" --branch-name "$BRANCH" --job-id "$JOB_ID" --region us-east-1 >/dev/null
echo "== deployed to https://main.$APP_ID.amplifyapp.com"
