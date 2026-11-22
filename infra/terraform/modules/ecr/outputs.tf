output "repository_urls" {
  description = "Map of image name to repository URL."
  value       = { for k, r in aws_ecr_repository.this : k => r.repository_url }
}

output "repository_arns" {
  description = "ARNs of the repositories, for the host's pull permission."
  value       = [for r in aws_ecr_repository.this : r.arn]
}

output "registry" {
  description = "Registry host name (<account>.dkr.ecr.<region>.amazonaws.com)."
  value       = split("/", values(aws_ecr_repository.this)[0].repository_url)[0]
}

output "image_repo_prefix" {
  description = "<registry>/<name>: the image for X is <prefix>/X:<tag>."
  value       = "${split("/", values(aws_ecr_repository.this)[0].repository_url)[0]}/${var.name}"
}
