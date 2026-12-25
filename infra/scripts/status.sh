#!/usr/bin/env bash
# Prints the deployed state: stack resources, outputs.json, CORS setting.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== stack status:"
aws cloudformation describe-stacks --stack-name saucy-chef-mvp --region us-east-1 \
  --query "Stacks[0].{Status: StackStatus, Outputs: Outputs}" --output table 2>/dev/null | head -20
echo "== outputs.json:"
cat outputs.json 2>/dev/null || echo "(missing)"
echo "== Amplify deployment status:"
APP_ID="$(node -e "try{console.log(require('./build/amplify.json').appId)}catch{}" 2>/dev/null || true)"
if [ -n "$APP_ID" ]; then
  aws amplify list-jobs --app-id "$APP_ID" --branch-name main --region us-east-1 \
    --query 'jobSummaries[:3].[jobId,status,endTime]' --output table
  echo "== amplify app:"
  aws amplify get-app --app-id "$APP_ID" --region us-east-1 \
    --query 'app.{defaultDomain: defaultDomain, webAppUrl: webAppUrl}' --output table
fi
