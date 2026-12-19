// Filesystem storage (local dev / container).
//
// The logical root (XFM_ROOT) and every path are resolved under XFM_DATA_DIR
// and checked to stay inside it. Symbolic links are ignored/refused so a link
// cannot escape the root.
//
// Blob content type and user metadata are kept in reserved `.xfm-*` sidecar
// files next to the data (hidden from listings). `.xfm-staging` is reserved
// for block staging used by the Azure Blob facade.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { baseName, XfmError } from "../paths.js";
import { signedContentUrl } from "../sign.js";
import {
  fileEntry,
  folderEntry,
  isInternalName,
  MAX_FOLDER_OBJECTS,
  paginate,
  tooManyObjects,
} from "./listing.js";

const FILE_META_PREFIX = ".xfm-meta-";
const FOLDER_META = ".xfm-folder.json";

function etagFor(info) {
  return `${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}`;
}

function normMeta(metadata) {
  if (!metadata || typeof metadata !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key) out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

function toReadable(body) {
  if (body && typeof body.pipe === "function") return body;
  if (body && typeof body.getReader === "function") return Readable.fromWeb(body);
  if (typeof body === "string" || body instanceof Uint8Array) return Readable.from([body]);
  if (body && typeof body[Symbol.asyncIterator] === "function") return Readable.from(body);
  if (body && typeof body[Symbol.iterator] === "function") return Readable.from(body);
  throw new XfmError("Missing body.", 400, "bad_request");
}

export function filesStorage(cfg) {
  const base = resolve(cfg.files.dir);
  const root = resolve(base, cfg.root);
  let ready = null;

  function ensureRoot() {
    ready ??= mkdir(root, { recursive: true });
    return ready;
  }

  function abs(path) {
    const target = resolve(root, path);
    if (target !== root && !target.startsWith(root + sep)) {
      throw new XfmError("Path escapes the storage root.", 400, "invalid_path");
    }
    return target;
  }

  function missing(error) {
    return error && (error.code === "ENOENT" || error.code === "ENOTDIR");
  }

  function fileMetaPath(target) {
    const name = target.slice(target.lastIndexOf(sep) + 1);
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 32);
    return join(dirname(target), `${FILE_META_PREFIX}${hash}.json`);
  }

  function folderMetaPath(target) {
    return join(target, FOLDER_META);
  }

  // Returns null when no sidecar exists, otherwise { contentType, metadata }.
  async function readFileMeta(target) {
    const data = await readJson(fileMetaPath(target));
    if (!data || typeof data !== "object") return null;
    return {
      contentType: data.contentType ?? null,
      metadata: normMeta(data.metadata),
    };
  }

  async function writeFileMeta(target, meta) {
    await writeJson(fileMetaPath(target), {
      contentType: meta.contentType ?? null,
      metadata: normMeta(meta.metadata),
    });
  }

  async function removeFileMeta(target) {
    await rm(fileMetaPath(target), { force: true });
  }

  async function readFolderMeta(target) {
    const data = await readJson(folderMetaPath(target));
    if (!data || typeof data !== "object") return {};
    return normMeta(data.metadata);
  }

  async function writeFolderMeta(target, metadata) {
    await writeJson(folderMetaPath(target), { metadata: normMeta(metadata) });
  }

  async function list(path, { cursor = "", limit = 200 } = {}) {
    await ensureRoot();
    const dir = abs(path);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) throw new XfmError("Folder not found.", 404, "not_found");
      throw error;
    }

    const items = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (isInternalName(entry.name)) continue;
      if (cfg.files.hideDotFiles && entry.name.startsWith(".")) continue;
      const child = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        items.push(folderEntry(child));
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await lstat(join(dir, entry.name));
      } catch {
        continue;
      }
      items.push(
        fileEntry(child, {
          size: info.size,
          lastModified: info.mtime.toISOString(),
          etag: etagFor(info),
          contentType: null,
        }),
      );
    }

    return paginate(items, { cursor, limit });
  }

  async function stat(path) {
    await ensureRoot();
    const target = abs(path);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new XfmError("Symbolic links are not supported.", 400, "unsupported");
    }
    const isFolder = info.isDirectory();
    if (isFolder) {
      return {
        name: baseName(path),
        path,
        isFolder: true,
        size: 0,
        lastModified: info.mtime.toISOString(),
        etag: null,
        contentType: null,
        metadata: await readFolderMeta(target),
      };
    }
    const meta = (await readFileMeta(target)) || { contentType: null, metadata: {} };
    return {
      name: baseName(path),
      path,
      isFolder: false,
      size: info.size,
      lastModified: info.mtime.toISOString(),
      etag: etagFor(info),
      contentType: meta.contentType,
      metadata: meta.metadata,
    };
  }

  async function makeFolder(path, { metadata } = {}) {
    await ensureRoot();
    const target = abs(path);
    try {
      await mkdir(target, { recursive: true });
    } catch (error) {
      if (error.code === "EEXIST" || error.code === "ENOTDIR") {
        throw new XfmError("A file already exists with that name.", 409, "conflict");
      }
      throw error;
    }
    if (metadata !== undefined) await writeFolderMeta(target, metadata);
    return { name: baseName(path), path };
  }

  async function move(from, to) {
    await ensureRoot();
    const source = abs(from);
    let info;
    try {
      info = await lstat(source);
    } catch (error) {
      if (missing(error)) throw new XfmError("Source not found.", 404, "not_found");
      throw error;
    }
    const sourceMeta = info.isFile() ? await readFileMeta(source) : null;
    const target = abs(to);
    await mkdir(dirname(target), { recursive: true });
    try {
      await rename(source, target);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      // Volumes can be different (e.g. bind mounts): fall back to copy+delete.
      await cp(source, target, { recursive: true, force: false, errorOnExist: true });
      await rm(source, { recursive: true, force: false });
    }
    if (info.isFile()) {
      // Sidecar names are derived from the basename, so a rename/move must
      // relocate the file's metadata explicitly.
      await removeFileMeta(source);
      if (sourceMeta) await writeFileMeta(target, sourceMeta);
      else await removeFileMeta(target);
    }
    return { from, to };
  }

  async function remove(path, { recursive = false } = {}) {
    await ensureRoot();
    const target = abs(path);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (missing(error)) throw new XfmError("Not found.", 404, "not_found");
      throw error;
    }
    if (info.isDirectory()) {
      if (!recursive) {
        const entries = (await readdir(target)).filter((name) => !isInternalName(name));
        if (entries.length > 0) throw new XfmError("Folder is not empty.", 409, "not_empty");
        // Only internal bookkeeping remains: remove the directory as a whole.
        await rm(target, { recursive: true, force: false });
      } else {
        await rm(target, { recursive: true, force: false });
      }
    } else {
      await rm(target, { force: false });
      await removeFileMeta(target);
    }
    return true;
  }

  async function read(path, { start, end } = {}) {
    const item = await stat(path);
    if (!item) return null;
    if (item.isFolder) throw new XfmError("Folders cannot be downloaded.", 400, "is_folder");
    const target = abs(path);
    const hasRange = start !== undefined || end !== undefined;
    if (hasRange) {
      const first = Number(start);
      const last = end === undefined ? item.size - 1 : Number(end);
      if (
        !Number.isInteger(first) ||
        !Number.isInteger(last) ||
        first < 0 ||
        last < first ||
        first >= item.size
      ) {
        throw new XfmError("Invalid range.", 416, "invalid_range");
      }
      const clampedEnd = Math.min(last, item.size - 1);
      return {
        stream: createReadStream(target, { start: first, end: clampedEnd }),
        size: item.size,
        contentLength: clampedEnd - first + 1,
        range: { start: first, end: clampedEnd },
        lastModified: item.lastModified,
        etag: item.etag,
        contentType: item.contentType,
        metadata: item.metadata,
      };
    }
    return {
      stream: createReadStream(target),
      size: item.size,
      contentLength: item.size,
      range: null,
      lastModified: item.lastModified,
      etag: item.etag,
      contentType: item.contentType,
      metadata: item.metadata,
    };
  }

  async function write(
    path,
    body,
    { size = null, max = Infinity, contentType, metadata } = {},
  ) {
    await ensureRoot();
    if (body === undefined || body === null) throw new XfmError("Missing body.", 400, "bad_request");

    const target = abs(path);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.xfm-${randomUUID()}.part`;

    let written = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        written += chunk.length;
        if (written > max) {
          callback(
            new XfmError(
              `File exceeds the ${Math.round(max / 1024 / 1024)} MB limit.`,
              413,
              "too_large",
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(toReadable(body), counter, createWriteStream(tmp));
      if (size !== null && size !== undefined && written !== Number(size)) {
        throw new XfmError("Uploaded size does not match the signed URL.", 400, "size_mismatch");
      }
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }

    if (contentType !== undefined || metadata !== undefined) {
      await writeFileMeta(target, {
        contentType: contentType ?? null,
        metadata: metadata ?? {},
      });
    } else {
      await removeFileMeta(target);
    }
    return { path, size: written };
  }

  async function copy(from, to, { contentType, metadata } = {}) {
    await ensureRoot();
    const source = await stat(from);
    if (!source) throw new XfmError("Source not found.", 404, "not_found");
    if (source.isFolder) throw new XfmError("Folders cannot be copied.", 400, "is_folder");
    const sourceAbs = abs(from);
    const target = abs(to);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(sourceAbs, target);

    const sourceMeta = await readFileMeta(sourceAbs);
    if (sourceMeta || contentType !== undefined || metadata !== undefined) {
      await writeFileMeta(target, {
        contentType: contentType !== undefined ? contentType : (sourceMeta?.contentType ?? null),
        metadata: metadata !== undefined ? metadata : (sourceMeta?.metadata ?? {}),
      });
    } else {
      await removeFileMeta(target);
    }
    return { path: to };
  }

  async function listFlat(prefix = "", { includeInternal = false } = {}) {
    await ensureRoot();
    const results = [];
    async function walk(dir, logicalDir) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (isInternalName(entry.name)) {
          if (!includeInternal) continue;
        } else if (cfg.files.hideDotFiles && entry.name.startsWith(".")) continue;
        const child = logicalDir ? `${logicalDir}/${entry.name}` : entry.name;
        const target = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(target, child);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!child.startsWith(prefix)) continue;
        let info;
        try {
          info = await lstat(target);
        } catch {
          continue;
        }
        const meta = (await readFileMeta(target)) || { contentType: null, metadata: {} };
        results.push({
          path: child,
          name: baseName(child),
          size: info.size,
          lastModified: info.mtime.toISOString(),
          etag: etagFor(info),
          contentType: meta.contentType,
          metadata: meta.metadata,
        });
        if (results.length > MAX_FOLDER_OBJECTS) throw tooManyObjects();
      }
    }
    await walk(root, "");
    results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return results;
  }

  async function setMeta(path, { contentType, metadata } = {}) {
    await ensureRoot();
    const target = abs(path);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (missing(error)) throw new XfmError("Not found.", 404, "not_found");
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new XfmError("Symbolic links are not supported.", 400, "unsupported");
    }
    if (info.isDirectory()) {
      if (metadata !== undefined) await writeFolderMeta(target, metadata);
      return { path };
    }
    const current = (await readFileMeta(target)) || { contentType: null, metadata: {} };
    await writeFileMeta(target, {
      contentType: contentType !== undefined ? contentType : current.contentType,
      metadata: metadata !== undefined ? metadata : current.metadata,
    });
    return { path };
  }

  async function presignPut(path, { contentType = "", size = null, expiresIn } = {}) {
    const signed = signedContentUrl(cfg.publicUrl, cfg.secret, {
      op: "put",
      path,
      type: contentType,
      size,
      expiresIn,
    });
    return {
      ...signed,
      method: "PUT",
      headers: contentType ? { "Content-Type": contentType } : {},
    };
  }

  async function presignGet(path, { download = "", contentType = "", expiresIn } = {}) {
    const signed = signedContentUrl(cfg.publicUrl, cfg.secret, {
      op: "get",
      path,
      type: contentType,
      download,
      expiresIn,
    });
    return { ...signed, method: "GET", headers: {} };
  }

  return {
    mode: "files",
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
