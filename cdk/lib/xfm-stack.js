// OnMind-XFM stack: one private S3 bucket + one Lambda (Hono app) fronted by an
// HTTP API (API Gateway v2). The Lambda code is an ASSET of the REPO ROOT (the
// same tree the Bun container runs), so `src/lambda.handler` + node_modules
// ship as-is — no bundling step.
//
// Auth is enforced by the app, not the gateway (same parity idea as XAR/XIN):
// XFM_API_KEY (except /health). Uploads/downloads go straight to S3 through
// short-lived presigned URLs, so the bucket needs a CORS rule for the browser.
//
// Config is CDK context (cdk.json defaults, overridable with -c key=value):
//   apiKey            OPTIONAL: XFM_API_KEY. Prefer the XFM_API_KEY env var.
//                     Empty = open API (fine for throwaway; set it in prod).
//   bucketPrefix      prepended to the bucket name (multi-env accounts)
//   xfmEnv            XFM_ENV for the app (default production)
//   removalPolicy     retain (default, prod) | destroy (throwaway envs)
//   corsOrigins       comma list → XFM_CORS_ORIGINS and the bucket CORS rule.
//                     Empty = "*" (presigned URLs are already unguessable).
//   root              XFM_ROOT: logical root inside the bucket (default "")
//                     Objects live under XFM_S3_PREFIX (hardcoded "files/") +
//                     root + path, so the full key is files/<root>/<path>.
//   maxUploadMb       XFM_MAX_UPLOAD_MB (default 20)
//   presignTtl        XFM_PRESIGN_TTL seconds (default 900)
//   blobAccount       XFM_BLOB_ACCOUNT (default "xfm")
//   blobKey           XFM_BLOB_KEY (base64 account key). Prefer the
//                     XFM_BLOB_KEY env var; required outside xfmEnv=dev.
//   s3FacadeAccessKey XFM_S3_FACADE_ACCESS_KEY (default "xfm")
//   s3FacadeSecretKey XFM_S3_FACADE_SECRET_KEY. Prefer the env var; required
//                     outside xfmEnv=dev for the minimal /s3 facade.
//   s3FacadeRegion    XFM_S3_FACADE_REGION (default "us-east-1")
//   localEndpoint     emulator URL → AWS_ENDPOINT_URL + XFM_S3_ENDPOINT
'use strict'
const path = require('node:path')
const cdk = require('aws-cdk-lib')
const lambda = require('aws-cdk-lib/aws-lambda')
const s3 = require('aws-cdk-lib/aws-s3')
const apigwv2 = require('aws-cdk-lib/aws-apigatewayv2')
const { HttpLambdaIntegration } = require('aws-cdk-lib/aws-apigatewayv2-integrations')
const logs = require('aws-cdk-lib/aws-logs')

const REPO_ROOT = path.join(__dirname, '..', '..')

function ctx(stack, key, def = '') {
  const v = stack.node.tryGetContext(key)
  return v === undefined || v === null || v === '' ? def : v
}

