#!/bin/bash
# Shared by scripts/aws/*.sh. Source it; do not run it.
#   ROOT     project root
#   ENV_DIR  infra/terraform/envs/sandbox
#   tf_out NAME [KEY]   a Terraform output (TF=tofu for OpenTofu)
#   die MESSAGE         print to stderr and exit 1
# The AWS CLI uses your named profile from AWS_PROFILE (DEPLOY-AWS.md, step 1).

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ENV_DIR=${TF_ENV_DIR:-$ROOT/infra/terraform/envs/sandbox}
export TF_ENV_DIR=$ENV_DIR

die() {
  echo "$(basename "$0"): $*" >&2
  exit 1
}

tf_out() {
  node "$ROOT/scripts/aws/tf-output.mjs" "$@" || die "could not read Terraform output $*"
}

# ssm_run REGION INSTANCE PARAMS_JSON_FILE COMMENT
# Sends an AWS-RunShellScript command to the host, waits for it (up to 30 minutes), prints its
# output, and returns 0 only if it succeeded. No SSH involved.
ssm_run() {
  local region=$1 instance=$2 params=$3 comment=$4 id status
  id=$(aws ssm send-command --region "$region" --instance-ids "$instance" --document-name AWS-RunShellScript \
    --comment "$comment" --timeout-seconds 600 --parameters "file://$params" --query Command.CommandId --output text) ||
    die "could not send the command (is the instance running and online in Systems Manager?)"
  echo "SSM command $id on $instance"
  status=Pending
  for _ in $(seq 1 180); do
    sleep 10
    status=$(aws ssm get-command-invocation --region "$region" --command-id "$id" --instance-id "$instance" \
      --query Status --output text 2> /dev/null || echo Pending)
    case "$status" in Success | Failed | Cancelled | TimedOut | Cancelling) break ;; esac
    printf '.'
  done
  echo
  aws ssm get-command-invocation --region "$region" --command-id "$id" --instance-id "$instance" \
    --query StandardOutputContent --output text
  if [[ "$status" != Success ]]; then
    aws ssm get-command-invocation --region "$region" --command-id "$id" --instance-id "$instance" \
      --query StandardErrorContent --output text >&2
    echo "command status: $status" >&2
    return 1
  fi
}

command -v aws > /dev/null || die "the AWS CLI is not installed (DEPLOY-AWS.md, step 1)"
command -v node > /dev/null || die "Node 22 or newer is needed"
