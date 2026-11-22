# The one machine: an arm64 EC2 instance running the docker compose stack, an Elastic IP, and a
# separate data volume that outlives the instance. No SSH: access is through SSM Session Manager.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

# The newest Amazon Linux 2023 AMI for arm64, from AWS's public parameter: no AMI id to maintain.
data "aws_ssm_parameter" "al2023_arm64" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

locals {
  log_group_prefix = "/${var.name}"
  log_groups       = { for s in var.services : s => "${local.log_group_prefix}/${s}" }

  cwagent_config = {
    agent = { metrics_collection_interval = 60, omit_hostname = true }
    metrics = {
      namespace         = "CWAgent"
      append_dimensions = { InstanceId = "$${aws:InstanceId}" }
      metrics_collected = {
        mem  = { measurement = ["mem_used_percent"] }
        swap = { measurement = ["swap_used_percent"] }
        disk = {
          measurement = ["used_percent"]
          resources   = ["/", "/data"]
          drop_device = true
        }
      }
    }
  }

  user_data = templatefile("${path.module}/bootstrap.sh.tftpl", {
    region                = var.region
    ssm_path              = var.ssm_parameter_path
    data_volume_id_nodash = replace(aws_ebs_volume.data.id, "-", "")
    compose_version       = var.compose_version
    compose_sha256        = var.compose_sha256
    swap_mb               = var.swap_mb
    backup_time_utc       = var.backup_time_utc
    cwagent_config        = jsonencode(local.cwagent_config)
  })
}

/* ───────────── Firewall ───────────── */

resource "aws_security_group" "host" {
  name        = "${var.name}-host"
  description = "Vanda sandbox host: HTTP and HTTPS in (Caddy), web traffic out. No SSH."
  vpc_id      = var.vpc_id
  tags        = { Name = "${var.name}-host" }
}

# Port 80 stays open: Let's Encrypt validates certificates over it, and Caddy redirects the rest to HTTPS.
resource "aws_vpc_security_group_ingress_rule" "http" {
  # checkov:skip=CKV_AWS_260:Needed: Let's Encrypt HTTP-01 challenges and Caddy's redirect to HTTPS. Nothing else is served on 80.
  security_group_id = aws_security_group.host.id
  description       = "HTTP: certificate challenges and redirects to HTTPS"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  security_group_id = aws_security_group.host.id
  description       = "HTTPS: web app, issuer API, sandbox bank API"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "https_udp" {
  security_group_id = aws_security_group.host.id
  description       = "HTTP/3 (QUIC), which Caddy offers"
  ip_protocol       = "udp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

# Outbound: the RPC provider, the OFAC list, partner webhooks, ECR, Docker Hub, Let's Encrypt,
# package updates and the AWS APIs, all over HTTP(S). DNS and time sync use the VPC's own
# services, which security groups do not filter.
resource "aws_vpc_security_group_egress_rule" "web" {
  for_each          = toset([for p in var.egress_tcp_ports : tostring(p)])
  security_group_id = aws_security_group.host.id
  description       = "Outbound TCP ${each.key}"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
  cidr_ipv4         = "0.0.0.0/0"
}

/* ───────────── Data volume ───────────── */

resource "aws_ebs_volume" "data" {
  # checkov:skip=CKV_AWS_189:Accepted: encrypted with the AWS managed EBS key. A customer key costs US$1/month and is only needed to share snapshots across accounts.
  availability_zone = var.availability_zone
  size              = var.data_volume_gb
  type              = "gp3"
  encrypted         = true
  snapshot_id       = var.data_volume_snapshot_id != "" ? var.data_volume_snapshot_id : null
  # If Terraform ever deletes this volume (destroy, or a restore that replaces it), it takes one
  # last snapshot first.
  final_snapshot = true
  lifecycle {
    # A restore is always explicit: set data_volume_snapshot_id AND run
    # terraform apply -replace=module.host.aws_ebs_volume.data (DEPLOY-AWS.md, "Restore").
    # Changing or clearing the variable on its own never replaces the volume.
    ignore_changes = [snapshot_id]
  }
  tags = merge(
    { Name = "${var.name}-data" },
    { (var.snapshot_tag_key) = var.snapshot_tag_value },
  )
}

/* ───────────── Instance ───────────── */

resource "aws_instance" "host" {
  # checkov:skip=CKV_AWS_126:Accepted: five-minute metrics are enough for a sandbox; set detailed_monitoring = true for one-minute ones (paid).
  ami                         = data.aws_ssm_parameter.al2023_arm64.insecure_value
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  availability_zone           = var.availability_zone
  vpc_security_group_ids      = [aws_security_group.host.id]
  iam_instance_profile        = aws_iam_instance_profile.host.name
  associate_public_ip_address = false
  ebs_optimized               = true
  monitoring                  = var.detailed_monitoring

  # IMDSv2 only, and one network hop: the containers (one hop further, behind Docker's bridge)
  # cannot reach the metadata service, so they can never borrow the instance's AWS credentials.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  credit_specification {
    cpu_credits = var.cpu_credits
  }

  user_data_base64 = base64gzip(local.user_data)
  # The first-boot script only runs on a new instance, so a change to it means a new instance.
  # Data survives on the data volume; DEPLOY-AWS.md explains replacing the instance.
  user_data_replace_on_change = true

  lifecycle {
    # A newer AMI appears every few weeks. It is picked up only when you choose to replace the
    # instance (terraform apply -replace=module.host.aws_instance.host), not on every apply.
    ignore_changes = [ami]
  }

  tags = { Name = var.name }
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.host.id
  # Stop the instance before detaching (on replacement), so Postgres shuts down cleanly first.
  stop_instance_before_detaching = true
}

resource "aws_eip" "host" {
  domain = "vpc"
  tags   = { Name = var.name }
}

resource "aws_eip_association" "host" {
  allocation_id = aws_eip.host.id
  instance_id   = aws_instance.host.id
}

/* ───────────── Logs ───────────── */

resource "aws_cloudwatch_log_group" "service" {
  # checkov:skip=CKV_AWS_158:Accepted: CloudWatch Logs encrypts at rest by default; a customer key adds cost and a key policy.
  # checkov:skip=CKV_AWS_338:By design: 30 days (log_retention_days) is enough for a sandbox and keeps the bill small.
  for_each          = local.log_groups
  name              = each.value
  retention_in_days = var.log_retention_days
}
