// Raw HTTP tests for the minimal S3 protocol facade (/s3). These exercise
// status codes, headers, XML, ranges, conditionals, SigV4 and backend mapping
// without the AWS SDK; test/s3-sdk.test.js drives the same server with the
// official @aws-sdk/client-s3 client.

import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { configFromEnv } from "../src/config.js";
import { s3Storage } from "../src/storage/s3.js";
import { createFakeS3 } from "./helpers/fake-s3.js";

const ACCESS_KEY = "AKIDTEST";
const SECRET_KEY = "SECRETTEST";
const REGION = "us-east-1";

function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function amzDateFor(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

// Minimal independent SigV4 signer for raw fetch requests.
function signedHeaders({
  method = "GET",
  url,
  headers = {},
  body = "",
  accessKey = ACCESS_KEY,
  secretKey = SECRET_KEY,
  region = REGION,
  date = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = amzDateFor(date);
  const day = amzDate.slice(0, 8);
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const payloadHash = createHash("sha256").update(payload).digest("hex");
  const all = {
    host: parsed.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [name, value] of Object.entries(headers)) {
    all[name.toLowerCase()] = String(value);
  }
  const names = Object.keys(all).sort();
  const canonicalHeaders = names
    .map((name) => `${name}:${all[name].trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const pairs = [...parsed.searchParams.entries()].map(([key, value]) => [
    percentEncode(key),
    percentEncode(value),
  ]);
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  const canonicalQuery = pairs.map(([key, value]) => `${key}=${value}`).join("&");
  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname,
    canonicalQuery,
    canonicalHeaders,
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${secretKey}`, day), region), "s3"),
    "aws4_request",
  );
  const signature = createHmac("sha256", signingKey)
    .update(stringToSign)
    .digest("hex");
  const { host, ...out } = all;
  return {
    ...out,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
      `SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

async function withServer(env, fn) {
  const dir = mkdtempSync(join(tmpdir(), "xfm-s3-facade-"));
  const fullEnv = {
    XFM_ENV: "dev",
    XFM_MODE: "files",
    XFM_DATA_DIR: dir,
    XFM_S3_FACADE_ACCESS_KEY: ACCESS_KEY,
    XFM_S3_FACADE_SECRET_KEY: "",
    XFM_S3_FACADE_REGION: REGION,
    ...env,
  };
  const app = createApp(fullEnv);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    return await fn({ app, origin, base: `${origin}/s3`, dir, env: fullEnv });
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("minimal S3 facade", () => {
  test("service and bucket lifecycle, XML errors and API-key exemption", async () => {
    await withServer({ XFM_API_KEY: "json-api-key" }, async ({ origin, base }) => {
      // /s3 is exempt from the JSON API key; /files still requires it.
      expect((await fetch(`${origin}/files`)).status).toBe(403);
      expect(
        (
          await fetch(`${origin}/files`, {
            headers: { "x-api-key": "json-api-key" },
          })
        ).status,
      ).toBe(200);

      const empty = await fetch(`${base}/`);
      expect(empty.status).toBe(200);
      expect(empty.headers.get("content-type")).toContain("application/xml");
      expect(empty.headers.get("x-amz-request-id")).toBeTruthy();
      const emptyXml = await empty.text();
      expect(emptyXml).toContain("<ListAllMyBucketsResult");
      expect(emptyXml).toContain("<Buckets></Buckets>");

      const invalid = await fetch(`${base}/ab`, { method: "PUT" });
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get("x-amz-error-code")).toBe("InvalidBucketName");
      expect(await invalid.text()).toContain("<Code>InvalidBucketName</Code>");

      const created = await fetch(`${base}/docs`, { method: "PUT" });
      expect(created.status).toBe(200);
      expect(created.headers.get("location")).toBe("/docs");
      expect(created.headers.get("x-amz-bucket-region")).toBe(REGION);

      const duplicate = await fetch(`${base}/docs`, { method: "PUT" });
      expect(duplicate.status).toBe(409);
      expect(duplicate.headers.get("x-amz-error-code")).toBe(
        "BucketAlreadyOwnedByYou",
      );

      const head = await fetch(`${base}/docs`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("x-amz-bucket-region")).toBe(REGION);

      const buckets = await (await fetch(`${base}/`)).text();
      expect(buckets).toContain("<Name>docs</Name>");

      // Buckets are top-level folders in the shared storage adapter.
      const files = await (
        await fetch(`${origin}/files`, { headers: { "x-api-key": "json-api-key" } })
      ).json();
      expect(files.folders.map((item) => item.name)).toContain("docs");

      const put = await fetch(`${base}/docs/a.txt`, {
        method: "PUT",
        body: "hello",
      });
      expect(put.status).toBe(200);
      const nonEmpty = await fetch(`${base}/docs`, { method: "DELETE" });
      expect(nonEmpty.status).toBe(409);
      expect(nonEmpty.headers.get("x-amz-error-code")).toBe("BucketNotEmpty");

      expect(
        (await fetch(`${base}/docs/a.txt`, { method: "DELETE" })).status,
      ).toBe(204);
      const removed = await fetch(`${base}/docs`, { method: "DELETE" });
      expect(removed.status).toBe(204);
      expect(removed.headers.get("x-amz-request-id")).toBeTruthy();

      const missingHead = await fetch(`${base}/docs`, { method: "HEAD" });
      expect(missingHead.status).toBe(404);
      expect(missingHead.headers.get("x-amz-error-code")).toBe("NoSuchBucket");
      expect(await missingHead.text()).toBe("");

      const missingList = await fetch(`${base}/docs?list-type=2`);
      expect(missingList.status).toBe(404);
      expect(missingList.headers.get("x-amz-error-code")).toBe("NoSuchBucket");
      expect(await missingList.text()).toContain("<Code>NoSuchBucket</Code>");

      const listV1 = await fetch(`${base}/docs`);
      expect(listV1.status).toBe(501);
      expect(listV1.headers.get("x-amz-error-code")).toBe("NotImplemented");

      const subresource = await fetch(`${base}/docs?acl`);
      expect(subresource.status).toBe(501);
      expect(subresource.headers.get("x-amz-error-code")).toBe("NotImplemented");

      const presigned = await fetch(
        `${base}/?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc`,
      );
      expect(presigned.status).toBe(501);
      expect(presigned.headers.get("x-amz-error-code")).toBe("NotImplemented");
    });
  });

  test("object put, head, get, ranges, conditionals, metadata and delete", async () => {
    await withServer({}, async ({ origin, base }) => {
      await fetch(`${base}/docs`, { method: "PUT" });
      const key = "hello%20world/%C3%B1.txt";
      const objectUrl = `${base}/docs/${key}`;

      const put = await fetch(objectUrl, {
        method: "PUT",
        headers: {
          "content-type": "text/plain",
          "x-amz-meta-Owner": "Andrey",
          "x-amz-meta-Tag": "one",
          "x-amz-sdk-checksum-algorithm": "CRC32",
          "x-amz-checksum-crc32": "AAAAAA==",
        },
        body: "hello world",
      });
      expect(put.status).toBe(200);
      const etag = put.headers.get("etag");
      expect(etag).toMatch(/^".+"$/);

      // Metadata and content type are persisted by the shared storage adapter.
      const stat = await (
        await fetch(
          `${origin}/files/stat?path=${encodeURIComponent("docs/hello world/ñ.txt")}`,
        )
      ).json();
      expect(stat.item.contentType).toBe("text/plain");
      expect(stat.item.metadata).toEqual({ owner: "Andrey", tag: "one" });

      const head = await fetch(objectUrl, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("accept-ranges")).toBe("bytes");
      expect(head.headers.get("content-length")).toBe("11");
      expect(head.headers.get("content-type")).toBe("text/plain");
      expect(head.headers.get("etag")).toBe(etag);
      expect(head.headers.get("last-modified")).toBeTruthy();
      expect(head.headers.get("x-amz-meta-owner")).toBe("Andrey");
      expect(head.headers.get("x-amz-meta-tag")).toBe("one");

      const full = await fetch(objectUrl);
      expect(full.status).toBe(200);
      expect(full.headers.get("content-length")).toBe("11");
      expect(await full.text()).toBe("hello world");

      const range = await fetch(objectUrl, { headers: { Range: "bytes=2-4" } });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-range")).toBe("bytes 2-4/11");
      expect(range.headers.get("content-length")).toBe("3");
      expect(await range.text()).toBe("llo");

      const suffix = await fetch(objectUrl, { headers: { Range: "bytes=-3" } });
      expect(suffix.status).toBe(206);
      expect(suffix.headers.get("content-range")).toBe("bytes 8-10/11");
      expect(await suffix.text()).toBe("rld");

      const open = await fetch(objectUrl, { headers: { Range: "bytes=6-" } });
      expect(open.status).toBe(206);
      expect(await open.text()).toBe("world");

      const badRange = await fetch(objectUrl, { headers: { Range: "bytes=20-30" } });
      expect(badRange.status).toBe(416);
      expect(badRange.headers.get("x-amz-error-code")).toBe("InvalidRange");
      expect(await badRange.text()).toContain("<Code>InvalidRange</Code>");

      const matched = await fetch(objectUrl, {
        headers: { "If-Match": etag },
      });
      expect(matched.status).toBe(200);
      const failedMatch = await fetch(objectUrl, {
        headers: { "If-Match": '"stale"' },
      });
      expect(failedMatch.status).toBe(412);
      expect(failedMatch.headers.get("x-amz-error-code")).toBe("PreconditionFailed");

      const notModified = await fetch(objectUrl, {
        headers: { "If-None-Match": etag },
      });
      expect(notModified.status).toBe(304);
      expect(await notModified.text()).toBe("");
      expect(
        (
          await fetch(objectUrl, {
            headers: { "If-None-Match": '"other"' },
          })
        ).status,
      ).toBe(200);

      const failedPut = await fetch(objectUrl, {
        method: "PUT",
        headers: { "If-Match": '"stale"' },
        body: "nope",
      });
      expect(failedPut.status).toBe(412);
      expect(
        (
          await fetch(objectUrl, {
            method: "PUT",
            headers: { "If-None-Match": "*" },
            body: "nope",
          })
        ).status,
      ).toBe(412);
      expect(await (await fetch(objectUrl)).text()).toBe("hello world");

      const failedDelete = await fetch(objectUrl, {
        method: "DELETE",
        headers: { "If-Match": '"stale"' },
      });
      expect(failedDelete.status).toBe(412);
      expect((await fetch(objectUrl)).status).toBe(200);

      const missing = await fetch(`${base}/docs/missing.txt`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("x-amz-error-code")).toBe("NoSuchKey");
      expect(await missing.text()).toContain("<Code>NoSuchKey</Code>");
      const missingHead = await fetch(`${base}/docs/missing.txt`, {
        method: "HEAD",
      });
      expect(missingHead.status).toBe(404);
      expect(missingHead.headers.get("x-amz-error-code")).toBe("NoSuchKey");
      expect(await missingHead.text()).toBe("");

      const reserved = await fetch(`${base}/docs/.xfm-meta-x.txt`, {
        method: "PUT",
        body: "x",
      });
      expect(reserved.status).toBe(400);
      expect(reserved.headers.get("x-amz-error-code")).toBe("InvalidArgument");

      const trailing = await fetch(`${base}/docs/folder/`, {
        method: "PUT",
        body: "x",
      });
      expect(trailing.status).toBe(400);
      expect(trailing.headers.get("x-amz-error-code")).toBe("InvalidArgument");

      await fetch(`${origin}/files/folder`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/folder" }),
      });
      const collision = await fetch(`${base}/docs/folder`, {
        method: "PUT",
        body: "x",
      });
      expect(collision.status).toBe(400);
      expect(collision.headers.get("x-amz-error-code")).toBe("InvalidRequest");

      const streaming = await fetch(`${base}/docs/stream.txt`, {
        method: "PUT",
        headers: {
          "content-encoding": "aws-chunked",
          "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        },
        body: "chunked",
      });
      expect(streaming.status).toBe(501);
      expect(streaming.headers.get("x-amz-error-code")).toBe("NotImplemented");

      const removed = await fetch(objectUrl, {
        method: "DELETE",
        headers: { "If-Match": etag },
      });
      expect(removed.status).toBe(204);
      expect((await fetch(objectUrl)).status).toBe(404);
    });
  });

  test("ListObjectsV2 prefix, delimiter, pagination and start-after", async () => {
    await withServer({}, async ({ base }) => {
      await fetch(`${base}/docs`, { method: "PUT" });
      for (const [key, body] of [
        ["a.txt", "a"],
        ["dir/b.txt", "b"],
        ["dir/c.txt", "c"],
        ["dir/sub/d.txt", "d"],
        ["z.txt", "z"],
      ]) {
        expect(
          (await fetch(`${base}/docs/${key}`, { method: "PUT", body })).status,
        ).toBe(200);
      }

      const all = await (await fetch(`${base}/docs?list-type=2`)).text();
      expect(all).toContain("<KeyCount>5</KeyCount>");
      expect(all).toContain("<MaxKeys>1000</MaxKeys>");
      expect(all).toContain("<IsTruncated>false</IsTruncated>");
      expect(all.indexOf("<Key>a.txt</Key>")).toBeLessThan(
        all.indexOf("<Key>dir/b.txt</Key>"),
      );
      expect(all.indexOf("<Key>dir/c.txt</Key>")).toBeLessThan(
        all.indexOf("<Key>z.txt</Key>"),
      );

      const prefix = await (
        await fetch(`${base}/docs?list-type=2&prefix=dir/`)
      ).text();
      expect(prefix).toContain("<Prefix>dir/</Prefix>");
      expect(prefix).toContain("<KeyCount>3</KeyCount>");
      expect(prefix).toContain("<Key>dir/sub/d.txt</Key>");
      expect(prefix).not.toContain("<Key>a.txt</Key>");

      const delimiter = await (
        await fetch(`${base}/docs?list-type=2&delimiter=%2F`)
      ).text();
      expect(delimiter).toContain("<Key>a.txt</Key>");
      expect(delimiter).toContain("<Key>z.txt</Key>");
      expect(delimiter).toContain("<CommonPrefixes><Prefix>dir/</Prefix></CommonPrefixes>");
      expect(delimiter).not.toContain("<Key>dir/");
      expect(delimiter).toContain("<KeyCount>3</KeyCount>");

      const nested = await (
        await fetch(`${base}/docs?list-type=2&prefix=dir%2F&delimiter=%2F`)
      ).text();
      expect(nested).toContain("<Key>dir/b.txt</Key>");
      expect(nested).toContain("<Key>dir/c.txt</Key>");
      expect(nested).toContain("<CommonPrefixes><Prefix>dir/sub/</Prefix></CommonPrefixes>");
      expect(nested).not.toContain("<Key>dir/sub/d.txt</Key>");
      expect(nested).toContain("<KeyCount>3</KeyCount>");

      const page1 = await (
        await fetch(`${base}/docs?list-type=2&max-keys=2`)
      ).text();
      expect(page1).toContain("<KeyCount>2</KeyCount>");
      expect(page1).toContain("<Key>a.txt</Key>");
      expect(page1).toContain("<Key>dir/b.txt</Key>");
      expect(page1).not.toContain("<Key>dir/c.txt</Key>");
      expect(page1).toContain("<IsTruncated>true</IsTruncated>");
      const tokenMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(
        page1,
      );
      expect(tokenMatch).toBeTruthy();
      const token = tokenMatch[1];
      const page2 = await (
        await fetch(
          `${base}/docs?list-type=2&max-keys=2&continuation-token=${encodeURIComponent(token)}`,
        )
      ).text();
      expect(page2).toContain("<ContinuationToken>");
      expect(page2).toContain("<Key>dir/c.txt</Key>");
      expect(page2).toContain("<Key>dir/sub/d.txt</Key>");
      expect(page2).not.toContain("<Key>a.txt</Key>");
      expect(page2).toContain("<IsTruncated>true</IsTruncated>");
      const token2 = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(
        page2,
      )[1];
      const page3 = await (
        await fetch(
          `${base}/docs?list-type=2&max-keys=2&continuation-token=${encodeURIComponent(token2)}`,
        )
      ).text();
      expect(page3).toContain("<Key>z.txt</Key>");
      expect(page3).toContain("<IsTruncated>false</IsTruncated>");
      expect(page3).not.toContain("<NextContinuationToken>");

      // Prefix entries participate in pagination as a single key each.
      const delimPage1 = await (
        await fetch(`${base}/docs?list-type=2&delimiter=%2F&max-keys=2`)
      ).text();
      expect(delimPage1).toContain("<Key>a.txt</Key>");
      expect(delimPage1).toContain("<Prefix>dir/</Prefix>");
      expect(delimPage1).toContain("<KeyCount>2</KeyCount>");
      expect(delimPage1).toContain("<IsTruncated>true</IsTruncated>");
      const delimToken = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(
        delimPage1,
      )[1];
      const delimPage2 = await (
        await fetch(
          `${base}/docs?list-type=2&delimiter=%2F&max-keys=2&continuation-token=${encodeURIComponent(delimToken)}`,
        )
      ).text();
      expect(delimPage2).toContain("<Key>z.txt</Key>");
      expect(delimPage2).not.toContain("<Prefix>dir/</Prefix>");
      expect(delimPage2).toContain("<IsTruncated>false</IsTruncated>");

      const startAfter = await (
        await fetch(`${base}/docs?list-type=2&start-after=dir%2Fb.txt`)
      ).text();
      expect(startAfter).toContain("<StartAfter>dir/b.txt</StartAfter>");
      expect(startAfter).not.toContain("<Key>a.txt</Key>");
      expect(startAfter).not.toContain("<Key>dir/b.txt</Key>");
      expect(startAfter).toContain("<Key>dir/c.txt</Key>");
      expect(startAfter).toContain("<Key>z.txt</Key>");
      expect(startAfter).toContain("<KeyCount>3</KeyCount>");

      const badMax = await fetch(`${base}/docs?list-type=2&max-keys=abc`);
      expect(badMax.status).toBe(400);
      expect(badMax.headers.get("x-amz-error-code")).toBe("InvalidArgument");

      const badListType = await fetch(`${base}/docs?list-type=1`);
      expect(badListType.status).toBe(400);
      expect(badListType.headers.get("x-amz-error-code")).toBe("InvalidArgument");

      const unsupported = await fetch(`${base}/docs?list-type=2&versions`);
      expect(unsupported.status).toBe(501);
      expect(unsupported.headers.get("x-amz-error-code")).toBe("NotImplemented");
    });
  });

  test("CopyObject and DeleteObjects", async () => {
    await withServer({}, async ({ base }) => {
      await fetch(`${base}/docs`, { method: "PUT" });
      await fetch(`${base}/other`, { method: "PUT" });

      const sourceKey = "source%20file.txt";
      expect(
        (
          await fetch(`${base}/docs/${sourceKey}`, {
            method: "PUT",
            headers: {
              "content-type": "text/plain",
              "x-amz-meta-owner": "Andrey",
              "x-amz-meta-old": "yes",
            },
            body: "copy me",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/docs/a%26b.txt`, {
            method: "PUT",
            body: "amp",
          })
        ).status,
      ).toBe(200);

      const copy = await fetch(`${base}/docs/copy.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": `docs/${sourceKey}` },
      });
      expect(copy.status).toBe(200);
      const copyXml = await copy.text();
      expect(copyXml).toContain("<CopyObjectResult");
      expect(copyXml).toContain("<ETag>");

      const copied = await fetch(`${base}/docs/copy.txt`);
      expect(copied.status).toBe(200);
      expect(await copied.text()).toBe("copy me");
      const copiedHead = await fetch(`${base}/docs/copy.txt`, { method: "HEAD" });
      expect(copiedHead.headers.get("content-type")).toBe("text/plain");
      expect(copiedHead.headers.get("x-amz-meta-owner")).toBe("Andrey");
      expect(copiedHead.headers.get("x-amz-meta-old")).toBe("yes");

      const replaced = await fetch(`${base}/docs/replaced.txt`, {
        method: "PUT",
        headers: {
          "x-amz-copy-source": `docs/${sourceKey}`,
          "x-amz-metadata-directive": "REPLACE",
          "content-type": "application/json",
          "x-amz-meta-owner": "Nina",
        },
      });
      expect(replaced.status).toBe(200);
      const replacedHead = await fetch(`${base}/docs/replaced.txt`, {
        method: "HEAD",
      });
      expect(replacedHead.headers.get("content-type")).toBe("application/json");
      expect(replacedHead.headers.get("x-amz-meta-owner")).toBe("Nina");
      expect(replacedHead.headers.get("x-amz-meta-old")).toBeNull();
      expect(await (await fetch(`${base}/docs/replaced.txt`)).text()).toBe(
        "copy me",
      );

      const crossBucket = await fetch(`${base}/other/moved.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": `docs/${sourceKey}` },
      });
      expect(crossBucket.status).toBe(200);
      expect(await (await fetch(`${base}/other/moved.txt`)).text()).toBe(
        "copy me",
      );

      const missingSource = await fetch(`${base}/docs/nope.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": "docs/missing.txt" },
      });
      expect(missingSource.status).toBe(404);
      expect(missingSource.headers.get("x-amz-error-code")).toBe("NoSuchKey");

      const missingSourceBucket = await fetch(`${base}/docs/nope.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": "ghost/missing.txt" },
      });
      expect(missingSourceBucket.status).toBe(404);
      expect(missingSourceBucket.headers.get("x-amz-error-code")).toBe(
        "NoSuchBucket",
      );

      const badDirective = await fetch(`${base}/docs/nope.txt`, {
        method: "PUT",
        headers: {
          "x-amz-copy-source": `docs/${sourceKey}`,
          "x-amz-metadata-directive": "BOGUS",
        },
      });
      expect(badDirective.status).toBe(400);
      expect(badDirective.headers.get("x-amz-error-code")).toBe("InvalidArgument");

      const copyWithBody = await fetch(`${base}/docs/nope.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": `docs/${sourceKey}` },
        body: "not empty",
      });
      expect(copyWithBody.status).toBe(400);
      expect(copyWithBody.headers.get("x-amz-error-code")).toBe("InvalidRequest");

      const batch = await fetch(`${base}/docs?delete`, {
        method: "POST",
        body:
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<Delete>` +
          `<Object><Key>copy.txt</Key></Object>` +
          `<Object><Key>missing.txt</Key></Object>` +
          `<Object><Key>a&amp;b.txt</Key></Object>` +
          `<Object><Key>source file.txt</Key></Object>` +
          `</Delete>`,
      });
      expect(batch.status).toBe(200);
      const batchXml = await batch.text();
      expect(batchXml).toContain("<DeleteResult");
      expect(batchXml).toContain("<Deleted><Key>copy.txt</Key></Deleted>");
      expect(batchXml).toContain("<Deleted><Key>missing.txt</Key></Deleted>");
      expect(batchXml).toContain("<Deleted><Key>a&amp;b.txt</Key></Deleted>");
      expect(batchXml).not.toContain("<Error>");
      expect((await fetch(`${base}/docs/copy.txt`)).status).toBe(404);
      expect((await fetch(`${base}/docs/a%26b.txt`)).status).toBe(404);
      expect((await fetch(`${base}/docs/${sourceKey}`)).status).toBe(404);

      const quiet = await fetch(`${base}/docs?delete`, {
        method: "POST",
        body:
          `<Delete><Quiet>true</Quiet>` +
          `<Object><Key>replaced.txt</Key></Object></Delete>`,
      });
      expect(quiet.status).toBe(200);
      const quietXml = await quiet.text();
      expect(quietXml).toContain("<DeleteResult");
      expect(quietXml).not.toContain("<Deleted>");

      const malformed = await fetch(`${base}/docs?delete`, {
        method: "POST",
        body: `<Delete></Delete>`,
      });
      expect(malformed.status).toBe(400);
      expect(malformed.headers.get("x-amz-error-code")).toBe("MalformedXML");

      const reserved = await fetch(`${base}/docs?delete`, {
        method: "POST",
        body:
          `<Delete><Object><Key>.xfm-meta-x</Key></Object>` +
          `<Object><Key>ghost.txt</Key></Object></Delete>`,
      });
      expect(reserved.status).toBe(200);
      const reservedXml = await reserved.text();
      expect(reservedXml).toContain("<Error><Key>.xfm-meta-x</Key>");
      expect(reservedXml).toContain("<Code>InvalidArgument</Code>");
      expect(reservedXml).toContain("<Deleted><Key>ghost.txt</Key></Deleted>");
    });
  });

  test("SigV4 header authentication accepts valid signatures and rejects bad ones", async () => {
    await withServer({ XFM_S3_FACADE_SECRET_KEY: SECRET_KEY }, async ({ base }) => {
      const anonymous = await fetch(`${base}/`);
      expect(anonymous.status).toBe(403);
      expect(anonymous.headers.get("x-amz-error-code")).toBe("AccessDenied");
      expect(await anonymous.text()).toContain("<Code>AccessDenied</Code>");

      const signedFetch = async (url, init = {}) => {
        const method = init.method || "GET";
        const body = init.body ?? "";
        const headers = signedHeaders({
          method,
          url,
          headers: init.headers || {},
          body,
          secretKey: SECRET_KEY,
        });
        return fetch(url, { ...init, method, headers });
      };

      expect((await signedFetch(`${base}/`)).status).toBe(200);
      expect(
        (await signedFetch(`${base}/docs`, { method: "PUT" })).status,
      ).toBe(200);
      expect(
        (
          await signedFetch(`${base}/docs/a.txt`, {
            method: "PUT",
            headers: { "content-type": "text/plain" },
            body: "hello",
          })
        ).status,
      ).toBe(200);
      const get = await signedFetch(`${base}/docs/a.txt`);
      expect(get.status).toBe(200);
      expect(await get.text()).toBe("hello");

      const queryPut = await signedFetch(`${base}/docs/q.txt?x-id=PutObject`, {
        method: "PUT",
        body: "query",
      });
      expect(queryPut.status).toBe(200);
      expect(await (await signedFetch(`${base}/docs/q.txt`)).text()).toBe(
        "query",
      );

      const wrongSecret = await fetch(`${base}/`, {
        headers: signedHeaders({
          url: `${base}/`,
          secretKey: "WRONG",
        }),
      });
      expect(wrongSecret.status).toBe(403);
      expect(wrongSecret.headers.get("x-amz-error-code")).toBe(
        "SignatureDoesNotMatch",
      );

      const wrongKey = await fetch(`${base}/`, {
        headers: signedHeaders({
          url: `${base}/`,
          accessKey: "OTHER",
          secretKey: SECRET_KEY,
        }),
      });
      expect(wrongKey.status).toBe(403);
      expect(wrongKey.headers.get("x-amz-error-code")).toBe("InvalidAccessKeyId");

      const wrongRegion = await fetch(`${base}/`, {
        headers: signedHeaders({
          url: `${base}/`,
          region: "eu-west-1",
          secretKey: SECRET_KEY,
        }),
      });
      expect(wrongRegion.status).toBe(400);
      expect(wrongRegion.headers.get("x-amz-error-code")).toBe(
        "AuthorizationHeaderMalformed",
      );
      expect(await wrongRegion.text()).toContain(
        "expecting &apos;us-east-1&apos;",
      );

      const stale = await fetch(`${base}/`, {
        headers: signedHeaders({
          url: `${base}/`,
          secretKey: SECRET_KEY,
          date: new Date(Date.now() - 20 * 60 * 1000),
        }),
      });
      expect(stale.status).toBe(403);
      expect(stale.headers.get("x-amz-error-code")).toBe("RequestTimeTooSkewed");

      // Signature is valid for "hello" but the sent payload differs.
      const payloadHeaders = signedHeaders({
        method: "PUT",
        url: `${base}/docs/a.txt`,
        body: "hello",
        secretKey: SECRET_KEY,
      });
      const mismatch = await fetch(`${base}/docs/a.txt`, {
        method: "PUT",
        headers: payloadHeaders,
        body: "HELLO",
      });
      expect(mismatch.status).toBe(400);
      expect(mismatch.headers.get("x-amz-error-code")).toBe(
        "XAmzContentSHA256Mismatch",
      );

      const amzDate = amzDateFor(new Date());
      const streaming = await fetch(`${base}/docs/stream.txt`, {
        method: "PUT",
        headers: {
          authorization:
            `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${amzDate.slice(0, 8)}/${REGION}/s3/aws4_request, ` +
            `SignedHeaders=host;x-amz-content-sha256;x-amz-date, ` +
            `Signature=${"0".repeat(64)}`,
          "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
          "x-amz-date": amzDate,
          "content-encoding": "aws-chunked",
        },
        body: "chunked",
      });
      expect(streaming.status).toBe(501);
      expect(streaming.headers.get("x-amz-error-code")).toBe("NotImplemented");
    });
  });

  test("the facade works over the S3 storage adapter under prefix and root", async () => {
    const env = {
      XFM_ENV: "dev",
      XFM_MODE: "s3",
      XFM_S3_BUCKET: "test-bucket",
      XFM_S3_PREFIX: "files",
      XFM_ROOT: "tenant",
      XFM_S3_FACADE_ACCESS_KEY: ACCESS_KEY,
      XFM_S3_FACADE_SECRET_KEY: "",
      XFM_S3_FACADE_REGION: REGION,
    };
    const cfg = configFromEnv(env);
    const fake = createFakeS3({ bucket: "test-bucket" });
    const store = s3Storage(cfg, { client: fake });
    const app = createApp(env, { storage: store });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const base = `http://127.0.0.1:${server.port}/s3`;
    try {
      expect((await fetch(`${base}/docs`, { method: "PUT" })).status).toBe(200);
      expect(fake.has("files/tenant/docs/")).toBe(true);

      const put = await fetch(`${base}/docs/a.txt`, {
        method: "PUT",
        headers: {
          "content-type": "text/plain",
          "x-amz-meta-owner": "Andrey",
        },
        body: "hello",
      });
      expect(put.status).toBe(200);
      expect(fake.has("files/tenant/docs/a.txt")).toBe(true);

      const range = await fetch(`${base}/docs/a.txt`, {
        headers: { Range: "bytes=1-3" },
      });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe("ell");

      const copy = await fetch(`${base}/docs/copied.txt`, {
        method: "PUT",
        headers: { "x-amz-copy-source": "docs/a.txt" },
      });
      expect(copy.status).toBe(200);
      expect(await (await fetch(`${base}/docs/copied.txt`)).text()).toBe("hello");
      expect(
        (await fetch(`${base}/docs/copied.txt`, { method: "HEAD" })).headers.get(
          "x-amz-meta-owner",
        ),
      ).toBe("Andrey");

      const listed = await (await fetch(`${base}/docs?list-type=2`)).text();
      expect(listed).toContain("<Key>a.txt</Key>");
      expect(listed).toContain("<Key>copied.txt</Key>");
      expect(listed).not.toContain(".xfm-");

      const nonEmpty = await fetch(`${base}/docs`, { method: "DELETE" });
      expect(nonEmpty.status).toBe(409);
      expect(nonEmpty.headers.get("x-amz-error-code")).toBe("BucketNotEmpty");

      const batch = await fetch(`${base}/docs?delete`, {
        method: "POST",
        body:
          `<Delete><Quiet>true</Quiet>` +
          `<Object><Key>a.txt</Key></Object>` +
          `<Object><Key>copied.txt</Key></Object></Delete>`,
      });
      expect(batch.status).toBe(200);
      expect(
        (
          await fetch(`${base}/docs`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(204);
      expect(fake.keys()).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
