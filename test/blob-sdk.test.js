// End-to-end test with the official Azure Blob SDK against the local facade.
// This validates SharedKey signing parity, XML parsing and real client
// behavior (upload/download/copy/block staging/listing/errors) over HTTP.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobServiceClient } from "@azure/storage-blob";
import { createApp } from "../src/app.js";

describe("Azure Blob SDK integration", () => {
  test("the official SDK drives containers, blobs, ranges, copy and blocks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xfm-blob-sdk-"));
    const key = Buffer.from("sdk-secret-key").toString("base64");
    const app = createApp({
      XFM_ENV: "dev",
      XFM_MODE: "files",
      XFM_DATA_DIR: dir,
      XFM_BLOB_ACCOUNT: "xfm",
      XFM_BLOB_KEY: key,
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const origin = `http://127.0.0.1:${server.port}`;
    const connection = (accountKey) =>
      `DefaultEndpointsProtocol=http;AccountName=xfm;AccountKey=${accountKey};BlobEndpoint=${origin}/blob;`;
    const service = BlobServiceClient.fromConnectionString(connection(key));

    try {
      const docs = service.getContainerClient("docs");
      expect((await docs.createIfNotExists({ metadata: { team: "platform" } })).succeeded).toBe(true);
      expect((await docs.createIfNotExists()).succeeded).toBe(false);
      expect((await docs.getProperties()).metadata).toEqual({ team: "platform" });

      await docs.setMetadata({ team: "data", owner: "andrey" });
      expect((await docs.getProperties()).metadata).toEqual({ team: "data", owner: "andrey" });

      await service.getContainerClient("other").create();
      const containers = [];
      for await (const page of service.listContainers({ includeMetadata: true }).byPage({ maxPageSize: 1 })) {
        for (const item of page.containerItems) {
          containers.push({ name: item.name, metadata: item.metadata });
        }
      }
      expect(containers).toEqual([
        { name: "docs", metadata: { team: "data", owner: "andrey" } },
        { name: "other" },
      ]);

      const src = docs.getBlockBlobClient("src.txt");
      const uploaded = await src.upload("hello world", 11, {
        blobHTTPHeaders: { blobContentType: "text/plain" },
        metadata: { owner: "Andrey" },
      });
      expect(uploaded.etag).toBeTruthy();
      expect((await src.downloadToBuffer()).toString()).toBe("hello world");
      expect((await src.downloadToBuffer(2, 3)).toString()).toBe("llo");

      const props = await src.getProperties();
      expect(props.contentLength).toBe(11);
      expect(props.contentType).toBe("text/plain");
      expect(props.metadata).toEqual({ owner: "Andrey" });

      await src.setMetadata({ owner: "Nina", tag: "v2" });
      expect((await src.getProperties()).metadata).toEqual({ owner: "Nina", tag: "v2" });
      await src.setHTTPHeaders({ blobContentType: "application/json" });
      const updated = await src.getProperties();
      expect(updated.contentType).toBe("application/json");
      expect(updated.metadata).toEqual({ owner: "Nina", tag: "v2" });

      const copy = docs.getBlockBlobClient("copy.txt");
      const copyResult = await copy.syncCopyFromURL(src.url);
      expect(copyResult.copyStatus).toBe("success");
      expect((await copy.downloadToBuffer()).toString()).toBe("hello world");
      expect((await copy.getProperties()).metadata).toEqual({ owner: "Nina", tag: "v2" });

      const staged = docs.getBlockBlobClient("folder/blocks.txt");
      const block1 = Buffer.from("block-1").toString("base64");
      const block2 = Buffer.from("block-2").toString("base64");
      await staged.stageBlock(block1, Buffer.from("hello "), 6);
      await staged.stageBlock(block2, Buffer.from("blocks"), 6);

      // Staged blocks stay invisible until committed.
      const beforeCommit = [];
      for await (const page of docs.listBlobsFlat().byPage({ maxPageSize: 10 })) {
        beforeCommit.push(...page.segment.blobItems.map((item) => item.name));
      }
      expect(beforeCommit).toEqual(["copy.txt", "src.txt"]);

      const commit = await staged.commitBlockList([block1, block2], {
        blobHTTPHeaders: { blobContentType: "text/plain" },
        metadata: { kind: "chunks" },
      });
      expect(commit.etag).toBeTruthy();
      expect((await staged.downloadToBuffer()).toString()).toBe("hello blocks");
      const stagedProps = await staged.getProperties();
      expect(stagedProps.contentType).toBe("text/plain");
      expect(stagedProps.metadata).toEqual({ kind: "chunks" });

      await docs.getBlockBlobClient("folder/nested.txt").upload("nested", 6);

      const flat = [];
      for await (const page of docs.listBlobsFlat({ includeMetadata: true }).byPage({ maxPageSize: 2 })) {
        for (const item of page.segment.blobItems) {
          flat.push({
            name: item.name,
            metadata: item.metadata,
            contentType: item.properties.contentType,
          });
        }
      }
      expect(flat.map((item) => item.name)).toEqual([
        "copy.txt",
        "folder/blocks.txt",
        "folder/nested.txt",
        "src.txt",
      ]);
      expect(flat.find((item) => item.name === "src.txt")).toEqual({
        name: "src.txt",
        metadata: { owner: "Nina", tag: "v2" },
        contentType: "application/json",
      });
      expect(flat.find((item) => item.name === "folder/blocks.txt")).toEqual({
        name: "folder/blocks.txt",
        metadata: { kind: "chunks" },
        contentType: "text/plain",
      });

      const blobs = [];
      const prefixes = [];
      for await (const page of docs.listBlobsByHierarchy("/").byPage({ maxPageSize: 2 })) {
        for (const item of page.segment.blobItems || []) blobs.push(item.name);
        for (const item of page.segment.blobPrefixes || []) prefixes.push(item.name);
      }
      expect(blobs).toEqual(["copy.txt", "src.txt"]);
      expect(prefixes).toEqual(["folder/"]);

      const missing = docs.getBlockBlobClient("missing.txt");
      let missingError;
      try {
        await missing.getProperties();
      } catch (error) {
        missingError = error;
      }
      expect(missingError?.statusCode).toBe(404);
      expect(missingError?.response?.headers.get("x-ms-error-code")).toBe("BlobNotFound");

      let containerError;
      try {
        await service.getContainerClient("ghost").getBlockBlobClient("x").upload("x", 1);
      } catch (error) {
        containerError = error;
      }
      expect(containerError?.statusCode).toBe(404);
      expect(containerError?.code).toBe("ContainerNotFound");

      const badService = BlobServiceClient.fromConnectionString(
        connection(Buffer.from("wrong-key").toString("base64")),
      );
      let authError;
      try {
        await badService.getContainerClient("docs").getProperties();
      } catch (error) {
        authError = error;
      }
      expect(authError?.statusCode).toBe(403);
      expect(authError?.code).toBe("AuthenticationFailed");

      await src.delete();
      expect(await src.exists()).toBe(false);
      await docs.delete();
      let deletedError;
      try {
        await docs.getProperties();
      } catch (error) {
        deletedError = error;
      }
      expect(deletedError?.statusCode).toBe(404);
      expect(deletedError?.response?.headers.get("x-ms-error-code")).toBe("ContainerNotFound");
      await service.getContainerClient("other").delete();
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
