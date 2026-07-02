import {
  CostExplorerClient,
  GetCostAndUsageCommand,
  GroupDefinitionType,
} from '@aws-sdk/client-cost-explorer';
import {
  IAMClient,
  PutUserPolicyCommand,
  PutRolePolicyCommand,
  GetUserPolicyCommand,
  GetRolePolicyCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBClient,
  ScanCommand,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

const ce = new CostExplorerClient({ region: 'us-east-1' }); // Cost Explorer is always us-east-1
const iam = new IAMClient({ region: 'eu-west-1' });
const ddb = new DynamoDBClient({ region: 'eu-west-1' });
const sns = new SNSClient({ region: 'eu-west-1' });

const SPEND_TABLE = process.env.SPEND_TABLE_NAME!;
const ALERTS_TOPIC_ARN = process.env.ALERTS_TOPIC_ARN!;
const DEFAULT_LIMIT = parseFloat(process.env.DEFAULT_SPEND_LIMIT_USD || '50');

const DENY_POLICY_NAME = 'BedrockSpendLimitExceeded';

const DENY_POLICY_DOCUMENT = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'DenyBedrockSpendLimitExceeded',
      Effect: 'Deny',
      Action: [
        'bedrock:InvokeModel',
        'bedrock:InvokeModelWithResponseStream',
      ],
      Resource: '*',
    },
  ],
});

interface UserConfig {
  userId: string;
  spendLimitUsd: number;
  principalType: 'user' | 'role'; // IAM user or role
  principalName: string;           // IAM user name or role name
  restricted: boolean;
}

export async function handler(): Promise<void> {
  console.log('Starting Bedrock spend check...');

  // 1. Load user configs from DynamoDB
  const users = await loadUserConfigs();
  if (users.length === 0) {
    console.log('No users configured in spend-limits table. Nothing to do.');
    return;
  }

  // 2. Get current month's Bedrock costs grouped by linked account user tag
  const costByUser = await getBedrockCostsByUser();
  console.log('Bedrock costs by user this month:', JSON.stringify(costByUser));

  // 3. For each configured user, check spend vs limit
  for (const user of users) {
    const currentSpend = costByUser[user.userId] || 0;
    const percentUsed = (currentSpend / user.spendLimitUsd) * 100;

    console.log(
      `User ${user.userId}: $${currentSpend.toFixed(2)} / $${user.spendLimitUsd} (${percentUsed.toFixed(1)}%)`
    );

    if (currentSpend >= user.spendLimitUsd && !user.restricted) {
      // RESTRICT: attach deny policy
      await attachDenyPolicy(user);
      await markRestricted(user, true, currentSpend);
      await sendAlert(user, currentSpend, 'RESTRICTED');
      console.log(`✗ RESTRICTED ${user.userId} — spend $${currentSpend.toFixed(2)} exceeds limit $${user.spendLimitUsd}`);
    } else if (currentSpend >= user.spendLimitUsd * 0.8 && !user.restricted) {
      // WARNING at 80%
      await sendAlert(user, currentSpend, 'WARNING');
      console.log(`⚠ WARNING ${user.userId} — spend at ${percentUsed.toFixed(1)}% of limit`);
    } else if (currentSpend < user.spendLimitUsd && user.restricted) {
      // This shouldn't happen (spend doesn't decrease) but handle edge case
      console.log(`User ${user.userId} marked restricted but spend is below limit — skipping.`);
    }
  }

  console.log('Spend check complete.');
}

async function loadUserConfigs(): Promise<UserConfig[]> {
  const result = await ddb.send(new ScanCommand({ TableName: SPEND_TABLE }));
  if (!result.Items) return [];

  return result.Items.map((item) => ({
    userId: item.userId?.S || '',
    spendLimitUsd: parseFloat(item.spendLimitUsd?.N || String(DEFAULT_LIMIT)),
    principalType: (item.principalType?.S as 'user' | 'role') || 'role',
    principalName: item.principalName?.S || '',
    restricted: item.restricted?.BOOL || false,
  }));
}

async function getBedrockCostsByUser(): Promise<Record<string, number>> {
  const now = new Date();
  const startOfMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const today = now.toISOString().split('T')[0];

  const response = await ce.send(
    new GetCostAndUsageCommand({
      TimePeriod: { Start: startOfMonth, End: today },
      Granularity: 'MONTHLY',
      Metrics: ['UnblendedCost'],
      Filter: {
        Dimensions: {
          Key: 'SERVICE',
          Values: ['Amazon Bedrock'],
        },
      },
      // Group by the "user:Name" tag — you must tag Bedrock invocations
      // or group by IAM user/role dimension
      GroupBy: [
        {
          Type: GroupDefinitionType.TAG,
          Key: 'user',
        },
      ],
    })
  );

  const costs: Record<string, number> = {};

  for (const result of response.ResultsByTime || []) {
    for (const group of result.Groups || []) {
      const userTag = group.Keys?.[0]?.replace('user$', '') || 'untagged';
      const amount = parseFloat(group.Metrics?.UnblendedCost?.Amount || '0');
      costs[userTag] = (costs[userTag] || 0) + amount;
    }
  }

  return costs;
}

async function attachDenyPolicy(user: UserConfig): Promise<void> {
  if (user.principalType === 'user') {
    await iam.send(
      new PutUserPolicyCommand({
        UserName: user.principalName,
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: DENY_POLICY_DOCUMENT,
      })
    );
  } else {
    await iam.send(
      new PutRolePolicyCommand({
        RoleName: user.principalName,
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: DENY_POLICY_DOCUMENT,
      })
    );
  }
}

async function markRestricted(user: UserConfig, restricted: boolean, currentSpend: number): Promise<void> {
  await ddb.send(
    new PutItemCommand({
      TableName: SPEND_TABLE,
      Item: {
        userId: { S: user.userId },
        spendLimitUsd: { N: String(user.spendLimitUsd) },
        principalType: { S: user.principalType },
        principalName: { S: user.principalName },
        restricted: { BOOL: restricted },
        lastCheckedSpend: { N: String(currentSpend) },
        restrictedAt: { S: new Date().toISOString() },
      },
    })
  );
}

async function sendAlert(user: UserConfig, currentSpend: number, level: 'WARNING' | 'RESTRICTED'): Promise<void> {
  const subject = level === 'RESTRICTED'
    ? `🚫 Bedrock ACCESS RESTRICTED: ${user.userId}`
    : `⚠️ Bedrock spend WARNING: ${user.userId}`;

  const message = [
    `${level}: Bedrock spend limit ${level === 'RESTRICTED' ? 'exceeded' : 'approaching'} for user "${user.userId}"`,
    '',
    `Current spend: $${currentSpend.toFixed(2)}`,
    `Limit: $${user.spendLimitUsd.toFixed(2)}`,
    `Principal: ${user.principalType}/${user.principalName}`,
    '',
    level === 'RESTRICTED'
      ? 'Action taken: Deny policy attached — all Bedrock InvokeModel calls will be rejected.'
      : 'No action taken yet. User will be restricted at 100% of limit.',
    '',
    'This restriction resets automatically on the 1st of each month.',
    'To manually lift it, remove the inline policy "BedrockSpendLimitExceeded" from the IAM principal.',
  ].join('\n');

  await sns.send(
    new PublishCommand({
      TopicArn: ALERTS_TOPIC_ARN,
      Subject: subject,
      Message: message,
    })
  );
}
