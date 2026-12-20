# OnMind-XFM — eXpress File Manager

UI-agnostic service to manage files in S3-compatible storage: browse, upload,
rename, move and delete through a JSON API plus signed transfer URLs. It runs
against a real S3 bucket (cloud/Lambda) or a local directory (dev/container)
with the same contract in both modes.

Besides introduces API compatible with Azure Blob Storage. Imagine that you can use Blob Storage service compatible in AWS.

## Features

- Bun + Hono, no build step.
- Runs as a container (`bun src/dev.js`) or as an AWS Lambda
  (`src/lambda.handler`, Node.js 24).
- Two storage modes (as gateway):
  - `files` — local directory (`XFM_DATA_DIR`), signed `/content` URLs.
  - `s3` — private bucket, real S3 presigned PUT/GET URLs.
- Two API facades (for SDKs):
  - Azure Blob Storage (full)
  - S3 (minimal)

Any client can use it: send `x-api-key`, read JSON, and transfer bytes against
the presigned URLs. There is no UI or frontend dependency in this repository.

## API

All API routes require `x-api-key` when `XFM_API_KEY` is set. `/health`,
`/` and `/content` are exempt (`/content` has its own HMAC signature), and
`/blob` implements the Azure Blob Storage protocol with Azure Shared Key auth;
`/s3` implements a minimal AWS S3 protocol facade with SigV4 header auth. See
[`HELP.md`](./HELP.md) for details and SDK examples. Neither protocol facade
uses `XFM_API_KEY`.

| Method | Path | Body / query | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | — | Liveness (`{ ok, env, mode }`) |
| `GET` | `/config` | — | Mode, root, prefix, upload limit, TTL |
| `GET` | `/files` | `path`, `cursor`, `limit` | List one folder (`folders`, `files`, `next`) |
| `GET` | `/files/stat` | `path` | Stat one entry |
| `POST` | `/files/folder` | `{ path }` | Create folder |
| `POST` | `/files/move` | `{ from, to, overwrite? }` | Rename/move (folders too) |
| `DELETE` | `/files` | `path`, `recursive` | Delete file or folder |
| `POST` | `/files/upload-url` | `{ path, contentType?, size? }` | Signed PUT URL |
| `POST` | `/files/download-url` | `{ path, filename? }` | Signed GET URL |
| `GET` | `/content` | signed query | Download (files mode) |
| `PUT` | `/content` | signed query | Upload (files mode) |
| `*` | `/blob/...` | Azure Blob REST | Azure Blob Storage protocol facade |
| `*` | `/s3/...` | S3 REST (path-style) | Minimal AWS S3 protocol facade |

Errors are `{ "error": { "code": "...", "message": "..." } }`.

> See [HELP.md](./HELP.md) for more technical context and **SDK** usage.

### Listing and move contract

- Listings sort folders first, then files, both by code-point name order in
  every mode.
- `cursor`/`next` is opaque to clients; `files` and `s3` paginate with the
  same composite cursor, so pages never skip or repeat entries.
- `GET /files/stat` resolves folders (`isFolder: true`) in both modes. In
  `s3` mode a folder exists when its zero-byte `<path>/` marker or any child
  object exists.
- `POST /files/move`: a missing source returns 404; moving a path into itself
  or a descendant returns 400 `invalid_path`; an existing destination
  returns 409 unless it is a file and `overwrite: true`. In `s3` mode folders
  are copied object by object, the source is deleted only after every copy
  succeeds, partial destination copies are rolled back on failure and single
  objects above 5 GB are rejected with 413 `too_large`.

### Paths

Paths are relative to the storage root, `/`-separated, with no `..`, no control
characters, and no leading slash. Validation lives in `src/paths.js`; the same
canonical path is used as an S3 key or a filesystem path, and the filesystem
adapter re-checks that the resolved path stays inside `XFM_DATA_DIR`
(symlinks are refused).

In `s3` mode the object key is
`XFM_S3_PREFIX` + `XFM_ROOT` + path: `XFM_S3_PREFIX` is the physical namespace
inside the bucket and `XFM_ROOT` is the logical root inside it. In `files`
mode the path is `XFM_DATA_DIR` + `XFM_ROOT` + path.

### Uploads

1. `POST /files/upload-url` with the file size.
2. The server rejects files above `XFM_MAX_UPLOAD_MB` (default 20).
3. In `s3` mode the presigned PUT pins `ContentLength`, so S3 itself rejects a
   different size. In `files` mode the signature covers the size and the write
   stream aborts if it is exceeded.
