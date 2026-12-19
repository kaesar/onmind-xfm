// Contract suite shared by the storage adapters. It must pass identically for
// files and s3 so API clients cannot tell the modes apart.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFor, XfmError } from "../src/paths.js";
import { filesStorage } from "../src/storage/files.js";
import { s3Storage } from "../src/storage/s3.js";
import { createFakeS3 } from "./helpers/fake-s3.js";

function streamOf(text) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeFilesStore() {
  const dir = mkdtempSync(join(tmpdir(), "xfm-contract-"));
  const store = filesStorage({
    mode: "files",
    root: "",
    publicUrl: "http://localhost:9999",
    secret: "test-secret",
    maxUploadBytes: 1024 * 1024,
    presignTtl: 900,
    files: { dir, hideDotFiles: false },
  });
  return {
    store,
    seed: (path, text) =>
      store.write(path, streamOf(text), { size: Buffer.byteLength(text), max: 1024 * 1024 }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeS3Store() {
  const cfg = {
    mode: "s3",
    root: "root",
    maxUploadBytes: 1024 * 1024,
    presignTtl: 900,
    s3: {
      bucket: "test-bucket",
      prefix: "files",
      region: "us-east-1",
      endpoint: "",
      forcePathStyle: false,
    },
  };
  const fake = createFakeS3({ bucket: cfg.s3.bucket });
  const keyRoot = keyFor(cfg.s3.prefix, cfg.root);
  return {
    store: s3Storage(cfg, { client: fake }),
    seed: async (path, text) => fake.put(keyFor(keyRoot, path), text),
    cleanup: () => {},
  };
}

function runContract(name, make) {
  describe(`${name} storage contract`, () => {
    test("mkdir, stat, paged listing, move and remove behave the same", async () => {
      const { store, seed, cleanup } = make();
      try {
        await store.mkdir("page");
        for (const file of ["a.txt", "m.txt", "z.txt"]) {
          await seed(`page/${file}`, file);
        }
        await store.mkdir("page/b-folder");
        await store.mkdir("page/y-folder");

        expect((await store.stat("page")).isFolder).toBe(true);
        expect((await store.stat("page/a.txt")).isFolder).toBe(false);

        const folders = [];
        const files = [];
        let cursor = "";
        for (let guard = 0; guard < 10; guard++) {
          const page = await store.list("page", { limit: 2, cursor });
          folders.push(...page.folders.map((item) => item.name));
          files.push(...page.files.map((item) => item.name));
          cursor = page.next || "";
          if (!cursor) break;
        }
        expect(folders).toEqual(["b-folder", "y-folder"]);
        expect(files).toEqual(["a.txt", "m.txt", "z.txt"]);

        const first = await store.list("page", { limit: 2 });
        expect(first.next).toBe("0:y-folder");

        await store.move("page", "moved");
        expect(await store.stat("page")).toBeNull();
        expect((await store.stat("moved")).isFolder).toBe(true);
        expect(await store.stat("moved/a.txt")).not.toBeNull();

        await expect(store.remove("moved", { recursive: false })).rejects.toThrow(XfmError);
        await store.remove("moved", { recursive: true });
        expect(await store.stat("moved")).toBeNull();
      } finally {
        cleanup();
      }
    });
  });
}

runContract("files", makeFilesStore);
runContract("s3", makeS3Store);
