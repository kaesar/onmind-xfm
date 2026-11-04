import { createApp } from "./app.js";

// Worker-style entrypoint (same shape as onmind-xin / onmind-xid).
// Local: dev.js consumes it via Bun.serve. Lambda: see src/lambda.js.
const app = createApp(process.env);

export default { fetch: app.fetch };
export { app };
