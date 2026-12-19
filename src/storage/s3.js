// S3 storage (Lambda / cloud and S3-compatible emulators).
//
// Layout: XFM_S3_PREFIX (physical namespace) + XFM_ROOT (logical root) + "/" +
// path. Folders are prefixes; mkdir writes a zero-byte "<path>/" marker so an
// empty folder is visible. Listing collects the folder contents, sorts them
// folders-first and paginates with the same cursor contract as files mode.
//
// The AWS SDK is imported lazily so the files mode (local/container) never
// pays for it at startup.

import { Readable } from "node:stream";
import { baseName, keyFor, pathFromKey, XfmError } from "../paths.js";
import { contentDisposition } from "../content-type.js";
import {
  fileEntry,
  folderEntry,
  isInternalPath,
  MAX_FOLDER_OBJECTS,
  paginate,
  tooManyObjects,
} from "./listing.js";

const COPY_CONCURRENCY = 6;
// S3 CopyObject works on single objects up to 5 GiB.
const MAX_COPY_BYTES = 5 * 1024 * 1024 * 1024;

function notFound(error) {
  return (
    error?.name === "NotFound" ||
    error?.name === "NoSuchKey" ||
    error?.$metadata?.httpStatusCode === 404
  );
}

function etag(value) {
  return String(value || "").replaceAll('"', "");
}

function normMeta(metadata) {
  if (!metadata || typeof metadata !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key) out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

function tooLarge(max) {
  return new XfmError(
    `File exceeds the ${Math.round(max / 1024 / 1024)} MB limit.`,
    413,
    "too_large",
  );
}

function toNodeStream(body) {
  if (body && typeof body.pipe === "function") return body;
  if (body && typeof body.getReader === "function") return Readable.fromWeb(body);
  if (typeof body === "string" || body instanceof Uint8Array) return Readable.from([body]);
  if (body && typeof body[Symbol.asyncIterator] === "function") return Readable.from(body);
  if (body && typeof body[Symbol.iterator] === "function") return Readable.from(body);
  throw new XfmError("Missing body.", 400, "bad_request");
}

async function bodyToBuffer(body, { max = Infinity, size = null } = {}) {
  if (body === undefined || body === null) {
    throw new XfmError("Missing body.", 400, "bad_request");
  }
  if (typeof body === "string") body = Buffer.from(body);
  else if (body instanceof Uint8Array && !Buffer.isBuffer(body)) body = Buffer.from(body);
  if (Buffer.isBuffer(body)) {
    if (body.length > max) throw tooLarge(max);
    if (size !== null && size !== undefined && body.length !== Number(size)) {
      throw new XfmError("Body size does not match the declared size.", 400, "size_mismatch");
    }
    return body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of toNodeStream(body)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > max) throw tooLarge(max);
    chunks.push(buffer);
  }
  if (size !== null && size !== undefined && total !== Number(size)) {
    throw new XfmError("Body size does not match the declared size.", 400, "size_mismatch");
  }
  return Buffer.concat(chunks, total);
}

