# Alerts by email (SNS) for the one-machine sandbox:
# - the machine: EC2 status checks (with automatic recover / reboot), CPU credits, memory, disk;
# - the service, seen from outside: a Route 53 health check on https://<api host>/health, which
#   works wherever DNS is hosted;
# - the chain: each signing key's gas balance, from the issuer's own log lines;
# - money: a monthly AWS Budgets limit.
#
# Route 53 health check metrics exist only in us-east-1, so that one alarm, and an SNS topic for it,
# are created there through the aws.us_east_1 provider.

locals {
  automate = "arn:${data.aws_partition.current.partition}:automate:${var.region}:ec2"
}

data "aws_partition" "current" {}

/* ───────────── Where alerts go ───────────── */

# Not encrypted on purpose: CloudWatch alarms cannot publish to a topic encrypted with the AWS
# managed SNS key, and a customer key would need its own key policy. Alerts hold no secrets.
resource "aws_sns_topic" "alerts" {
  # checkov:skip=CKV_AWS_26:CloudWatch alarms cannot use the AWS managed SNS key; alerts hold no secrets.
  name = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic" "alerts_us_east_1" {
  # checkov:skip=CKV_AWS_26:CloudWatch alarms cannot use the AWS managed SNS key; alerts hold no secrets.
  provider = aws.us_east_1
  name     = "${var.name}-alerts-health-check"
}

resource "aws_sns_topic_subscription" "email_us_east_1" {
  provider  = aws.us_east_1
  topic_arn = aws_sns_topic.alerts_us_east_1.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

/* ───────────── The machine ───────────── */

# Hardware or AWS-side failure: move the instance to healthy hardware, same ID, IP and volumes.
resource "aws_cloudwatch_metric_alarm" "system_check" {
  alarm_name          = "${var.name}-system-status-check-failed"
  alarm_description   = "AWS-side problem with the host. The instance is recovered onto healthy hardware automatically."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  dimensions          = { InstanceId = var.instance_id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = ["${local.automate}:recover", aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# The operating system stopped answering (out of memory, kernel trouble): reboot it.
resource "aws_cloudwatch_metric_alarm" "instance_check" {
  alarm_name          = "${var.name}-instance-status-check-failed"
  alarm_description   = "The host's operating system is not responding. It is rebooted automatically."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  dimensions          = { InstanceId = var.instance_id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = ["${local.automate}:reboot", aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# A t4g earns CPU credits below its baseline (20% per vCPU) and spends them above it. A low balance
# means the machine has been busy for hours: in standard mode it is about to be slowed to the
# baseline; in unlimited mode extra CPU time starts to be billed. A new instance starts near zero
# and earns 24 credits an hour, so expect this alarm once, briefly, after the first launch.
resource "aws_cloudwatch_metric_alarm" "cpu_credits" {
  alarm_name          = "${var.name}-cpu-credits-low"
  alarm_description   = "CPU credit balance is low: the host has been running above its baseline for a long time."
  namespace           = "AWS/EC2"
  metric_name         = "CPUCreditBalance"
  dimensions          = { InstanceId = var.instance_id }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 3
  threshold           = var.cpu_credit_low_threshold
  comparison_operator = "LessThanThreshold"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# From the CloudWatch agent (namespace CWAgent; see modules/host).
resource "aws_cloudwatch_metric_alarm" "memory" {
  alarm_name          = "${var.name}-memory-high"
  alarm_description   = "Memory use on the host is above ${var.memory_threshold_percent}%."
  namespace           = "CWAgent"
  metric_name         = "mem_used_percent"
  dimensions          = { InstanceId = var.instance_id }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = var.memory_threshold_percent
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching" # no data means the agent or the host is down
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "disk" {
  for_each = toset(["/", "/data"])

  alarm_name          = "${var.name}-disk-high-${each.key == "/" ? "root" : "data"}"
  alarm_description   = "Disk ${each.key} on the host is more than ${var.disk_threshold_percent}% full."
  namespace           = "CWAgent"
  metric_name         = "disk_used_percent"
  dimensions          = { InstanceId = var.instance_id, path = each.key, fstype = "xfs" }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = var.disk_threshold_percent
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

/* ───────────── The service, from outside ───────────── */

# Route 53 checkers in several regions call https://<api host>/health every 30 s. Caddy answers
# 502 when the issuer is down, so plain HTTPS (no string matching) is enough.
resource "aws_route53_health_check" "api" {
  fqdn              = var.api_hostname
  port              = 443
  type              = "HTTPS"
  resource_path     = "/health"
  enable_sni        = true
  request_interval  = 30
  failure_threshold = 3
  tags              = { Name = "${var.name}-api-health" }
}

resource "aws_cloudwatch_metric_alarm" "api_health" {
  provider            = aws.us_east_1
  alarm_name          = "${var.name}-api-health-check"
  alarm_description   = "https://${var.api_hostname}/health is failing from the internet."
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = aws_route53_health_check.api.id }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts_us_east_1.arn]
  ok_actions          = [aws_sns_topic.alerts_us_east_1.arn]
}

/* ───────────── Gas on the signing keys ───────────── */

# The issuer writes {"metric":"signing_key_balance_eth","role":...,"value":...} every few minutes
# (GAS_METRIC_INTERVAL_SECONDS, services/issuer/src/gasMetric.ts). This filter turns those lines
# into a metric with a Role dimension.
resource "aws_cloudwatch_log_metric_filter" "gas" {
  name           = "${var.name}-signing-key-balance"
  log_group_name = var.issuer_log_group_name
  pattern        = "{ $.metric = \"signing_key_balance_eth\" }"

  metric_transformation {
    name       = "SigningKeyBalanceEth"
    namespace  = var.metric_namespace
    value      = "$.value"
    dimensions = { Role = "$.role" }
    unit       = "None"
  }
}

resource "aws_cloudwatch_metric_alarm" "low_gas" {
  for_each = toset(var.signing_roles)

  alarm_name          = "${var.name}-low-gas-${each.key}"
  alarm_description   = "The ${each.key} signing key holds less than ${var.low_gas_eth} ETH. Send it test ETH (DEPLOY-AWS.md, \"Top up gas\")."
  namespace           = var.metric_namespace
  metric_name         = "SigningKeyBalanceEth"
  dimensions          = { Role = each.key }
  statistic           = "Minimum"
  period              = 900
  evaluation_periods  = 1
  threshold           = var.low_gas_eth
  comparison_operator = "LessThanThreshold"
  # No data means the issuer is not running; the health check alarm covers that.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alerts.arn]
  ok_actions         = [aws_sns_topic.alerts.arn]
  depends_on         = [aws_cloudwatch_log_metric_filter.gas]
}

/* ───────────── Money ───────────── */

# Watches the whole AWS account's bill, not only this stack.
resource "aws_budgets_budget" "monthly" {
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}
