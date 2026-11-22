# The Vanda sandbox on AWS: one arm64 EC2 instance running the docker compose stack from deploy/
# (Postgres, sandbox bank, issuer, web app behind Caddy with Let's Encrypt). DEPLOY-AWS.md walks
# through every step. Nothing here holds a secret value: secrets go straight from your computer
# to Parameter Store (scripts/aws/put-secrets.mjs).

provider "aws" {
  region = var.region
  default_tags {
    tags = local.tags
  }
}

# Route 53 health check metrics exist only in us-east-1; their alarm lives there.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags {
    tags = local.tags
  }
}

locals {
  availability_zone = var.availability_zone != "" ? var.availability_zone : "${var.region}a"
  tags              = merge({ Project = "vanda", Environment = "sandbox", ManagedBy = "terraform", Stack = var.name }, var.tags)
  # The data volume carries this tag; the snapshot policy selects by it.
  snapshot_tag = { key = "VandaSnapshot", value = "${var.name}-data" }
  # Pinned docker compose plugin for the host (Apache-2.0), with the release's published SHA-256
  # of docker-compose-linux-aarch64.
  compose_version = "5.7.0"
  compose_sha256  = "15861535d14e26555736b49376c95e14bfd94285366c8446bfac7156a972e76f"
}

module "network" {
  source            = "../../modules/network"
  name              = var.name
  vpc_cidr          = var.vpc_cidr
  availability_zone = local.availability_zone
}

module "ecr" {
  source      = "../../modules/ecr"
  name        = var.name
  images      = ["issuer", "bank", "web"]
  keep_images = 10
}

module "backup" {
  source                  = "../../modules/backup"
  name                    = var.name
  snapshot_tag_key        = local.snapshot_tag.key
  snapshot_tag_value      = local.snapshot_tag.value
  snapshot_time_utc       = var.snapshot_time_utc
  snapshot_retention_days = var.snapshot_retention_days
  pg_dump_enabled         = var.pg_dump_backups
  pg_dump_retention_days  = var.pg_dump_retention_days
  force_destroy           = var.backup_bucket_force_destroy
}

module "host" {
  source                  = "../../modules/host"
  name                    = var.name
  region                  = var.region
  vpc_id                  = module.network.vpc_id
  subnet_id               = module.network.public_subnet_id
  availability_zone       = local.availability_zone
  instance_type           = var.instance_type
  cpu_credits             = var.cpu_credits
  detailed_monitoring     = var.detailed_monitoring
  root_volume_gb          = var.root_volume_gb
  data_volume_gb          = var.data_volume_gb
  data_volume_snapshot_id = var.data_volume_snapshot_id
  snapshot_tag_key        = local.snapshot_tag.key
  snapshot_tag_value      = local.snapshot_tag.value
  ssm_parameter_path      = var.ssm_parameter_path
  ecr_repository_arns     = module.ecr.repository_arns
  log_retention_days      = var.log_retention_days
  backup_bucket_arn       = module.backup.dump_bucket_arn
  backup_time_utc         = var.pg_dump_time_utc
  egress_tcp_ports        = var.egress_tcp_ports
  compose_version         = local.compose_version
  compose_sha256          = local.compose_sha256
}

# Non-secret settings for the stack's env file. The secrets beside them come from put-secrets.
module "parameters" {
  source = "../../modules/parameters"
  path   = var.ssm_parameter_path
  settings = merge(
    {
      WEB_DOMAIN                  = var.web_hostname
      ISSUER_DOMAIN               = var.api_hostname
      BANK_DOMAIN                 = var.bank_hostname
      ACME_EMAIL                  = var.acme_email
      CHAIN_ID                    = tostring(var.chain_id)
      PUBLIC_RPC_URL              = var.public_rpc_url
      IMAGE_REPO_PREFIX           = module.ecr.image_repo_prefix
      LOG_GROUP_PREFIX            = module.host.log_group_prefix
      GAS_METRIC_INTERVAL_SECONDS = tostring(var.gas_metric_interval_seconds)
    },
    var.chain_name != "" ? { CHAIN_NAME = var.chain_name } : {},
    var.pg_dump_backups ? { BACKUP_BUCKET = module.backup.dump_bucket } : {},
    var.extra_settings,
  )
}

module "dns" {
  source    = "../../modules/dns"
  mode      = var.dns_mode
  zone_id   = var.route53_zone_id
  hostnames = [var.web_hostname, var.api_hostname, var.bank_hostname]
  ip        = module.host.public_ip
}

module "monitoring" {
  source = "../../modules/monitoring"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  name                     = var.name
  region                   = var.region
  alert_email              = var.alert_email
  instance_id              = module.host.instance_id
  api_hostname             = var.api_hostname
  issuer_log_group_name    = module.host.log_group_names["issuer"]
  metric_namespace         = "Vanda/${var.name}"
  low_gas_eth              = var.low_gas_eth
  cpu_credit_low_threshold = var.cpu_credit_low_threshold
  memory_threshold_percent = var.memory_threshold_percent
  disk_threshold_percent   = var.disk_threshold_percent
  monthly_budget_usd       = var.monthly_budget_usd
}
