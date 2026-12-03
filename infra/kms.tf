# Envelope encryption for Plaid access tokens (security review finding 3).
# Each Plaid item gets its own data key from this key (GenerateDataKey); the
# app stores only the KMS-encrypted copy, and every decrypt is a CloudTrail
# event that names the item through its encryption context. The key itself
# never leaves KMS. The default key policy (account root) applies, so the
# app user's IAM statement in app-user.tf is what scopes its use.
resource "aws_kms_key" "plaid_tokens" {
  description             = "WealthOS: data keys for Plaid access tokens"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  # Every sealed token depends on this key: destroying it makes them all
  # unreadable. Terraform refuses any plan that would destroy or replace it
  # while this block exists; a plan from a tree WITHOUT this file would
  # still schedule deletion, so plan only from the main checkout and stop
  # on any destroy (a scheduled deletion can be cancelled for 30 days).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "plaid_tokens" {
  name          = "alias/wealthos-plaid-tokens"
  target_key_id = aws_kms_key.plaid_tokens.key_id
}

output "plaid_tokens_kms_key_arn" {
  description = "Set as PLAID_TOKEN_KMS_KEY_ID in Vercel (Production)"
  value       = aws_kms_key.plaid_tokens.arn
}
