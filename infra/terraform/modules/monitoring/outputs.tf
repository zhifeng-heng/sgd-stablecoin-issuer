output "alerts_topic_arn" {
  description = "SNS topic for alarms in the host's region."
  value       = aws_sns_topic.alerts.arn
}

output "health_check_topic_arn" {
  description = "SNS topic (us-east-1) for the health check alarm."
  value       = aws_sns_topic.alerts_us_east_1.arn
}

output "health_check_id" {
  description = "Route 53 health check on the issuer API."
  value       = aws_route53_health_check.api.id
}
