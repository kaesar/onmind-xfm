// Azure Blob Storage protocol facade.
//
// This is a small, deliberately pragmatic subset of the Azure Blob REST API
// (2023-11-03) mounted at /blob. Containers are top-level folders in the
// configured storage adapter, so the same implementation works with the
// filesystem and S3/RustFS backends.
//
// Supported: service/container listing, container CRUD + metadata, put/get/
// head/delete blob, range reads, copy blob, blob metadata/properties, and
// block staging (put block, put block list, get block list). Snapshots,
// leases, SAS tokens and append/page blobs are intentionally out of scope.

import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { normalizePath, XfmError } from "../../paths.js";
import { verifySharedKey } from "./auth.js";
import { isInternalPath } from "../../storage/listing.js";

const VERSION = "2023-11-03";
const MAX_RESULTS = 5000;
const MAX_BLOCK_ID_LENGTH = 1024;
const STAGING = ".xfm-staging";
const BLOCKLISTS = ".xfm-blocklists";

class BlobError extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = "BlobError";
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

function xml(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "application/xml", ...headers },
  });
}

function httpDate(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toUTCString() : date.toUTCString();
}

function etag(value, fallback = "") {
  const clean = String(value || createHash("sha1").update(String(fallback)).digest("hex").slice(0, 16));
  return `"${clean.replaceAll('"', "")}"`;
}

function metadataFromHeaders(c) {
  const out = {};
  for (const [name, value] of c.req.raw.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-ms-meta-")) out[lower.slice(10)] = String(value);
  }
  return out;
}

function hasMetadataHeaders(c) {
  for (const name of c.req.raw.headers.keys()) {
    if (name.toLowerCase().startsWith("x-ms-meta-")) return true;
  }
  return false;
}

function metadataHeaders(metadata) {
  const out = {};
  for (const [key, value] of Object.entries(metadata || {})) {
    out[`x-ms-meta-${key}`] = String(value);
  }
  return out;
}

function baseHeaders(c, extra = {}) {
  return {
    "x-ms-request-id": randomUUID(),
    "x-ms-version": c?.req?.header?.("x-ms-version") || VERSION,
    date: new Date().toUTCString(),
    ...extra,
  };
}

function containerHeaders(c, item, name) {
  return baseHeaders(c, {
    ETag: etag(item?.etag, name),
    "Last-Modified": httpDate(item?.lastModified),
    "x-ms-lease-status": "unlocked",
    "x-ms-lease-state": "available",
    "x-ms-has-immutability-policy": "false",
    "x-ms-has-legal-hold": "false",
    ...metadataHeaders(item?.metadata),
  });
}

function blobHeaders(item, path) {
  return {
    ETag: etag(item?.etag, path),
    "Last-Modified": httpDate(item?.lastModified),
    "x-ms-creation-time": httpDate(item?.lastModified),
    "x-ms-blob-type": "BlockBlob",
    "content-type": item?.contentType || "application/octet-stream",
    "accept-ranges": "bytes",
    "x-ms-lease-status": "unlocked",
    "x-ms-lease-state": "available",
    "x-ms-server-encrypted": "true",
    ...metadataHeaders(item?.metadata),
  };
}

