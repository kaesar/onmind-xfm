// Canonical paths for XFM.
//
// A "path" is always relative to the storage root: no leading slash, no
// backslashes, no empty segments and no `..`. The same value is used for S3
// keys and for filesystem paths, so validation lives in one place.

export class XfmError extends Error {
  constructor(message, status = 400, code = "bad_request") {
    super(message);
    this.name = "XfmError";
    this.status = status;
    this.code = code;
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

export function normalizePath(input, { allowRoot = true } = {}) {
  let value = String(input ?? "").trim();
  value = value.replace(/\\/g, "/");

  if (CONTROL.test(value)) {
    throw new XfmError("Path contains control characters.", 400, "invalid_path");
  }

  const folder = value.endsWith("/");
  const segments = [];
  for (const raw of value.split("/")) {
    if (!raw || raw === ".") continue;
    if (raw === "..") {
      throw new XfmError("Path traversal is not allowed.", 400, "invalid_path");
    }
    if (raw.length > 255) {
      throw new XfmError("Path segment is too long.", 400, "invalid_path");
    }
    segments.push(raw);
  }

  const path = segments.join("/");
  if (!path && !allowRoot) {
    throw new XfmError("Path is required.", 400, "invalid_path");
  }
  if (path.length > 1024) {
    throw new XfmError("Path is too long.", 400, "invalid_path");
  }
  return { path, folder };
}

export function requirePath(input, options) {
  const { path } = normalizePath(input, options);
  if (!path) throw new XfmError("Path is required.", 400, "invalid_path");
  return path;
}

export function baseName(path) {
  const clean = String(path || "").replace(/\/+$/, "");
  const index = clean.lastIndexOf("/");
  return index < 0 ? clean : clean.slice(index + 1);
}

export function parentPath(path) {
  const clean = String(path || "").replace(/\/+$/, "");
  const index = clean.lastIndexOf("/");
  return index < 0 ? "" : clean.slice(0, index);
}

// Join a validated parent with a single child name (no separators allowed).
export function childPath(parent, name) {
  const clean = String(name ?? "").trim();
  if (!clean || clean === "." || clean === ".." || /[\\/]/.test(clean) || CONTROL.test(clean)) {
    throw new XfmError("Invalid name.", 400, "invalid_name");
  }
  if (clean.length > 255) {
    throw new XfmError("Name is too long.", 400, "invalid_name");
  }
  return parent ? `${parent}/${clean}` : clean;
}

// S3 key for a logical path. `root` is a validated prefix such as "files".
export function keyFor(root, path) {
  const parts = [root, path].map((part) => String(part || "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
  return parts.join("/");
}

// Split an S3 key back into a logical path under `root`.
export function pathFromKey(root, key) {
  const prefix = String(root || "").replace(/^\/+|\/+$/g, "");
  let value = String(key || "");
  if (prefix) {
    if (value !== prefix && !value.startsWith(`${prefix}/`)) return null;
    value = value === prefix ? "" : value.slice(prefix.length + 1);
  }
  return value.replace(/\/+$/, "");
}
