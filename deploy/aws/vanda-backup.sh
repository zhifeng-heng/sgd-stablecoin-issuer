#!/bin/bash
# Nightly logical backup on the AWS host (vanda-backup.timer): pg_dump of the issuer and the bank
# databases to the S3 bucket named in BACKUP_BUCKET (Parameter Store, set by Terraform). The host
# may write and read there but not delete; the bucket is versioned and expires files after 30 days.
# Does nothing when BACKUP_BUCKET is not set (pg_dump_backups = false).
#
# Run it by hand with:  sudo systemctl start vanda-backup   (or scripts/aws/host-run.sh)
set -euo pipefail
umask 077

HOST_ENV=${VANDA_HOST_ENV:-/etc/vanda/host.env}
STACK=${VANDA_STACK:-/data/vanda/stack}

# shellcheck source=/dev/null
. "$HOST_ENV" # AWS_REGION
cd "$STACK"
bucket=$(sed -n "s/^BACKUP_BUCKET='\(.*\)'$/\1/p" .env 2> /dev/null || true)
if [[ -z "$bucket" ]]; then
  echo "vanda-backup: BACKUP_BUCKET is not set; pg_dump backups are off"
  exit 0
fi

work=$(mktemp -d "$STACK/../backup.XXXXXX") # on the data volume, mode 0700
trap 'rm -rf "$work"' EXIT
stamp=$(date -u +%Y-%m-%dT%H%MZ)
for db in issuer bank; do
  # Dump to a file first, so a dump that fails halfway is never uploaded.
  docker compose -f docker-compose.yml -f docker-compose.aws.yml exec -T postgres \
    pg_dump --username=postgres --dbname="$db" --format=custom > "$work/$db.dump"
  aws s3 cp "$work/$db.dump" "s3://$bucket/pg/$db/$db-$stamp.dump" --region "$AWS_REGION" --only-show-errors
  echo "vanda-backup: $db -> s3://$bucket/pg/$db/$db-$stamp.dump ($(du -h "$work/$db.dump" | cut -f1))"
done
