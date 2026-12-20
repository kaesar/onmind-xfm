// AWS Signature Version 4 verification for the minimal S3 facade.
//
// Only header authentication is supported: `Authorization: AWS4-HMAC-SHA256`
// with a static access key pair from XFM_S3_FACADE_*. Presigned query-string
// authentication and aws-chunked streaming payloads are intentionally out of
// scope for this MVP.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const TERMINATOR = "aws4_request";
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;

export class S3AuthError extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = "S3AuthError";
    this.code = code;
    this.status = status;
  }
}

function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQueryString(searchParams) {
  const pairs = [];
  for (const [key, value] of searchParams.entries()) {
    pairs.push([percentEncode(key), percentEncode(value)]);
  }
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function headerValue(headers, name, url) {
  let value = headers.get(name);
  if ((value === null || value === undefined) && name === "host") value = url.host;
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function parseAuthorization(raw) {
  const value = String(raw || "").trim();
  if (!value) {
    throw new S3AuthError("AccessDenied", 403, "AWS authentication credentials were missing.");
  }
  const space = value.indexOf(" ");
  if (space < 0 || value.slice(0, space) !== ALGORITHM) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "Unsupported authorization scheme.");
  }
  const attrs = {};
  for (const part of value.slice(space + 1).split(",")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    attrs[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  const credential = attrs.Credential || "";
  const signed = attrs.SignedHeaders || "";
  const signature = attrs.Signature || "";
  if (!credential || !signed || !signature) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "The authorization header is malformed.");
  }
  const parts = credential.split("/");
  if (parts.length !== 5) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "The authorization header is malformed.");
  }
  return {
    accessKey: parts[0],
    date: parts[1],
    region: parts[2],
    service: parts[3],
    terminator: parts[4],
    signedHeaders: signed.split(";").map((name) => name.toLowerCase()).filter(Boolean),
    signature,
  };
}

function parseAmzDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "x-amz-date is invalid.");
  }
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(timestamp)) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "x-amz-date is invalid.");
  }
  return timestamp;
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function verifySigV4({
  method,
  url,
  headers,
  accessKey,
  secretKey,
  region,
}) {
  const auth = parseAuthorization(headers.get("authorization"));
  if (auth.accessKey !== accessKey) {
    throw new S3AuthError("InvalidAccessKeyId", 403, "The AWS access key ID you provided does not exist in our records.");
  }
  if (auth.region !== region) {
    throw new S3AuthError(
      "AuthorizationHeaderMalformed",
      400,
      `The authorization header is malformed; the region '${auth.region}' is wrong; expecting '${region}'.`,
    );
  }
  if (auth.service !== SERVICE || auth.terminator !== TERMINATOR) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "The authorization header is malformed.");
  }

  const amzDate = headers.get("x-amz-date") || "";
  const timestamp = parseAmzDate(amzDate);
  if (Math.abs(Date.now() - timestamp) > MAX_CLOCK_SKEW_MS) {
    throw new S3AuthError("RequestTimeTooSkewed", 403, "The difference between the request time and the current time is too large.");
  }
  if (auth.date !== amzDate.slice(0, 8)) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "The authorization header is malformed; the date is invalid.");
  }

  const names = [...new Set(auth.signedHeaders)].sort();
  if (!names.includes("host") || !names.includes("x-amz-date")) {
    throw new S3AuthError("AuthorizationHeaderMalformed", 400, "The authorization header is malformed.");
  }

  const payloadHash = headers.get("x-amz-content-sha256");
  if (!payloadHash) {
    throw new S3AuthError("InvalidRequest", 400, "Missing x-amz-content-sha256 header.");
  }
  if (payloadHash.startsWith("STREAMING-")) {
    throw new S3AuthError(
      "NotImplemented",
      501,
      "Streaming aws-chunked payloads are not supported by the minimal S3 facade.",
    );
  }
  if (payloadHash !== "UNSIGNED-PAYLOAD" && !/^[0-9a-f]{64}$/i.test(payloadHash)) {
    throw new S3AuthError("InvalidRequest", 400, "Invalid x-amz-content-sha256 header.");
  }

  const canonicalHeaders = names
    .map((name) => `${name}:${headerValue(headers, name, url)}\n`)
    .join("");
  const canonicalRequest = [
    String(method || "GET").toUpperCase(),
    url.pathname || "/",
    canonicalQueryString(url.searchParams),
    canonicalHeaders,
    names.join(";"),
    payloadHash,
  ].join("\n");

  const scope = `${auth.date}/${region}/${SERVICE}/${TERMINATOR}`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${secretKey}`, auth.date), region), SERVICE),
    TERMINATOR,
  );
  const expected = createHmac("sha256", signingKey)
    .update(stringToSign, "utf8")
    .digest("hex");

  const left = Buffer.from(auth.signature, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new S3AuthError("SignatureDoesNotMatch", 403, "The request signature we calculated does not match the signature you provided.");
  }

  return {
    accessKey: auth.accessKey,
    payloadHash,
    date: amzDate,
    region,
  };
}
