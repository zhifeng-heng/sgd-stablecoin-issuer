output "state_bucket" {
  description = "Put this in infra/terraform/envs/sandbox/backend.hcl as bucket = \"...\"."
  value       = aws_s3_bucket.state.bucket
}

output "backend_hcl" {
  description = "Ready-to-paste contents of infra/terraform/envs/sandbox/backend.hcl."
  value       = <<-EOT
    bucket = "${aws_s3_bucket.state.bucket}"
    region = "${var.region}"
  EOT
}
