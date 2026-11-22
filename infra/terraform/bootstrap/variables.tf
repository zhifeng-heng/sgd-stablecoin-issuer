variable "region" {
  description = "AWS region for the state bucket. Use the same region as the sandbox."
  type        = string
  default     = "ap-southeast-1"
}

variable "bucket_name" {
  description = "Name of the state bucket. Empty: vanda-tfstate-<account id>-<region>, which is globally unique."
  type        = string
  default     = ""
}

variable "noncurrent_version_days" {
  description = "How long old versions of the state file are kept, so a bad apply can be rolled back."
  type        = number
  default     = 90
}
