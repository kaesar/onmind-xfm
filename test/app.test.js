import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { s3Storage } from "../src/storage/s3.js";
import { createFakeS3 } from "./helpers/fake-s3.js";

const dir = mkdtempSync(join(tmpdir(), "xfm-app-"));
const app = createApp({
  XFM_ENV: "dev",
  XFM_MODE: "files",
  XFM_DATA_DIR: dir,
  XFM_SECRET: "test-secret",
  XFM_API_KEY: "test-key",
  XFM_PUBLIC_URL: "http://localhost:9999",
  XFM_MAX_UPLOAD_MB: "1",
  XFM_CORS_ORIGINS: "http://localhost:4200",
});

const auth = { "x-api-key": "test-key", "content-type": "application/json" };
const json = (body, headers = auth) => ({
  method: "POST",
  headers,
  body: JSON.stringify(body),
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("XFM app", () => {
  test("health is public", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect((await res.json()).mode).toBe("files");
  });

  test("API routes require the key", async () => {
    const res = await app.request("/files");
    expect(res.status).toBe(403);
  });

  test("full upload/download/rename/delete flow", async () => {
    const folder = await app.request("/files/folder", json({ path: "docs" }));
    expect(folder.status).toBe(201);

    const upload = await app.request(
      "/files/upload-url",
      json({ path: "docs/hello.txt", contentType: "text/plain", size: 5 }),
    );
    expect(upload.status).toBe(200);
    const signed = await upload.json();
    expect(signed.method).toBe("PUT");
    expect(signed.path).toBe("docs/hello.txt");

    const target = new URL(signed.url);
    const put = await app.request(`${target.pathname}${target.search}`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(put.status).toBe(201);

    const listing = await app.request("/files?path=docs", { headers: auth });
    const body = await listing.json();
    expect(body.files.map((file) => file.name)).toEqual(["hello.txt"]);
    expect(body.files[0].size).toBe(5);

    const download = await app.request(
      "/files/download-url",
      json({ path: "docs/hello.txt" }),
    );
    expect(download.status).toBe(200);
    const get = new URL((await download.json()).url);
    const content = await app.request(`${get.pathname}${get.search}`);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe("hello");
    expect(content.headers.get("content-disposition")).toContain("attachment");

    const rename = await app.request(
      "/files/move",
      json({ from: "docs/hello.txt", to: "docs/renamed.txt" }),
    );
    expect(rename.status).toBe(200);

    const notEmpty = await app.request("/files?path=docs", {
      method: "DELETE",
      headers: auth,
    });
    expect(notEmpty.status).toBe(409);

    const removed = await app.request("/files?path=docs&recursive=true", {
      method: "DELETE",
      headers: auth,
    });
    expect(removed.status).toBe(204);
  });

  test("rejects traversal and oversized uploads", async () => {
    const traversal = await app.request("/files?path=../etc", { headers: auth });
    expect(traversal.status).toBe(400);

    const tooLarge = await app.request(
      "/files/upload-url",
      json({ path: "big.bin", size: 2 * 1024 * 1024 }),
    );
    expect(tooLarge.status).toBe(413);
  });

  test("rejects a tampered signed URL", async () => {
    const upload = await app.request(
      "/files/upload-url",
      json({ path: "x.txt", contentType: "text/plain", size: 3 }),
    );
    const signed = await upload.json();
    const url = new URL(signed.url);
    url.searchParams.set("size", "999");
    const res = await app.request(`${url.pathname}${url.search}`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "abc",
    });
    expect(res.status).toBe(403);
  });

  test("reports folders in stat and exposes the storage prefix in config", async () => {
    await app.request("/files/folder", json({ path: "status/docs" }));
    const stat = await app.request("/files/stat?path=status/docs", { headers: auth });
    expect(stat.status).toBe(200);
    expect((await stat.json()).item.isFolder).toBe(true);

    const config = await app.request("/config", { headers: auth });
    const body = await config.json();
    expect(body.mode).toBe("files");
    expect(body.prefix).toBe("");
    await app.request("/files?path=status&recursive=true", { method: "DELETE", headers: auth });
  });

  test("rejects moving a folder into itself and missing sources", async () => {
    await app.request("/files/folder", json({ path: "guard/docs" }));

    const intoSelf = await app.request(
      "/files/move",
      json({ from: "guard", to: "guard/docs/sub" }),
    );
    expect(intoSelf.status).toBe(400);
    expect((await intoSelf.json()).error.code).toBe("invalid_path");

    const folderIntoItself = await app.request(
      "/files/move",
      json({ from: "guard/docs", to: "guard/docs/child" }),
    );
    expect(folderIntoItself.status).toBe(400);

    const missing = await app.request(
      "/files/move",
      json({ from: "guard/missing.txt", to: "guard/other.txt" }),
    );
    expect(missing.status).toBe(404);

    await app.request("/files?path=guard&recursive=true", { method: "DELETE", headers: auth });
  });
});

describe("XFM app with the S3 adapter", () => {
  const cfg = {
    mode: "s3",
    root: "root",
    maxUploadMb: 1,
    maxUploadBytes: 1024 * 1024,
    presignTtl: 900,
    env: "dev",
    lambda: false,
    port: 8793,
    apiKey: "test-key",
    secret: "",
    publicUrl: "http://localhost:9999",
    pageSize: 200,
    cors: [],
    files: { dir: "./files", hideDotFiles: false },
    s3: {
      bucket: "test-bucket",
      prefix: "files",
      region: "us-east-1",
      endpoint: "",
      forcePathStyle: false,
    },
  };
  const fake = createFakeS3({ bucket: "test-bucket" });
  const store = s3Storage(cfg, { client: fake });
  const s3App = createApp(
    {
      XFM_ENV: "dev",
      XFM_MODE: "s3",
      XFM_ROOT: "root",
      XFM_S3_BUCKET: "test-bucket",
      XFM_S3_PREFIX: "files",
      XFM_API_KEY: "test-key",
    },
    { storage: store },
  );

  test("stat detects folders, move guards folders and delete works through the API", async () => {
    const folder = await s3App.request("/files/folder", json({ path: "docs" }));
    expect(folder.status).toBe(201);
    expect(fake.has("files/root/docs/")).toBe(true);

    const stat = await s3App.request("/files/stat?path=docs", { headers: auth });
    expect(stat.status).toBe(200);
    expect((await stat.json()).item.isFolder).toBe(true);

    const intoSelf = await s3App.request("/files/move", json({ from: "docs", to: "docs/sub" }));
    expect(intoSelf.status).toBe(400);

    const config = await s3App.request("/config", { headers: auth });
    expect((await config.json()).prefix).toBe("files");

    const removed = await s3App.request("/files?path=docs&recursive=true", {
      method: "DELETE",
      headers: auth,
    });
    expect(removed.status).toBe(204);
    expect(fake.has("files/root/docs/")).toBe(false);
  });
});
