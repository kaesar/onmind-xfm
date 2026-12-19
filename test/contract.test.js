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

async function readText(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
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

    test("metadata, range reads, copy, setMeta, listFlat and internal paths", async () => {
      const { store, cleanup } = make();
      try {
        await store.mkdir("extra");
        await store.write("extra/a.txt", "hello world", {
          contentType: "text/plain",
          metadata: { Owner: "Andrey" },
        });

        const file = await store.stat("extra/a.txt");
        expect(file.contentType).toBe("text/plain");
        expect(file.metadata).toEqual({ owner: "Andrey" });

        const part = await store.read("extra/a.txt", { start: 2, end: 4 });
        expect(await readText(part.stream)).toBe("llo");
        expect(part.size).toBe(11);
        expect(part.contentLength).toBe(3);
        expect(part.range).toEqual({ start: 2, end: 4 });
        expect(part.contentType).toBe("text/plain");
        expect(part.metadata).toEqual({ owner: "Andrey" });

        await store.copy("extra/a.txt", "extra/copied.txt");
        const copied = await store.stat("extra/copied.txt");
        expect(copied.contentType).toBe("text/plain");
        expect(copied.metadata).toEqual({ owner: "Andrey" });

        await store.setMeta("extra/copied.txt", { metadata: { Tag: "x" } });
        const relabeled = await store.stat("extra/copied.txt");
        expect(relabeled.contentType).toBe("text/plain");
        expect(relabeled.metadata).toEqual({ tag: "x" });

        await store.copy("extra/a.txt", "extra/other.txt", {
          contentType: "text/plain",
          metadata: { Other: "yes" },
        });
        expect((await store.stat("extra/other.txt")).metadata).toEqual({ other: "yes" });

        // Reserved `.xfm-*` paths are hidden from listings (metadata sidecars
        // in files mode, staged blocks in both modes).
        await store.write("extra/.xfm-staging/hidden", "secret");
        const listed = await store.list("extra", { limit: 100 });
        expect(listed.files.map((item) => item.name)).toEqual([
          "a.txt",
          "copied.txt",
          "other.txt",
        ]);

        await store.mkdir("extra/sub");
        await store.write("extra/sub/nested.txt", "nested");
        const flat = await store.listFlat("extra/");
        expect(flat.map((item) => item.path)).toEqual([
          "extra/a.txt",
          "extra/copied.txt",
          "extra/other.txt",
          "extra/sub/nested.txt",
        ]);
        expect((await store.listFlat("extra/other")).map((item) => item.path)).toEqual([
          "extra/other.txt",
        ]);
        expect(flat.find((item) => item.path === "extra/a.txt").contentType).toBe("text/plain");
      } finally {
        cleanup();
      }
    });
  });
}

runContract("files", makeFilesStore);
runContract("s3", makeS3Store);
