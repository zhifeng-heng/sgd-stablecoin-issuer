# One private ECR repository per image. Tags are immutable: a release tag always means the same
# image, so a rollback really rolls back. Only the last N images are kept.

resource "aws_ecr_repository" "this" {
  # checkov:skip=CKV_AWS_136:Accepted: images are encrypted at rest (AES256); a KMS key adds cost and key policy for no gain here. Images hold no secrets.
  for_each = toset(var.images)

  name                 = "${var.name}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  # The images are rebuilt from source at any time, so `terraform destroy` may delete them.
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "keep_last" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last ${var.keep_images} images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = var.keep_images
      }
      action = { type = "expire" }
    }]
  })
}
