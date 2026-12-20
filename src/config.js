// Runtime configuration for OnMind-XFM. Everything is env-driven so the same
// build runs on Bun (local/container) and on AWS Lambda.
//
// Mode:
//   files -> local filesystem under XFM_DATA_DIR (dev/container)
//   s3    -> S3 bucket + prefix (Lambda / cloud)
// On Lambda the default is s3 because the filesystem is read-only.

import { normalizePath } from "./paths.js";

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function list(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isLambda(env) {
  return !!(env.AWS_LAMBDA_FUNCTION_NAME || env.AWS_EXECUTION_ENV);
}

function randomHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function configFromEnv(env = process.env) {
  const lambda = isLambda(env);
  const envName = String(env.XFM_ENV || (lambda ? "production" : "dev"));
  const mode = String(env.XFM_MODE || (lambda ? "s3" : "files")).toLowerCase();
  if (mode !== "files" && mode !== "s3") {
    throw new Error(`xfm: unknown XFM_MODE=${JSON.stringify(env.XFM_MODE)} (use "files" or "s3")`);
  }

  const root = normalizePath(env.XFM_ROOT || "").path;
  const secret = String(env.XFM_SECRET || "");
  if (mode === "files" && !secret && envName !== "dev") {
    throw new Error("xfm: files mode requires XFM_SECRET outside dev");
  }

  const blobAccount = String(env.XFM_BLOB_ACCOUNT || "xfm").toLowerCase();
  const blobKey = String(env.XFM_BLOB_KEY || "");
  if (envName !== "dev" && !blobKey) {
    throw new Error("xfm: Azure Blob facade requires XFM_BLOB_KEY outside dev");
  }

  const s3FacadeAccessKey = String(env.XFM_S3_FACADE_ACCESS_KEY || "xfm").trim() || "xfm";
  const s3FacadeSecretKey = String(env.XFM_S3_FACADE_SECRET_KEY || "");
  if (envName !== "dev" && !s3FacadeSecretKey) {
    throw new Error("xfm: S3 facade requires XFM_S3_FACADE_SECRET_KEY outside dev");
  }
  const s3FacadeRegion = String(env.XFM_S3_FACADE_REGION || "us-east-1").trim() || "us-east-1";

  const defaultOrigins =
    envName === "dev" ? "http://localhost:4200,http://localhost:3000" : "";
  const cors = list(env.XFM_CORS_ORIGINS ?? defaultOrigins);
  const port = Number(env.PORT || 8793);

  return {
    env: envName,
    mode,
    lambda,
    port,
    apiKey: String(env.XFM_API_KEY || ""),
    secret: secret || (mode === "files" ? randomHex() : ""),
    publicUrl: trimSlash(env.XFM_PUBLIC_URL || `http://localhost:${port}`),
    root,
    maxUploadBytes: num(env.XFM_MAX_UPLOAD_MB, 20) * 1024 * 1024,
    presignTtl: num(env.XFM_PRESIGN_TTL, 900),
    pageSize: num(env.XFM_PAGE_SIZE, 200),
    cors,
    blob: {
      account: blobAccount,
      key: blobKey,
      requireAuth: Boolean(blobKey) || envName !== "dev",
    },
    s3Facade: {
      accessKey: s3FacadeAccessKey,
      secretKey: s3FacadeSecretKey,
      region: s3FacadeRegion,
      requireAuth: Boolean(s3FacadeSecretKey) || envName !== "dev",
    },
    files: {
      dir: String(env.XFM_DATA_DIR || "./files"),
      hideDotFiles: bool(env.XFM_HIDE_DOTFILES, false),
    },
    s3: {
      bucket: String(env.XFM_S3_BUCKET || ""),
      prefix: normalizePath(env.XFM_S3_PREFIX || "", { allowRoot: true }).path,
      region: String(env.XFM_S3_REGION || env.AWS_REGION || "us-east-1"),
      endpoint: String(env.XFM_S3_ENDPOINT || env.AWS_ENDPOINT_URL || ""),
      forcePathStyle: bool(env.XFM_S3_FORCE_PATH_STYLE, !!env.XFM_S3_ENDPOINT || !!env.AWS_ENDPOINT_URL),
    },
  };
}
