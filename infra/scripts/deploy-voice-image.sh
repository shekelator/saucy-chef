#!/usr/bin/env bash
# Builds + pushes the voice-proxy container image directly with buildx
# (--provenance=false --sbom=false => a single-platform manifest, which ECR
# accepts; the CDK asset publisher's legacy `docker push` cannot publish
# Docker-29 containerd-store manifest indexes — "content digest not found").
#
# Run BEFORE `infra/scripts/deploy.sh` (the ECS service pulls this tag).
set -euo pipefail
cd "$(dirname "$0")/../.."

ACCOUNT="${AWS_ACCOUNT_ID:-261024489445}"
REGION="${AWS_REGION:-us-east-1}"
REPO="saucy-chef-voice-proxy"
TAG="${VOICE_IMAGE_TAG:-current}"
URI="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/$REPO"

aws ecr describe-repositories --repository-names "$REPO" >/dev/null 2>&1 \
  || aws ecr create-repository --repository-name "$REPO" --image-scanning-configuration scanOnPush=true

aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"

echo "== buildx build + push $URI:$TAG (linux/arm64, provenance off)"
docker buildx build \
  --platform linux/arm64 \
  --provenance=false --sbom=false \
  -t "$URI:$TAG" \
  --push \
  voice-proxy

docker buildx imagetools inspect "$URI:$TAG" | head -12
echo "== image published"
