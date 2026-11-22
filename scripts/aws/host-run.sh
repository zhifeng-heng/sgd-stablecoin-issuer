#!/bin/bash
# Runs one command on the AWS host as root, through SSM Run Command, and prints its output.
# For a quick look without opening a Session Manager shell:
#
#   scripts/aws/host-run.sh /data/vanda/bin/vanda-compose.sh ps
#   scripts/aws/host-run.sh /data/vanda/bin/vanda-compose.sh logs --tail 100 issuer
#   scripts/aws/host-run.sh systemctl start vanda-backup
#
# Do not put secrets in the command: SSM keeps a history of commands and their output.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[[ $# -gt 0 ]] || die "usage: scripts/aws/host-run.sh <command> [args...]"
region=$(tf_out region)
instance=$(tf_out instance_id)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node -e 'process.stdout.write(JSON.stringify({ commands: [process.argv[1]], executionTimeout: ["900"] }))' "$*" > "$work/params.json"
ssm_run "$region" "$instance" "$work/params.json" "vanda host-run"