function errorResponse(c, error) {
  const status = error.status || 500;
  const code = error.code || "InternalError";
  const headers = baseHeaders(c, {
    "x-ms-error-code": code,
    "content-type": "application/xml",
  });
  if (c.req.method === "HEAD" || status === 304) {
    return new Response(null, { status, headers });
  }
  const body =
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${xmlEscape(code)}</Code>` +
    `<Message>${xmlEscape(error.message || code)} RequestId:${headers["x-ms-request-id"]} ` +
    `Time:${new Date().toISOString()}</Message></Error>`;
  return new Response(body, { status, headers });
}

function mappedError(error) {
  if (error instanceof BlobError) return error;
  if (error instanceof XfmError) {
    switch (error.code) {
      case "too_large":
        return new BlobError("RequestBodyTooLarge", 413, error.message);
      case "invalid_range":
        return new BlobError("InvalidRange", 416, error.message);
      case "not_found":
        return new BlobError("BlobNotFound", 404, error.message);
      case "is_folder":
        return new BlobError("BlobNotFound", 404, error.message);
      case "invalid_path":
      case "invalid_name":
        return new BlobError("InvalidResourceName", 400, error.message);
      case "size_mismatch":
        return new BlobError("InvalidInput", 400, error.message);
      case "too_many_objects":
        return new BlobError("OutOfRangeInput", 400, error.message);
      case "unsupported":
        return new BlobError("UnsupportedHeader", 400, error.message);
      default:
        return new BlobError("InvalidInput", error.status || 400, error.message);
    }
  }
  console.error("[xfm] blob unhandled:", error);
  return new BlobError("InternalError", 500, "Internal server error.");
}

function parseMaxResults(c) {
  const raw = c.req.query("maxresults");
  if (raw === undefined || raw === "") return MAX_RESULTS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new BlobError("OutOfRangeInput", 400, "maxresults must be a positive integer.");
  }
  return Math.min(value, MAX_RESULTS);
}

function encodeMarker(name) {
  return Buffer.from(String(name), "utf8").toString("base64");
}

function decodeMarker(value) {
  if (!value) return "";
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return value;
  }
}

function includesMetadata(c) {
  return String(c.req.query("include") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .includes("metadata");
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BlobError("InvalidUri", 400, "The request URI is invalid.");
  }
}

function parseRequestPath(c) {
  const pathname = new URL(c.req.url).pathname;
  let rest = pathname;
  if (rest === "/blob") rest = "";
  else if (rest.startsWith("/blob/")) rest = rest.slice(6);
  else {
    const marker = rest.indexOf("/blob/");
    rest = marker >= 0 ? rest.slice(marker + 6) : rest.replace(/^\/+/, "");
  }
  if (!rest) return { container: null, blob: null };
  const slash = rest.indexOf("/");
  if (slash < 0) return { container: decodeSegment(rest), blob: null };
  const container = decodeSegment(rest.slice(0, slash));
  const blobRaw = rest.slice(slash + 1);
  if (!blobRaw) return { container, blob: null };
  const blob = blobRaw.split("/").map(decodeSegment).join("/");
  return { container, blob };
}

function validContainer(name) {
  return (
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name) && !name.includes("--")
  );
}

function requireContainerName(name) {
  if (!validContainer(name)) {
    throw new BlobError(
      "InvalidResourceName",
      400,
      "Container names must be 3-63 lowercase letters, numbers or hyphens.",
    );
  }
  return name;
}

function requireBlobPath(blob) {
  const { path } = normalizePath(blob, { allowRoot: false });
  if (!path || isInternalPath(path)) {
    throw new BlobError("InvalidResourceName", 400, "Blob name is reserved or invalid.");
  }
  return path;
}

function containerPath(name) {
  return requireContainerName(name);
}

function blobPath(container, blob) {
  return `${containerPath(container)}/${requireBlobPath(blob)}`;
}

async function ensureContainer(store, container) {
  const item = await store.stat(containerPath(container));
  if (!item || !item.isFolder) {
    throw new BlobError("ContainerNotFound", 404, "The specified container does not exist.");
  }
  return item;
}

async function blobItem(store, container, blob) {
  await ensureContainer(store, container);
  const path = blobPath(container, blob);
  const item = await store.stat(path);
  if (!item || item.isFolder) {
    throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
  }
  return { path, item };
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
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifMatch && (!item || !etagMatches(ifMatch, item.etag))) {
    throw new BlobError("ConditionNotMet", 412, "The condition specified was not met.");
  }
  if (ifNoneMatch && item && etagMatches(ifNoneMatch, item.etag)) {
    throw new BlobError("ConditionNotMet", 304, "The condition specified was not met.");
  }
}

function checkWriteConditions(c, item, { existsCode = "BlobAlreadyExists" } = {}) {
  const ifMatch = c.req.header("if-match");
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifMatch && (!item || !etagMatches(ifMatch, item.etag))) {
    throw new BlobError("ConditionNotMet", 412, "The condition specified was not met.");
  }
  if (ifNoneMatch && item && etagMatches(ifNoneMatch, item.etag)) {
    throw new BlobError(existsCode, 409, "The resource already exists.");
  }
}

function parseRange(c, size) {
  const header = c.req.header("x-ms-range") || c.req.header("range");
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) {
    throw new BlobError("InvalidRange", 416, "The requested range is not valid.");
  }
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) {
      throw new BlobError("InvalidRange", 416, "The requested range is not valid.");
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start >= size || end < start) {
    throw new BlobError("InvalidRange", 416, "The requested range is not valid.");
  }
  return { start, end: Math.min(end, size - 1) };
}

function rangeHeaders(range, size) {
  return range
    ? {
        "content-range": `bytes ${range.start}-${range.end}/${size}`,
        "content-length": String(range.end - range.start + 1),
      }
    : { "content-length": String(size) };
}

function contentLength(c) {
  const raw = c.req.header("content-length");
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new BlobError("InvalidHeaderValue", 400, "Invalid Content-Length header.");
  }
  return value;
}

function contentType(c) {
  return (
    c.req.header("x-ms-blob-content-type") ||
    c.req.header("content-type") ||
    "application/octet-stream"
  );
}

function bodyOf(c) {
  return c.req.raw.body ?? Buffer.alloc(0);
}

// Bun strips Content-Length from streaming Response bodies, and the Azure SDK
// refuses downloads without it. Buffer the body (uploads are capped by
// XFM_MAX_UPLOAD_MB) so the facade is protocol-correct on every runtime.
async function collectStream(stream) {
  if (!stream) return Buffer.alloc(0);
  if (typeof stream.getReader === "function") {
    const chunks = [];
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function parseBlockList(xmlBody) {
  const ids = [];
  const re = /<(Latest|Committed|Uncommitted)>\s*([\s\S]*?)\s*<\/\1>/gi;
  let match;
  while ((match = re.exec(String(xmlBody)))) {
    const id = xmlUnescape(match[2].trim());
    if (id) ids.push(id);
  }
  if (!ids.length) {
    throw new BlobError("InvalidBlockList", 400, "The block list is invalid.");
  }
  return ids;
}

function blobHash(blob) {
  return createHash("sha256").update(blob).digest("hex").slice(0, 32);
}

function stagingRoot(container, blob) {
  return `${container}/${STAGING}/${blobHash(blob)}`;
}

function blockListPath(container, blob) {
  return `${container}/${BLOCKLISTS}/${blobHash(blob)}.json`;
}

function stagingBlock(root, blockId) {
  // Prefix prevents a user block ID from colliding with internal files.
  return `${root}/b-${encodeURIComponent(blockId)}`;
}

async function clearBlobBookkeeping(store, container, blob) {
  await store.remove(stagingRoot(container, blob), { recursive: true }).catch(() => {});
  await store.remove(blockListPath(container, blob), { recursive: false }).catch(() => {});
}

function blocksXml(tag, blocks) {
  if (!blocks.length) return `<${tag} />`;
  return (
    `<${tag}>` +
    blocks
      .map(
        (block) =>
          `<Block><Name>${xmlEscape(block.id)}</Name><Size>${block.size}</Size></Block>`,
      )
      .join("") +
    `</${tag}>`
  );
}

function endpointFor(url) {
  const index = url.pathname.indexOf("/blob");
  const base = index >= 0 ? url.pathname.slice(0, index + 5) : "";
  return `${url.origin}${base}`;
}

async function* concatenate(store, paths) {
  for (const path of paths) {
    const part = await store.read(path);
    if (!part) throw new BlobError("InvalidBlockList", 400, "A block in the list does not exist.");
    for await (const chunk of part.stream) yield chunk;
  }
}

function metadataXml(metadata, include) {
  const entries = Object.entries(metadata || {});
  if (!include || entries.length === 0) return "";
  return `<Metadata>${entries
    .map(([key, value]) => `<${xmlEscape(key)}>${xmlEscape(value)}</${xmlEscape(key)}>`)
    .join("")}</Metadata>`;
}

function serviceXml(c, containers, marker) {
  const url = new URL(c.req.url);
  const endpoint = endpointFor(url);
  const prefix = c.req.query("prefix") || "";
  const max = parseMaxResults(c);
  const include = includesMetadata(c);
  const items = containers
    .map((container) => {
      return (
        "<Container>" +
        `<Name>${xmlEscape(container.name)}</Name>` +
        "<Properties>" +
        `<Last-Modified>${httpDate(container.lastModified)}</Last-Modified>` +
        `<Etag>${xmlEscape(etag(container.etag, container.name))}</Etag>` +
        "<LeaseStatus>unlocked</LeaseStatus><LeaseState>available</LeaseState>" +
        "<HasImmutabilityPolicy>false</HasImmutabilityPolicy><HasLegalHold>false</HasLegalHold>" +
        "</Properties>" +
        metadataXml(container.metadata, include) +
        "</Container>"
      );
    })
    .join("");
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<EnumerationResults ServiceEndpoint="${xmlEscape(endpoint)}">` +
    `<Prefix>${xmlEscape(prefix)}</Prefix>` +
    `<Marker>${xmlEscape(c.req.query("marker") || "")}</Marker>` +
    `<MaxResults>${max}</MaxResults>` +
    `<Containers>${items}</Containers>` +
    (marker ? `<NextMarker>${xmlEscape(marker)}</NextMarker>` : "<NextMarker />") +
    "</EnumerationResults>";
  return xml(body, 200, baseHeaders(c));
}

