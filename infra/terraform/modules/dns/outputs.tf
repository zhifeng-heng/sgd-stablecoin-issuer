output "records" {
  description = "Every DNS record the sandbox needs. In external mode, add these at your DNS provider."
  value       = [for h in var.hostnames : { name = h, type = "A", value = var.ip, ttl = var.ttl }]
}

output "managed_by_terraform" {
  description = "Whether Terraform created the records (route53 mode)."
  value       = var.mode == "route53"
}