function ctxList(stack, key) {
  return String(ctx(stack, key, ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

class XfmStack extends cdk.Stack {
  constructor(scope, id, props = {}) {
    super(scope, id, props)

    const bucketPrefix = String(ctx(this, 'bucketPrefix', ''))
    const removal =
      String(ctx(this, 'removalPolicy', 'retain')).toLowerCase() === 'destroy'
        ? cdk.RemovalPolicy.DESTROY
        : cdk.RemovalPolicy.RETAIN
    const corsOrigins = ctxList(this, 'corsOrigins')

    // ---------- S3 (private, presigned access only) ----------
    // Deterministic name only when account/region are known (env-agnostic
    // synth produces unresolved tokens, which are not valid bucket names).
    const knownEnv = !cdk.Token.isUnresolved(this.account) && !cdk.Token.isUnresolved(this.region)
    const bucketName = knownEnv
      ? `${bucketPrefix}xfm-files-${this.account}-${this.region}`.toLowerCase().slice(0, 63)
      : undefined

    const bucket = new s3.Bucket(this, 'xfmFiles', {
      ...(bucketName ? { bucketName } : {}),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: removal,
      autoDeleteObjects: removal === cdk.RemovalPolicy.DESTROY,
      // The browser PUTs/GETs presigned URLs directly against S3, so the
      // bucket itself must answer the preflight. Keep it narrow in prod by
      // passing corsOrigins.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: corsOrigins.length ? corsOrigins : ['*'],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag', 'Content-Length', 'Content-Disposition'],
          maxAge: 3000,
        },
      ],
    })

    // ---------- Lambda env ----------
    const apiKey = process.env.XFM_API_KEY || String(ctx(this, 'apiKey', ''))
    const blobAccount = String(ctx(this, 'blobAccount', 'xfm')).toLowerCase()
    const blobKey = process.env.XFM_BLOB_KEY || String(ctx(this, 'blobKey', ''))
    const s3FacadeAccessKey =
      String(ctx(this, 's3FacadeAccessKey', 'xfm')).trim() || 'xfm'
    const s3FacadeSecretKey =
      process.env.XFM_S3_FACADE_SECRET_KEY || String(ctx(this, 's3FacadeSecretKey', ''))
    const s3FacadeRegion =
      String(ctx(this, 's3FacadeRegion', 'us-east-1')).trim() || 'us-east-1'
    const fnEnv = {
      XFM_ENV: String(ctx(this, 'xfmEnv', 'production')),
      XFM_MODE: 's3',
      XFM_S3_BUCKET: bucket.bucketName,
      XFM_S3_PREFIX: 'files/',
      XFM_ROOT: String(ctx(this, 'root', '')),
      XFM_MAX_UPLOAD_MB: String(ctx(this, 'maxUploadMb', '20')),
      XFM_PRESIGN_TTL: String(ctx(this, 'presignTtl', '900')),
      XFM_BLOB_ACCOUNT: blobAccount,
      XFM_S3_FACADE_ACCESS_KEY: s3FacadeAccessKey,
      XFM_S3_FACADE_REGION: s3FacadeRegion,
    }
    if (apiKey) fnEnv.XFM_API_KEY = apiKey
    if (blobKey) fnEnv.XFM_BLOB_KEY = blobKey
    if (s3FacadeSecretKey) fnEnv.XFM_S3_FACADE_SECRET_KEY = s3FacadeSecretKey
    if (corsOrigins.length) fnEnv.XFM_CORS_ORIGINS = corsOrigins.join(',')

    const localEndpoint = String(ctx(this, 'localEndpoint', ''))
    if (localEndpoint) {
      fnEnv.AWS_ENDPOINT_URL = localEndpoint
      fnEnv.XFM_S3_ENDPOINT = localEndpoint
      fnEnv.XFM_S3_FORCE_PATH_STYLE = 'true'
    }

    // ---------- Lambda ----------
    const xfmFn = new lambda.Function(this, 'XfmFunction', {
      description: 'OnMind-XFM file manager API (Hono)',
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'src/lambda.handler',
      code: lambda.Code.fromAsset(REPO_ROOT, {
        exclude: [
          '.git',
          '.github',
          'cdk',
          'test',
          'files',
          '.env',
          '.dev.vars',
          '*.log',
          'bun.lock',
        ],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      environment: fnEnv,
      logGroup: new logs.LogGroup(this, 'XfmLogs', {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: removal,
      }),
    })
    bucket.grantReadWrite(xfmFn)

    // ---------- HTTP API ----------
    const api = new apigwv2.HttpApi(this, 'XfmHttpApi', {
      apiName: `${bucketPrefix}xfm-api`,
      description: 'OnMind-XFM API (files + presigned transfer)',
    })

    const integration = new HttpLambdaIntegration('LambdaIntegration', xfmFn)
    api.addRoutes({ path: '/{proxy+}', methods: [apigwv2.HttpMethod.ANY], integration })
    api.addRoutes({ path: '/', methods: [apigwv2.HttpMethod.ANY], integration })

    // ---------- Outputs ----------
    new cdk.CfnOutput(this, 'ApiEndpoint', { value: api.apiEndpoint })
    new cdk.CfnOutput(this, 'ApiId', { value: api.apiId })
    new cdk.CfnOutput(this, 'FunctionName', { value: xfmFn.functionName })
    new cdk.CfnOutput(this, 'FilesBucket', { value: bucket.bucketName })
  }
}

module.exports = { XfmStack }
