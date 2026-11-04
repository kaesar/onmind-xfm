import { createApp } from "./app.js";

// Local development entrypoint (Bun).
// Usage: `bun src/dev.js` (or `bun run dev`). Listens on PORT || 8793.
const app = createApp(process.env);
const port = Number(process.env.PORT || 8793);

const server = Bun.serve({
  port,
  fetch: app.fetch,
  idleTimeout: 120,
  development: true,
});

console.log(`[xfm] listening on http://localhost:${server.port}`);
console.log(`[xfm] mode: ${process.env.XFM_MODE || "files"}`);
console.log(`[xfm] root: ${process.env.XFM_ROOT || "/"} (data: ${process.env.XFM_DATA_DIR || "./files"})`);
if (!process.env.XFM_SECRET) {
  console.log("[xfm] XFM_SECRET not set: signed URLs use an ephemeral secret (fine for dev)");
}
