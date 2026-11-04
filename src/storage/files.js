// Filesystem storage (local dev / container).
//
// The logical root (XFM_ROOT) and every path are resolved under XFM_DATA_DIR
// and checked to stay inside it. Symbolic links are ignored/refused so a link
// cannot escape the root.

import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { baseName, XfmError } from "../paths.js";
import { signedContentUrl } from "../sign.js";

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
      if (cfg.files.hideDotFiles && entry.name.startsWith(".")) continue;
      const child = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        items.push({ kind: "folder", name: entry.name, path: child });
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await lstat(join(dir, entry.name));
      } catch {
        continue;
      }
      items.push({
        kind: "file",
        name: entry.name,
        path: child,
        size: info.size,
        lastModified: info.mtime.toISOString(),
        etag: null,
        contentType: null,
      });
    }

    // Code-point order (not locale order) so the `cursor` comparison below is
    // consistent with the sort and pagination never skips or repeats entries.
    // Folders come first, so the cursor is a composite "0:<name>" / "1:<name>"
    // key; comparing bare names would skip files after the folder block.
    const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const sortKey = (item) => `${item.kind === "folder" ? "0" : "1"}:${item.name}`;
    items.sort((a, b) => (a.kind === b.kind ? byName(a, b) : a.kind === "folder" ? -1 : 1));

    let start = 0;
    if (cursor) {
      const index = items.findIndex((item) => sortKey(item) > cursor);
      start = index < 0 ? items.length : index;
    }
    const slice = items.slice(start, start + limit);
    const next = start + slice.length < items.length ? sortKey(slice[slice.length - 1]) : null;

    return {
      folders: slice.filter((item) => item.kind === "folder").map(({ kind, ...rest }) => rest),
      files: slice.filter((item) => item.kind === "file").map(({ kind, ...rest }) => rest),
      next,
    };
  }

  async function stat(path) {
    await ensureRoot();
    let info;
    try {
      info = await lstat(abs(path));
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new XfmError("Symbolic links are not supported.", 400, "unsupported");
    }
    const isFolder = info.isDirectory();
    return {
      name: baseName(path),
      path,
      isFolder,
      size: isFolder ? 0 : info.size,
      lastModified: info.mtime.toISOString(),
      etag: null,
      contentType: null,
    };
  }

  async function makeFolder(path) {
    await ensureRoot();
    try {
      await mkdir(abs(path), { recursive: true });
    } catch (error) {
      if (error.code === "EEXIST" || error.code === "ENOTDIR") {
        throw new XfmError("A file already exists with that name.", 409, "conflict");
      }
      throw error;
    }
    return { name: baseName(path), path };
  }

  async function move(from, to) {
    await ensureRoot();
    const source = abs(from);
    try {
      await lstat(source);
    } catch (error) {
      if (missing(error)) throw new XfmError("Source not found.", 404, "not_found");
      throw error;
    }
    await mkdir(dirname(abs(to)), { recursive: true });
    await rename(source, abs(to));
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
    if (info.isDirectory() && !recursive) {
      const entries = await readdir(target);
      if (entries.length > 0) throw new XfmError("Folder is not empty.", 409, "not_empty");
    }
    await rm(target, { recursive: !!recursive, force: false });
    return true;
  }

  async function read(path) {
    const item = await stat(path);
    if (!item) return null;
    if (item.isFolder) throw new XfmError("Folders cannot be downloaded.", 400, "is_folder");
    return {
      stream: createReadStream(abs(path)),
      size: item.size,
      lastModified: item.lastModified,
    };
  }

  async function write(path, body, { size = null, max = Infinity } = {}) {
    await ensureRoot();
    if (!body) throw new XfmError("Missing body.", 400, "bad_request");

    const target = abs(path);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.xfm-${crypto.randomUUID()}.part`;

    let written = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        written += chunk.length;
        if (written > max) {
          callback(new XfmError(`File exceeds the ${Math.round(max / 1024 / 1024)} MB limit.`, 413, "too_large"));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(Readable.fromWeb(body), counter, createWriteStream(tmp));
      if (size !== null && size !== undefined && written !== Number(size)) {
        throw new XfmError("Uploaded size does not match the signed URL.", 400, "size_mismatch");
      }
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    return { path, size: written };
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
