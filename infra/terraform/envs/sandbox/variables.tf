/* ───────────── Where ───────────── */

variable "region" {
  description = "AWS region for everything except the health check alarm (always us-east-1)."
  type        = string
  default     = "ap-southeast-1"
}

variable "availability_zone" {
  description = "Availability Zone of the host. Empty: the region's first zone (<region>a)."
  type        = string
  default     = ""
}

variable "name" {
  description = "Name prefix for every resource. Change it only before the first apply."
  type        = string
  default     = "vanda-sandbox"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "name: lower case letters, digits and dashes, 3-31 characters, starting with a letter."
  }
}

variable "vpc_cidr" {
  description = "Address range of the sandbox VPC."
  type        = string
  default     = "10.40.0.0/16"
}

/* ───────────── Names on the internet ───────────── */

variable "web_hostname" {
  description = "Hostname of the web app, e.g. sandbox.example.com."
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.web_hostname))
    error_message = "web_hostname must be a lower-case DNS name such as sandbox.example.com."
  }
}

variable "api_hostname" {
  description = "Hostname of the issuer API, e.g. api.sandbox.example.com."
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.api_hostname))
    error_message = "api_hostname must be a lower-case DNS name such as api.sandbox.example.com."
  }
}

variable "bank_hostname" {
  description = "Hostname of the sandbox bank API, e.g. bank.sandbox.example.com."
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.bank_hostname))
    error_message = "bank_hostname must be a lower-case DNS name such as bank.sandbox.example.com."
  }
}

variable "acme_email" {
  description = "Email for Let's Encrypt (certificate expiry notices). Caddy on the host gets the certificates."
  type        = string
}

