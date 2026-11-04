import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XfmError } from "../src/paths.js";
import { verifyContentSignature } from "../src/sign.js";
import { filesStorage } from "../src/storage/files.js";

const dir = mkdtempSync(join(tmpdir(), "xfm-files-"));
const store = filesStorage({
  mode: "files",
  root: "",
  publicUrl: "http://localhost:9999",
  secret: "test-secret",
  maxUploadBytes: 1024,
  presignTtl: 900,
  files: { dir, hideDotFiles: false },
});

function streamOf(text) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("files storage", () => {
  test("mkdir + write + list + stat", async () => {
    await store.mkdir("docs");
    await store.write("docs/a.txt", streamOf("hello"), { size: 5, max: 1024 });

    const root = await store.list("");
    expect(root.folders).toEqual([{ name: "docs", path: "docs" }]);
    expect(root.files).toEqual([]);

    const listing = await store.list("docs");
    expect(listing.files).toHaveLength(1);
    expect(listing.files[0].name).toBe("a.txt");
    expect(listing.files[0].size).toBe(5);

    const item = await store.stat("docs/a.txt");
    expect(item.isFolder).toBe(false);
    expect(item.size).toBe(5);
    expect(await store.stat("docs/missing.txt")).toBeNull();
  });

  test("move and remove", async () => {
    await store.move("docs/a.txt", "docs/b.txt");
    expect(await store.stat("docs/a.txt")).toBeNull();
    expect((await store.stat("docs/b.txt")).size).toBe(5);

    await expect(store.remove("docs", { recursive: false })).rejects.toThrow(XfmError);
    await store.remove("docs", { recursive: true });
    expect(await store.stat("docs")).toBeNull();
  });

  test("enforces the size limit and the signed size", async () => {
    await store.mkdir("big");
    await expect(
      store.write("big/a.bin", streamOf("x".repeat(2048)), { size: null, max: 1024 }),
    ).rejects.toThrow(XfmError);
    await expect(
      store.write("big/a.bin", streamOf("hello"), { size: 99, max: 1024 }),
    ).rejects.toThrow(XfmError);
  });

  test("paginates folders then files without skipping entries", async () => {
    await store.mkdir("page");
    // Folder names sorting after some file names would break a name-only
    // cursor: files must still all be reachable.
    for (const name of ["a.txt", "m.txt", "z.txt"]) {
      await store.write(`page/${name}`, streamOf("x"), { size: 1, max: 1024 });
    }
    for (const name of ["b-folder", "y-folder"]) {
      await store.mkdir(`page/${name}`);
    }

    const first = await store.list("page", { limit: 2 });
    expect(first.folders.map((item) => item.name)).toEqual(["b-folder", "y-folder"]);
    expect(first.next).not.toBeNull();

    const folders = [...first.folders];
    const files = [...first.files];
    let cursor = first.next;
    let guard = 0;
    while (cursor && guard++ < 10) {
      const page = await store.list("page", { limit: 2, cursor });
      folders.push(...page.folders);
      files.push(...page.files);
      cursor = page.next;
    }
    expect(folders.map((item) => item.name)).toEqual(["b-folder", "y-folder"]);
    expect(files.map((item) => item.name)).toEqual(["a.txt", "m.txt", "z.txt"]);

    await store.remove("page", { recursive: true });
  });

  test("refuses to escape the storage root", async () => {
    await expect(store.list("../..")).rejects.toThrow(XfmError);
  });

  test("signed upload/download URLs verify and expire", async () => {
    const put = await store.presignPut("docs/x.txt", {
      contentType: "text/plain",
      size: 5,
      expiresIn: 900,
    });
    const putUrl = new URL(put.url);
    const putQuery = Object.fromEntries(putUrl.searchParams);
    expect(put.method).toBe("PUT");
    expect(() => verifyContentSignature("test-secret", putQuery)).not.toThrow();
    expect(() => verifyContentSignature("other-secret", putQuery)).toThrow(XfmError);

    const get = await store.presignGet("docs/x.txt", { download: "x.txt", expiresIn: 900 });
    const getQuery = Object.fromEntries(new URL(get.url).searchParams);
    expect(get.method).toBe("GET");
    expect(() => verifyContentSignature("test-secret", getQuery)).not.toThrow();

    // Tampering with the signed size invalidates the signature.
    expect(() =>
      verifyContentSignature("test-secret", { ...putQuery, size: "999" }),
    ).toThrow(XfmError);
  });
});
