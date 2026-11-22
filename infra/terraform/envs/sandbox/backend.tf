# State lives in the S3 bucket made by infra/terraform/bootstrap, with S3-native locking: a lock
# file next to the state, no DynamoDB table (Terraform >= 1.10, OpenTofu >= 1.10).
#
# The bucket name and region are not written here, so this file works for anyone. Put them in
# backend.hcl (copy backend.hcl.example) and run:   terraform init -backend-config=backend.hcl
terraform {
  backend "s3" {
    key          = "vanda/sandbox/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
}
