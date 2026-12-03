# PortfolioPulse live push: an API Gateway WebSocket API that the
# dashboard tile holds open while it watches a live session. The consumer
# posts every committed batch to the open connections, and the ingest posts
# session transitions (lib/pulse/push.ts); the browser pings every 20 s,
# which is both the viewer keepalive and its clock sample.
#
#   $connect     REQUEST authorizer (pulse-ws-authorizer) checks the 60 s
#                token the app minted, then pulse-ws enforces the connection
#                caps and records the connection
#   $disconnect  pulse-ws forgets the connection (best effort; Gone cleanup
#                in the broadcasters and a TTL are the backstops)
#   ping         pulse-ws touches presence and answers with a pong
#   $default     pulse-ws answers with an error message
#
# Billed per message and connection-minute, so it costs nothing while
# nobody watches. The token secret lives in SSM (/wealthos/pulse-ws-secret,
# SecureString) and in Vercel, never in Terraform state: create it before
# applying (README, "Deploying to AWS"). The execute-api hostname is used as
# is; a custom domain would need ACM and DNS for no functional gain.

locals {
  pulse_ws_stage        = "live"
  pulse_ws_secret_param = "/wealthos/pulse-ws-secret"

  pulse_ws_functions = {
    ws = {
      artifact    = "${path.module}/../dist/lambda/pulse-ws.zip"
      timeout     = 10
      memory_size = 512 # every ping's round trip is a clock sample; keep it fast
    }
    ws-authorizer = {
      artifact    = "${path.module}/../dist/lambda/pulse-ws-authorizer.zip"
      timeout     = 10
      memory_size = 256
    }
  }

  pulse_ws_routes = ["$connect", "$disconnect", "ping", "$default"]
  # Routes whose Lambda reply goes back to the client (pong, error).
  pulse_ws_two_way_routes = ["ping", "$default"]

  # The broadcasters' PULSE_WS_MANAGEMENT_ENDPOINT (set in pulse.tf).
  # Built from the stage, so the functions update only once it exists.
  pulse_ws_management_endpoint = "https://${aws_apigatewayv2_api.pulse_ws.id}.execute-api.us-east-1.amazonaws.com/${aws_apigatewayv2_stage.pulse_ws.name}"
}

# --- Functions ---------------------------------------------------------------

resource "aws_cloudwatch_log_group" "pulse_ws" {
  for_each = local.pulse_ws_functions

  name              = "/aws/lambda/pulse-${each.key}"
  retention_in_days = 14
}

resource "aws_iam_role" "pulse_ws" {
  for_each = local.pulse_ws_functions

  name               = "pulse-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.pulse_assume.json
}

# Routes: the WS partition (connections) for the caps, the record, and the
# delete; Puts in the SESSION partition for the viewer keepalive. Nothing else.
data "aws_iam_policy_document" "pulse_ws" {
  statement {
    actions   = ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.pulse.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["WS"]
    }
  }

  statement {
    actions   = ["dynamodb:PutItem"]
    resources = [aws_dynamodb_table.pulse.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["SESSION"]
    }
  }

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.pulse_ws["ws"].arn}:*"]
  }
}

# Authorizer: read the one parameter. The default aws/ssm key's policy lets
# account principals decrypt through SSM, so no KMS grant is needed.
data "aws_iam_policy_document" "pulse_ws_authorizer" {
  statement {
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter${local.pulse_ws_secret_param}"]
  }

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.pulse_ws["ws-authorizer"].arn}:*"]
  }
}

resource "aws_iam_role_policy" "pulse_ws" {
  for_each = {
    ws            = data.aws_iam_policy_document.pulse_ws.json
    ws-authorizer = data.aws_iam_policy_document.pulse_ws_authorizer.json
  }

  name   = "pulse-${each.key}"
  role   = aws_iam_role.pulse_ws[each.key].id
  policy = each.value
}