4. The client `PUT`s the bytes to the returned URL with the returned headers.

Downloads are always served as `Content-Disposition: attachment` with
`X-Content-Type-Options: nosniff`, so an uploaded HTML/SVG cannot run on the
XFM/S3 origin.

## Protocol facades (`/blob`, `/s3`)

`/blob` exposes an Azure Blob Storage subset and `/s3` a minimal AWS S3 subset.
See [`HELP.md`](./HELP.md) for the Spanish descriptions, SDK examples and design
diagrams.

## Local (files mode)

```bash
bun install
cp .env.example .env      # optional
bun run dev               # http://localhost:8793
```

```bash
curl -s localhost:8793/health
curl -s -X POST localhost:8793/files/folder \
  -H 'content-type: application/json' -d '{"path":"docs"}'
curl -s -X POST localhost:8793/files/upload-url \
  -H 'content-type: application/json' \
  -d '{"path":"docs/hello.txt","contentType":"text/plain","size":5}'
# PUT the bytes to the returned URL, then:
curl -s 'localhost:8793/files?path=docs'
```

## Container

```bash
docker build -t onmind-xfm .
docker run --rm -p 8793:8793 \
  -e XFM_SECRET=change-me \
  -v xfm-data:/data onmind-xfm
```

`XFM_MODE=files`, `XFM_DATA_DIR=/data/files`. Set `XFM_API_KEY` to require the
key from clients, and `XFM_CORS_ORIGINS` when browsers upload/download across
origins.

## AWS (S3 mode)

```bash
cd cdk
bun install          # or npm install
cdk deploy -c corsOrigins=https://app.example.com
```

The stack creates a private bucket (`BLOCK_ALL`, SSE-S3, SSL-only) with a CORS
rule for browser presigned transfers, a Lambda (`src/lambda.handler`,
Node.js 24) and an HTTP API. Set `XFM_API_KEY` in the environment when
deploying so the key never lands in `cdk.json`. Also set `XFM_BLOB_KEY` (the
base64 Azure Shared Key account key) — the Lambda starts with `XFM_ENV=production`
and requires it for `/blob`. For the minimal `/s3` facade, set
`XFM_S3_FACADE_SECRET_KEY` as well (or the CDK context `s3FacadeSecretKey`);
optionally configure `XFM_S3_FACADE_ACCESS_KEY` (`s3FacadeAccessKey`, default
`xfm`) and `XFM_S3_FACADE_REGION` (`s3FacadeRegion`, default `us-east-1`).
`XFM_BLOB_ACCOUNT` defaults to `xfm`; `XFM_BLOB_KEY` and
`XFM_S3_FACADE_SECRET_KEY` are passed through from the environment (or
`-c blobKey=...` / `-c s3FacadeSecretKey=...`).

Useful context: `bucketPrefix`, `root` (`XFM_ROOT`), `maxUploadMb`,
`presignTtl`, `removalPolicy=destroy` for throwaway envs, `localEndpoint` for
S3 emulators (Floci/LocalStack/RustFS).

The stack sets `XFM_S3_PREFIX=files/`, so objects live under
`files/<root>/<path>`. Migration note: earlier versions parsed
`XFM_S3_PREFIX` but ignored it, so objects written by an older deployment (or
any deployment that also set `XFM_ROOT`) may live at the bucket root or under
a different key. Either move them under `files/` once or deploy with
`XFM_S3_PREFIX=""` to keep the previous layout.

Outputs: `ApiEndpoint`, `ApiId`, `FunctionName`, `FilesBucket`.

## Tests

```bash
bun test
```

Covers path validation, the shared listing/pagination contract, filesystem
storage, the S3 adapter against an in-memory S3 client, the full HTTP
contract (auth, upload/download, rename, delete, traversal, tampering), the
Azure Blob and minimal S3 facades over files and S3 backends, and integration
tests using the official `@azure/storage-blob` and `@aws-sdk/client-s3` SDKs
against an ephemeral local server (including protocol signing and XML/error
parsing).

An optional integration test runs against any S3-compatible backend when both
`XFM_TEST_S3_ENDPOINT` and `XFM_TEST_S3_BUCKET` are set (plus `AWS_ACCESS_KEY_ID`
/ `AWS_SECRET_ACCESS_KEY`):

```bash
XFM_TEST_S3_ENDPOINT=http://localhost:9000 \
XFM_TEST_S3_BUCKET=xfm-test \
AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin \
bun test test/s3.integration.test.js
```
