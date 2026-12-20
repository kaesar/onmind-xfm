// Raw HTTP tests for the Azure Blob protocol facade (/blob). These exercise
// protocol details (status codes, headers, XML, block staging, auth) without
// depending on the Azure SDK; test/blob-sdk.test.js drives the same server with
// the official client.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { configFromEnv } from "../src/config.js";
import { s3Storage } from "../src/storage/s3.js";
import { createFakeS3 } from "./helpers/fake-s3.js";

async function withServer(env, fn) {
  const dir = mkdtempSync(join(tmpdir(), "xfm-blob-"));
  const fullEnv = {
    XFM_ENV: "dev",
    XFM_MODE: "files",
    XFM_DATA_DIR: dir,
    XFM_BLOB_ACCOUNT: "xfm",
    XFM_BLOB_KEY: "",
    ...env,
  };
  const app = createApp(fullEnv);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    return await fn({ app, origin, base: `${origin}/blob`, dir, env: fullEnv });
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Azure Blob facade", () => {
  test("container create, list, metadata, properties and delete", async () => {
    await withServer({}, async ({ origin, base }) => {
      const empty = await fetch(`${base}?comp=list`);
      expect(empty.status).toBe(200);
      expect(await empty.text()).toContain("<Containers></Containers>");

      const missing = await fetch(`${base}/docs?restype=container`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("x-ms-error-code")).toBe("ContainerNotFound");

      const created = await fetch(`${base}/docs?restype=container`, {
        method: "PUT",
        headers: { "x-ms-meta-team": "red" },
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("etag")).toBeTruthy();

      const duplicate = await fetch(`${base}/docs?restype=container`, { method: "PUT" });
      expect(duplicate.status).toBe(409);
      expect(duplicate.headers.get("x-ms-error-code")).toBe("ContainerAlreadyExists");

      const head = await fetch(`${base}/docs?restype=container`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("x-ms-meta-team")).toBe("red");

      const setMeta = await fetch(`${base}/docs?restype=container&comp=metadata`, {
        method: "PUT",
        headers: { "x-ms-meta-owner": "andrey" },
      });
      expect(setMeta.status).toBe(200);
      expect(setMeta.headers.get("x-ms-meta-owner")).toBe("andrey");
      expect(setMeta.headers.get("x-ms-meta-team")).toBeNull();

      const list = await fetch(`${base}?comp=list&include=metadata`);
      expect(list.status).toBe(200);
      const xml = await list.text();
      expect(xml).toContain("<Name>docs</Name>");
      expect(xml).toContain("<owner>andrey</owner>");

      // Containers are top-level folders in the shared storage adapter.
      const files = await (await fetch(`${origin}/files`)).json();
      expect(files.folders.map((item) => item.name)).toContain("docs");

      const removed = await fetch(`${base}/docs?restype=container`, { method: "DELETE" });
      expect(removed.status).toBe(202);
      expect((await fetch(`${base}/docs?restype=container`)).status).toBe(404);
    });
  });

  test("blob put, head, get, range, metadata, properties and delete", async () => {
    await withServer({}, async ({ origin, base }) => {
      await fetch(`${base}/docs?restype=container`, { method: "PUT" });
      const put = await fetch(`${base}/docs/hello.txt`, {
        method: "PUT",
        headers: {
          "x-ms-blob-type": "BlockBlob",
          "content-type": "text/plain",
          "x-ms-meta-Owner": "Andrey",
        },
        body: "hello world",
      });
      expect(put.status).toBe(201);
      const etag = put.headers.get("etag");
      expect(etag).toBeTruthy();

      const head = await fetch(`${base}/docs/hello.txt`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("11");
      expect(head.headers.get("content-type")).toBe("text/plain");
      expect(head.headers.get("x-ms-blob-type")).toBe("BlockBlob");
      expect(head.headers.get("x-ms-meta-owner")).toBe("Andrey");
      expect(head.headers.get("etag")).toBe(etag);

      const full = await fetch(`${base}/docs/hello.txt`);
      expect(full.status).toBe(200);
      expect(full.headers.get("content-length")).toBe("11");
      expect(await full.text()).toBe("hello world");

      const range = await fetch(`${base}/docs/hello.txt`, {
        headers: { Range: "bytes=2-4" },
      });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-range")).toBe("bytes 2-4/11");
      expect(range.headers.get("content-length")).toBe("3");
      expect(await range.text()).toBe("llo");

      const suffix = await fetch(`${base}/docs/hello.txt`, {
        headers: { "x-ms-range": "bytes=-3" },
      });
      expect(suffix.status).toBe(206);
      expect(await suffix.text()).toBe("rld");

      const badRange = await fetch(`${base}/docs/hello.txt`, {
        headers: { Range: "bytes=20-30" },
      });
      expect(badRange.status).toBe(416);
      expect(badRange.headers.get("x-ms-error-code")).toBe("InvalidRange");

      // Metadata sidecars are hidden from the JSON API, and blob metadata is
      // visible through the shared storage item.
      const listing = await (await fetch(`${origin}/files?path=docs`)).json();
      expect(listing.files.map((item) => item.name)).toEqual(["hello.txt"]);
      expect(listing.files[0].name.startsWith(".xfm-")).toBe(false);
      const stat = await (await fetch(`${origin}/files/stat?path=docs/hello.txt`)).json();
      expect(stat.item.contentType).toBe("text/plain");
      expect(stat.item.metadata).toEqual({ owner: "Andrey" });

      const setMeta = await fetch(`${base}/docs/hello.txt?comp=metadata`, {
        method: "PUT",
        headers: { "x-ms-meta-newkey": "value" },
      });
      expect(setMeta.status).toBe(200);
      const afterMeta = await fetch(`${base}/docs/hello.txt`, { method: "HEAD" });
      expect(afterMeta.headers.get("x-ms-meta-newkey")).toBe("value");
      expect(afterMeta.headers.get("x-ms-meta-owner")).toBeNull();
      expect(afterMeta.headers.get("content-type")).toBe("text/plain");

      const setProps = await fetch(`${base}/docs/hello.txt?comp=properties`, {
        method: "PUT",
        headers: { "x-ms-blob-content-type": "application/json" },
      });
      expect(setProps.status).toBe(200);
      expect(
        (await fetch(`${base}/docs/hello.txt`, { method: "HEAD" })).headers.get("content-type"),
      ).toBe("application/json");

      const conflict = await fetch(`${base}/docs/hello.txt`, {
        method: "PUT",
        headers: { "if-none-match": "*", "x-ms-blob-type": "BlockBlob" },
        body: "again",
      });
      expect(conflict.status).toBe(409);
      expect(conflict.headers.get("x-ms-error-code")).toBe("BlobAlreadyExists");

      const precondition = await fetch(`${base}/docs/hello.txt`, {
        method: "PUT",
        headers: { "if-match": '"nope"', "x-ms-blob-type": "BlockBlob" },
        body: "again",
      });
      expect(precondition.status).toBe(412);
      expect(precondition.headers.get("x-ms-error-code")).toBe("ConditionNotMet");

      const notModified = await fetch(`${base}/docs/hello.txt`, {
        method: "HEAD",
        headers: { "if-none-match": etag },
      });
      expect(notModified.status).toBe(304);

      const copy = await fetch(`${base}/docs/copied.txt`, {
        method: "PUT",
        headers: { "x-ms-copy-source": `${base}/docs/hello.txt` },
      });
      expect(copy.status).toBe(202);
      expect(copy.headers.get("x-ms-copy-status")).toBe("success");
      expect(await (await fetch(`${base}/docs/copied.txt`)).text()).toBe("hello world");

      const removed = await fetch(`${base}/docs/hello.txt`, { method: "DELETE" });
      expect(removed.status).toBe(202);
      const gone = await fetch(`${base}/docs/hello.txt`, { method: "HEAD" });
      expect(gone.status).toBe(404);
      expect(gone.headers.get("x-ms-error-code")).toBe("BlobNotFound");
    });
  });

  test("missing containers and invalid/reserved names are rejected", async () => {
    await withServer({}, async ({ base }) => {
      const noContainer = await fetch(`${base}/nope/file.txt`, {
        method: "PUT",
        headers: { "x-ms-blob-type": "BlockBlob" },
        body: "x",
      });
      expect(noContainer.status).toBe(404);
      expect(noContainer.headers.get("x-ms-error-code")).toBe("ContainerNotFound");

      await fetch(`${base}/docs?restype=container`, { method: "PUT" });
      for (const path of [
        "docs/.xfm-staging/hidden",
        "docs/a/.xfm-meta-123.json",
        "docs/a%2F..%2Fb",
      ]) {
        const response = await fetch(`${base}/${path}`, {
          method: "PUT",
          headers: { "x-ms-blob-type": "BlockBlob" },
          body: "x",
        });
        expect(response.status).toBe(400);
        expect(response.headers.get("x-ms-error-code")).toBe("InvalidResourceName");
      }

      const invalidContainer = await fetch(`${base}/Bad_Name?restype=container`, {
        method: "PUT",
      });
      expect(invalidContainer.status).toBe(400);
      expect(invalidContainer.headers.get("x-ms-error-code")).toBe("InvalidResourceName");

      const reservedApi = await fetch(`${base.replace(/\/blob$/, "")}/files/stat?path=docs/.xfm-staging/x`);
      expect(reservedApi.status).toBe(400);
    });
  });

  test("blob listing paginates and supports prefix, delimiter and metadata", async () => {
    await withServer({}, async ({ base }) => {
      await fetch(`${base}/docs?restype=container`, { method: "PUT" });
      const blobs = [
        ["a.txt", "a", {}],
        ["dir/b.txt", "b", { "x-ms-meta-tag": "one" }],
        ["dir/c.txt", "c", {}],
        ["dir/sub/d.txt", "d", {}],
        ["other.txt", "o", {}],
      ];
      for (const [name, body, headers] of blobs) {
        await fetch(`${base}/docs/${name}`, {
          method: "PUT",
          headers: { "x-ms-blob-type": "BlockBlob", "content-type": "text/plain", ...headers },
          body,
        });
      }

      const names = [];
      let marker = "";
      for (let guard = 0; guard < 10; guard++) {
        const query = new URLSearchParams({
          restype: "container",
          comp: "list",
          maxresults: "2",
          ...(marker ? { marker } : {}),
        });
        const response = await fetch(`${base}/docs?${query}`);
        const xml = await response.text();
        names.push(...[...xml.matchAll(/<Blob><Name>([^<]+)<\/Name>/g)].map((match) => match[1]));
        const next = /<NextMarker>([^<]*)<\/NextMarker>/.exec(xml)?.[1] || "";
        marker = next;
        if (!marker) break;
      }
      expect(names).toEqual([
        "a.txt",
        "dir/b.txt",
        "dir/c.txt",
        "dir/sub/d.txt",
        "other.txt",
      ]);

      const hierarchy = await (
        await fetch(
          `${base}/docs?restype=container&comp=list&prefix=dir/&delimiter=%2F&include=metadata`,
        )
      ).text();
      expect(hierarchy).toContain("<Name>dir/b.txt</Name>");
      expect(hierarchy).toContain("<Name>dir/c.txt</Name>");
      expect(hierarchy).toContain("<BlobPrefix><Name>dir/sub/</Name></BlobPrefix>");
      expect(hierarchy).toContain("<tag>one</tag>");
      expect(hierarchy).not.toContain("dir/sub/d.txt");
    });
  });

  test("block staging composes blobs in listed order and stays hidden", async () => {
    await withServer({}, async ({ origin, base, dir }) => {
      await fetch(`${base}/docs?restype=container`, { method: "PUT" });
      const first = Buffer.from("hello ").toString("base64");
      const second = Buffer.from("a/b? world").toString("base64");

      for (const [id, body] of [
        [first, "hello "],
        [second, "world"],
      ]) {
        const query = new URLSearchParams({ comp: "block", blockid: id });
        const response = await fetch(`${base}/docs/assembled.txt?${query}`, {
          method: "PUT",
          body,
        });
        expect(response.status).toBe(201);
      }

      // Staged blocks are internal and never listed as blobs or files.
      const blobList = await (
        await fetch(`${base}/docs?restype=container&comp=list`)
      ).text();
      expect(blobList).not.toContain(".xfm-staging");
      const files = await (await fetch(`${origin}/files?path=docs`)).json();
      expect(files.files).toEqual([]);
      expect(files.folders).toEqual([]);

      const stagedList = await (
        await fetch(`${base}/docs/assembled.txt?comp=blocklist`)
      ).text();
      expect(stagedList).toContain("<UncommittedBlocks>");
      expect(stagedList).toContain(`<Name>${first}</Name><Size>6</Size>`);
      expect(stagedList).toContain(`<Name>${second}</Name><Size>5</Size>`);
      expect(stagedList).not.toContain("<CommittedBlocks><Block>");

      const xml =
        `<?xml version="1.0" encoding="utf-8"?><BlockList>` +
        `<Latest>${first}</Latest><Uncommitted>${second}</Uncommitted></BlockList>`;
      const commit = await fetch(`${base}/docs/assembled.txt?comp=blocklist`, {
        method: "PUT",
        headers: {
          "x-ms-blob-content-type": "text/plain",
          "x-ms-meta-kind": "chunks",
        },
        body: xml,
      });
      expect(commit.status).toBe(201);

      const downloaded = await fetch(`${base}/docs/assembled.txt`);
      expect(downloaded.status).toBe(200);
      expect(await downloaded.text()).toBe("hello world");
      const head = await fetch(`${base}/docs/assembled.txt`, { method: "HEAD" });
      expect(head.headers.get("content-type")).toBe("text/plain");
      expect(head.headers.get("x-ms-meta-kind")).toBe("chunks");

      const committedList = await (
        await fetch(`${base}/docs/assembled.txt?comp=blocklist`)
      ).text();
      expect(committedList).toContain("<CommittedBlocks>");
      expect(committedList).toContain(`<Name>${first}</Name><Size>6</Size>`);
      expect(committedList).toContain(`<Name>${second}</Name><Size>5</Size>`);
      expect(committedList).toContain("<UncommittedBlocks />");

      // Staging cleanup removed the per-blob staging directory.
      const after = await (await fetch(`${origin}/files?path=docs`)).json();
      expect(after.files.map((item) => item.name)).toEqual(["assembled.txt"]);
      void dir;

      const missingBlock = await fetch(`${base}/docs/bad.txt?comp=blocklist`, {
        method: "PUT",
        body: `<BlockList><Latest>${Buffer.from("missing").toString("base64")}</Latest></BlockList>`,
      });
      expect(missingBlock.status).toBe(400);
      expect(missingBlock.headers.get("x-ms-error-code")).toBe("InvalidBlockList");
    });
  });

  test("SharedKey auth is required when configured and dev may be anonymous", async () => {
    const key = Buffer.from("super-secret-key").toString("base64");
    await withServer({ XFM_BLOB_KEY: key }, async ({ base }) => {
      const anonymous = await fetch(`${base}?comp=list`);
      expect(anonymous.status).toBe(403);
      expect(anonymous.headers.get("x-ms-error-code")).toBe("AuthenticationFailed");
      expect(await anonymous.text()).toContain("<Code>AuthenticationFailed</Code>");

      const wrong = await fetch(`${base}?comp=list`, {
        headers: { authorization: "SharedKey xfm:not-a-signature" },
      });
      expect(wrong.status).toBe(403);
    });

    await withServer({ XFM_BLOB_KEY: "" }, async ({ base }) => {
      expect((await fetch(`${base}?comp=list`)).status).toBe(200);
    });
  });

  test("the facade works over the S3 storage adapter under prefix/root", async () => {
    const env = {
      XFM_ENV: "dev",
      XFM_MODE: "s3",
      XFM_S3_BUCKET: "test-bucket",
      XFM_S3_PREFIX: "files",
      XFM_ROOT: "tenant",
      XFM_BLOB_ACCOUNT: "xfm",
      XFM_BLOB_KEY: "",
    };
    const cfg = configFromEnv(env);
    const fake = createFakeS3({ bucket: "test-bucket" });
    const store = s3Storage(cfg, { client: fake });
    const app = createApp(env, { storage: store });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const base = `http://127.0.0.1:${server.port}/blob`;
    try {
      expect((await fetch(`${base}/docs?restype=container`, { method: "PUT" })).status).toBe(201);
      expect(fake.has("files/tenant/docs/")).toBe(true);

      const put = await fetch(`${base}/docs/a.txt`, {
        method: "PUT",
        headers: {
          "x-ms-blob-type": "BlockBlob",
          "content-type": "text/plain",
          "x-ms-meta-owner": "Andrey",
        },
        body: "hello",
      });
      expect(put.status).toBe(201);
      expect(fake.has("files/tenant/docs/a.txt")).toBe(true);

      const range = await fetch(`${base}/docs/a.txt`, { headers: { Range: "bytes=1-3" } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe("ell");

      const copy = await fetch(`${base}/docs/copied.txt`, {
        method: "PUT",
        headers: { "x-ms-copy-source": `${base}/docs/a.txt` },
      });
      expect(copy.status).toBe(202);
      expect(await (await fetch(`${base}/docs/copied.txt`)).text()).toBe("hello");

      const setMeta = await fetch(`${base}/docs/copied.txt?comp=metadata`, {
        method: "PUT",
        headers: { "x-ms-meta-tag": "new" },
      });
      expect(setMeta.status).toBe(200);
      const head = await fetch(`${base}/docs/copied.txt`, { method: "HEAD" });
      expect(head.headers.get("x-ms-meta-tag")).toBe("new");
      expect(head.headers.get("content-type")).toBe("text/plain");

      const first = Buffer.from("b1").toString("base64");
      const second = Buffer.from("b2").toString("base64");
      await fetch(`${base}/docs/blocks.txt?comp=block&blockid=${encodeURIComponent(first)}`, {
        method: "PUT",
        body: "abc",
      });
      await fetch(`${base}/docs/blocks.txt?comp=block&blockid=${encodeURIComponent(second)}`, {
        method: "PUT",
        body: "def",
      });
      // Staging objects live under the root prefix and stay hidden from listFlat.
      expect(fake.keys().some((key) => key.includes(".xfm-staging"))).toBe(true);
      const listed = await (
        await fetch(`${base}/docs?restype=container&comp=list`)
      ).text();
      expect(listed).not.toContain(".xfm-staging");
      const stagedList = await (
        await fetch(`${base}/docs/blocks.txt?comp=blocklist`)
      ).text();
      expect(stagedList).toContain("<UncommittedBlocks>");
      expect(stagedList).toContain("<Size>3</Size>");
      const commit = await fetch(`${base}/docs/blocks.txt?comp=blocklist`, {
        method: "PUT",
        body: `<BlockList><Latest>${first}</Latest><Latest>${second}</Latest></BlockList>`,
      });
      expect(commit.status).toBe(201);
      expect(await (await fetch(`${base}/docs/blocks.txt`)).text()).toBe("abcdef");
      expect(fake.keys().some((key) => key.includes(".xfm-staging"))).toBe(false);

      const containers = await (await fetch(`${base}?comp=list`)).text();
      expect(containers).toContain("<Name>docs</Name>");

      await fetch(`${base}/docs?restype=container`, { method: "DELETE" });
      expect(fake.keys()).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("production configuration requires blob and S3 facade secrets", () => {
    expect(() =>
      configFromEnv({ XFM_ENV: "production", XFM_MODE: "files", XFM_SECRET: "test" }),
    ).toThrow(/XFM_BLOB_KEY/);
    expect(() =>
      configFromEnv({
        XFM_ENV: "production",
        XFM_MODE: "files",
        XFM_SECRET: "test",
        XFM_BLOB_KEY: "a2V5",
      }),
    ).toThrow(/XFM_S3_FACADE_SECRET_KEY/);
    const cfg = configFromEnv({
      XFM_ENV: "production",
      XFM_MODE: "files",
      XFM_SECRET: "test",
      XFM_BLOB_ACCOUNT: "MyAccount",
      XFM_BLOB_KEY: "a2V5",
      XFM_S3_FACADE_ACCESS_KEY: "AKIDTEST",
      XFM_S3_FACADE_SECRET_KEY: "s3-secret",
      XFM_S3_FACADE_REGION: "eu-west-1",
    });
    expect(cfg.blob).toEqual({
      account: "myaccount",
      key: "a2V5",
      requireAuth: true,
    });
    expect(cfg.s3Facade).toEqual({
      accessKey: "AKIDTEST",
      secretKey: "s3-secret",
      region: "eu-west-1",
      requireAuth: true,
    });
  });
});