resource "aws_lambda_function" "pulse_ws" {
  for_each = local.pulse_ws_functions

  function_name = "pulse-${each.key}"
  role          = aws_iam_role.pulse_ws[each.key].arn
  runtime       = "nodejs22.x"
  handler       = "index.handler"
  architectures = ["x86_64"]
  memory_size   = each.value.memory_size
  timeout       = each.value.timeout

  filename         = each.value.artifact
  source_code_hash = filebase64sha256(each.value.artifact)

  environment {
    variables = each.key == "ws" ? {
      PULSE_TABLE = aws_dynamodb_table.pulse.name
      } : {
      PULSE_WS_SECRET_PARAM = local.pulse_ws_secret_param
    }
  }

  depends_on = [aws_cloudwatch_log_group.pulse_ws]
}

# --- API ------------------------------------------------------------------------

resource "aws_apigatewayv2_api" "pulse_ws" {
  name                       = "pulse-ws"
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.action"
}

# Browsers cannot set headers on a WebSocket, so the token rides in the
# query string. With it as the identity source, API Gateway answers 401
# itself when it is missing, without invoking anything.
resource "aws_apigatewayv2_authorizer" "pulse_ws" {
  api_id           = aws_apigatewayv2_api.pulse_ws.id
  name             = "pulse-ws-token"
  authorizer_type  = "REQUEST"
  authorizer_uri   = aws_lambda_function.pulse_ws["ws-authorizer"].invoke_arn
  identity_sources = ["route.request.querystring.token"]
}

resource "aws_apigatewayv2_integration" "pulse_ws" {
  api_id             = aws_apigatewayv2_api.pulse_ws.id
  integration_type   = "AWS_PROXY"
  integration_method = "POST"
  integration_uri    = aws_lambda_function.pulse_ws["ws"].invoke_arn
}

resource "aws_apigatewayv2_route" "pulse_ws" {
  for_each = toset(local.pulse_ws_routes)

  api_id    = aws_apigatewayv2_api.pulse_ws.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.pulse_ws.id}"

  authorization_type = each.key == "$connect" ? "CUSTOM" : "NONE"
  authorizer_id      = each.key == "$connect" ? aws_apigatewayv2_authorizer.pulse_ws.id : null

  route_response_selection_expression = contains(local.pulse_ws_two_way_routes, each.key) ? "$default" : null
}

# Without a route response API Gateway drops the Lambda's reply, so the
# pong (and the $default error) would never reach the client.
resource "aws_apigatewayv2_route_response" "pulse_ws" {
  for_each = toset(local.pulse_ws_two_way_routes)

  api_id             = aws_apigatewayv2_api.pulse_ws.id
  route_id           = aws_apigatewayv2_route.pulse_ws[each.key].id
  route_response_key = "$default"
}

resource "aws_cloudwatch_log_group" "pulse_ws_access" {
  name              = "/aws/apigateway/pulse-ws-access"
  retention_in_days = 14
}

# Throttles cover client messages and connects only; pushes from the
# broadcasters go through the management API. Execution logging and data
# trace stay off, so the token can never reach an execution log, and the
# access log format below has no field that carries the query string.
resource "aws_apigatewayv2_stage" "pulse_ws" {
  api_id      = aws_apigatewayv2_api.pulse_ws.id
  name        = local.pulse_ws_stage
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit   = 100
    throttling_rate_limit    = 50
    logging_level            = "OFF"
    data_trace_enabled       = false
    detailed_metrics_enabled = false
  }

  # Each connect runs the authorizer, a Query, and three writes.
  route_settings {
    route_key              = "$connect"
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
    logging_level          = "OFF"
    data_trace_enabled     = false
  }

  # Each ping is two DynamoDB writes. 50 connections answering their
  # five-ping connect burst at once still fit in the bucket.
  route_settings {
    route_key              = "ping"
    throttling_burst_limit = 50
    throttling_rate_limit  = 25
    logging_level          = "OFF"
    data_trace_enabled     = false
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.pulse_ws_access.arn
    format = jsonencode({
      requestId          = "$context.requestId"
      connectionId       = "$context.connectionId"
      eventType          = "$context.eventType"
      routeKey           = "$context.routeKey"
      status             = "$context.status"
      sourceIp           = "$context.identity.sourceIp"
      requestTime        = "$context.requestTime"
      integrationLatency = "$context.integrationLatency"
      authorizerError    = "$context.authorizer.error"
      error              = "$context.error.message"
    })
  }

  depends_on = [aws_api_gateway_account.this, aws_apigatewayv2_route.pulse_ws]
}

