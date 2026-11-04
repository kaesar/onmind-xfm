import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";

// AWS Lambda (Node.js 24): handler `src/lambda.handler`.
// Env: XFM_MODE=s3, XFM_S3_BUCKET, XFM_S3_PREFIX, XFM_API_KEY, AWS_REGION.
// Files mode is not usable on Lambda (read-only filesystem).
const app = createApp(process.env);
export const handler = handle(app);
