output "names" {
  description = "Names of the setting parameters Terraform manages."
  value       = sort([for p in aws_ssm_parameter.setting : p.name])
}
