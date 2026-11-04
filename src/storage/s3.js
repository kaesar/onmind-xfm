// S3 storage (Lambda / cloud). The AWS SDK is imported lazily so the files
// mode (local/container) never pays for it at startup.
//
// Layout: XFM_S3_PREFIX (logical root) + "/" + path. Folders are prefixes;
// mkdir writes a zero-byte "<path>/" marker so an empty folder is visible.

import { baseName, keyFor, pathFromKey, XfmError } from "../paths.js";
import { contentDisposition } from "../content-type.js";

const MAX_FOLDER_OBJECTS = 5000;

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

export function s3Storage(cfg) {
  const bucket = cfg.s3.bucket;
  if (!bucket) throw new Error("xfm: s3 mode requires XFM_S3_BUCKET");

  let clientPromise = null;

  function client() {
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

  const key = (path) => keyFor(cfg.root, path);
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

  async function listAll(prefix) {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const keys = [];
    let token;
    do {
      const out = await (await client()).send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const object of out.Contents || []) keys.push(object.Key);
      if (keys.length > MAX_FOLDER_OBJECTS) {
        throw new XfmError(
          `Folder has more than ${MAX_FOLDER_OBJECTS} objects; operate on a subfolder.`,
          400,
          "too_many_objects",
        );
      }
      token = out.NextContinuationToken;
    } while (token);
    return keys;
  }

  async function list(path, { cursor = "", limit = 200 } = {}) {
    const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
    const prefix = listPrefix(path);
    const out = await (await client()).send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        Delimiter: "/",
        MaxKeys: limit,
        ContinuationToken: cursor || undefined,
      }),
    );

    const folders = (out.CommonPrefixes || [])
      .map((entry) => pathFromKey(cfg.root, entry.Prefix))
      .filter((value) => value !== null && value !== "")
      .map((value) => ({ name: baseName(value), path: value }));

    const files = (out.Contents || [])
      .filter((object) => object.Key !== prefix && !object.Key.endsWith("/"))
      .map((object) => {
        const value = pathFromKey(cfg.root, object.Key);
        if (!value) return null;
        return {
          name: baseName(value),
          path: value,
          size: object.Size ?? 0,
          lastModified: object.LastModified?.toISOString?.() ?? null,
          etag: etag(object.ETag),
          contentType: null,
        };
      })
      .filter(Boolean);

    return { folders, files, next: out.NextContinuationToken || null };
  }

  async function stat(path) {
    const out = await headOrNull(key(path));
    if (!out) return null;
    return {
      name: baseName(path),
      path,
      isFolder: false,
      size: out.ContentLength ?? 0,
      lastModified: out.LastModified?.toISOString?.() ?? null,
      etag: etag(out.ETag),
      contentType: out.ContentType || null,
    };
  }

  async function makeFolder(path) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await (await client()).send(
      new PutObjectCommand({ Bucket: bucket, Key: `${key(path)}/`, Body: "" }),
    );
    return { name: baseName(path), path };
  }

  async function move(from, to) {
    const { CopyObjectCommand, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const db = await client();
    const fromKey = key(from);
    const toKey = key(to);

    const source = await headOrNull(fromKey);
    if (source) {
      await db.send(
        new CopyObjectCommand({
          Bucket: bucket,
          CopySource: encodeURIComponent(`${bucket}/${fromKey}`),
          Key: toKey,
        }),
      );
      await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: fromKey }));
      return { from, to };
    }

    const keys = await listAll(`${fromKey}/`);
    if (keys.length === 0) throw new XfmError("Source not found.", 404, "not_found");
    for (const objectKey of keys) {
      const relative = objectKey.slice(fromKey.length);
      await db.send(
        new CopyObjectCommand({
          Bucket: bucket,
          CopySource: encodeURIComponent(`${bucket}/${objectKey}`),
          Key: `${toKey}${relative}`,
        }),
      );
    }
    for (const objectKey of keys) {
      await db.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
    }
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
