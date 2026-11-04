// HMAC-signed URLs for files mode.
//
// S3 mode uses real presigned URLs. Files mode has no S3, so XFM signs its own
// /content URLs with the same shape (URL + method + expiry) so the browser and
// the ops UI do not need a special case. The signature binds operation, path,
// expiry, content type, size and download name.

import { createHmac, timingSafeEqual } from "node:crypto";
import { XfmError } from "./paths.js";

function payload({ op, path, exp, type, size, download }) {
  const length = size === null || size === undefined || size === "" ? "" : String(size);
  return ["v1", op, path, String(exp), type || "", length, download || ""].join("\n");
}

function sign(secret, message) {
  return createHmac("sha256", secret).update(message).digest("base64url");
}

export function signedContentUrl(base, secret, options) {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = Math.max(30, Number(options.expiresIn) || 900);
  const exp = now + expiresIn;
  const message = payload({ ...options, exp });

  const url = new URL(`${String(base).replace(/\/+$/, "")}/content`);
  url.searchParams.set("path", options.path);
  url.searchParams.set("op", options.op);
  url.searchParams.set("exp", String(exp));
  if (options.type) url.searchParams.set("type", options.type);
  if (options.size !== null && options.size !== undefined && options.size !== "") {
    url.searchParams.set("size", String(options.size));
  }
  if (options.download) url.searchParams.set("download", options.download);
  url.searchParams.set("sig", sign(secret, message));

  return { url: url.toString(), expiresIn };
}

export function verifyContentSignature(secret, query) {
  const exp = Number(query.exp);
  if (!Number.isFinite(exp)) {
    throw new XfmError("Invalid signed URL.", 403, "forbidden");
  }
  if (exp < Math.floor(Date.now() / 1000)) {
    throw new XfmError("Signed URL expired.", 403, "expired");
  }

  const expected = Buffer.from(
    sign(
      secret,
      payload({
        op: query.op,
        path: query.path,
        exp,
        type: query.type,
        size: query.size,
        download: query.download,
      }),
    ),
    "base64url",
  );
  const got = Buffer.from(String(query.sig || ""), "base64url");
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
    throw new XfmError("Invalid signed URL.", 403, "forbidden");
  }
  return true;
}
