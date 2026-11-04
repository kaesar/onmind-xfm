import { filesStorage } from "./files.js";
import { s3Storage } from "./s3.js";

export function storageFromConfig(cfg) {
  return cfg.mode === "s3" ? s3Storage(cfg) : filesStorage(cfg);
}
