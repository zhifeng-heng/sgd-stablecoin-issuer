#!/bin/bash
# Starts or updates the Vanda sandbox stack on the AWS host. vanda.service runs it at boot, and
# scripts/aws/deploy.sh runs it (through "systemctl restart vanda") on every deploy:
#   1. writes the stack's env file (root only, mode 0600) from Parameter Store;
#   2. logs in to ECR and pulls this release's images;
#   3. docker compose up -d, and waits until every service is healthy.
# It never prints a setting's value. Lives at /data/vanda/bin/ on the host (placed by deploy.sh).
set -euo pipefail
umask 077

HOST_ENV=${VANDA_HOST_ENV:-/etc/vanda/host.env}
STACK=${VANDA_STACK:-/data/vanda/stack}
BIN=$(cd "$(dirname "$0")" && pwd)

# shellcheck source=/dev/null
. "$HOST_ENV" # AWS_REGION, SSM_PATH (written once by the instance's first-boot script)
cd "$STACK"
if [[ ! -f release.env ]]; then
  echo "vanda-up: nothing deployed yet. Run scripts/aws/deploy.sh on your computer."
  exit 0
fi
# shellcheck source=/dev/null
. ./release.env # IMAGE_TAG
if [[ ! "${IMAGE_TAG:-}" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
  echo "vanda-up: release.env has no valid IMAGE_TAG" >&2
  exit 1
fi

# What docker-compose.yml and docker-compose.aws.yml refuse to start without.
REQUIRED=(
  WEB_DOMAIN ISSUER_DOMAIN BANK_DOMAIN ACME_EMAIL CHAIN_ID IMAGE_REPO_PREFIX LOG_GROUP_PREFIX
  POSTGRES_PASSWORD ISSUER_DB_PASSWORD BANK_DB_PASSWORD BANK_API_KEY BANK_WEBHOOK_SECRET
  TRACKING_SECRET STAFF_USERS RPC_URL
  ADMIN_PRIVATE_KEY MASTER_MINTER_PRIVATE_KEY MINTER_PRIVATE_KEY
  PAUSER_PRIVATE_KEY COMPLIANCE_PRIVATE_KEY ATTESTOR_PRIVATE_KEY
)

# 1. Settings and secrets -> .env (compose reads it for every ${...} in the compose files).
echo "vanda-up: release $IMAGE_TAG; reading settings from Parameter Store ($SSM_PATH)"
new_env=$(mktemp "$STACK/.env.XXXXXX") # mode 0600
trap 'rm -f "$new_env"' EXIT
aws ssm get-parameters-by-path --region "$AWS_REGION" --path "$SSM_PATH" --recursive --with-decryption --output json |
  python3 "$BIN/ssm-to-env.py" "${REQUIRED[@]}" > "$new_env"
printf "AWS_REGION='%s'\nIMAGE_TAG='%s'\n" "$AWS_REGION" "$IMAGE_TAG" >> "$new_env"
mv "$new_env" .env
trap - EXIT

# 2. Images. The host only pulls; it never builds.
prefix=$(sed -n "s/^IMAGE_REPO_PREFIX='\(.*\)'$/\1/p" .env)
registry=${prefix%%/*}
compose() { docker compose -f docker-compose.yml -f docker-compose.aws.yml "$@"; }

echo "vanda-up: pulling images from $registry"
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$registry" > /dev/null
compose pull --quiet issuer bank web
docker logout "$registry" > /dev/null

# 3. Start. When a container changes, compose creates the new one, then stops and removes the old
# one, and only then starts the new one. So two issuers never run at the same time (they would
# sign conflicting transactions from the same keys).
echo "vanda-up: starting the stack"
compose up -d --no-build --remove-orphans --wait --wait-timeout 600
compose ps --format 'table {{.Service}}\t{{.Status}}'
# Keep the disk tidy: images no container uses, older than a day (ECR still has them).
docker image prune -af --filter "until=24h" > /dev/null || true
echo "vanda-up: release $IMAGE_TAG is up"
