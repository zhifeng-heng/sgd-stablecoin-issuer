#!/bin/bash
# Deploys a release to the AWS host through SSM Run Command (no SSH):
#   1. sends the stack files (deploy/docker-compose.yml, deploy/aws/*, deploy/postgres/init.sh) and
#      the release tag to the host's data volume, /data/vanda;
#   2. restarts vanda.service there: it reads Parameter Store, pulls the release's images from ECR
#      and runs docker compose up -d (deploy/aws/vanda-up.sh), and the output is shown here;
#   3. checks https://<api host>/health from this computer.
#
#   npm run aws:deploy                         the tag last pushed by aws:build-push
#   npm run aws:deploy -- 20261122-091500      a given tag; also how to roll back
# Deploying the same tag again applies changed settings or secrets (put-secrets) without new images.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

tag=${1:-$(cat "$ENV_DIR/.last-image-tag" 2> /dev/null || true)}
[[ -n "$tag" ]] || die "no tag given and none pushed yet. Run npm run aws:build-push first."
[[ "$tag" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "not a valid tag: $tag"

region=$(tf_out region)
instance=$(tf_out instance_id)
api=$(tf_out hostnames api)
prefix=$(tf_out image_repo_prefix)

for image in issuer bank web; do
  aws ecr describe-images --region "$region" --repository-name "${prefix#*/}/$image" --image-ids "imageTag=$tag" > /dev/null 2>&1 ||
    die "$image:$tag is not in ECR. Push it first: npm run aws:build-push"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bundle/stack/postgres" "$work/bundle/bin"
cp "$ROOT/deploy/docker-compose.yml" "$ROOT/deploy/aws/docker-compose.aws.yml" "$work/bundle/stack/"
cp "$ROOT/deploy/postgres/init.sh" "$work/bundle/stack/postgres/"
cp "$ROOT/deploy/aws/vanda-up.sh" "$ROOT/deploy/aws/vanda-backup.sh" "$ROOT/deploy/aws/vanda-compose.sh" \
  "$ROOT/deploy/aws/vanda-restart.sh" "$ROOT/deploy/aws/ssm-to-env.py" "$work/bundle/bin/"
echo "IMAGE_TAG='$tag'" > "$work/bundle/stack/release.env"
chmod 0755 "$work/bundle/bin/"* "$work/bundle/stack/postgres/init.sh"
# Plain ustar, no macOS metadata, so the host's GNU tar unpacks it without warnings.
bundle=$(COPYFILE_DISABLE=1 tar --format ustar --no-xattrs -C "$work/bundle" -czf - . | base64 | tr -d '\n')

# The files are not secret, and no secret is in this command: the host reads those from
# Parameter Store itself. Base64 has no quotes or backslashes, so plain printf makes valid JSON.
printf '{"commands":["set -eu","mountpoint -q /data || { echo /data is not mounted: the data volume is missing; exit 1; }","install -d -m 0755 /data/vanda","echo %s | base64 -d | tar -xzf - --no-same-owner -C /data/vanda","exec bash /data/vanda/bin/vanda-restart.sh"],"executionTimeout":["1800"]}' \
  "$bundle" > "$work/params.json"

echo "Deploying release $tag to $instance ($region)"
ssm_run "$region" "$instance" "$work/params.json" "vanda deploy $tag" || die "the deploy failed on the host (output above)"

echo "Checking https://$api/health from here"
for _ in $(seq 1 30); do
  health=$(curl -fsS -m 10 "https://$api/health" 2> /dev/null || true)
  if [[ "$health" == *'"ok":true'* ]]; then
    echo "Release $tag is live: $health"
    [[ "$health" == *'"sanctionsLoaded":true'* ]] || echo "Note: the OFAC list is still loading; onboarding and minting wait for it."
    exit 0
  fi
  sleep 10
done
die "https://$api/health did not answer ok within 5 minutes. DNS or certificates? See DEPLOY-AWS.md, \"If something goes wrong\"."