// Run `fn` over `items` with bounded concurrency. Stops scheduling new work
// after the first failure and waits for in-flight calls before rejecting, so
// callers can safely clean up partial results.
async function mapLimit(items, limit, fn) {
  let next = 0;
  let failed = false;
  let firstError;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await fn(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
}

export function s3Storage(cfg, deps = {}) {
  const bucket = cfg.s3.bucket;
  if (!bucket) throw new Error("xfm: s3 mode requires XFM_S3_BUCKET");

  // Physical prefix + logical root. Both are validated path fragments.
  const keyRoot = keyFor(cfg.s3.prefix, cfg.root);
  let clientPromise = null;

  function client() {
    if (deps.client) return Promise.resolve(deps.client);
    if (!clientPromise) {
      clientPromise = import("@aws-sdk/client-s3").then(
        ({ S3Client }) =>
          new S3Client({
            region: cfg.s3.region,
            ...(cfg.s3.endpoint
              ? { endpoint: cfg.s3.endpoint, forcePathStyle: cfg.s3.forcePathStyle }
              : {}),
          }),
      );
    }
    return clientPromise;
  }

  const key = (path) => keyFor(keyRoot, path);
  const listPrefix = (path) => {
    const value = key(path);
    return value ? `${value}/` : "";
  };
  // Raw physical prefix for listFlat (may be a partial blob name, may end in /).
  const physicalPrefix = (prefix) => {
    if (!prefix) return keyRoot ? `${keyRoot}/` : "";
    return keyRoot ? `${keyRoot}/${prefix}` : String(prefix);
  };

  async function headOrNull(objectKey) {
    const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
    try {
      return await (await client()).send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  async function listAllObjects(prefix) {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const db = await client();
    const objects = [];
    let token;
    do {
      const out = await db.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const object of out.Contents || []) {
        objects.push({ Key: object.Key, Size: object.Size ?? 0 });
      }
      if (objects.length > MAX_FOLDER_OBJECTS) throw tooManyObjects();
      token = out.NextContinuationToken;
    } while (token);
    return objects;
  }

  async function listAll(prefix) {
    return (await listAllObjects(prefix)).map((object) => object.Key);
  }

  async function collectEntries(path) {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const db = await client();
    const prefix = listPrefix(path);
    const folders = new Map();
    const files = [];
    let token;
    do {
      const out = await db.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          Delimiter: "/",
          ContinuationToken: token,
        }),
      );
      for (const entry of out.CommonPrefixes || []) {
        const value = pathFromKey(keyRoot, entry.Prefix);
        if (value && !isInternalPath(value) && !folders.has(value)) {
          folders.set(value, folderEntry(value));
        }
      }
      for (const object of out.Contents || []) {
        if (object.Key === prefix || object.Key.endsWith("/")) continue;
        const value = pathFromKey(keyRoot, object.Key);
        if (!value || isInternalPath(value)) continue;
        files.push(
          fileEntry(value, {
            size: object.Size ?? 0,
            lastModified: object.LastModified?.toISOString?.() ?? null,
            etag: etag(object.ETag),
            contentType: null,
          }),
        );
      }
      if (folders.size + files.length > MAX_FOLDER_OBJECTS) throw tooManyObjects();
      token = out.NextContinuationToken;
    } while (token);
    return [...folders.values(), ...files];
  }

  async function list(path, { cursor = "", limit = 200 } = {}) {
    return paginate(await collectEntries(path), { cursor, limit });
  }

  // Folder detection: zero-byte "<path>/" marker or any object under "<path>/".
  async function probeFolder(path) {
    if (path === "") return { lastModified: null, metadata: {} };
    const prefix = `${key(path)}/`;
    const marker = await headOrNull(prefix);
    if (marker) {
      return {
        lastModified: marker.LastModified?.toISOString?.() ?? null,
        metadata: normMeta(marker.Metadata),
      };
    }
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const out = await (await client()).send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 }),
    );
    if ((out.Contents || []).length > 0 || (out.CommonPrefixes || []).length > 0) {
      return { lastModified: null, metadata: {} };
    }
    return null;
  }

  async function stat(path) {
    if (path === "") {
      return {
        name: "",
        path: "",
        isFolder: true,
        size: 0,
        lastModified: null,
        etag: null,
        contentType: null,
        metadata: {},
      };
    }
    const head = await headOrNull(key(path));
    if (head) {
      return {
        name: baseName(path),
        path,
        isFolder: false,
        size: head.ContentLength ?? 0,
        lastModified: head.LastModified?.toISOString?.() ?? null,
        etag: etag(head.ETag),
        contentType: head.ContentType || null,
        metadata: normMeta(head.Metadata),
      };
    }
    const folder = await probeFolder(path);
    if (!folder) return null;
    return {
      name: baseName(path),
      path,
      isFolder: true,
      size: 0,
      lastModified: folder.lastModified,
      etag: null,
      contentType: null,
      metadata: folder.metadata,
    };
  }

  async function makeFolder(path, { metadata } = {}) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await (await client()).send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${key(path)}/`,
        Body: "",
        ...(metadata !== undefined ? { Metadata: normMeta(metadata) } : {}),
      }),
    );
    return { name: baseName(path), path };
  }

  // CopySource is "bucket/key" with the key URL-encoded per segment (slashes
  // kept as separators, spaces/+/% escaped).
  function copySourceFor(objectKey) {
    const encoded = objectKey.split("/").map(encodeURIComponent).join("/");
    return `${bucket}/${encoded}`;
  }

  async function copyObject(
    db,
    sourceKey,
    destKey,
    sourceSize,
    { replace = false, contentType, metadata } = {},
  ) {
    const { CopyObjectCommand } = await import("@aws-sdk/client-s3");
    if (sourceSize > MAX_COPY_BYTES) {
      throw new XfmError("Object is too large to copy (5 GB limit).", 413, "too_large");
    }
    const input = {
      Bucket: bucket,
      CopySource: copySourceFor(sourceKey),
      Key: destKey,
    };
    if (replace) {
      input.MetadataDirective = "REPLACE";
      input.Metadata = normMeta(metadata);
      if (contentType) input.ContentType = contentType;
    }
    await db.send(new CopyObjectCommand(input));
  }

  async function move(from, to) {
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const fromKey = key(from);
    const toKey = key(to);

    const source = await headOrNull(fromKey);
    if (source) {
      await copyObject(db, fromKey, toKey, source.ContentLength ?? 0);
      try {
        await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: fromKey }));
      } catch (error) {
        await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: toKey })).catch(() => {});
        throw error;
      }
      return { from, to };
    }

    const objects = await listAllObjects(`${fromKey}/`);
    if (objects.length === 0) throw new XfmError("Source not found.", 404, "not_found");

    // Copy every object first; only delete the source once all copies succeed.
    // On failure, remove the destination copies that were already made.
    const copied = [];
    try {
      await mapLimit(objects, COPY_CONCURRENCY, async (object) => {
        const relative = object.Key.slice(fromKey.length);
        const destKey = `${toKey}${relative}`;
        await copyObject(db, object.Key, destKey, object.Size);
        copied.push(destKey);
      });
    } catch (error) {
      await mapLimit(copied, COPY_CONCURRENCY, async (destKey) => {
        await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: destKey })).catch(() => {});
      });
      throw error;
    }

    await mapLimit(objects, COPY_CONCURRENCY, async (object) => {
      await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
    });
    return { from, to };
  }

  async function copy(from, to, { contentType, metadata } = {}) {
    const db = await client();
    const sourceKey = key(from);
    const source = await headOrNull(sourceKey);
    if (!source) throw new XfmError("Source not found.", 404, "not_found");
    const replace = contentType !== undefined || metadata !== undefined;
    if (source.ContentLength > MAX_COPY_BYTES) {
      throw new XfmError("Object is too large to copy (5 GB limit).", 413, "too_large");
    }
    await copyObject(db, sourceKey, key(to), source.ContentLength ?? 0, {
      replace,
      contentType: contentType !== undefined ? contentType : source.ContentType,
      metadata: metadata !== undefined ? metadata : source.Metadata,
    });
    return { path: to };
  }

  async function remove(path, { recursive = false } = {}) {
    const { DeleteObjectCommand, DeleteObjectsCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const objectKey = key(path);

    if (await headOrNull(objectKey)) {
      await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
      return true;
    }

    const keys = await listAll(`${objectKey}/`);
    if (keys.length === 0) throw new XfmError("Not found.", 404, "not_found");

    // Zero-byte "<folder>/" markers and internal bookkeeping do not make a
    // folder "not empty".
    const content = keys.filter((value) => {
      if (value.endsWith("/")) return false;
      const logical = pathFromKey(keyRoot, value);
      return logical === null || !isInternalPath(logical);
    });
    if (!recursive && content.length > 0) {
      throw new XfmError("Folder is not empty.", 409, "not_empty");
    }

    for (let index = 0; index < keys.length; index += 1000) {
      const batch = keys.slice(index, index + 1000);
      await db.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch.map((value) => ({ Key: value })), Quiet: true },
        }),
      );
    }
    return true;
  }

  async function read(path, { start, end } = {}) {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const hasRange = start !== undefined || end !== undefined;
    let rangeHeader;
    if (hasRange) {
      const first = Number(start);
      const lastNumber = end === undefined ? undefined : Number(end);
      if (
        !Number.isInteger(first) ||
        first < 0 ||
        (lastNumber !== undefined && (!Number.isInteger(lastNumber) || lastNumber < first))
      ) {
        throw new XfmError("Invalid range.", 416, "invalid_range");
      }
      const last = lastNumber === undefined ? "" : String(lastNumber);
      rangeHeader = `bytes=${first}-${last}`;
    }
    let out;
    try {
      out = await db.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key(path),
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        }),
      );
    } catch (error) {
      if (notFound(error)) return null;
      if (error?.name === "InvalidRange" || error?.$metadata?.httpStatusCode === 416) {
        throw new XfmError("Invalid range.", 416, "invalid_range");
      }
      throw error;
    }
    let size = out.ContentLength ?? 0;
    let range = null;
    if (out.ContentRange) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(out.ContentRange);
      if (match) {
        range = { start: Number(match[1]), end: Number(match[2]) };
        size = Number(match[3]);
      }
    }
    return {
      stream: toNodeStream(out.Body),
      size,
      contentLength: out.ContentLength ?? size,
      range,
      lastModified: out.LastModified?.toISOString?.() ?? null,
      etag: etag(out.ETag),
      contentType: out.ContentType || null,
      metadata: normMeta(out.Metadata),
    };
  }

  async function write(
    path,
    body,
    { size = null, max = Infinity, contentType, metadata } = {},
  ) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const buffer = await bodyToBuffer(body, { max, size });
    const response = await db.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key(path),
        Body: buffer,
        ...(contentType ? { ContentType: contentType } : {}),
        ...(metadata !== undefined ? { Metadata: normMeta(metadata) } : {}),
      }),
    );
    return {
      path,
      size: buffer.length,
      etag: etag(response?.ETag),
      contentType: contentType || null,
      metadata: normMeta(metadata),
    };
  }

  async function listFlat(prefix = "", { includeInternal = false } = {}) {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const db = await client();
    const physical = physicalPrefix(prefix);
    const objects = [];
    let token;
    do {
      const out = await db.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: physical,
          ContinuationToken: token,
        }),
      );
      for (const object of out.Contents || []) {
        if (object.Key.endsWith("/")) continue;
        const logical = pathFromKey(keyRoot, object.Key);
        if (!logical || (!includeInternal && isInternalPath(logical))) continue;
        if (!logical.startsWith(prefix)) continue;
        objects.push({ key: object.Key, path: logical, size: object.Size ?? 0 });
        if (objects.length > MAX_FOLDER_OBJECTS) throw tooManyObjects();
      }
      token = out.NextContinuationToken;
    } while (token);

    const entries = [];
    await mapLimit(objects, COPY_CONCURRENCY, async (object) => {
      const head = await headOrNull(object.key);
      if (!head) return;
      entries.push({
        path: object.path,
        name: baseName(object.path),
        size: head.ContentLength ?? object.size,
        lastModified: head.LastModified?.toISOString?.() ?? null,
        etag: etag(head.ETag),
        contentType: head.ContentType || null,
        metadata: normMeta(head.Metadata),
      });
    });
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return entries;
  }

  async function setMeta(path, { contentType, metadata } = {}) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const fileKey = key(path);
    let objectKey = fileKey;
    let head = await headOrNull(fileKey);

    if (!head) {
      const markerKey = `${fileKey}/`;
      head = await headOrNull(markerKey);
      if (head) {
        objectKey = markerKey;
      } else {
        const folder = await probeFolder(path);
        if (!folder) throw new XfmError("Not found.", 404, "not_found");
        // Folder exists implicitly (child objects only): create its marker so
        // container metadata has somewhere to live.
        await db.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: markerKey,
            Body: "",
            ...(metadata !== undefined ? { Metadata: normMeta(metadata) } : {}),
          }),
        );
        return { path };
      }
    }

    const size = head.ContentLength ?? 0;
    if (size > MAX_COPY_BYTES) {
      throw new XfmError("Object is too large to update metadata.", 413, "too_large");
    }
    const nextContentType =
      contentType !== undefined ? contentType : head.ContentType || null;
    const nextMetadata =
      metadata !== undefined ? metadata : normMeta(head.Metadata);
    await copyObject(db, objectKey, objectKey, size, {
      replace: true,
      contentType: nextContentType,
      metadata: nextMetadata,
    });
    return { path };
  }

  async function presignPut(path, { contentType = "", size = null, expiresIn } = {}) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const ttl = Math.max(30, Number(expiresIn) || 900);
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key(path),
      ...(contentType ? { ContentType: contentType } : {}),
      // Pinning ContentLength makes the URL valid for that exact size only,
      // which is how the upload limit is enforced without proxying bytes.
      ...(size !== null && size !== undefined ? { ContentLength: Math.trunc(Number(size)) } : {}),
    });
    const url = await getSignedUrl(await client(), command, { expiresIn: ttl });
    return {
      url,
      method: "PUT",
      headers: contentType ? { "Content-Type": contentType } : {},
      expiresIn: ttl,
    };
  }

  async function presignGet(path, { download = "", contentType = "", expiresIn } = {}) {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const ttl = Math.max(30, Number(expiresIn) || 900);
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key(path),
      ...(contentType ? { ResponseContentType: contentType } : {}),
      ...(download ? { ResponseContentDisposition: contentDisposition(download) } : {}),
    });
    const url = await getSignedUrl(await client(), command, { expiresIn: ttl });
    return { url, method: "GET", headers: {}, expiresIn: ttl };
  }

  return {
    mode: "s3",
    list,
    listFlat,
    stat,
    mkdir: makeFolder,
    move,
    copy,
    remove,
    read,
    write,
    setMeta,
    presignPut,
    presignGet,
  };
}
