output "instance_id" {
  description = "ID of the EC2 instance."
  value       = aws_instance.host.id
}

output "public_ip" {
  description = "The Elastic IP: the three DNS names point here."
  value       = aws_eip.host.public_ip
}

output "data_volume_id" {
  description = "ID of the data volume."
  value       = aws_ebs_volume.data.id
}

output "log_group_prefix" {
  description = "Log groups are <prefix>/<service>."
  value       = local.log_group_prefix
}

output "log_group_names" {
  description = "Map of service to CloudWatch log group."
  value       = { for k, g in aws_cloudwatch_log_group.service : k => g.name }
}

output "role_name" {
  description = "Name of the instance role."
  value       = aws_iam_role.host.name
}
