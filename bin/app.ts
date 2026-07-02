#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BedrockSpendLimiterStack } from '../lib/bedrock-spend-limiter-stack';

const app = new cdk.App();

new BedrockSpendLimiterStack(app, 'bedrock-spend-limiter', {
  env: {
    account: '058264502468',
    region: 'eu-west-1',
  },
  description: 'Per-user Bedrock spend limiter with automatic restriction enforcement',
});

app.synth();
