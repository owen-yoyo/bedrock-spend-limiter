import {
  IAMClient,
  DeleteUserPolicyCommand,
  DeleteRolePolicyCommand,
  GetUserPolicyCommand,
  GetRolePolicyCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBClient,
  ScanCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

const iam = new IAMClient({ region: 'eu-west-1' });
const ddb = new DynamoDBClient({ region: 'eu-west-1' });
const sns = new SNSClient({ region: 'eu-west-1' });

const SPEND_TABLE = process.env.SPEND_TABLE_NAME!;
const ALERTS_TOPIC_ARN = process.env.ALERTS_TOPIC_ARN!;
const DENY_POLICY_NAME = 'BedrockSpendLimitExceeded';

interface UserConfig {
  userId: string;
  principalType: 'user' | 'role';
  principalName: string;
  restricted: boolean;
}

export async function handler(): Promise<void> {
  console.log('Running monthly Bedrock spend limit reset...');

  // 1. Load all users from DynamoDB
  const result = await ddb.send(new ScanCommand({ TableName: SPEND_TABLE }));
  if (!result.Items || result.Items.length === 0) {
    console.log('No users configured. Nothing to reset.');
    return;
  }

  const users: UserConfig[] = result.Items.map((item) => ({
    userId: item.userId?.S || '',
    principalType: (item.principalType?.S as 'user' | 'role') || 'role',
    principalName: item.principalName?.S || '',
    restricted: item.restricted?.BOOL || false,
  }));

  const resetUsers: string[] = [];

  // 2. For each restricted user, remove the deny policy
  for (const user of users) {
    if (!user.restricted) {
      console.log(`User ${user.userId} — not restricted, skipping.`);
      continue;
    }

    try {
      await removeDenyPolicy(user);
      await markUnrestricted(user);
      resetUsers.push(user.userId);
      console.log(`✓ Reset ${user.userId} — deny policy removed.`);
    } catch (err: any) {
      if (err.name === 'NoSuchEntityException') {
        // Policy was already removed manually
        await markUnrestricted(user);
        resetUsers.push(user.userId);
        console.log(`✓ Reset ${user.userId} — policy was already removed.`);
      } else {
        console.error(`✗ Failed to reset ${user.userId}:`, err);
      }
    }
  }

  // 3. Send summary notification
  if (resetUsers.length > 0) {
    await sns.send(
      new PublishCommand({
        TopicArn: ALERTS_TOPIC_ARN,
        Subject: '🔄 Monthly Bedrock spend limit reset complete',
        Message: [
          'The following users had their Bedrock access restored for the new billing month:',
          '',
          ...resetUsers.map((u) => `  • ${u}`),
          '',
          'All spend counters have been reset. Limits will be enforced again once spend reaches the configured threshold.',
        ].join('\n'),
      })
    );
  }

  console.log(`Monthly reset complete. ${resetUsers.length} user(s) restored.`);
}

async function removeDenyPolicy(user: UserConfig): Promise<void> {
  if (user.principalType === 'user') {
    await iam.send(
      new DeleteUserPolicyCommand({
        UserName: user.principalName,
        PolicyName: DENY_POLICY_NAME,
      })
    );
  } else {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: user.principalName,
        PolicyName: DENY_POLICY_NAME,
      })
    );
  }
}

async function markUnrestricted(user: UserConfig): Promise<void> {
  await ddb.send(
    new UpdateItemCommand({
      TableName: SPEND_TABLE,
      Key: { userId: { S: user.userId } },
      UpdateExpression: 'SET restricted = :r, lastResetAt = :t REMOVE restrictedAt, lastCheckedSpend',
      ExpressionAttributeValues: {
        ':r': { BOOL: false },
        ':t': { S: new Date().toISOString() },
      },
    })
  );
}
