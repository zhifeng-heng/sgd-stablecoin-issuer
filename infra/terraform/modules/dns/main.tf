# Three A records, one per hostname, pointing at the host's Elastic IP.
# - mode "route53": Terraform creates them in the given hosted zone.
# - mode "external": Terraform creates nothing; the `records` output lists what to add at your DNS
#   provider (Cloudflare, Namecheap, Google Cloud DNS, ...).
# There are no certificate records: Caddy on the host gets its own certificates from Let's Encrypt,
# which needs these A records in place before the stack first starts.

data "aws_route53_zone" "this" {
  count   = var.mode == "route53" ? 1 : 0
  zone_id = var.zone_id

  lifecycle {
    precondition {
      condition     = var.zone_id != ""
      error_message = "dns_mode is \"route53\": set route53_zone_id to the hosted zone of your domain."
    }
    postcondition {
      condition     = alltrue([for h in var.hostnames : endswith(h, ".${trimsuffix(self.name, ".")}") || h == trimsuffix(self.name, ".")])
      error_message = "Every hostname must be inside the hosted zone ${self.name}."
    }
  }
}

resource "aws_route53_record" "a" {
  # checkov:skip=CKV2_AWS_23:False positive: the record points at the host's Elastic IP, passed in as var.ip.
  for_each = var.mode == "route53" ? toset(var.hostnames) : toset([])

  zone_id = data.aws_route53_zone.this[0].zone_id
  name    = each.key
  type    = "A"
  ttl     = var.ttl
  records = [var.ip]
}
