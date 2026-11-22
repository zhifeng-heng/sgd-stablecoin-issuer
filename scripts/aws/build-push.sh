#!/bin/bash
# Builds the three images for linux/arm64 on this computer and pushes them to ECR under one
# release tag. The AWS host never builds; it only pulls (scripts/aws/deploy.sh).
#
#   npm run aws:build-push              tag = UTC date and time, e.g. 20261122-091500
#   npm run aws:build-push -- v1.2      a tag of your choice (ECR tags are immutable: use a new one)
#
# Needs Docker running, and `terraform apply` done (it reads the ECR names and hostnames from it).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

tag=${1:-$(date -u +%Y%m%d-%H%M%S)}
[[ "$tag" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "a tag may hold letters, digits, '.', '_' and '-' only"
docker info > /dev/null 2>&1 || die "Docker is not running. Start Docker Desktop and try again."

region=$(tf_out region)
registry=$(tf_out ecr_registry)
prefix=$(tf_out image_repo_prefix)
chain_id=$(tf_out chain_id)
api=$(tf_out hostnames api)
bank=$(tf_out hostnames bank)

# The issuer image carries the contract's deployment record (deploy/Dockerfile.issuer).
deployment="$ROOT/contracts/deployments/$chain_id.json"
[[ -f "$deployment" ]] || die "no contracts/deployments/$chain_id.json. Deploy the contract first: npm run deploy:testnet"

echo "Logging in to $registry"
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry" > /dev/null
trap 'docker logout "$registry" > /dev/null 2>&1 || true' EXIT

build() {
  local image=$1
  shift
  echo
  echo "Building and pushing $image:$tag (linux/arm64)"
  # One plain image per tag: no provenance or SBOM attachments, which ECR would count as images.
  docker buildx build --platform linux/arm64 --provenance=false --sbom=false \
    -f "$ROOT/deploy/Dockerfile.$image" -t "$prefix/$image:$tag" --push "$@" "$ROOT"
}

build issuer
build bank
# The web app has the API addresses baked in at build time.
build web --build-arg "VITE_ISSUER_URL=https://$api" --build-arg "VITE_BANK_URL=https://$bank" --build-arg VITE_PRESENTER_MODE=0

echo "$tag" > "$ENV_DIR/.last-image-tag"
echo
echo "Pushed release $tag:"
for image in issuer bank web; do echo "  $prefix/$image:$tag"; done
echo "Deploy it with:  npm run aws:deploy   (deploys the last tag pushed; or scripts/aws/deploy.sh $tag)"
