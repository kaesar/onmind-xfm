// Minimal content-type guessing + safe Content-Disposition values.
// Downloads are always served as attachments (never inline), so an uploaded
// HTML/SVG file cannot execute on the XFM/S3 origin.

const TYPES = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
};

export function guessType(name) {
  const clean = String(name || "").toLowerCase();
  const index = clean.lastIndexOf(".");
  if (index < 0) return "application/octet-stream";
  return TYPES[clean.slice(index)] || "application/octet-stream";
}

export function safeFilename(name) {
  const clean = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "-")
    .replace(/"/g, "")
    .trim();
  return clean || "download";
}

// ASCII fallback + RFC 5987 form for non-ASCII names.
export function contentDisposition(name) {
  const clean = safeFilename(name);
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}
