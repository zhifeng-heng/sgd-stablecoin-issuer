# The instance role. Least privilege: Session Manager, pulling our images, reading our settings,
# writing our metrics and logs, and (when on) writing and reading our backups. Nothing else.

data "aws_iam_policy_document" "assume_ec2" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "host" {
  name               = "${var.name}-host"
  description        = "Vanda sandbox host: SSM, ECR pull, its own parameters, metrics, logs and backups"
  assume_role_policy = data.aws_iam_policy_document.assume_ec2.json
}

resource "aws_iam_instance_profile" "host" {
  name = "${var.name}-host"
  role = aws_iam_role.host.name
}

# Session Manager (shell access without SSH) and Run Command (scripts/aws/deploy.sh).
resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  # The parameter path itself (for GetParametersByPath) and everything below it.
  parameter_arns = [
    "arn:${local.partition}:ssm:${var.region}:${local.account_id}:parameter${var.ssm_parameter_path}",
    "arn:${local.partition}:ssm:${var.region}:${local.account_id}:parameter${var.ssm_parameter_path}/*",
  ]
  log_group_arns = [for g in aws_cloudwatch_log_group.service : g.arn]
}

data "aws_iam_policy_document" "host" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # this action has no resource-level scope
  }

  statement {
    sid = "EcrPullOurRepositories"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]
    resources = var.ecr_repository_arns
  }

  statement {
    sid       = "ReadOurParameters"
    actions   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    resources = local.parameter_arns
  }

  # AmazonSSMManagedInstanceCore allows ssm:GetParameter(s) on every parameter in the account. This
  # explicit deny takes that back: the host can read its own path and nothing else.
  # (SecureString values use the AWS managed key aws/ssm, which needs no KMS permission here.)
  statement {
    sid           = "DenyOtherParameters"
    effect        = "Deny"
    actions       = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath", "ssm:GetParameterHistory"]
    not_resources = local.parameter_arns
  }

  statement {
    sid       = "PutAgentMetrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"] # PutMetricData has no resource-level scope; limited to one namespace below
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["CWAgent"]
    }
  }

  statement {
    sid       = "WriteOurLogGroups"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = concat(local.log_group_arns, [for arn in local.log_group_arns : "${arn}:*"])
  }

  dynamic "statement" {
    for_each = var.backup_bucket_arn != "" ? [1] : []
    content {
      sid       = "WriteAndReadBackups"
      actions   = ["s3:PutObject", "s3:GetObject"]
      resources = ["${var.backup_bucket_arn}/pg/*"]
    }
  }

  dynamic "statement" {
    for_each = var.backup_bucket_arn != "" ? [1] : []
    content {
      sid       = "ListBackups"
      actions   = ["s3:ListBucket"]
      resources = [var.backup_bucket_arn]
      condition {
        test     = "StringLike"
        variable = "s3:prefix"
        values   = ["pg/*"]
      }
    }
  }
}

resource "aws_iam_role_policy" "host" {
  name   = "vanda-host"
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.host.json
}
