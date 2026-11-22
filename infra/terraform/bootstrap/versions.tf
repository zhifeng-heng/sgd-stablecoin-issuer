terraform {
  # 1.10 is the first release of both Terraform and OpenTofu with S3-native state locking
  # (use_lockfile), which the sandbox root uses with the bucket made here.
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.72.0"
    }
  }
  # This tiny root keeps its own state in a local file (terraform.tfstate in this folder): it only
  # makes the bucket that holds everyone else's state. Keep the file, or re-import the bucket later
  # with: terraform import aws_s3_bucket.state <bucket name>
}
