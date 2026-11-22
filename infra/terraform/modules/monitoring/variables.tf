variable "name" {
  description = "Name prefix for alarms and topics."
  type        = string
}

variable "region" {
  description = "Region of the host (for the EC2 recover and reboot actions)."
  type        = string
}

variable "alert_email" {
  description = "Email address that receives alarms and budget notices. Confirm the subscription emails AWS sends."
  type        = string
}

variable "instance_id" {
  description = "The host's instance ID."
  type        = string
}

variable "api_hostname" {
  description = "Hostname of the issuer API, checked at https://<it>/health."
  type        = string
}

variable "issuer_log_group_name" {
  description = "CloudWatch log group of the issuer container."
  type        = string
}

variable "metric_namespace" {
  description = "Namespace of the gas balance metric."
  type        = string
}

variable "signing_roles" {
  description = "Signing key roles, as the issuer names them in its gas log lines."
  type        = list(string)
  default     = ["admin", "masterMinter", "minter", "pauser", "compliance", "attestor"]
}

variable "low_gas_eth" {
  description = "Alarm when a signing key holds less than this much ETH."
  type        = number
}

variable "cpu_credit_low_threshold" {
  description = "Alarm when the CPU credit balance falls below this many credits (a t4g.small holds at most 576)."
  type        = number
}

variable "memory_threshold_percent" {
  description = "Alarm when memory use is above this percentage."
  type        = number
}

variable "disk_threshold_percent" {
  description = "Alarm when a disk is fuller than this percentage."
  type        = number
}

variable "monthly_budget_usd" {
  description = "Monthly AWS cost (whole account) above which you are emailed: at 80% actual and 100% forecast."
  type        = number
}
