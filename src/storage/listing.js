// Shared listing contract for every storage adapter.
//
// Entries are sorted folders-first and then by name in code-point order, and
// paginated with an opaque composite cursor ("0:<name>" for folders,
// "1:<name>" for files). Keeping this here guarantees that `files` and `s3`
// return the same order and cursor semantics even though the backends list
// differently.

import { baseName, XfmError } from "../paths.js";

export const MAX_FOLDER_OBJECTS = 5000;

export function folderEntry(path) {
  return { kind: "folder", name: baseName(path), path };
}

export function fileEntry(
  path,
  { size = 0, lastModified = null, etag = null, contentType = null } = {},
) {
  return {
    kind: "file",
    name: baseName(path),
    path,
    size,
    lastModified,
    etag,
    contentType,
  };
}

export function compareEntries(a, b) {
  if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function sortEntries(items) {
  return [...items].sort(compareEntries);
}

const sortKey = (item) => `${item.kind === "folder" ? "0" : "1"}:${item.name}`;

export function paginate(items, { cursor = "", limit = 200 } = {}) {
  const sorted = sortEntries(items);
  let start = 0;
  if (cursor) {
    const index = sorted.findIndex((item) => sortKey(item) > cursor);
    start = index < 0 ? sorted.length : index;
  }
  const slice = sorted.slice(start, start + limit);
  const last = slice[slice.length - 1];
  const strip = ({ kind, ...rest }) => rest;

  return {
    folders: slice.filter((item) => item.kind === "folder").map(strip),
    files: slice.filter((item) => item.kind === "file").map(strip),
    next: last && start + slice.length < sorted.length ? sortKey(last) : null,
  };
}

export function isDescendant(parent, child) {
  return parent !== child && child.startsWith(parent ? `${parent}/` : "");
}

// Internal bookkeeping (metadata sidecars, staged blocks) lives under reserved
// `.xfm-*` path segments. Adapters never expose those entries in listings and
// the Blob facade rejects user paths that use them.
export const INTERNAL_PREFIX = ".xfm-";

export function isInternalName(name) {
  return String(name || "").startsWith(INTERNAL_PREFIX);
}

export function isInternalPath(path) {
  return String(path || "")
    .split("/")
    .some((segment) => isInternalName(segment));
}

export function tooManyObjects() {
  return new XfmError(
    `Folder has more than ${MAX_FOLDER_OBJECTS} objects; operate on a subfolder.`,
    400,
    "too_many_objects",
  );
}
