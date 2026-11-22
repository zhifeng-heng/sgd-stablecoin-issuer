# The stack's non-secret settings, as plain String parameters under the parameter path. The host
# reads the whole path (settings and secrets) into the stack's env file at every start.
#
# Secrets are NOT created here, so their values never pass through Terraform or its state:
# scripts/aws/put-secrets.mjs writes them as SecureString parameters under the same path.

resource "aws_ssm_parameter" "setting" {
  # checkov:skip=CKV2_AWS_34:By design: these are non-secret settings (hostnames, chain id). Secrets are SecureString, written by put-secrets outside Terraform.
  for_each = var.settings

  name           = "${var.path}/${each.key}"
  type           = "String"
  insecure_value = each.value
  description    = "Vanda sandbox setting (Terraform). Secrets live beside it as SecureString, written by put-secrets."
}
