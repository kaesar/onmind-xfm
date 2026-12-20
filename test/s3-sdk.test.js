// End-to-end test with the official AWS S3 SDK against the minimal /s3
// facade. It validates SigV4 signing parity, XML/error parsing and real client
// behavior (path-style endpoints, buckets, objects, ranges, copy, listing,
// batch delete and unsupported streaming rejection).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createApp } from "../src/app.js";

async function expectError(promise) {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (!caught) throw new Error("Expected the SDK call to fail");
  return caught;
}

describe("minimal S3 facade with the official SDK", () => {
  test("the SDK drives buckets, objects, ranges, copy, listing and errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xfm-s3-sdk-"));
    const app = createApp({
      XFM_ENV: "dev",
      XFM_MODE: "files",
      XFM_DATA_DIR: dir,
      XFM_S3_FACADE_ACCESS_KEY: "AKIDTEST",
      XFM_S3_FACADE_SECRET_KEY: "SECRETTEST",
      XFM_S3_FACADE_REGION: "us-east-1",
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const origin = `http://127.0.0.1:${server.port}`;
    const makeClient = (secretAccessKey = "SECRETTEST") =>
      new S3Client({
        endpoint: `${origin}/s3`,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: "AKIDTEST", secretAccessKey },
        maxAttempts: 1,
      });
    const s3 = makeClient();

    try {
      expect((await s3.send(new ListBucketsCommand({}))).Buckets ?? []).toEqual([]);

      await s3.send(new CreateBucketCommand({ Bucket: "docs" }));
      await s3.send(new CreateBucketCommand({ Bucket: "other" }));
      const headBucket = await s3.send(new HeadBucketCommand({ Bucket: "docs" }));
      expect(headBucket.$metadata.httpStatusCode).toBe(200);

      const duplicate = await expectError(
        s3.send(new CreateBucketCommand({ Bucket: "docs" })),
      );
      expect(duplicate.$metadata.httpStatusCode).toBe(409);
      expect(duplicate.Code).toBe("BucketAlreadyOwnedByYou");

      const key = "hello world/ñ.txt";
      const put = await s3.send(
        new PutObjectCommand({
          Bucket: "docs",
          Key: key,
          Body: "hello world",
          ContentType: "text/plain",
          Metadata: { owner: "Andrey" },
        }),
      );
      expect(put.ETag).toBeTruthy();

      const get = await s3.send(new GetObjectCommand({ Bucket: "docs", Key: key }));
      expect(await get.Body.transformToString()).toBe("hello world");
      expect(get.ContentLength).toBe(11);
      expect(get.ContentType).toBe("text/plain");
      expect(get.Metadata).toEqual({ owner: "Andrey" });

      const range = await s3.send(
        new GetObjectCommand({
          Bucket: "docs",
          Key: key,
          Range: "bytes=2-4",
        }),
      );
      expect(range.$metadata.httpStatusCode).toBe(206);
      expect(range.ContentRange).toBe("bytes 2-4/11");
      expect(range.ContentLength).toBe(3);
      expect(await range.Body.transformToString()).toBe("llo");

      const head = await s3.send(
        new HeadObjectCommand({ Bucket: "docs", Key: key }),
      );
      expect(head.ContentLength).toBe(11);
      expect(head.ContentType).toBe("text/plain");
      expect(head.Metadata).toEqual({ owner: "Andrey" });

      for (const [extraKey, body] of [
        ["dir/a.txt", "a"],
        ["dir/b.txt", "b"],
        ["dir/sub/c.txt", "c"],
        ["top.txt", "top"],
      ]) {
        await s3.send(
          new PutObjectCommand({ Bucket: "docs", Key: extraKey, Body: body }),
        );
      }

      const allKeys = [];
      let token;
      do {
        const out = await s3.send(
          new ListObjectsV2Command({
            Bucket: "docs",
            MaxKeys: 2,
            ContinuationToken: token,
          }),
        );
        expect(out.KeyCount).toBe(
          (out.Contents ?? []).length + (out.CommonPrefixes ?? []).length,
        );
        allKeys.push(...(out.Contents ?? []).map((item) => item.Key));
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (token);
      expect(allKeys).toEqual([
        "dir/a.txt",
        "dir/b.txt",
        "dir/sub/c.txt",
        "hello world/ñ.txt",
        "top.txt",
      ]);

      const hierarchy = await s3.send(
        new ListObjectsV2Command({ Bucket: "docs", Delimiter: "/" }),
      );
      expect((hierarchy.Contents ?? []).map((item) => item.Key)).toEqual([
        "top.txt",
      ]);
      expect((hierarchy.CommonPrefixes ?? []).map((item) => item.Prefix)).toEqual([
        "dir/",
        "hello world/",
      ]);
      expect(hierarchy.KeyCount).toBe(3);

      const nested = await s3.send(
        new ListObjectsV2Command({
          Bucket: "docs",
          Prefix: "dir/",
          Delimiter: "/",
        }),
      );
      expect((nested.Contents ?? []).map((item) => item.Key)).toEqual([
        "dir/a.txt",
        "dir/b.txt",
      ]);
      expect((nested.CommonPrefixes ?? []).map((item) => item.Prefix)).toEqual([
        "dir/sub/",
      ]);

      const after = await s3.send(
        new ListObjectsV2Command({ Bucket: "docs", StartAfter: "dir/b.txt" }),
      );
      expect((after.Contents ?? []).map((item) => item.Key)).toEqual([
        "dir/sub/c.txt",
        "hello world/ñ.txt",
        "top.txt",
      ]);

      const copySource = `docs/${key
        .split("/")
        .map((part) => encodeURIComponent(part))
        .join("/")}`;
      const copy = await s3.send(
        new CopyObjectCommand({
          Bucket: "docs",
          Key: "copy.txt",
          CopySource: copySource,
        }),
      );
      expect(copy.$metadata.httpStatusCode).toBe(200);
      expect(copy.CopyObjectResult?.ETag ?? copy.ETag).toBeTruthy();
      const copied = await s3.send(
        new GetObjectCommand({ Bucket: "docs", Key: "copy.txt" }),
      );
      expect(await copied.Body.transformToString()).toBe("hello world");
      expect(copied.Metadata).toEqual({ owner: "Andrey" });

      await s3.send(
        new CopyObjectCommand({
          Bucket: "docs",
          Key: "replaced.txt",
          CopySource: copySource,
          MetadataDirective: "REPLACE",
          ContentType: "application/json",
          Metadata: { owner: "Nina" },
        }),
      );
      const replaced = await s3.send(
        new HeadObjectCommand({ Bucket: "docs", Key: "replaced.txt" }),
      );
      expect(replaced.ContentType).toBe("application/json");
      expect(replaced.Metadata).toEqual({ owner: "Nina" });

      const missing = await expectError(
        s3.send(new GetObjectCommand({ Bucket: "docs", Key: "missing.txt" })),
      );
      expect(missing.$metadata.httpStatusCode).toBe(404);
      expect(missing.Code ?? missing.name).toBe("NoSuchKey");

      await s3.send(new DeleteObjectCommand({ Bucket: "docs", Key: "top.txt" }));
      const deletedTop = await expectError(
        s3.send(new GetObjectCommand({ Bucket: "docs", Key: "top.txt" })),
      );
      expect(deletedTop.$metadata.httpStatusCode).toBe(404);

      const nonEmpty = await expectError(
        s3.send(new DeleteBucketCommand({ Bucket: "docs" })),
      );
      expect(nonEmpty.$metadata.httpStatusCode).toBe(409);
      expect(nonEmpty.Code).toBe("BucketNotEmpty");

      const quiet = await s3.send(
        new DeleteObjectsCommand({
          Bucket: "docs",
          Delete: {
            Quiet: true,
            Objects: [{ Key: "dir/a.txt" }, { Key: "dir/b.txt" }],
          },
        }),
      );
      expect(quiet.$metadata.httpStatusCode).toBe(200);
      const afterDelete = await expectError(
        s3.send(new GetObjectCommand({ Bucket: "docs", Key: "dir/a.txt" })),
      );
      expect(afterDelete.$metadata.httpStatusCode).toBe(404);

      const remaining = [
        "copy.txt",
        "dir/sub/c.txt",
        "hello world/ñ.txt",
        "replaced.txt",
      ];
      const batch = await s3.send(
        new DeleteObjectsCommand({
          Bucket: "docs",
          Delete: { Objects: remaining.map((Key) => ({ Key })) },
        }),
      );
      expect((batch.Deleted ?? []).map((item) => item.Key)).toEqual(remaining);

      await s3.send(new DeleteBucketCommand({ Bucket: "docs" }));
      const gone = await expectError(
        s3.send(new HeadBucketCommand({ Bucket: "docs" })),
      );
      expect(gone.$metadata.httpStatusCode).toBe(404);

      const streaming = await expectError(
        s3.send(
          new PutObjectCommand({
            Bucket: "other",
            Key: "stream.txt",
            Body: "x",
            ContentEncoding: "aws-chunked",
          }),
        ),
      );
      expect(streaming.$metadata.httpStatusCode).toBe(501);
      expect(streaming.Code).toBe("NotImplemented");

      await s3.send(new DeleteBucketCommand({ Bucket: "other" }));
      expect((await s3.send(new ListBucketsCommand({}))).Buckets ?? []).toEqual([]);

      const badClient = makeClient("WRONG");
      const badAuth = await expectError(badClient.send(new ListBucketsCommand({})));
      expect(badAuth.$metadata.httpStatusCode).toBe(403);
      expect(badAuth.Code).toBe("SignatureDoesNotMatch");
    } finally {
      s3.destroy?.();
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
