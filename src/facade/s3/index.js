// Minimal S3-compatible protocol facade mounted at /s3.
//
// Scope (MVP): path-style addressing (use forcePathStyle in the SDK), header
// SigV4 auth, buckets as top-level folders, and simple object operations with
// in-memory bodies: buckets, ListObjectsV2, Put/Get/Head/Copy/Delete object,
// range reads, object metadata and DeleteObjects.
//
// Out of scope for now: aws-chunked/streaming uploads, multipart uploads,
// presigned URLs, ListObjects V1, virtual-hosted buckets, versioning, ACLs,
// policies, tagging and other subresources. Unsupported features return an S3
// XML error instead of silently pretending to work.

import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { normalizePath, XfmError } from "../../paths.js";
import { isInternalPath } from "../../storage/listing.js";
import { verifySigV4, S3AuthError } from "./auth.js";

const XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";
const MAX_KEYS = 1000;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

class S3Error extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = "S3Error";
    this.code = code;
    this.status = status;
  }
}

function xmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function xmlUnescape(value) {
  return String(value ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function baseHeaders(c, extra = {}) {
  return {
    "x-amz-request-id": randomUUID(),
    "x-amz-id-2": randomUUID(),
    date: new Date().toUTCString(),
    ...extra,
  };
}

function xmlResponse(c, body, status = 200, extra = {}) {
  const document = body.startsWith("<?xml")
    ? body
    : `<?xml version="1.0" encoding="UTF-8"?>${body}`;
  return new Response(document, {
    status,
    headers: baseHeaders(c, { "content-type": "application/xml", ...extra }),
  });
}

function errorResponse(c, error) {
  const status = error.status || 500;
  const code = error.code || "InternalError";
  const headers = baseHeaders(c, {
    "content-type": "application/xml",
    "x-amz-error-code": code,
  });
  if (c.req.method === "HEAD" || status === 304 || status === 204) {
    return new Response(null, { status, headers });
  }
  const requestId = headers["x-amz-request-id"];
  const resource = new URL(c.req.url).pathname;
  const body =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<Error><Code>${xmlEscape(code)}</Code>` +
    `<Message>${xmlEscape(error.message || code)}</Message>` +
    `<Resource>${xmlEscape(resource)}</Resource>` +
    `<RequestId>${xmlEscape(requestId)}</RequestId></Error>`;
  return new Response(body, { status, headers });
}

function mappedError(error) {
  if (error instanceof S3Error) return error;
  if (error instanceof S3AuthError) return new S3Error(error.code, error.status, error.message);
  if (error instanceof XfmError) {
    switch (error.code) {
      case "too_large":
        return new S3Error("EntityTooLarge", 413, error.message);
      case "invalid_range":
        return new S3Error("InvalidRange", 416, error.message);
      case "not_empty":
        return new S3Error("BucketNotEmpty", 409, error.message);
      case "not_found":
        return new S3Error("NoSuchKey", 404, error.message);
      case "invalid_path":
      case "invalid_name":
        return new S3Error("InvalidArgument", 400, error.message);
      case "too_many_objects":
        return new S3Error("InvalidArgument", 400, error.message);
      default:
        return new S3Error("InternalError", error.status || 500, error.message);
    }
  }
  console.error("[xfm] s3 facade unhandled:", error);
  return new S3Error("InternalError", 500, "Internal server error.");
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new S3Error("InvalidURI", 400, "The request URI is invalid.");
  }
}

function parseTarget(c) {
  const pathname = new URL(c.req.url).pathname;
  let rest = pathname;
  if (rest === "/s3") rest = "";
  else if (rest.startsWith("/s3/")) rest = rest.slice(4);
  else {
    const marker = rest.indexOf("/s3/");
    rest = marker >= 0 ? rest.slice(marker + 4) : rest.replace(/^\/+/, "");
  }
  if (!rest) return { bucket: null, key: null };

  const parts = rest.split("/");
  const bucket = decodeSegment(parts[0]);
  if (!bucket) return { bucket: null, key: null };
  if (parts.length === 1) return { bucket, key: null };

  const keyRaw = parts.slice(1).join("/");
  if (!keyRaw) return { bucket, key: null };
  if (keyRaw.endsWith("/")) {
    throw new S3Error(
      "InvalidArgument",
      400,
      "Keys ending with / are not supported by the minimal S3 facade.",
    );
  }
  return { bucket, key: keyRaw.split("/").map(decodeSegment).join("/") };
}

function validBucketName(name) {
  return (
    BUCKET_RE.test(name) &&
    !name.includes("..") &&
    !name.includes(".-") &&
    !name.includes("-.") &&
    !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(name)
  );
}

function requireBucketName(name) {
  if (!validBucketName(name)) {
    throw new S3Error(
      "InvalidBucketName",
      400,
      "The specified bucket is not valid.",
    );
  }
  return name;
}

function objectPath(bucket, key) {
  const normalized = normalizePath(key, { allowRoot: false });
  if (normalized.folder) {
    throw new S3Error(
      "InvalidArgument",
      400,
      "Keys ending with / are not supported by the minimal S3 facade.",
    );
  }
  if (!normalized.path || isInternalPath(normalized.path)) {
    throw new S3Error("InvalidArgument", 400, "The specified key is reserved or invalid.");
  }
  return `${bucket}/${normalized.path}`;
}

async function ensureBucket(store, bucket) {
  requireBucketName(bucket);
  const item = await store.stat(bucket);
  if (!item || !item.isFolder) {
    throw new S3Error("NoSuchBucket", 404, "The specified bucket does not exist.");
  }
  return item;
}

function quoteEtag(value) {
  const clean = String(value || "").replaceAll('"', "");
  return clean ? `"${clean}"` : "";
}

function isoDate(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function httpDate(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toUTCString() : date.toUTCString();
}

function metadataFromHeaders(headers) {
  const out = {};
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-amz-meta-")) out[lower.slice(11)] = String(value);
  }
  return out;
}

function metadataHeaders(metadata) {
  const out = {};
  for (const [key, value] of Object.entries(metadata || {})) {
    out[`x-amz-meta-${String(key).toLowerCase()}`] = String(value);
  }
  return out;
}

function objectHeaders(c, item, extra = {}) {
  const etag = quoteEtag(item.etag);
  return baseHeaders(c, {
    "accept-ranges": "bytes",
    "content-length": String(item.size),
    "content-type": item.contentType || "application/octet-stream",
    "last-modified": httpDate(item.lastModified),
    ...(etag ? { etag } : {}),
    ...metadataHeaders(item.metadata),
    ...extra,
  });
}

function rejectUnsupportedQuery(query, allowed = []) {
  const allowedSet = new Set(["x-id", ...allowed]);
  for (const key of query.keys()) {
    if (!allowedSet.has(key)) {
      throw new S3Error(
        "NotImplemented",
        501,
        `Query parameter '${key}' is not supported by the minimal S3 facade.`,
      );
    }
  }
}

function assertPlainPayload(c, auth) {
  const encoding = String(c.req.header("content-encoding") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase());
  const payloadHash = String(
    c.req.header("x-amz-content-sha256") || auth?.payloadHash || "",
  );
  if (encoding.includes("aws-chunked") || payloadHash.startsWith("STREAMING-")) {
    throw new S3Error(
      "NotImplemented",
      501,
      "Streaming aws-chunked payloads are not supported by the minimal S3 facade.",
    );
  }
}

async function readBody(c, cfg, auth) {
  assertPlainPayload(c, auth);
  const declared = c.req.header("content-length");
  if (declared !== undefined && declared !== "") {
    const size = Number(declared);
    if (!Number.isInteger(size) || size < 0) {
      throw new S3Error("InvalidArgument", 400, "Invalid Content-Length header.");
    }
    if (size > cfg.maxUploadBytes) {
      throw new S3Error("EntityTooLarge", 413, "Your proposed upload exceeds the maximum allowed object size.");
    }
  }
  const buffer = Buffer.from(await c.req.raw.arrayBuffer());
  if (buffer.length > cfg.maxUploadBytes) {
    throw new S3Error("EntityTooLarge", 413, "Your proposed upload exceeds the maximum allowed object size.");
  }
  if (auth && auth.payloadHash !== "UNSIGNED-PAYLOAD") {
    const digest = createHash("sha256").update(buffer).digest("hex");
    if (digest !== auth.payloadHash.toLowerCase()) {
      throw new S3Error(
        "XAmzContentSHA256Mismatch",
        400,
        "The provided 'x-amz-content-sha256' header does not match what was computed.",
      );
    }
  }
  return buffer;
}

function etagMatches(header, value) {
  if (!header) return false;
  const clean = String(value || "").replaceAll('"', "");
  return String(header)
    .split(",")
    .map((part) => part.trim().replaceAll('"', ""))
    .some((part) => part === "*" || part === clean);
}

function checkReadConditions(c, item) {
  const ifMatch = c.req.header("if-match");
  if (ifMatch && !etagMatches(ifMatch, item.etag)) {
    throw new S3Error("PreconditionFailed", 412, "At least one of the pre-conditions you specified did not hold.");
  }
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && etagMatches(ifNoneMatch, item.etag)) {
    throw new S3Error("NotModified", 304, "Not Modified");
  }
  const modified = new Date(item.lastModified || 0).getTime();
  const ifModifiedSince = c.req.header("if-modified-since");
  if (ifModifiedSince && Number.isFinite(modified)) {
    const since = new Date(ifModifiedSince).getTime();
    if (Number.isFinite(since) && modified <= since) {
      throw new S3Error("NotModified", 304, "Not Modified");
    }
  }
  const ifUnmodifiedSince = c.req.header("if-unmodified-since");
  if (ifUnmodifiedSince && Number.isFinite(modified)) {
    const since = new Date(ifUnmodifiedSince).getTime();
    if (Number.isFinite(since) && modified > since) {
      throw new S3Error("PreconditionFailed", 412, "At least one of the pre-conditions you specified did not hold.");
    }
  }
}

function checkWriteConditions(c, item) {
  const ifMatch = c.req.header("if-match");
  if (ifMatch && (!item || !etagMatches(ifMatch, item.etag))) {
    throw new S3Error("PreconditionFailed", 412, "At least one of the pre-conditions you specified did not hold.");
  }
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && item && etagMatches(ifNoneMatch, item.etag)) {
    throw new S3Error("PreconditionFailed", 412, "At least one of the pre-conditions you specified did not hold.");
  }
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) {
    throw new S3Error("InvalidRange", 416, "The requested range is not satisfiable.");
  }
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) {
      throw new S3Error("InvalidRange", 416, "The requested range is not satisfiable.");
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start >= size || end < start) {
      throw new S3Error("InvalidRange", 416, "The requested range is not satisfiable.");
    }
  }
  return { start, end: Math.min(end, size - 1) };
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function parseCopySource(value) {
  let raw = String(value || "").trim();
  if (!raw) throw new S3Error("InvalidArgument", 400, "x-amz-copy-source is required.");
  const question = raw.indexOf("?");
  if (question >= 0) raw = raw.slice(0, question);
  raw = raw.replace(/^\/+/, "");
  const slash = raw.indexOf("/");
  if (slash < 0) {
    throw new S3Error("InvalidArgument", 400, "x-amz-copy-source is invalid.");
  }
  const bucket = decodeSegment(raw.slice(0, slash));
  const key = raw.slice(slash + 1).split("/").map(decodeSegment).join("/");
  return { bucket, key };
}

function encodeToken(name) {
  return Buffer.from(String(name), "utf8").toString("base64");
}

function decodeToken(value) {
  if (!value) return "";
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    throw new S3Error("InvalidArgument", 400, "The continuation token provided is incorrect.");
  }
}

function parseMaxKeys(query) {
  const raw = query.get("max-keys");
  if (raw === null || raw === "") return MAX_KEYS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new S3Error("InvalidArgument", 400, "Argument maxKeys must be an integer between 0 and 2147483647.");
  }
  return Math.min(value, MAX_KEYS);
}

function parseDeleteObjects(xmlBody) {
  const keys = [];
  const re = /<Object>\s*<Key>([\s\S]*?)<\/Key>\s*<\/Object>/gi;
  let match;
  while ((match = re.exec(String(xmlBody)))) keys.push(xmlUnescape(match[1]));
  if (!keys.length) {
    throw new S3Error("MalformedXML", 400, "The XML you provided was not well-formed or did not validate against our published schema.");
  }
  const quietMatch = /<Quiet>\s*(true|false)\s*<\/Quiet>/i.exec(String(xmlBody));
  return { keys, quiet: quietMatch ? quietMatch[1].toLowerCase() === "true" : false };
}

function serviceXml(c, buckets) {
  const items = buckets
    .map(
      (bucket) =>
        `<Bucket><Name>${xmlEscape(bucket.name)}</Name>` +
        `<CreationDate>${xmlEscape(bucket.creationDate)}</CreationDate></Bucket>`,
    )
    .join("");
  return xmlResponse(
    c,
    `<ListAllMyBucketsResult xmlns="${XMLNS}">` +
      `<Owner><ID>xfm</ID><DisplayName>xfm</DisplayName></Owner>` +
      `<Buckets>${items}</Buckets>` +
      `</ListAllMyBucketsResult>`,
  );
}

function listObjectsXml(c, bucket, query, entries, marker, next) {
  const prefix = query.get("prefix") || "";
  const delimiter = query.get("delimiter") || "";
  const maxKeys = parseMaxKeys(query);
  const contents = [];
  const prefixes = [];
  for (const entry of entries) {
    if (entry.type === "prefix") {
      prefixes.push(`<CommonPrefixes><Prefix>${xmlEscape(entry.name)}</Prefix></CommonPrefixes>`);
    } else {
      const etag = quoteEtag(entry.entry.etag);
      contents.push(
        `<Contents>` +
          `<Key>${xmlEscape(entry.name)}</Key>` +
          `<LastModified>${xmlEscape(isoDate(entry.entry.lastModified))}</LastModified>` +
          (etag ? `<ETag>${xmlEscape(etag)}</ETag>` : "<ETag />") +
          `<Size>${entry.entry.size}</Size>` +
          `<StorageClass>STANDARD</StorageClass>` +
          `</Contents>`,
      );
    }
  }
  const startAfter = query.get("start-after");
  const body =
    `<ListBucketResult xmlns="${XMLNS}">` +
    `<Name>${xmlEscape(bucket)}</Name>` +
    `<Prefix>${xmlEscape(prefix)}</Prefix>` +
    `<KeyCount>${entries.length}</KeyCount>` +
    `<MaxKeys>${maxKeys}</MaxKeys>` +
    (delimiter ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : "") +
    `<IsTruncated>${next ? "true" : "false"}</IsTruncated>` +
    (marker ? `<ContinuationToken>${xmlEscape(marker)}</ContinuationToken>` : "") +
    (startAfter && !marker ? `<StartAfter>${xmlEscape(startAfter)}</StartAfter>` : "") +
    (next ? `<NextContinuationToken>${xmlEscape(next)}</NextContinuationToken>` : "") +
    contents.join("") +
    prefixes.join("") +
    `</ListBucketResult>`;
  return xmlResponse(c, body);
}

function copyResultXml(c, item) {
  const etag = quoteEtag(item.etag);
  return xmlResponse(
    c,
    `<CopyObjectResult xmlns="${XMLNS}">` +
      `<ETag>${xmlEscape(etag)}</ETag>` +
      `<LastModified>${xmlEscape(isoDate(item.lastModified))}</LastModified>` +
      `</CopyObjectResult>`,
  );
}

export function createS3App(cfg, store) {
  const app = new Hono();
  const facade = cfg.s3Facade;

  app.use("*", async (c, next) => {
    const query = new URL(c.req.url).searchParams;
    if (query.has("X-Amz-Signature") || query.has("X-Amz-Algorithm")) {
      throw new S3Error(
        "NotImplemented",
        501,
        "Presigned URLs are not supported by the minimal S3 facade.",
      );
    }
    if (facade.requireAuth) {
      const auth = verifySigV4({
        method: c.req.method,
        url: new URL(c.req.url),
        headers: c.req.raw.headers,
        accessKey: facade.accessKey,
        secretKey: facade.secretKey,
        region: facade.region,
      });
      c.set("s3auth", auth);
    } else {
      c.set("s3auth", null);
    }
    return next();
  });

  app.all("*", async (c) => {
    const auth = c.get("s3auth");
    const { bucket, key } = parseTarget(c);
    const method = c.req.method;
    const query = new URL(c.req.url).searchParams;

    if (bucket === null) {
      return handleService(c, method, query);
    }

    if (key === null) {
      return handleBucket(c, method, query, bucket, auth);
    }

    return handleObject(c, method, query, bucket, key, auth);
  });

  async function handleService(c, method, query) {
    rejectUnsupportedQuery(query);
    if (method !== "GET") {
      throw new S3Error("MethodNotAllowed", 405, "The specified method is not allowed against this resource.");
    }
    const folders = [];
    let cursor = "";
    do {
      const page = await store.list("", { cursor, limit: 1000 });
      folders.push(...page.folders);
      cursor = page.next || "";
    } while (cursor);

    const names = [...new Set(folders.map((folder) => folder.name))]
      .filter(validBucketName)
      .sort();
    const buckets = [];
    for (const name of names) {
      const item = await store.stat(name);
      if (!item || !item.isFolder) continue;
      buckets.push({ name, creationDate: isoDate(item.lastModified) });
    }
    return serviceXml(c, buckets);
  }

  async function handleBucket(c, method, query, bucket, auth) {
    requireBucketName(bucket);

    if (method === "PUT") {
      rejectUnsupportedQuery(query);
      const existing = await store.stat(bucket);
      if (existing) {
        throw new S3Error("BucketAlreadyOwnedByYou", 409, "Your previous request to create the named bucket succeeded and you already own it.");
      }
      await readBody(c, cfg, auth);
      await store.mkdir(bucket);
      return new Response(null, {
        status: 200,
        headers: baseHeaders(c, { location: `/${bucket}`, "x-amz-bucket-region": facade.region }),
      });
    }

    if (method === "HEAD") {
      rejectUnsupportedQuery(query);
      await ensureBucket(store, bucket);
      return new Response(null, {
        status: 200,
        headers: baseHeaders(c, { "x-amz-bucket-region": facade.region }),
      });
    }

    if (method === "DELETE") {
      rejectUnsupportedQuery(query);
      await ensureBucket(store, bucket);
      // In files mode, deleting objects can leave empty folders behind; in
      // S3 semantics a bucket is empty when it has no objects.
      const objects = await store.listFlat(`${bucket}/`);
      if (objects.length > 0) {
        throw new S3Error("BucketNotEmpty", 409, "The bucket you tried to delete is not empty.");
      }
      await store.remove(bucket, { recursive: true });
      return new Response(null, { status: 204, headers: baseHeaders(c) });
    }

    if (method === "GET") {
      if (query.has("list-type")) {
        if (query.get("list-type") !== "2") {
          throw new S3Error("InvalidArgument", 400, "Invalid list-type; only list-type=2 is supported.");
        }
        rejectUnsupportedQuery(query, [
          "list-type",
          "prefix",
          "delimiter",
          "max-keys",
          "continuation-token",
          "start-after",
          "fetch-owner",
          "encoding-type",
        ]);
        return listObjects(c, bucket, query);
      }
      if ([...query.keys()].some((name) => name !== "x-id")) {
        rejectUnsupportedQuery(query);
      }
      throw new S3Error(
        "NotImplemented",
        501,
        "ListObjects V1 and bucket subresources are not supported by the minimal S3 facade; use list-type=2.",
      );
    }

    if (method === "POST") {
      if (!query.has("delete")) {
        rejectUnsupportedQuery(query);
        throw new S3Error("NotImplemented", 501, "This bucket operation is not supported by the minimal S3 facade.");
      }
      rejectUnsupportedQuery(query, ["delete"]);
      await ensureBucket(store, bucket);
      const body = await readBody(c, cfg, auth);
      const { keys, quiet } = parseDeleteObjects(body.toString("utf8"));
      return deleteObjects(c, bucket, keys, quiet);
    }

    throw new S3Error("MethodNotAllowed", 405, "The specified method is not allowed against this resource.");
  }

  async function listObjects(c, bucket, query) {
    await ensureBucket(store, bucket);
    const prefix = query.get("prefix") || "";
    const delimiter = query.get("delimiter") || "";
    const token = query.get("continuation-token");
    const marker = decodeToken(token || "");
    const startAfter = query.get("start-after") || "";
    const maxKeys = parseMaxKeys(query);

    const flat = await store.listFlat(`${bucket}/${prefix}`);
    const entries = [];
    const seenPrefixes = new Set();
    for (const item of flat) {
      if (!item.path.startsWith(`${bucket}/`)) continue;
      const name = item.path.slice(bucket.length + 1);
      if (!name.startsWith(prefix)) continue;
      if (delimiter) {
        const rest = name.slice(prefix.length);
        const index = rest.indexOf(delimiter);
        if (index >= 0) {
          const common = prefix + rest.slice(0, index + delimiter.length);
          if (!seenPrefixes.has(common)) {
            seenPrefixes.add(common);
            entries.push({ type: "prefix", name: common });
          }
          continue;
        }
      }
      entries.push({ type: "object", name, entry: item });
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    const after = token ? marker : startAfter;
    const filtered = after ? entries.filter((entry) => entry.name > after) : entries;
    const page = filtered.slice(0, maxKeys);
    const next =
      filtered.length > maxKeys && page.length > 0 ? encodeToken(page[page.length - 1].name) : "";
    return listObjectsXml(c, bucket, query, page, token || "", next);
  }

  async function deleteObjects(c, bucket, keys, quiet) {
    const deleted = [];
    const errors = [];
    for (const key of keys) {
      try {
        const path = objectPath(bucket, key);
        const item = await store.stat(path);
        if (item && !item.isFolder) await store.remove(path, { recursive: false });
        if (!quiet) deleted.push(`<Deleted><Key>${xmlEscape(key)}</Key></Deleted>`);
      } catch (error) {
        const mapped = mappedError(error);
        errors.push(
          `<Error><Key>${xmlEscape(key)}</Key>` +
            `<Code>${xmlEscape(mapped.code)}</Code>` +
            `<Message>${xmlEscape(mapped.message)}</Message></Error>`,
        );
      }
    }
    return xmlResponse(
      c,
      `<DeleteResult xmlns="${XMLNS}">${deleted.join("")}${errors.join("")}</DeleteResult>`,
    );
  }

  async function handleObject(c, method, query, bucket, key, auth) {
    requireBucketName(bucket);
    rejectUnsupportedQuery(query);

    if (method === "PUT") {
      if (c.req.header("x-amz-copy-source")) {
        const body = await readBody(c, cfg, auth);
        if (body.length > 0) {
          throw new S3Error("InvalidRequest", 400, "CopyObject does not accept a request body.");
        }
        return copyObject(c, bucket, key);
      }
      return putObject(c, bucket, key, auth);
    }
    if (method === "GET" || method === "HEAD") return getObject(c, bucket, key, method);
    if (method === "DELETE") return deleteObject(c, bucket, key);
    throw new S3Error("MethodNotAllowed", 405, "The specified method is not allowed against this resource.");
  }

  async function putObject(c, bucket, key, auth) {
    await ensureBucket(store, bucket);
    const path = objectPath(bucket, key);
    const existing = await store.stat(path);
    if (existing?.isFolder) {
      throw new S3Error("InvalidRequest", 400, "The object key conflicts with an existing folder.");
    }
    checkWriteConditions(c, existing);
    const body = await readBody(c, cfg, auth);
    await store.write(path, body, {
      size: body.length,
      max: cfg.maxUploadBytes,
      contentType: c.req.header("content-type") || "application/octet-stream",
      metadata: metadataFromHeaders(c.req.raw.headers),
    });
    const updated = await store.stat(path);
    const etag = quoteEtag(updated?.etag);
    return new Response(null, {
      status: 200,
      headers: baseHeaders(c, {
        ...(etag ? { etag } : {}),
        ...(updated ? metadataHeaders(updated.metadata) : {}),
      }),
    });
  }

  async function getObject(c, bucket, key, method) {
    await ensureBucket(store, bucket);
    const path = objectPath(bucket, key);
    const item = await store.stat(path);
    if (!item || item.isFolder) {
      throw new S3Error("NoSuchKey", 404, "The specified key does not exist.");
    }
    checkReadConditions(c, item);
    const range = parseRange(c.req.header("range"), item.size);
    const headers = objectHeaders(c, item, range ? {
      "content-range": `bytes ${range.start}-${range.end}/${item.size}`,
      "content-length": String(range.end - range.start + 1),
    } : {});
    if (method === "HEAD") {
      return new Response(null, { status: range ? 206 : 200, headers });
    }
    const part = await store.read(path, range || {});
    if (!part) throw new S3Error("NoSuchKey", 404, "The specified key does not exist.");
    const body = await collectStream(part.stream);
    headers["content-length"] = String(body.length);
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  async function copyObject(c, bucket, key) {
    await ensureBucket(store, bucket);
    const destination = objectPath(bucket, key);
    const existing = await store.stat(destination);
    if (existing?.isFolder) {
      throw new S3Error("InvalidRequest", 400, "The object key conflicts with an existing folder.");
    }
    checkWriteConditions(c, existing);

    const source = parseCopySource(c.req.header("x-amz-copy-source"));
    await ensureBucket(store, source.bucket);
    const sourcePath = objectPath(source.bucket, source.key);
    const sourceItem = await store.stat(sourcePath);
    if (!sourceItem || sourceItem.isFolder) {
      throw new S3Error("NoSuchKey", 404, "The specified key does not exist.");
    }

    const directive = String(c.req.header("x-amz-metadata-directive") || "COPY").toUpperCase();
    if (directive !== "COPY" && directive !== "REPLACE") {
      throw new S3Error("InvalidArgument", 400, "Unknown metadata directive.");
    }
    const options = {};
    if (directive === "REPLACE") {
      options.contentType = c.req.header("content-type") || "application/octet-stream";
      options.metadata = metadataFromHeaders(c.req.raw.headers);
    }
    await store.copy(sourcePath, destination, options);
    const updated = await store.stat(destination);
    return copyResultXml(c, updated);
  }

  async function deleteObject(c, bucket, key) {
    await ensureBucket(store, bucket);
    const path = objectPath(bucket, key);
    const item = await store.stat(path);
    if (item && !item.isFolder) {
      checkWriteConditions(c, item);
      await store.remove(path, { recursive: false });
    } else if (c.req.header("if-match")) {
      checkWriteConditions(c, null);
    }
    return new Response(null, { status: 204, headers: baseHeaders(c) });
  }

  app.onError((error, c) => errorResponse(c, mappedError(error)));
  return app;
}
