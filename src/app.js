// OnMind-XFM HTTP API (Hono).
//
// Auth: `x-api-key` for every API route (when XFM_API_KEY is set), except
// /health, /content, /blob and /s3. /content is protected by an HMAC signature
// because it is called by the browser directly (files mode), exactly like an
// S3 presigned URL would be. /blob enforces Azure Shared Key auth and /s3
// enforces AWS Signature V4 auth.

import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { configFromEnv } from "./config.js";
import { contentDisposition, guessType, safeFilename } from "./content-type.js";
import { baseName, normalizePath, requirePath, XfmError } from "./paths.js";
import { verifyContentSignature } from "./sign.js";
import { createBlobApp } from "./facade/blob/index.js";
import { createS3App } from "./facade/s3/index.js";
import { storageFromConfig } from "./storage/index.js";
import { isDescendant, isInternalPath } from "./storage/listing.js";

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

async function jsonBody(c) {
  try {
    return await c.req.json();
  } catch {
    throw new XfmError("Invalid JSON body.", 400, "bad_request");
  }
}

// Reserved `.xfm-*` entries are internal storage bookkeeping (metadata
// sidecars, block staging); public API paths may never address them.
function publicPath(input) {
  const path = requirePath(input);
  if (isInternalPath(path)) {
    throw new XfmError("Path is reserved.", 400, "invalid_path");
  }
  return path;
}

function queryOf(c) {
  return Object.fromEntries(new URL(c.req.url).searchParams);
}

