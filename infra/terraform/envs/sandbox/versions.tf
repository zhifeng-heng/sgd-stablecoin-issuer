terraform {
  # Terraform >= 1.10 or OpenTofu >= 1.10: both have S3-native state locking (backend.tf).
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # Pinned to a release more than two weeks old when this was written. MPL-2.0.
      version = "6.72.0"
    }
  }
}
