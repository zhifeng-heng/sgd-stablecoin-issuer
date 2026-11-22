variable "name" {
  description = "Repository name prefix: repositories are <name>/<image>."
  type        = string
}

variable "images" {
  description = "Image names, one repository each."
  type        = list(string)
}

variable "keep_images" {
  description = "How many images each repository keeps; older ones are deleted."
  type        = number
  default     = 10
}