variable "dns_mode" {
  description = "\"route53\": Terraform creates the three A records in route53_zone_id. \"external\": it creates none and outputs them for you to add at your DNS provider."
  type        = string
  validation {
    condition     = contains(["route53", "external"], var.dns_mode)
    error_message = "dns_mode must be \"route53\" or \"external\"."
  }
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone ID of your domain (dns_mode = \"route53\" only)."
  type        = string
  default     = ""
}

/* ───────────── The machine ───────────── */

variable "instance_type" {
  description = "EC2 instance type. Must be Graviton (arm64): the images are built for linux/arm64."
  type        = string
  default     = "t4g.small"
  validation {
    condition     = can(regex("^[a-z][0-9]+g[a-z]*\\.[a-z0-9]+$", var.instance_type))
    error_message = "instance_type must be a Graviton (arm64) type such as t4g.small, t4g.medium or m7g.medium."
  }
}

variable "cpu_credits" {
  description = "t4g CPU credit mode. unlimited (the AWS default for t4g): never slowed down; extra charge only if the 24-hour average CPU exceeds the baseline (20% per vCPU). standard: never charged extra; slowed to the baseline once credits run out."
  type        = string
  default     = "unlimited"
  validation {
    condition     = contains(["standard", "unlimited"], var.cpu_credits)
    error_message = "cpu_credits must be \"standard\" or \"unlimited\"."
  }
}

variable "root_volume_gb" {
  description = "Root volume size in GB (OS, packages, 2 GB swap file)."
  type        = number
  default     = 16
}

variable "data_volume_gb" {
  description = "Data volume size in GB (/data: Docker images and volumes, Postgres, certificates)."
  type        = number
  default     = 20
}

variable "data_volume_snapshot_id" {
  description = "Restore only: the snapshot (snap-...) a replaced data volume is created from. It takes effect only with terraform apply -replace=module.host.aws_ebs_volume.data. Read DEPLOY-AWS.md, \"Restore from a snapshot\", first."
  type        = string
  default     = ""
}

variable "egress_tcp_ports" {
  description = "Outbound TCP ports the host may use to anywhere. Add a port if a partner's webhook endpoint uses a non-standard one."
  type        = list(number)
  default     = [80, 443]
}

variable "detailed_monitoring" {
  description = "One-minute EC2 metrics (about US$2 a month) instead of five-minute ones (free)."
  type        = bool
  default     = false
}

/* ───────────── The stack's settings (non-secret) ───────────── */

variable "ssm_parameter_path" {
  description = "Parameter Store path for the stack's settings (Terraform) and secrets (put-secrets)."
  type        = string
  default     = "/vanda/sandbox"
}

variable "chain_id" {
  description = "Chain the contract is deployed on. 84532 = Base Sepolia."
  type        = number
  default     = 84532
}

variable "chain_name" {
  description = "Display name of the chain. Empty: the issuer's own name for it."
  type        = string
  default     = ""
}

variable "public_rpc_url" {
  description = "RPC that browsers and partners use to read the chain. Public and keyless. (The issuer's own, private RPC_URL is a secret: put-secrets.)"
  type        = string
  default     = "https://sepolia.base.org"
}

variable "extra_settings" {
  description = "Optional settings from deploy/.env.example, e.g. { CONFIRMATIONS = \"2\", BANK_NAME = \"Sandbox Reserve Bank\" }. Not for secrets."
  type        = map(string)
  default     = {}
  validation {
    condition = alltrue([for k in keys(var.extra_settings) : !contains([
      "POSTGRES_PASSWORD", "ISSUER_DB_PASSWORD", "BANK_DB_PASSWORD", "BANK_API_KEY", "BANK_WEBHOOK_SECRET",
      "TRACKING_SECRET", "STAFF_USERS", "RPC_URL", "ADMIN_PRIVATE_KEY", "MASTER_MINTER_PRIVATE_KEY",
      "MINTER_PRIVATE_KEY", "PAUSER_PRIVATE_KEY", "COMPLIANCE_PRIVATE_KEY", "ATTESTOR_PRIVATE_KEY",
      "WEB_DOMAIN", "ISSUER_DOMAIN", "BANK_DOMAIN", "ACME_EMAIL", "CHAIN_ID", "CHAIN_NAME", "PUBLIC_RPC_URL",
      "IMAGE_REPO_PREFIX", "LOG_GROUP_PREFIX", "BACKUP_BUCKET", "GAS_METRIC_INTERVAL_SECONDS", "AWS_REGION", "IMAGE_TAG",
    ], k)])
    error_message = "extra_settings may not set a secret (use put-secrets) or a name Terraform already sets from its own variables."
  }
}

variable "gas_metric_interval_seconds" {
  description = "How often the issuer logs each signing key's gas balance for the low-gas alarms."
  type        = number
  default     = 300
}

/* ───────────── Logs, backups, alerts ───────────── */

variable "log_retention_days" {
  description = "Days CloudWatch keeps container logs."
  type        = number
  default     = 30
}

variable "snapshot_retention_days" {
  description = "How many daily snapshots of the data volume are kept."
  type        = number
  default     = 7
}

variable "snapshot_time_utc" {
  description = "Time of the daily snapshot, HH:MM UTC. 18:00 UTC is 02:00 in Singapore."
  type        = string
  default     = "18:00"
}

variable "pg_dump_backups" {
  description = "Nightly pg_dump of both databases to a private, encrypted, versioned S3 bucket."
  type        = bool
  default     = true
}

variable "pg_dump_retention_days" {
  description = "Days a pg_dump file is kept."
  type        = number
  default     = 30
}

variable "pg_dump_time_utc" {
  description = "Time of the nightly pg_dump, HH:MM UTC (before the snapshot)."
  type        = string
  default     = "17:30"
}

variable "backup_bucket_force_destroy" {
  description = "Let terraform destroy delete the pg_dump bucket with its files. Set true only to tear down."
  type        = bool
  default     = false
}

variable "alert_email" {
  description = "Email for alarms and budget notices. AWS sends two subscription emails to confirm."
  type        = string
}

variable "monthly_budget_usd" {
  description = "Monthly AWS bill (whole account) at which you are warned: 80% actual, 100% forecast."
  type        = number
  default     = 50
}

variable "low_gas_eth" {
  description = "Alarm when a signing key holds less than this much test ETH (the console's own threshold is 0.005)."
  type        = number
  default     = 0.005
}

variable "cpu_credit_low_threshold" {
  description = "Alarm when the CPU credit balance falls below this (a t4g.small earns 24 an hour, holds at most 576)."
  type        = number
  default     = 30
}

variable "memory_threshold_percent" {
  description = "Alarm when host memory use is above this percentage."
  type        = number
  default     = 85
}

variable "disk_threshold_percent" {
  description = "Alarm when / or /data is fuller than this percentage."
  type        = number
  default     = 80
}

variable "tags" {
  description = "Extra tags on every resource."
  type        = map(string)
  default     = {}
}
