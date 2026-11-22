# scripts/aws/*.sh read these with `terraform output -json`.

output "region" {
  description = "AWS region of the sandbox."
  value       = var.region
}

output "instance_id" {
  description = "The host. Shell: aws ssm start-session --target <this>."
  value       = module.host.instance_id
}

output "elastic_ip" {
  description = "The host's fixed public IP. All three hostnames point here."
  value       = module.host.public_ip
}

output "hostnames" {
  description = "The three hostnames."
  value       = { web = var.web_hostname, api = var.api_hostname, bank = var.bank_hostname }
}

output "urls" {
  description = "Where the sandbox answers once deployed."
  value = {
    web_app    = "https://${var.web_hostname}"
    console    = "https://${var.web_hostname}/console"
    issuer_api = "https://${var.api_hostname}/v1/docs"
    health     = "https://${var.api_hostname}/health"
    bank_api   = "https://${var.bank_hostname}"
  }
}

output "dns_mode" {
  description = "route53 or external."
  value       = var.dns_mode
}

output "dns_records" {
  description = "The A records the sandbox needs. In external mode, add exactly these at your DNS provider before the first deploy."
  value       = module.dns.records
}

output "ssm_parameter_path" {
  description = "Parameter Store path of the settings and secrets."
  value       = var.ssm_parameter_path
}

output "ecr_registry" {
  description = "ECR registry host."
  value       = module.ecr.registry
}

output "image_repo_prefix" {
  description = "Images are <prefix>/<issuer|bank|web>:<tag>."
  value       = module.ecr.image_repo_prefix
}

output "chain_id" {
  description = "Chain the issuer image's deployment record must be for."
  value       = var.chain_id
}

output "log_groups" {
  description = "CloudWatch log group of each container."
  value       = module.host.log_group_names
}

output "backup_bucket" {
  description = "S3 bucket of the nightly pg_dump files (empty when off)."
  value       = module.backup.dump_bucket
}

output "data_volume_id" {
  description = "The data volume (/data on the host)."
  value       = module.host.data_volume_id
}
