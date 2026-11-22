variable "name" {
  description = "Name prefix for the backup resources."
  type        = string
}

variable "snapshot_tag_key" {
  description = "Tag key carried by the data volume; the snapshot policy selects volumes by it."
  type        = string
}

variable "snapshot_tag_value" {
  description = "Tag value carried by the data volume."
  type        = string
}

variable "snapshot_time_utc" {
  description = "Time of the daily snapshot, HH:MM in UTC."
  type        = string
}

variable "snapshot_retention_days" {
  description = "How many daily snapshots are kept."
  type        = number
}

variable "pg_dump_enabled" {
  description = "Create the S3 bucket for nightly pg_dump backups."
  type        = bool
}

variable "pg_dump_retention_days" {
  description = "Days a pg_dump file is kept in S3."
  type        = number
}

variable "force_destroy" {
  description = "Let terraform destroy delete the dump bucket even with files in it."
  type        = bool
  default     = false
}