export function createApp(env = process.env, deps = {}) {
  const cfg = configFromEnv(env);
  const store = deps.storage ?? storageFromConfig(cfg);
  const app = new Hono();

  if (cfg.cors.length) {
    app.use(
      "*",
      cors({
        origin: (origin) => {
          if (cfg.cors.includes("*")) return "*";
          return origin && cfg.cors.includes(origin) ? origin : null;
        },
        allowMethods: ["GET", "HEAD", "PUT", "POST", "DELETE", "OPTIONS"],
        allowHeaders: ["Content-Type", "X-Api-Key", "Authorization"],
        exposeHeaders: ["ETag", "Content-Length", "Content-Disposition"],
        maxAge: 86400,
      }),
    );
  }

  // API key guard (no key configured = open, like XIN/XAR in dev).
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    if (path === "/" || path === "/health" || path === "/content") return next();
    // The Azure Blob and S3 facades have their own protocol authentication.
    if (path === "/blob" || path.startsWith("/blob/")) return next();
    if (path === "/s3" || path.startsWith("/s3/")) return next();
    if (!cfg.apiKey) return next();
    const got = c.req.header("x-api-key") || c.req.header("authorization")?.replace(/^Bearer\s+/i, "") || "";
    if (!safeEqual(got, cfg.apiKey)) {
      return c.json({ error: { code: "forbidden", message: "Invalid API key." } }, 403);
    }
    return next();
  });

  // ---------------- meta ----------------
  app.get("/health", (c) => c.json({ ok: true, env: cfg.env, mode: store.mode }));

  app.get("/", (c) =>
    c.json({
      name: "onmind-xfm",
      ok: true,
      env: cfg.env,
      mode: store.mode,
      root: cfg.root,
      endpoints: [
        "GET /files?path=&cursor=&limit=",
        "GET /files/stat?path=",
        "POST /files/folder { path }",
        "POST /files/move { from, to }",
        "DELETE /files?path=&recursive=",
        "POST /files/upload-url { path, contentType, size }",
        "POST /files/download-url { path, filename? }",
        "GET|PUT /content (signed, files mode)",
        "/blob (Azure Blob Storage protocol)",
        "/s3 (AWS S3 protocol, minimal SDK core)",
      ],
    }),
  );

  app.get("/config", (c) =>
    c.json({
      mode: store.mode,
      root: cfg.root,
      prefix: store.mode === "s3" ? cfg.s3.prefix : "",
      maxUploadMb: Math.round(cfg.maxUploadBytes / 1024 / 1024),
      presignTtl: cfg.presignTtl,
      pageSize: cfg.pageSize,
    }),
  );

  // ---------------- Azure Blob protocol facade ----------------
  app.route("/blob", createBlobApp(cfg, store));

  // ---------------- minimal S3 protocol facade ----------------
  app.route("/s3", createS3App(cfg, store));

  // ---------------- listing ----------------
  app.get("/files", async (c) => {
    const { path } = normalizePath(c.req.query("path") || "");
    const requested = Number(c.req.query("limit") || cfg.pageSize);
    const limit = Math.min(Math.max(Number.isFinite(requested) ? requested : cfg.pageSize, 1), 1000);
    const listing = await store.list(path, { cursor: c.req.query("cursor") || "", limit });
    return c.json({ path, ...listing });
  });

  app.get("/files/stat", async (c) => {
    const path = publicPath(c.req.query("path"));
    const item = await store.stat(path);
    if (!item) return c.json({ error: { code: "not_found", message: "Not found." } }, 404);
    return c.json({ item });
  });

  // ---------------- mutations ----------------
  app.post("/files/folder", async (c) => {
    const data = await jsonBody(c);
    const path = publicPath(data.path);
    if (await store.stat(path)) {
      return c.json({ error: { code: "conflict", message: "Path already exists." } }, 409);
    }
    const folder = await store.mkdir(path);
    return c.json({ folder }, 201);
  });

  app.post("/files/move", async (c) => {
    const data = await jsonBody(c);
    const from = publicPath(data.from);
    const to = publicPath(data.to);
    if (from === to) throw new XfmError("Source and destination are the same.", 400, "bad_request");

    const source = await store.stat(from);
    if (!source) {
      return c.json({ error: { code: "not_found", message: "Source not found." } }, 404);
    }
    if (isDescendant(from, to)) {
      throw new XfmError("Cannot move a path into itself.", 400, "invalid_path");
    }

    const existing = await store.stat(to);
    if (existing) {
      if (data.overwrite !== true || existing.isFolder) {
        return c.json({ error: { code: "conflict", message: "Destination already exists." } }, 409);
      }
      await store.remove(to, { recursive: false });
    }

    const moved = await store.move(from, to);
    return c.json({ ...moved });
  });

  app.delete("/files", async (c) => {
    const path = publicPath(c.req.query("path"));
    const recursive = String(c.req.query("recursive") || "") === "true";
    await store.remove(path, { recursive });
    return c.body(null, 204);
  });

  // ---------------- direct transfer ----------------
  app.post("/files/upload-url", async (c) => {
    const data = await jsonBody(c);
    const path = publicPath(data.path);
    const contentType = String(data.contentType || guessType(path));
    const size =
      data.size === undefined || data.size === null || data.size === ""
        ? null
        : Number(data.size);

    if (size !== null && (!Number.isFinite(size) || size < 0)) {
      throw new XfmError("Invalid size.", 400, "bad_request");
    }
    if (size !== null && size > cfg.maxUploadBytes) {
      throw new XfmError(
        `File exceeds the ${Math.round(cfg.maxUploadBytes / 1024 / 1024)} MB limit.`,
        413,
        "too_large",
      );
    }

    const signed = await store.presignPut(path, {
      contentType,
      size,
      expiresIn: cfg.presignTtl,
    });
    return c.json({ ...signed, path });
  });

  app.post("/files/download-url", async (c) => {
    const data = await jsonBody(c);
    const path = publicPath(data.path);
    const item = await store.stat(path);
    if (!item) return c.json({ error: { code: "not_found", message: "Not found." } }, 404);
    if (item.isFolder) throw new XfmError("Folders cannot be downloaded.", 400, "is_folder");

    const download = safeFilename(data.filename || baseName(path));
    const contentType = item.contentType || guessType(path);
    const signed = await store.presignGet(path, {
      download,
      contentType,
      expiresIn: cfg.presignTtl,
    });
    return c.json({ ...signed, path, filename: download });
  });

  // ---------------- signed content (files mode) ----------------
  app.get("/content", async (c) => {
    if (cfg.mode !== "files") {
      throw new XfmError("Content endpoint is only available in files mode.", 400, "unsupported");
    }
    const query = queryOf(c);
    if (query.op !== "get") throw new XfmError("Invalid signed URL.", 403, "forbidden");
    const path = publicPath(query.path);
    verifyContentSignature(cfg.secret, { ...query, path });

    const item = await store.read(path);
    if (!item) return c.json({ error: { code: "not_found", message: "Not found." } }, 404);

    return c.body(Readable.toWeb(item.stream), 200, {
      "Content-Type": guessType(path),
      "Content-Disposition": contentDisposition(query.download || baseName(path)),
      "Content-Length": String(item.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });

  app.put("/content", async (c) => {
    if (cfg.mode !== "files") {
      throw new XfmError("Content endpoint is only available in files mode.", 400, "unsupported");
    }
    const query = queryOf(c);
    if (query.op !== "put") throw new XfmError("Invalid signed URL.", 403, "forbidden");
    const path = publicPath(query.path);
    verifyContentSignature(cfg.secret, { ...query, path });

    const size = query.size === undefined || query.size === "" ? null : Number(query.size);
    if (size !== null && (!Number.isFinite(size) || size < 0)) {
      throw new XfmError("Invalid size.", 400, "bad_request");
    }
    if (size !== null && size > cfg.maxUploadBytes) {
      throw new XfmError(
        `File exceeds the ${Math.round(cfg.maxUploadBytes / 1024 / 1024)} MB limit.`,
        413,
        "too_large",
      );
    }

    const written = await store.write(path, c.req.raw.body, {
      size,
      max: cfg.maxUploadBytes,
    });
    return c.json({ path: written.path, size: written.size }, 201);
  });

  // ---------------- errors ----------------
  app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found." } }, 404));

  app.onError((error, c) => {
    if (error instanceof XfmError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status);
    }
    console.error("[xfm] unhandled:", error);
    return c.json({ error: { code: "internal_error", message: "Internal server error." } }, 500);
  });

  return app;
}