resource "aws_lambda_permission" "pulse_ws" {
  statement_id  = "AllowApiGatewayRoutes"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.pulse_ws["ws"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.pulse_ws.execution_arn}/${local.pulse_ws_stage}/*"
}

resource "aws_lambda_permission" "pulse_ws_authorizer" {
  statement_id  = "AllowApiGatewayAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.pulse_ws["ws-authorizer"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.pulse_ws.execution_arn}/authorizers/${aws_apigatewayv2_authorizer.pulse_ws.id}"
}

# --- Account-wide API Gateway logging role ------------------------------------
#
# WebSocket access logs need the account's CloudWatch role, which this
# account had never set (`aws apigateway get-account` showed no
# cloudwatchRoleArn on 2026-12-02). It is a per-region singleton: any other
# stack in this account and region shares it. With AWS provider 6, destroying
# this resource resets the account setting (and so stops access logging for
# every API in the region); to stop managing it without that, use a
# `removed` block instead of deleting it.

data "aws_iam_policy_document" "apigateway_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["apigateway.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "apigateway_cloudwatch" {
  name               = "apigateway-cloudwatch-logs"
  assume_role_policy = data.aws_iam_policy_document.apigateway_assume.json
}

resource "aws_iam_role_policy_attachment" "apigateway_cloudwatch" {
  role       = aws_iam_role.apigateway_cloudwatch.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs"
}

resource "aws_api_gateway_account" "this" {
  cloudwatch_role_arn = aws_iam_role.apigateway_cloudwatch.arn

  depends_on = [aws_iam_role_policy_attachment.apigateway_cloudwatch]
}

# --- Broadcasters -----------------------------------------------------------------
#
# The consumer (ticks) and the ingest (session transitions) post to open
# connections through the management API, list them with one Query on the
# WS partition, and forget the ones API Gateway reports Gone.

data "aws_iam_policy_document" "pulse_ws_broadcast" {
  statement {
    actions   = ["execute-api:ManageConnections"]
    resources = ["${aws_apigatewayv2_api.pulse_ws.execution_arn}/${local.pulse_ws_stage}/POST/@connections/*"]
  }

  statement {
    actions   = ["dynamodb:Query", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.pulse.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["WS"]
    }
  }
}

resource "aws_iam_role_policy" "pulse_ws_broadcast" {
  for_each = toset(["consumer", "ingest"])

  name   = "pulse-ws-broadcast"
  role   = aws_iam_role.pulse[each.key].id
  policy = data.aws_iam_policy_document.pulse_ws_broadcast.json
}

# Push failures never reach the DLQ by design (the batch is committed and
# the next tick heals the screen), so the broadcasters' EMF metric is the
# tripwire: a missing grant or a broken endpoint fails every push.
resource "aws_cloudwatch_metric_alarm" "pulse_push_failed" {
  alarm_name          = "pulse-push-failed"
  alarm_description   = "Pulse pushes to WebSocket viewers are failing (consumer + ingest PushFailed)"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = 20
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.wealthsim_alerts.arn]

  metric_query {
    id          = "failed"
    expression  = "FILL(consumer, 0) + FILL(ingest, 0)"
    label       = "PushFailed"
    return_data = true
  }

  dynamic "metric_query" {
    for_each = { consumer = "pulse-consumer", ingest = "pulse-ingest" }

    content {
      id = metric_query.key

      metric {
        namespace   = "WealthOS/Pulse"
        metric_name = "PushFailed"
        period      = 300
        stat        = "Sum"
        dimensions = {
          Function = metric_query.value
        }
      }
    }
  }
}

output "pulse_ws_url" {
  description = "WebSocket URL - hosted app PULSE_WS_URL (set last: it switches push on)"
  value       = aws_apigatewayv2_stage.pulse_ws.invoke_url
}
