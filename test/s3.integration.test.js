// Optional integration test against a real S3-compatible backend (MinIO,
// LocalStack, RustFS...). Skipped unless both env vars are set:
//
//   XFM_TEST_S3_ENDPOINT=http://localhost:9000 \
//   XFM_TEST_S3_BUCKET=xfm-test \
//   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
//   bun test test/s3.integration.test.js

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { s3Storage } from "../src/storage/s3.js";

const endpoint = process.env.XFM_TEST_S3_ENDPOINT || "";
const bucket = process.env.XFM_TEST_S3_BUCKET || "";
const region = process.env.XFM_TEST_S3_REGION || "us-east-1";
const run = endpoint && bucket ? describe : describe.skip;

run("s3 integration", () => {
  const prefix = "xfm-it";
  const root = `run-${randomUUID()}`;
  let store;
  let client;
  const keyOf = (path) => `${prefix}/${root}/${path}`;

  beforeAll(() => {
    store = s3Storage({
      mode: "s3",
      root,
      maxUploadBytes: 10 * 1024 * 1024,
      presignTtl: 120,
      s3: { bucket, prefix, region, endpoint, forcePathStyle: true },
    });
    client = new S3Client({ region, endpoint, forcePathStyle: true });
  });

  afterAll(async () => {
    if (!store) return;
    await store.remove("", { recursive: true }).catch(() => {});
    client?.destroy?.();
  });

  test("folder stat, listing, presigned download and folder move", async () => {
    await store.mkdir("docs");
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: keyOf("docs/a.txt"),
        Body: "hello",
        ContentType: "text/plain",
      }),
    );

    const folder = await store.stat("docs");
    expect(folder.isFolder).toBe(true);

    const item = await store.stat("docs/a.txt");
    expect(item.isFolder).toBe(false);
    expect(item.size).toBe(5);

    const listed = await store.list("docs");
    expect(listed.files.map((file) => file.name)).toEqual(["a.txt"]);

    const signed = await store.presignGet("docs/a.txt", { expiresIn: 120 });
    const response = await fetch(signed.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");

    await store.move("docs", "renamed");
    expect(await store.stat("docs/a.txt")).toBeNull();
    expect((await store.stat("renamed/a.txt")).size).toBe(5);

    await store.remove("renamed", { recursive: true });
    expect(await store.stat("renamed")).toBeNull();
  });
});