function blobsXml(c, container, entries, marker) {
  const url = new URL(c.req.url);
  const endpoint = endpointFor(url);
  const include = includesMetadata(c);
  const prefix = c.req.query("prefix") || "";
  const delimiter = c.req.query("delimiter") || "";
  const max = parseMaxResults(c);
  const body = entries
    .map((entry) => {
      if (entry.type === "prefix") {
        return `<BlobPrefix><Name>${xmlEscape(entry.name)}</Name></BlobPrefix>`;
      }
      const item = entry.entry;
      const metadata = metadataXml(item.metadata, include);
      return (
        "<Blob>" +
        `<Name>${xmlEscape(entry.name)}</Name>` +
        "<Properties>" +
        `<Creation-Time>${httpDate(item.lastModified)}</Creation-Time>` +
        `<Last-Modified>${httpDate(item.lastModified)}</Last-Modified>` +
        `<Etag>${xmlEscape(etag(item.etag, item.path))}</Etag>` +
        `<Content-Length>${item.size}</Content-Length>` +
        `<Content-Type>${xmlEscape(item.contentType || "application/octet-stream")}</Content-Type>` +
        "<Content-Encoding /><Content-Language /><Content-MD5 /><Cache-Control /><Content-Disposition />" +
        "<BlobType>BlockBlob</BlobType><AccessTier>Hot</AccessTier><AccessTierInferred>true</AccessTierInferred>" +
        "<LeaseStatus>unlocked</LeaseStatus><LeaseState>available</LeaseState>" +
        "<ServerEncrypted>true</ServerEncrypted>" +
        "</Properties>" +
        metadata +
        "</Blob>"
      );
    })
    .join("");
  return xml(
    '<?xml version="1.0" encoding="utf-8"?>' +
      `<EnumerationResults ServiceEndpoint="${xmlEscape(endpoint)}" ContainerName="${xmlEscape(container)}">` +
      `<Prefix>${xmlEscape(prefix)}</Prefix>` +
      `<Marker>${xmlEscape(c.req.query("marker") || "")}</Marker>` +
      `<MaxResults>${max}</MaxResults>` +
      (delimiter ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : "") +
      `<Blobs>${body}</Blobs>` +
      (marker ? `<NextMarker>${xmlEscape(marker)}</NextMarker>` : "<NextMarker />") +
      "</EnumerationResults>",
    200,
    baseHeaders(c),
  );
}

