variable "mode" {
  description = "\"route53\" (Terraform creates the records) or \"external\" (it only lists them)."
  type        = string
  validation {
    condition     = contains(["route53", "external"], var.mode)
    error_message = "mode must be \"route53\" or \"external\"."
  }
}

variable "zone_id" {
  description = "Route 53 hosted zone ID (mode route53 only)."
  type        = string
  default     = ""
}

variable "hostnames" {
  description = "The hostnames that point at the host."
  type        = list(string)
}

variable "ip" {
  description = "The host's Elastic IP."
  type        = string
}

variable "ttl" {
  description = "TTL of the records, in seconds."
  type        = number
  default     = 300
}
