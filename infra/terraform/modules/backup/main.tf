# Two independent backups of the data:
# 1. Daily EBS snapshots of the data volume (Data Lifecycle Manager), kept N days. A snapshot holds
#    everything (Postgres, certificates, the issuer's files) and restores as a whole volume.
# 2. Optionally, a nightly pg_dump of both databases into a private S3 bucket, kept 30 days. Small,
#    and it survives mistakes at volume level (a deleted volume, a bad restore).

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

/* ───────────── 1. Snapshots ───────────── */

data "aws_iam_policy_document" "assume_dlm" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "${var.name}-dlm"
  description        = "Data Lifecycle Manager: daily snapshots of the Vanda data volume"
  assume_role_policy = data.aws_iam_policy_document.assume_dlm.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "data" {
  # DLM allows only letters, digits, spaces, '-' and '_' in descriptions.
  description        = "${var.name} daily snapshot of the data volume"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { (var.snapshot_tag_key) = var.snapshot_tag_value }

    schedule {
      name = "daily"
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = [var.snapshot_time_utc]
      }
      retain_rule {
        count = var.snapshot_retention_days
      }
      copy_tags = true
      tags_to_add = {
        SnapshotCreator = "dlm-${var.name}"
      }
    }
  }
}

/* ───────────── 2. pg_dump bucket (optional) ───────────── */

resource "aws_s3_bucket" "dumps" {
  # checkov:skip=CKV_AWS_18:Accepted for a sandbox: access logging needs a second bucket; only the host and admins use this one.
  # checkov:skip=CKV_AWS_144:Accepted: a second region is out of scope; daily EBS snapshots are the other copy.
  # checkov:skip=CKV2_AWS_62:Not needed: nothing reacts to new dumps.
  count  = var.pg_dump_enabled ? 1 : 0
  bucket = "${var.name}-pg-dumps-${data.aws_caller_identity.current.account_id}"
  # Off by default: a versioned bucket can only be deleted once empty. Set
  # backup_bucket_force_destroy = true (and apply) before a terraform destroy.
  force_destroy = var.force_destroy
}

resource "aws_s3_bucket_versioning" "dumps" {
  count  = var.pg_dump_enabled ? 1 : 0
  bucket = aws_s3_bucket.dumps[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dumps" {
  count  = var.pg_dump_enabled ? 1 : 0
  bucket = aws_s3_bucket.dumps[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms" # AWS managed key for S3
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "dumps" {
  count                   = var.pg_dump_enabled ? 1 : 0
  bucket                  = aws_s3_bucket.dumps[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "dumps" {
  count  = var.pg_dump_enabled ? 1 : 0
  bucket = aws_s3_bucket.dumps[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

data "aws_iam_policy_document" "dumps" {
  count = var.pg_dump_enabled ? 1 : 0
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.dumps[0].arn, "${aws_s3_bucket.dumps[0].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "dumps" {
  count      = var.pg_dump_enabled ? 1 : 0
  bucket     = aws_s3_bucket.dumps[0].id
  policy     = data.aws_iam_policy_document.dumps[0].json
  depends_on = [aws_s3_bucket_public_access_block.dumps]
}

resource "aws_s3_bucket_lifecycle_configuration" "dumps" {
  count  = var.pg_dump_enabled ? 1 : 0
  bucket = aws_s3_bucket.dumps[0].id
  rule {
    id     = "expire-dumps"
    status = "Enabled"
    filter {}
    expiration {
      days = var.pg_dump_retention_days
    }
    # An overwritten or expired dump stays recoverable for a week as an old version.
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
  depends_on = [aws_s3_bucket_versioning.dumps]
}
