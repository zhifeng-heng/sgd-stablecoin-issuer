variable "name" {
  description = "Name prefix for the host's resources."
  type        = string
}

variable "region" {
  description = "AWS region (for ARNs and the bootstrap script)."
  type        = string
}

variable "vpc_id" {
  description = "VPC of the host."
  type        = string
}

variable "subnet_id" {
  description = "Public subnet of the host."
  type        = string
}

variable "availability_zone" {
  description = "Availability Zone of the subnet; the data volume must be in the same one."
  type        = string
}

variable "instance_type" {
  description = "EC2 instance type. Must be arm64 (Graviton), because the images are built for linux/arm64."
  type        = string
}

variable "cpu_credits" {
  description = "Burstable CPU credit mode: standard (throttled to baseline when credits run out) or unlimited (keeps bursting, billed per vCPU-hour above baseline)."
  type        = string
}

variable "detailed_monitoring" {
  description = "One-minute EC2 metrics (paid) instead of five-minute ones (free)."
  type        = bool
  default     = false
}

variable "root_volume_gb" {
  description = "Size of the root volume (OS, packages, swap file) in GB."
  type        = number
}

variable "data_volume_gb" {
  description = "Size of the data volume (/data: Docker images and volumes, Postgres) in GB."
  type        = number
}

variable "data_volume_snapshot_id" {
  description = "Create the data volume from this snapshot (restore). Empty for a new, empty volume."
  type        = string
  default     = ""
}

variable "snapshot_tag_key" {
  description = "Tag key that the snapshot policy (Data Lifecycle Manager) selects the data volume by."
  type        = string
}

variable "snapshot_tag_value" {
  description = "Tag value that the snapshot policy selects the data volume by."
  type        = string
}

variable "swap_mb" {
  description = "Size of the swap file in MiB."
  type        = number
  default     = 2048
}

variable "ssm_parameter_path" {
  description = "Parameter Store path holding the stack's settings and secrets, e.g. /vanda/sandbox."
  type        = string
}

variable "ecr_repository_arns" {
  description = "Repositories the host may pull from."
  type        = list(string)
}

variable "services" {
  description = "Compose services that get a CloudWatch log group each."
  type        = list(string)
  default     = ["issuer", "bank", "postgres", "web"]
}

variable "log_retention_days" {
  description = "Days CloudWatch keeps the container logs."
  type        = number
}

variable "backup_bucket_arn" {
  description = "ARN of the pg_dump backup bucket, or empty when backups are off."
  type        = string
  default     = ""
}

variable "backup_time_utc" {
  description = "Time of the nightly pg_dump, HH:MM in UTC."
  type        = string
}

variable "egress_tcp_ports" {
  description = "Outbound TCP ports allowed to anywhere."
  type        = list(number)
}

variable "compose_version" {
  description = "docker compose plugin release installed on the host."
  type        = string
}

variable "compose_sha256" {
  description = "SHA-256 of that release's docker-compose-linux-aarch64 binary."
  type        = string
}
