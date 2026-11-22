output "dump_bucket" {
  description = "Name of the pg_dump bucket, or empty when off."
  value       = var.pg_dump_enabled ? aws_s3_bucket.dumps[0].bucket : ""
}

output "dump_bucket_arn" {
  description = "ARN of the pg_dump bucket, or empty when off."
  value       = var.pg_dump_enabled ? aws_s3_bucket.dumps[0].arn : ""
}

output "snapshot_policy_id" {
  description = "ID of the Data Lifecycle Manager policy."
  value       = aws_dlm_lifecycle_policy.data.id
}