export function createBlobApp(cfg, store) {
  const app = new Hono();

  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    if (cfg.blob.requireAuth) {
      const ok = verifySharedKey({
        method: c.req.method,
        url: new URL(c.req.url),
        headers: c.req.raw.headers,
        account: cfg.blob.account,
        key: cfg.blob.key,
      });
      if (!ok) {
        throw new BlobError("AuthenticationFailed", 403, "Server failed to authenticate the request.");
      }
    }
    return next();
  });

  app.all("*", async (c) => {
    const { container, blob } = parseRequestPath(c);
    const method = c.req.method;
    const comp = c.req.query("comp");

    // ---------------- service ----------------
    if (!container) {
      if (method === "GET" && (comp === "list" || comp === undefined)) {
        return listContainers(c);
      }
      throw new BlobError("InvalidQueryParameterValue", 400, "Unsupported service operation.");
    }

    // ---------------- container ----------------
    if (blob === null) {
      if (c.req.query("restype") !== "container" && comp !== "list") {
        throw new BlobError("InvalidQueryParameterValue", 400, "restype=container is required.");
      }
      return handleContainer(c, container, comp);
    }

    // ---------------- blob ----------------
    return handleBlob(c, container, blob, comp);
  });

  async function listContainers(c) {
    const prefix = c.req.query("prefix") || "";
    const marker = decodeMarker(c.req.query("marker"));
    const max = parseMaxResults(c);
    const folders = [];
    let cursor = "";
    do {
      const page = await store.list("", { cursor, limit: 1000 });
      folders.push(...page.folders);
      cursor = page.next || "";
    } while (cursor);

    let names = [...new Set(folders.map((folder) => folder.name))]
      .filter((name) => validContainer(name) && name.startsWith(prefix))
      .sort();
    if (marker) names = names.filter((name) => name > marker);
    const page = names.slice(0, max);
    const next = names.length > max ? encodeMarker(page[page.length - 1]) : "";

    const containers = [];
    for (const name of page) {
      const item = await store.stat(name);
      if (!item || !item.isFolder) continue;
      containers.push({
        name,
        lastModified: item.lastModified,
        etag: item.etag,
        metadata: item.metadata || {},
      });
    }
    return serviceXml(c, containers, next);
  }

  async function handleContainer(c, container, comp) {
    requireContainerName(container);
    const method = c.req.method;

    if (method === "PUT") {
      if (comp === "metadata") {
        const item = await ensureContainer(store, container);
        checkWriteConditions(c, item, { existsCode: "ContainerAlreadyExists" });
        await store.setMeta(container, { metadata: metadataFromHeaders(c) });
        const updated = await ensureContainer(store, container);
        return new Response(null, { status: 200, headers: containerHeaders(c, updated, container) });
      }
      if (comp) {
        throw new BlobError("UnsupportedQueryParameter", 400, `Unsupported comp=${comp}.`);
      }
      const existing = await store.stat(container);
      if (existing) {
        throw new BlobError("ContainerAlreadyExists", 409, "The specified container already exists.");
      }
      const metadata = hasMetadataHeaders(c) ? metadataFromHeaders(c) : undefined;
      await store.mkdir(container, { metadata });
      const item = await ensureContainer(store, container);
      return new Response(null, { status: 201, headers: containerHeaders(c, item, container) });
    }

    if (method === "DELETE") {
      const item = await store.stat(container);
      if (!item || !item.isFolder) {
        throw new BlobError("ContainerNotFound", 404, "The specified container does not exist.");
      }
      checkWriteConditions(c, item, { existsCode: "ContainerAlreadyExists" });
      await store.remove(container, { recursive: true });
      return new Response(null, { status: 202, headers: containerHeaders(c, item, container) });
    }

    if (method === "GET" || method === "HEAD") {
      if (comp === "list") return listBlobs(c, container);
      const item = await ensureContainer(store, container);
      checkReadConditions(c, item);
      return new Response(null, { status: 200, headers: containerHeaders(c, item, container) });
    }

    throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported container operation.");
  }

  async function listBlobs(c, container) {
    await ensureContainer(store, container);
    const prefix = c.req.query("prefix") || "";
    const delimiter = c.req.query("delimiter") || "";
    const marker = decodeMarker(c.req.query("marker"));
    const max = parseMaxResults(c);
    const flat = await store.listFlat(`${container}/${prefix}`);
    const seen = new Set();
    const entries = [];
    for (const item of flat) {
      if (!item.path.startsWith(`${container}/`)) continue;
      const name = item.path.slice(container.length + 1);
      if (!name.startsWith(prefix)) continue;
      if (delimiter) {
        const rest = name.slice(prefix.length);
        const index = rest.indexOf(delimiter);
        if (index >= 0) {
          const common = prefix + rest.slice(0, index + delimiter.length);
          if (!seen.has(common)) {
            seen.add(common);
            entries.push({ type: "prefix", name: common });
          }
          continue;
        }
      }
      entries.push({ type: "blob", name, entry: item });
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const filtered = marker ? entries.filter((entry) => entry.name > marker) : entries;
    const page = filtered.slice(0, max);
    const next = filtered.length > max ? encodeMarker(page[page.length - 1].name) : "";
    return blobsXml(c, container, page, next);
  }

  async function handleBlob(c, container, blob, comp) {
    requireContainerName(container);
    const path = blobPath(container, blob);
    const method = c.req.method;

    if (comp === "block") {
      if (method !== "PUT") throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported block operation.");
      return putBlock(c, container, path);
    }
    if (comp === "blocklist") {
      if (method === "PUT") return putBlockList(c, container, path);
      if (method === "GET") return getBlockList(c, container, blob, path);
      throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported block list operation.");
    }
    if (comp === "metadata") {
      if (method === "PUT") {
        const { item } = await blobItem(store, container, blob);
        checkWriteConditions(c, item);
        await store.setMeta(path, { metadata: metadataFromHeaders(c) });
        const updated = (await blobItem(store, container, blob)).item;
        return new Response(null, { status: 200, headers: blobHeaders(updated, path) });
      }
      if (method === "GET" || method === "HEAD") {
        const { item } = await blobItem(store, container, blob);
        checkReadConditions(c, item);
        return new Response(null, { status: 200, headers: blobHeaders(item, path) });
      }
      throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported metadata operation.");
    }
    if (comp === "properties") {
      if (method !== "PUT") throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported properties operation.");
      const { item } = await blobItem(store, container, blob);
      checkWriteConditions(c, item);
      const type = c.req.header("x-ms-blob-content-type") || c.req.header("content-type");
      await store.setMeta(path, { ...(type ? { contentType: type } : {}) });
      const updated = (await blobItem(store, container, blob)).item;
      return new Response(null, { status: 200, headers: blobHeaders(updated, path) });
    }
    if (comp) {
      throw new BlobError("UnsupportedQueryParameter", 400, `Unsupported comp=${comp}.`);
    }

    if (method === "PUT") {
      if (c.req.header("x-ms-copy-source")) return copyBlob(c, container, blob, path);
      return putBlob(c, container, blob, path);
    }
    if (method === "GET" || method === "HEAD") return getBlob(c, container, blob, path, method);
    if (method === "DELETE") return deleteBlob(c, container, blob, path);
    throw new BlobError("UnsupportedHttpVerb", 405, "Unsupported blob operation.");
  }

  async function putBlob(c, container, blob, path) {
    await ensureContainer(store, container);
    const type = c.req.header("x-ms-blob-type");
    if (type && type !== "BlockBlob") {
      throw new BlobError("UnsupportedHeader", 400, "Only BlockBlob is supported.");
    }
    const existing = (await store.stat(path)) || null;
    if (existing?.isFolder) throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
    checkWriteConditions(c, existing);
    const size = contentLength(c);
    if (size !== null && size > cfg.maxUploadBytes) {
      throw new BlobError("RequestBodyTooLarge", 413, "The request body is too large.");
    }
    await store.write(path, bodyOf(c), {
      size,
      max: cfg.maxUploadBytes,
      contentType: contentType(c),
      metadata: metadataFromHeaders(c),
    });
    await clearBlobBookkeeping(store, container, blob);
    const item = (await blobItem(store, container, blob)).item;
    return new Response(null, { status: 201, headers: blobHeaders(item, path) });
  }

  async function getBlob(c, container, blob, path, method) {
    const { item } = await blobItem(store, container, blob);
    checkReadConditions(c, item);
    const range = parseRange(c, item.size);
    if (method === "HEAD") {
      return new Response(null, {
        status: range ? 206 : 200,
        headers: { ...blobHeaders(item, path), ...rangeHeaders(range, item.size) },
      });
    }
    const part = await store.read(path, range || {});
    if (!part) throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
    const body = await collectStream(part.stream);
    const headers = {
      ...blobHeaders(item, path),
      ...rangeHeaders(range, item.size),
      "content-length": String(body.length),
    };
    return new Response(body, {
      status: range ? 206 : 200,
      headers,
    });
  }

  async function deleteBlob(c, container, blob, path) {
    const { item } = await blobItem(store, container, blob);
    checkWriteConditions(c, item);
    await store.remove(path, { recursive: false });
    await clearBlobBookkeeping(store, container, blob);
    return new Response(null, {
      status: 202,
      headers: { ...baseHeaders(c), "x-ms-delete-type-permanent": "true" },
    });
  }

  function copySourcePath(source) {
    let url;
    try {
      url = new URL(source, "http://localhost");
    } catch {
      throw new BlobError("CannotVerifyCopySource", 400, "The copy source URI is invalid.");
    }
    let rest = url.pathname;
    const marker = rest.indexOf("/blob/");
    if (marker >= 0) rest = rest.slice(marker + 6);
    else rest = rest.replace(/^\/+/, "");
    const slash = rest.indexOf("/");
    if (slash < 0) {
      throw new BlobError("CannotVerifyCopySource", 400, "The copy source URI is invalid.");
    }
    return {
      container: decodeSegment(rest.slice(0, slash)),
      blob: rest
        .slice(slash + 1)
        .split("/")
        .map(decodeSegment)
        .join("/"),
    };
  }

  async function copyBlob(c, container, blob, path) {
    await ensureContainer(store, container);
    const source = copySourcePath(c.req.header("x-ms-copy-source"));
    const sourcePath = blobPath(source.container, source.blob);
    const sourceItem = await store.stat(sourcePath);
    if (!sourceItem || sourceItem.isFolder) {
      throw new BlobError("CannotVerifyCopySource", 404, "The copy source blob does not exist.");
    }
    const existing = (await store.stat(path)) || null;
    if (existing?.isFolder) throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
    checkWriteConditions(c, existing);
    const options = {};
    if (hasMetadataHeaders(c)) options.metadata = metadataFromHeaders(c);
    const type = c.req.header("x-ms-blob-content-type");
    if (type) options.contentType = type;
    await store.copy(sourcePath, path, options);
    await clearBlobBookkeeping(store, container, blob);
    const item = (await blobItem(store, container, blob)).item;
    return new Response(null, {
      status: 202,
      headers: {
        ...blobHeaders(item, path),
        "x-ms-copy-id": randomUUID(),
        "x-ms-copy-status": "success",
      },
    });
  }

  async function putBlock(c, container, path) {
    await ensureContainer(store, container);
    const blockId = c.req.query("blockid");
    if (!blockId) {
      throw new BlobError("MissingRequiredQueryParameter", 400, "blockid is required.");
    }
    if (blockId.length > MAX_BLOCK_ID_LENGTH) {
      throw new BlobError("InvalidQueryParameterValue", 400, "blockid is too long.");
    }
    const size = contentLength(c);
    if (size !== null && size > cfg.maxUploadBytes) {
      throw new BlobError("RequestBodyTooLarge", 413, "The request body is too large.");
    }
    const root = stagingRoot(container, path.slice(container.length + 1));
    await store.write(stagingBlock(root, blockId), bodyOf(c), {
      size,
      max: cfg.maxUploadBytes,
      contentType: "application/octet-stream",
    });
    return new Response(null, { status: 201, headers: baseHeaders(c) });
  }

  async function putBlockList(c, container, path) {
    await ensureContainer(store, container);
    const blob = path.slice(container.length + 1);
    const ids = parseBlockList(await c.req.text());
    const root = stagingRoot(container, blob);
    const paths = ids.map((id) => stagingBlock(root, id));
    const blocks = [];
    let total = 0;
    for (let index = 0; index < paths.length; index++) {
      const block = paths[index];
      const item = await store.stat(block);
      if (!item || item.isFolder) {
        throw new BlobError("InvalidBlockList", 400, "A block in the list does not exist.");
      }
      blocks.push({ id: ids[index], size: item.size });
      total += item.size;
      if (total > cfg.maxUploadBytes) {
        throw new BlobError("RequestBodyTooLarge", 413, "The committed blob is too large.");
      }
    }
    const existing = (await store.stat(path)) || null;
    if (existing?.isFolder) throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
    checkWriteConditions(c, existing);
    await store.write(path, Readable.from(concatenate(store, paths)), {
      size: total,
      max: cfg.maxUploadBytes,
      contentType: c.req.header("x-ms-blob-content-type") || "application/octet-stream",
      metadata: metadataFromHeaders(c),
    });
    await store.remove(root, { recursive: true }).catch(() => {});
    await store.write(blockListPath(container, blob), JSON.stringify({ blocks }), {
      contentType: "application/json",
    });
    const item = (await blobItem(store, container, blob)).item;
    return new Response(null, { status: 201, headers: blobHeaders(item, path) });
  }

  async function getBlockList(c, container, blob, path) {
    await ensureContainer(store, container);
    const root = stagingRoot(container, blob);
    const staged = await store.listFlat(`${root}/`, { includeInternal: true });
    const uncommitted = [];
    for (const file of staged) {
      const name = file.path.slice(file.path.lastIndexOf("/") + 1);
      if (!name.startsWith("b-")) continue;
      let id;
      try {
        id = decodeURIComponent(name.slice(2));
      } catch {
        continue;
      }
      uncommitted.push({ id, size: file.size });
    }

    const item = await store.stat(path);
    const committed = [];
    if (item && !item.isFolder) {
      const manifest = await store.read(blockListPath(container, blob));
      if (manifest) {
        try {
          const parsed = JSON.parse((await collectStream(manifest.stream)).toString("utf8"));
          for (const block of parsed.blocks || []) {
            committed.push({ id: String(block.id), size: Number(block.size) || 0 });
          }
        } catch {
          // Corrupt bookkeeping simply yields an empty committed list.
        }
      }
    } else if (uncommitted.length === 0) {
      throw new BlobError("BlobNotFound", 404, "The specified blob does not exist.");
    }

    const body =
      '<?xml version="1.0" encoding="utf-8"?><BlockList>' +
      blocksXml("CommittedBlocks", committed) +
      blocksXml("UncommittedBlocks", uncommitted) +
      "</BlockList>";
    return xml(body, 200, baseHeaders(c));
  }

  app.onError((error, c) => errorResponse(c, mappedError(error)));
  return app;
}
