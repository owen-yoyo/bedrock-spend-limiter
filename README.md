# Bedrock Per-User Spend Limiter

Automatically restricts Amazon Bedrock usage for individual users/roles when their monthly spend reaches a configurable limit.

## Architecture

```
EventBridge (every N minutes)
    → Lambda: spend-checker
        → Cost Explorer API (get per-user Bedrock costs)
        → DynamoDB (read user configs & limits)
        → IAM (attach deny policy when limit exceeded)
        → SNS (send alert)

EventBridge (1st of each month)
    → Lambda: monthly-reset
        → IAM (remove deny policies)
        → DynamoDB (reset restricted flags)
        → SNS (send summary)
```

## How It Works

1. **Spend Checker** runs on a schedule (default: every 60 minutes)
2. Queries Cost Explorer for Bedrock costs grouped by the `user` tag
3. Compares each user's spend against their configured limit in DynamoDB
4. At **80%**: sends a warning email via SNS
5. At **100%**: attaches an inline deny policy (`BedrockSpendLimitExceeded`) to the user's IAM principal, blocking `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream`
6. **Monthly Reset** runs on the 1st of each month and removes all deny policies

## Prerequisites

- Bedrock invocations must be **tagged** with `user=<userId>` for Cost Explorer to group costs by user
- If using Lightsail/OpenClaw, ensure the instances tag Bedrock API calls with the user identifier
- Cost Explorer data has a ~24h delay — this is not real-time enforcement

## Deploy

```bash
cd bedrock-spend-limiter
npm install
npm run deploy
# Uses profile: YoyoGroupSuperAdmin-058264502468
```

## Configuration Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `DefaultSpendLimitUsd` | 50 | Fallback per-user monthly limit |
| `AlertEmail` | owen@yoyogroup.com | Where to send alerts |
| `CheckIntervalMinutes` | 60 | How often to check (minutes) |

Override at deploy time:
```bash
cdk deploy --profile YoyoGroupSuperAdmin-058264502468 \
  --parameters DefaultSpendLimitUsd=100 \
  --parameters AlertEmail=team@yoyogroup.com \
  --parameters CheckIntervalMinutes=30
```

## Adding Users to Monitor

Insert items into the `bedrock-spend-limits` DynamoDB table:

```bash
aws dynamodb put-item \
  --profile YoyoGroupSuperAdmin-058264502468 \
  --table-name bedrock-spend-limits \
  --item '{
    "userId": {"S": "owen"},
    "spendLimitUsd": {"N": "50"},
    "principalType": {"S": "role"},
    "principalName": {"S": "LightsailOpenClawRole-Owen"},
    "restricted": {"BOOL": false}
  }'
```

### DynamoDB Schema

| Attribute | Type | Description |
|-----------|------|-------------|
| `userId` | String (PK) | User identifier — must match the `user` tag on Bedrock calls |
| `spendLimitUsd` | Number | Monthly spend limit in USD for this user |
| `principalType` | String | `user` or `role` — the IAM entity to restrict |
| `principalName` | String | IAM user name or role name |
| `restricted` | Boolean | Whether the user is currently restricted |
| `lastCheckedSpend` | Number | Last observed spend (set by Lambda) |
| `restrictedAt` | String | ISO timestamp when restriction was applied |
| `lastResetAt` | String | ISO timestamp of last monthly reset |

## Manual Override

To immediately lift a restriction:
```bash
# Remove the deny policy
aws iam delete-role-policy \
  --profile YoyoGroupSuperAdmin-058264502468 \
  --role-name LightsailOpenClawRole-Owen \
  --policy-name BedrockSpendLimitExceeded

# Update DynamoDB
aws dynamodb update-item \
  --profile YoyoGroupSuperAdmin-058264502468 \
  --table-name bedrock-spend-limits \
  --key '{"userId": {"S": "owen"}}' \
  --update-expression "SET restricted = :r" \
  --expression-attribute-values '{":r": {"BOOL": false}}'
```

## Tagging Bedrock Calls

For the per-user cost attribution to work, Bedrock API calls need to be tagged. 

### Option A: Cost Allocation Tags
Enable the `user` tag as a cost allocation tag in the Billing console, and ensure the calling IAM principal has a `user` tag applied.

### Option B: Application-Level Tagging
If OpenClaw supports it, configure the application to pass user metadata that maps to AWS cost allocation tags.

### Option C: Separate IAM Roles per User
Assign a unique IAM role per Lightsail instance (per user). Then group Cost Explorer by `LINKED_ACCOUNT` or `SERVICE` + `USAGE_TYPE` per role. Update the Lambda to group by role ARN instead of the `user` tag.

## Limitations

- Cost Explorer has ~24-hour data lag — this is **not** real-time rate limiting
- For real-time enforcement, you'd need a proxy layer or API Gateway in front of Bedrock
- Cost Explorer grouping by tag requires the `user` tag to be activated as a cost allocation tag
- The deny policy blocks ALL Bedrock model invocations — no per-model granularity (customisable in the policy document)

## Cleanup

```bash
npm run destroy
```
