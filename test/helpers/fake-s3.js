// Minimal in-memory S3 fake for unit tests. Implements only the commands the
// S3 storage adapter uses, including ListObjectsV2 pagination, delimiters and
// continuation tokens.

import { createHash } from "node:crypto";

export function createFakeS3({
  bucket = "test-bucket",
  onCopy = null,
  onDelete = null,
} = {}) {
  const objects = new Map();
  const commands = [];
  const stamp = () => new Date("2026-01-02T03:04:05.000Z");

  function bodyBuffer(body) {
    if (Buffer.isBuffer(body)) return Buffer.from(body);
    if (body instanceof Uint8Array) return Buffer.from(body);
    return Buffer.from(body === undefined || body === null ? "" : String(body));
  }

  function put(key, body = "", { contentType = "application/octet-stream", metadata = {} } = {}) {
    const buffer = bodyBuffer(body);
    objects.set(key, {
      body: buffer,
      contentType,
      metadata: { ...metadata },
      etag: createHash("md5").update(buffer).digest("hex"),
      lastModified: stamp(),
    });
  }

  function notFound(name = "NotFound") {
    const error = new Error(name);
    error.name = name;
    error.$metadata = { httpStatusCode: 404 };
    return error;
  }

  function listObjectsV2(input) {
    const prefix = input.Prefix || "";
    const delimiter = input.Delimiter;
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const entries = [];
    const seenPrefixes = new Set();

    for (const objectKey of keys) {
      if (delimiter) {
        const rest = objectKey.slice(prefix.length);
        const index = rest.indexOf(delimiter);
        if (index >= 0) {
          const commonPrefix = prefix + rest.slice(0, index + delimiter.length);
          if (!seenPrefixes.has(commonPrefix)) {
            seenPrefixes.add(commonPrefix);
            entries.push({ type: "prefix", sortKey: commonPrefix, prefix: commonPrefix });
          }
          continue;
        }
      }
      const object = objects.get(objectKey);
      entries.push({ type: "object", sortKey: objectKey, key: objectKey, object });
    }

    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
    const max = input.MaxKeys ?? 1000;
    const slice = entries.slice(start, start + max);
    const nextIndex = start + slice.length;
    const out = {
      Contents: slice
        .filter((entry) => entry.type === "object")
        .map(({ key, object }) => ({
          Key: key,
          Size: object.body.length,
          ETag: `"${object.etag}"`,
          LastModified: object.lastModified,
        })),
      CommonPrefixes: slice
        .filter((entry) => entry.type === "prefix")
        .map((entry) => ({ Prefix: entry.prefix })),
    };
    if (nextIndex < entries.length) out.NextContinuationToken = String(nextIndex);
    return out;
  }

  async function send(command) {
    const name = command.constructor.name;
    const input = command.input || {};
    commands.push({ name, input });
    if (input.Bucket !== undefined && input.Bucket !== bucket) throw notFound();

    switch (name) {
      case "HeadObjectCommand": {
        const object = objects.get(input.Key);
        if (!object) throw notFound();
        return {
          ContentLength: object.body.length,
          ETag: `"${object.etag}"`,
          LastModified: object.lastModified,
          ContentType: object.contentType,
          Metadata: object.metadata,
        };
      }
      case "ListObjectsV2Command":
        return listObjectsV2(input);
      case "PutObjectCommand": {
        put(input.Key, input.Body ?? "", {
          contentType: input.ContentType || "application/octet-stream",
          metadata: input.Metadata || {},
        });
        const object = objects.get(input.Key);
        return { ETag: `"${object.etag}"` };
      }
      case "GetObjectCommand": {
        const object = objects.get(input.Key);
        if (!object) throw notFound("NoSuchKey");
        let body = object.body;
        let contentRange;
        if (input.Range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(String(input.Range));
          if (!match) {
            const error = new Error("InvalidRange");
            error.name = "InvalidRange";
            error.$metadata = { httpStatusCode: 416 };
            throw error;
          }
          const start = Number(match[1]);
          const end = match[2] === "" ? object.body.length - 1 : Number(match[2]);
          if (start >= object.body.length || end < start) {
            const error = new Error("InvalidRange");
            error.name = "InvalidRange";
            error.$metadata = { httpStatusCode: 416 };
            throw error;
          }
          const clamped = Math.min(end, object.body.length - 1);
          body = object.body.subarray(start, clamped + 1);
          contentRange = `bytes ${start}-${clamped}/${object.body.length}`;
        }
        return {
          Body: body,
          ContentLength: body.length,
          ...(contentRange ? { ContentRange: contentRange } : {}),
          ContentType: object.contentType,
          ETag: `"${object.etag}"`,
          LastModified: object.lastModified,
          Metadata: { ...object.metadata },
        };
      }
      case "CopyObjectCommand": {
        const parts = String(input.CopySource || "").split("/");
        const sourceBucket = parts[0];
        const sourceKey = parts.slice(1).map(decodeURIComponent).join("/");
        if (sourceBucket !== bucket) throw notFound("NoSuchKey");
        const source = objects.get(sourceKey);
        if (!source) throw notFound("NoSuchKey");
        if (onCopy && onCopy({ sourceKey, destKey: input.Key })) {
          const error = new Error("Injected copy failure");
          error.name = "InternalError";
          throw error;
        }
        const replace = input.MetadataDirective === "REPLACE";
        objects.set(input.Key, {
          ...source,
          body: Buffer.from(source.body),
          contentType: replace
            ? input.ContentType || source.contentType
            : source.contentType,
          metadata: replace ? { ...(input.Metadata || {}) } : { ...source.metadata },
          lastModified: stamp(),
        });
        return {
          CopyObjectResult: {
            ETag: `"${source.etag}"`,
            LastModified: stamp(),
          },
        };
      }
      case "DeleteObjectCommand": {
        if (onDelete && onDelete({ key: input.Key })) {
          throw new Error("Injected delete failure");
        }
        objects.delete(input.Key);
        return {};
      }
      case "DeleteObjectsCommand": {
        for (const entry of input.Delete?.Objects || []) {
          if (onDelete && onDelete({ key: entry.Key })) {
            throw new Error("Injected delete failure");
          }
          objects.delete(entry.Key);
        }
        return {};
      }
      default:
        throw new Error(`fake s3: unsupported command ${name}`);
    }
  }

  return {
    send,
    put,
    has: (key) => objects.has(key),
    get: (key) => objects.get(key),
    keys: () => [...objects.keys()].sort(),
    commands,
  };
}
