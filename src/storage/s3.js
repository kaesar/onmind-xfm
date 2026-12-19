// S3 storage (Lambda / cloud and S3-compatible emulators).
//
// Layout: XFM_S3_PREFIX (physical namespace) + XFM_ROOT (logical root) + "/" +
// path. Folders are prefixes; mkdir writes a zero-byte "<path>/" marker so an
// empty folder is visible. Listing collects the folder contents, sorts them
// folders-first and paginates with the same cursor contract as files mode.
//
// The AWS SDK is imported lazily so the files mode (local/container) never
// pays for it at startup.

import { baseName, keyFor, pathFromKey, XfmError } from "../paths.js";
import { contentDisposition } from "../content-type.js";
import {
  fileEntry,
  folderEntry,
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
        if (value && !folders.has(value)) folders.set(value, folderEntry(value));
      }
      for (const object of out.Contents || []) {
        if (object.Key === prefix || object.Key.endsWith("/")) continue;
        const value = pathFromKey(keyRoot, object.Key);
        if (!value) continue;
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
    if (path === "") return { lastModified: null };
    const prefix = `${key(path)}/`;
    const marker = await headOrNull(prefix);
    if (marker) {
      return { lastModified: marker.LastModified?.toISOString?.() ?? null };
    }
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const out = await (await client()).send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 }),
    );
    if ((out.Contents || []).length > 0 || (out.CommonPrefixes || []).length > 0) {
      return { lastModified: null };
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
    };
  }

  async function makeFolder(path) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await (await client()).send(
      new PutObjectCommand({ Bucket: bucket, Key: `${key(path)}/`, Body: "" }),
    );
    return { name: baseName(path), path };
  }

  // CopySource is "bucket/key" with the key URL-encoded per segment (slashes
  // kept as separators, spaces/+/% escaped).
  function copySourceFor(objectKey) {
    const encoded = objectKey.split("/").map(encodeURIComponent).join("/");
    return `${bucket}/${encoded}`;
  }

  async function copyObject(db, sourceKey, destKey, sourceSize) {
    const { CopyObjectCommand } = await import("@aws-sdk/client-s3");
    if (sourceSize > MAX_COPY_BYTES) {
      throw new XfmError("Object is too large to copy (5 GB limit).", 413, "too_large");
    }
    await db.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: copySourceFor(sourceKey),
        Key: destKey,
      }),
    );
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

    // Zero-byte "<folder>/" markers do not make a folder "not empty".
    const content = keys.filter((value) => !value.endsWith("/"));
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

  async function read() {
    throw new XfmError("Direct content transfer is only available in files mode.", 400, "unsupported");
  }

  async function write() {
    throw new XfmError("Direct content transfer is only available in files mode.", 400, "unsupported");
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
    stat,
    mkdir: makeFolder,
    move,
    remove,
    read,
    write,
    presignPut,
    presignGet,
  };
}
