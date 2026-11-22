variable "name" {
  description = "Name prefix for the network resources."
  type        = string
}

variable "vpc_cidr" {
  description = "Address range of the VPC. The public subnet takes the first /24 of it."
  type        = string
}

variable "availability_zone" {
  description = "Availability Zone of the subnet (and so of the host and its data volume)."
  type        = string
}
