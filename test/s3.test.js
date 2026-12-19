import { describe, expect, test } from "bun:test";
import { XfmError } from "../src/paths.js";
import { s3Storage } from "../src/storage/s3.js";
import { createFakeS3 } from "./helpers/fake-s3.js";

const baseCfg = {
  mode: "s3",
  root: "",
  maxUploadBytes: 1024 * 1024,
  presignTtl: 900,
  s3: {
    bucket: "test-bucket",
    prefix: "",
    region: "us-east-1",
    endpoint: "",
    forcePathStyle: false,
  },
};

function makeStore(overrides = {}, fakeOptions = {}) {
  const fake = createFakeS3(fakeOptions);
  const cfg = {
    ...baseCfg,
    ...overrides,
    s3: { ...baseCfg.s3, ...(overrides.s3 || {}) },
  };
  return { fake, store: s3Storage(cfg, { client: fake }), cfg };
}

describe("s3 storage", () => {
  test("applies XFM_S3_PREFIX followed by XFM_ROOT to every key", async () => {
    const { fake, store } = makeStore({ root: "root", s3: { prefix: "files" } });

    await store.mkdir("docs");
    expect(fake.has("files/root/docs/")).toBe(true);

    fake.put("files/root/docs/a.txt", "hello", { contentType: "text/plain" });
    const listing = await store.list("docs");
    expect(listing.files.map((file) => file.name)).toEqual(["a.txt"]);

    const item = await store.stat("docs/a.txt");
    expect(item.isFolder).toBe(false);
    expect(item.size).toBe(5);
    expect(item.contentType).toBe("text/plain");
    expect(item.etag).toBeTruthy();

    const folder = await store.stat("docs");
    expect(folder.isFolder).toBe(true);
    expect(folder.path).toBe("docs");

    await store.move("docs/a.txt", "docs/b.txt");
    expect(fake.has("files/root/docs/a.txt")).toBe(false);
    expect(fake.has("files/root/docs/b.txt")).toBe(true);
    expect(fake.keys().every((key) => key.startsWith("files/root/"))).toBe(true);
  });

  test("stat detects folders from markers and from child objects", async () => {
    const { fake, store } = makeStore();

    await store.mkdir("empty");
    expect((await store.stat("empty")).isFolder).toBe(true);

    fake.put("implicit/child.txt", "x");
    const implicit = await store.stat("implicit");
    expect(implicit.isFolder).toBe(true);
    expect(implicit.name).toBe("implicit");

    expect(await store.stat("missing")).toBeNull();
    expect((await store.stat("")).isFolder).toBe(true);
    expect((await store.stat("implicit/child.txt")).isFolder).toBe(false);
  });

  test("lists folders first and paginates with the files-mode cursor", async () => {
    const { fake, store } = makeStore();

    fake.put("page/a.txt", "x");
    fake.put("page/m.txt", "x");
    fake.put("page/z.txt", "x");
    await store.mkdir("page/b-folder");
    await store.mkdir("page/y-folder");

    const first = await store.list("page", { limit: 2 });
    expect(first.folders.map((item) => item.name)).toEqual(["b-folder", "y-folder"]);
    expect(first.files).toEqual([]);
    expect(first.next).toBe("0:y-folder");

    const second = await store.list("page", { limit: 2, cursor: first.next });
    expect(second.folders).toEqual([]);
    expect(second.files.map((item) => item.name)).toEqual(["a.txt", "m.txt"]);
    expect(second.next).toBe("1:m.txt");

    const third = await store.list("page", { limit: 2, cursor: second.next });
    expect(third.files.map((item) => item.name)).toEqual(["z.txt"]);
    expect(third.next).toBeNull();
  });

  test("moves folders by copying everything first and rolling back on failure", async () => {
    let failDest = null;
    const { fake, store } = makeStore(
      { root: "root", s3: { prefix: "files" } },
      { onCopy: ({ destKey }) => failDest !== null && destKey === failDest },
    );

    fake.put("files/root/src/a.txt", "a");
    fake.put("files/root/src/b.txt", "b");
    fake.put("files/root/src/c.txt", "c");

    failDest = "files/root/dst/b.txt";
    await expect(store.move("src", "dst")).rejects.toThrow("Injected copy failure");

    expect(fake.keys().filter((key) => key.startsWith("files/root/dst/"))).toEqual([]);
    expect(fake.keys().filter((key) => key.startsWith("files/root/src/"))).toEqual([
      "files/root/src/a.txt",
      "files/root/src/b.txt",
      "files/root/src/c.txt",
    ]);

    failDest = null;
    await store.move("src", "dst");
    expect(fake.keys().filter((key) => key.startsWith("files/root/src/"))).toEqual([]);
    expect(fake.keys().filter((key) => key.startsWith("files/root/dst/"))).toEqual([
      "files/root/dst/a.txt",
      "files/root/dst/b.txt",
      "files/root/dst/c.txt",
    ]);
  });

  test("encodes CopySource per segment and moves zero-byte folder markers", async () => {
    const { fake, store } = makeStore();

    fake.put("docs/a+b c%.txt", "data", { contentType: "text/plain" });
    await store.move("docs/a+b c%.txt", "docs/renamed.txt");

    const copy = fake.commands.find((command) => command.name === "CopyObjectCommand");
    expect(copy.input.CopySource).toBe("test-bucket/docs/a%2Bb%20c%25.txt");
    expect(fake.get("docs/renamed.txt").contentType).toBe("text/plain");
    expect(fake.has("docs/a+b c%.txt")).toBe(false);

    await store.mkdir("old");
    fake.put("old/file name.txt", "x");
    await store.move("old", "new");
    expect(fake.has("new/")).toBe(true);
    expect(fake.has("new/file name.txt")).toBe(true);
    expect(fake.keys().some((key) => key.startsWith("old/"))).toBe(false);
  });

  test("rolls back a file copy if deleting the source fails", async () => {
    let failDeleteKey = null;
    const { fake, store } = makeStore(
      {},
      { onDelete: ({ key }) => failDeleteKey !== null && key === failDeleteKey },
    );

    fake.put("docs/a.txt", "hello", { contentType: "text/plain" });
    failDeleteKey = "docs/a.txt";

    await expect(store.move("docs/a.txt", "docs/b.txt")).rejects.toThrow("Injected delete failure");
    expect(fake.has("docs/b.txt")).toBe(false);
    expect(fake.has("docs/a.txt")).toBe(true);
  });

  test("remove enforces empty folders and deletes recursively", async () => {
    const { fake, store } = makeStore();

    await store.mkdir("empty");
    await store.remove("empty");
    expect(fake.has("empty/")).toBe(false);

    await store.mkdir("full");
    fake.put("full/a.txt", "x");
    await expect(store.remove("full", { recursive: false })).rejects.toThrow(XfmError);
    expect(fake.has("full/a.txt")).toBe(true);

    await store.remove("full", { recursive: true });
    expect(fake.keys().filter((key) => key.startsWith("full/"))).toEqual([]);
    await expect(store.remove("missing")).rejects.toThrow(XfmError);
  });

  test("presigned URLs use the prefixed and rooted key", async () => {
    const previousKey = process.env.AWS_ACCESS_KEY_ID;
    const previousSecret = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_ACCESS_KEY_ID = "test-key";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    try {
      const store = s3Storage({
        mode: "s3",
        root: "root",
        maxUploadBytes: 1024 * 1024,
        presignTtl: 60,
        s3: {
          bucket: "test-bucket",
          prefix: "files",
          region: "us-east-1",
          endpoint: "http://localhost:9000",
          forcePathStyle: true,
        },
      });

      const put = await store.presignPut("docs/a.txt", {
        contentType: "text/plain",
        size: 5,
        expiresIn: 60,
      });
      expect(new URL(put.url).pathname).toBe("/test-bucket/files/root/docs/a.txt");
      expect(put.headers["Content-Type"]).toBe("text/plain");

      const get = await store.presignGet("docs/a.txt", { download: "a.txt", expiresIn: 60 });
      const url = new URL(get.url);
      expect(url.pathname).toBe("/test-bucket/files/root/docs/a.txt");
      expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    } finally {
      if (previousKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = previousKey;
      if (previousSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = previousSecret;
    }
  });
});
