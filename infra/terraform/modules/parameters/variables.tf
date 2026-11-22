variable "path" {
  description = "Parameter Store path, e.g. /vanda/sandbox (no trailing slash)."
  type        = string
  validation {
    condition     = can(regex("^(/[A-Za-z0-9_.-]+)+$", var.path))
    error_message = "path must look like /vanda/sandbox: starts with a slash, no trailing slash."
  }
}

variable "settings" {
  description = "Variable name to value. Every name becomes <path>/<NAME>; values must be non-empty."
  type        = map(string)
  validation {
    condition     = alltrue([for k, v in var.settings : can(regex("^[A-Z][A-Z0-9_]*$", k)) && v != ""])
    error_message = "Setting names must be UPPER_CASE variable names, and values non-empty."
  }
  validation {
    condition     = alltrue([for v in values(var.settings) : !strcontains(v, "'") && !strcontains(v, "\n")])
    error_message = "A setting may not contain a single quote or a line break (the host's env file cannot hold them)."
  }
}
