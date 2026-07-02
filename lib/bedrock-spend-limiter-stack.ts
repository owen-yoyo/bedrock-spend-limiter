import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Tags } from 'aws-cdk-lib';
import { Construct } from 'constructs';

export class BedrockSpendLimiterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ─── Configuration ──────────────────────────────────────────────
    const defaultSpendLimitUsd = new cdk.CfnParameter(this, 'DefaultSpendLimitUsd', {
      type: 'Number',
      default: 50,
      description: 'Default per-user monthly spend limit in USD',
    });

    const alertEmail = new cdk.CfnParameter(this, 'AlertEmail', {
      type: 'String',
      default: 'owen@yoyogroup.com',
      description: 'Email address for spend limit alerts',
    });

    const checkIntervalMinutes = new cdk.CfnParameter(this, 'CheckIntervalMinutes', {
      type: 'Number',
      default: 60,
      description: 'How often (in minutes) to check spend against limits',
    });

    // ─── DynamoDB: User Spend Limits & State ────────────────────────
    const spendTable = new dynamodb.Table(this, 'SpendLimitsTable', {
      tableName: 'bedrock-spend-limits',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });

    // ─── SNS: Alerts Topic ──────────────────────────────────────────
    const alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      topicName: 'bedrock-spend-limiter-alerts',
      displayName: 'Bedrock Spend Limiter Alerts',
    });

    alertsTopic.addSubscription(
      new snsSubs.EmailSubscription(alertEmail.valueAsString)
    );

    // ─── Lambda: Spend Checker (runs on schedule) ───────────────────
    const spendCheckerFn = new lambdaNodejs.NodejsFunction(this, 'SpendCheckerFn', {
      functionName: 'bedrock-spend-checker',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      entry: 'lambda/spend-checker.ts',
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      environment: {
        SPEND_TABLE_NAME: spendTable.tableName,
        ALERTS_TOPIC_ARN: alertsTopic.topicArn,
        DEFAULT_SPEND_LIMIT_USD: defaultSpendLimitUsd.valueAsString,
        ACCOUNT_ID: '058264502468',
        REGION: 'eu-west-1',
      },
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling: {
        minify: true,
        sourceMap: true,
      },
    });

    // ─── Lambda: Monthly Reset (runs 1st of each month) ─────────────
    const monthlyResetFn = new lambdaNodejs.NodejsFunction(this, 'MonthlyResetFn', {
      functionName: 'bedrock-spend-reset',
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.ARM_64,
      entry: 'lambda/monthly-reset.ts',
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      environment: {
        SPEND_TABLE_NAME: spendTable.tableName,
        ALERTS_TOPIC_ARN: alertsTopic.topicArn,
      },
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling: {
        minify: true,
        sourceMap: true,
      },
    });

    // ─── IAM: Spend Checker permissions ─────────────────────────────
    spendCheckerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'CostExplorerAccess',
      effect: iam.Effect.ALLOW,
      actions: [
        'ce:GetCostAndUsage',
        'ce:GetCostAndUsageWithResources',
      ],
      resources: ['*'],
    }));

    spendCheckerFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'IAMPolicyManagement',
      effect: iam.Effect.ALLOW,
      actions: [
        'iam:PutUserPolicy',
        'iam:PutRolePolicy',
        'iam:DeleteUserPolicy',
        'iam:DeleteRolePolicy',
        'iam:ListUsers',
        'iam:ListRoles',
        'iam:GetUserPolicy',
        'iam:GetRolePolicy',
      ],
      resources: [
        `arn:aws:iam::058264502468:user/*`,
        `arn:aws:iam::058264502468:role/*`,
      ],
    }));

    spendTable.grantReadWriteData(spendCheckerFn);
    alertsTopic.grantPublish(spendCheckerFn);

    // ─── IAM: Monthly Reset permissions ─────────────────────────────
    monthlyResetFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'IAMPolicyCleanup',
      effect: iam.Effect.ALLOW,
      actions: [
        'iam:DeleteUserPolicy',
        'iam:DeleteRolePolicy',
        'iam:ListUsers',
        'iam:ListRoles',
        'iam:GetUserPolicy',
        'iam:GetRolePolicy',
      ],
      resources: [
        `arn:aws:iam::058264502468:user/*`,
        `arn:aws:iam::058264502468:role/*`,
      ],
    }));

    spendTable.grantReadWriteData(monthlyResetFn);
    alertsTopic.grantPublish(monthlyResetFn);

    // ─── EventBridge: Scheduled Check ───────────────────────────────
    new events.Rule(this, 'SpendCheckSchedule', {
      ruleName: 'bedrock-spend-check-schedule',
      description: 'Periodically checks per-user Bedrock spend against limits',
      schedule: events.Schedule.rate(
        cdk.Duration.minutes(checkIntervalMinutes.valueAsNumber)
      ),
      targets: [new targets.LambdaFunction(spendCheckerFn)],
    });

    // ─── EventBridge: Monthly Reset (1st of month at 00:00 UTC) ─────
    new events.Rule(this, 'MonthlyResetSchedule', {
      ruleName: 'bedrock-spend-monthly-reset',
      description: 'Removes Bedrock deny policies on the 1st of each month',
      schedule: events.Schedule.cron({ minute: '0', hour: '0', day: '1', month: '*' }),
      targets: [new targets.LambdaFunction(monthlyResetFn)],
    });

    // ─── Tags ───────────────────────────────────────────────────────
    Tags.of(this).add('project', 'bedrock-spend-limiter');
    Tags.of(this).add('owner', 'owen@yoyogroup.com');
    Tags.of(this).add('env', 'sandbox');

    // ─── Outputs ────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'SpendTableName', {
      value: spendTable.tableName,
      description: 'DynamoDB table for per-user spend limits and state',
    });

    new cdk.CfnOutput(this, 'AlertsTopicArn', {
      value: alertsTopic.topicArn,
      description: 'SNS topic ARN for spend alerts',
    });
  }
}
