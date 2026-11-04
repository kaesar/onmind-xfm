#!/usr/bin/env node
// OnMind-XFM CDK app (JavaScript, CJS). Mirrors onmind-xar/cdk.
'use strict'
const cdk = require('aws-cdk-lib')
const { XfmStack } = require('../lib/xfm-stack')

const app = new cdk.App()

const termination = app.node.tryGetContext('terminationProtection')
const terminationProtection = termination === true || termination === 'true'

new XfmStack(app, 'XfmStack', {
  description: 'OnMind-XFM: S3 bucket + Lambda (Hono) + HTTP API',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  terminationProtection,
})

app.synth()
