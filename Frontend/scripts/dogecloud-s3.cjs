const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");

const DOGECLOUD_API_ORIGIN = "https://api.dogecloud.com";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MIN_S3_MULTIPART_SIZE = 5 * 1024 * 1024; // Standard AWS S3 minimum non-final part size is 5 MiB
const MIN_COS_MULTIPART_SIZE = 1 * 1024 * 1024; // Tencent COS supports 1 MiB minimum non-final part size
const WRITE_CHUNK_SIZE = 32 * 1024;

function trim(value) {
  return String(value || "").trim();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function hmacHex(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest("hex");
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeObjectKeyPath(key) {
  const normalized = String(key || "").replace(/^\/+/, "");
  return `/${normalized.split("/").map(encodeRfc3986).join("/")}`;
}

function buildCanonicalQueryString(queryParams) {
  if (!queryParams || Object.keys(queryParams).length === 0) {
    return "";
  }
  const pairs = [];
  for (const [rawKey, rawVal] of Object.entries(queryParams)) {
    const k = encodeRfc3986(rawKey);
    const v = rawVal === undefined || rawVal === null ? "" : encodeRfc3986(rawVal);
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString(); // 2026-12-17T06:30:00.123Z
  const amzDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  const dateStamp = amzDate.slice(0, 8);
  return { amzDate, dateStamp };
}

function deriveSigningKey(secretAccessKey, dateStamp, region, service = "s3") {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

function resolveRegionFromEndpoint(endpointUrl, explicitRegion) {
  const explicit = trim(explicitRegion);
  if (explicit) {
    return explicit;
  }
  try {
    const hostname = new URL(endpointUrl).hostname.toLowerCase();
    const cosMatch = hostname.match(/^cos\.([a-z0-9-]+)\.myqcloud\.com$/);
    if (cosMatch) return cosMatch[1];
    const ossMatch = hostname.match(/^oss-([a-z0-9-]+)(?:-internal)?\.aliyuncs\.com$/);
    if (ossMatch) return ossMatch[1];
  } catch {
    // Fallback below
  }
  return "automatic";
}

function isTencentCosEndpoint(endpointUrl) {
  try {
    const raw = /^https?:\/\//i.test(endpointUrl) ? endpointUrl : `https://${endpointUrl}`;
    const hostname = new URL(raw).hostname.toLowerCase();
    return hostname.endsWith(".myqcloud.com");
  } catch {
    return false;
  }
}

function sendHttpBufferRequest({
  url,
  method = "PUT",
  headers = {},
  body = Buffer.alloc(0),
  agent,
  timeoutMs = 180000,
  stallTimeoutMs = 60000,
  progressLabel = ""
}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "http:" ? http : https;
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
    const reqHeaders = {
      ...headers,
      "Content-Length": String(payload.length)
    };

    const startedAt = Date.now();
    let settled = false;
    let bytesWritten = 0;
    let finishedWriting = false;
    let overallTimer = null;
    let stallTimer = null;
    let progressTimer = null;
    let req = null;

    function cleanupTimers() {
      if (overallTimer) clearTimeout(overallTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (progressTimer) clearInterval(progressTimer);
      overallTimer = null;
      stallTimer = null;
      progressTimer = null;
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err);
    }

    function resetStallTimer() {
      if (stallTimer) clearTimeout(stallTimer);
      if (settled || finishedWriting) return;
      stallTimer = setTimeout(() => {
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        fail(
          new Error(
            `Upload stalled (${progressLabel || method} written=${Math.round(bytesWritten / 1024)}/${Math.round(payload.length / 1024)} KB after ${elapsed}s)`
          )
        );
      }, stallTimeoutMs);
    }

    overallTimer = setTimeout(() => {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      const state = finishedWriting ? "awaiting-response" : "uploading";
      fail(
        new Error(
          `Request timed out after ${elapsed}s (${state}, written=${Math.round(bytesWritten / 1024)}/${Math.round(payload.length / 1024)} KB)`
        )
      );
    }, timeoutMs);

    if (progressLabel && payload.length >= 256 * 1024) {
      progressTimer = setInterval(() => {
        if (settled) return;
        const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const sentKB = Math.round(bytesWritten / 1024);
        const totalKB = Math.round(payload.length / 1024);
        const kbps = Math.round(sentKB / elapsedSec);
        const phase = finishedWriting ? "flushing/waiting COS ack" : "sending";
        process.stdout.write(
          `[doge-s3-progress] ${progressLabel}: ${sentKB}/${totalKB} KB (${phase}, ${elapsedSec.toFixed(0)}s, ~${kbps} KB/s)\n`
        );
      }, 20000);
    }

    req = transport.request(
      parsed,
      {
        method,
        headers: reqHeaders,
        agent
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    req.on("error", (err) => fail(err));

    let offset = 0;
    function pump() {
      if (settled) return;
      while (offset < payload.length) {
        const end = Math.min(offset + WRITE_CHUNK_SIZE, payload.length);
        const chunk = payload.subarray(offset, end);
        offset = end;
        bytesWritten = offset;
        const ok = req.write(chunk);
        resetStallTimer();
        if (!ok) {
          req.once("drain", pump);
          return;
        }
      }
      finishedWriting = true;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      req.end();
    }

    if (payload.length === 0) {
      finishedWriting = true;
      req.end();
    } else {
      resetStallTimer();
      pump();
    }
  });
}

function buildS3TargetUrl(s3Endpoint, s3Bucket, objectKey, queryParams) {
  const endpointRaw = /^https?:\/\//i.test(s3Endpoint) ? s3Endpoint : `https://${s3Endpoint}`;
  const parsed = new URL(endpointRaw);
  const hostLower = parsed.host.toLowerCase();
  const bucketLower = s3Bucket.toLowerCase();
  const virtualHost = hostLower.startsWith(`${bucketLower}.`)
    ? parsed.host
    : `${s3Bucket}.${parsed.host}`;
  const canonicalURI = encodeObjectKeyPath(objectKey);
  const canonicalQuery = buildCanonicalQueryString(queryParams);
  const url = `${parsed.protocol}//${virtualHost}${canonicalURI}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return {
    url,
    host: virtualHost,
    canonicalURI,
    canonicalQuery
  };
}

function signS3Request({
  method,
  s3Endpoint,
  s3Bucket,
  objectKey,
  queryParams = {},
  credentials,
  region,
  payloadHash = EMPTY_SHA256,
  extraHeaders = {},
  now = new Date()
}) {
  const target = buildS3TargetUrl(s3Endpoint, s3Bucket, objectKey, queryParams);
  const { amzDate, dateStamp } = formatAmzDate(now);
  const effectiveRegion = resolveRegionFromEndpoint(
    /^https?:\/\//i.test(s3Endpoint) ? s3Endpoint : `https://${s3Endpoint}`,
    region
  );

  const headerMap = {
    host: target.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate
  };
  if (credentials.sessionToken) {
    headerMap["x-amz-security-token"] = credentials.sessionToken;
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      headerMap[k.toLowerCase()] = String(v).trim();
    }
  }

  const sortedKeys = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    method.toUpperCase(),
    target.canonicalURI,
    target.canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join("\n");

  const credentialScope = `${dateStamp}/${effectiveRegion}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join("\n");

  const signingKey = deriveSigningKey(
    credentials.secretAccessKey,
    dateStamp,
    effectiveRegion,
    "s3"
  );
  const signature = hmacHex(signingKey, stringToSign);
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders = {
    Authorization: authorization,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate
  };
  if (credentials.sessionToken) {
    requestHeaders["x-amz-security-token"] = credentials.sessionToken;
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      requestHeaders[k] = String(v).trim();
    }
  }

  return {
    url: target.url,
    headers: requestHeaders,
    canonicalRequest,
    stringToSign,
    signature
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractXmlTag(xml, tagName) {
  const match = String(xml || "").match(
    new RegExp(`<${tagName}>([^<]+)</${tagName}>`, "i")
  );
  return match ? match[1].trim() : "";
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function fetchDogeCloudTmpToken({
  accessKey,
  secretKey,
  bucketName,
  scopePrefix = "*",
  timeoutMs = 30000
}) {
  const apiPath = "/auth/tmp_token.json";
  const bodyObj = {
    channel: "OSS_FULL",
    scopes: [bucketName ? `${bucketName}:${scopePrefix}` : "*"]
  };
  const bodyStr = JSON.stringify(bodyObj);
  const signStr = `${apiPath}\n${bodyStr}`;
  const sign = crypto.createHmac("sha1", secretKey).update(signStr).digest("hex");

  const response = await fetch(`${DOGECLOUD_API_ORIGIN}${apiPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `TOKEN ${accessKey}:${sign}`
    },
    body: bodyStr,
    signal: AbortSignal.timeout(timeoutMs)
  });

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`DogeCloud tmp_token returned non-JSON (HTTP ${response.status}): ${text.slice(0, 300)}`);
  }
  if (!response.ok || payload.code !== 200 || !payload.data) {
    throw new Error(
      `DogeCloud tmp_token failed (HTTP ${response.status}, code=${payload?.code}): ${payload?.msg || text.slice(0, 300)}`
    );
  }

  const data = payload.data;
  const creds = data.Credentials || data.credentials;
  if (!creds?.accessKeyId || !creds?.secretAccessKey) {
    throw new Error("DogeCloud tmp_token response missing Credentials.");
  }

  const buckets = Array.isArray(data.Buckets) ? data.Buckets : [];
  let matched = null;
  if (bucketName) {
    const lowerTarget = bucketName.toLowerCase();
    matched = buckets.find(
      (b) =>
        String(b?.name || "").toLowerCase() === lowerTarget ||
        String(b?.s3Bucket || "").toLowerCase() === lowerTarget
    );
  }
  if (!matched) {
    matched = buckets[0] || null;
  }
  const s3Bucket = trim(matched?.s3Bucket || data.s3Bucket);
  const s3Endpoint = trim(matched?.s3Endpoint || data.s3Endpoint);
  const s3Region = trim(matched?.s3Region || data.s3Region);
  if (!s3Bucket || !s3Endpoint) {
    throw new Error(
      `DogeCloud tmp_token did not return s3Bucket/s3Endpoint for bucket "${bucketName}".`
    );
  }

  return {
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken || ""
    },
    s3Bucket,
    s3Endpoint,
    s3Region
  };
}

async function s3PutSingle({
  s3Endpoint,
  s3Bucket,
  s3Region,
  credentials,
  objectKey,
  buffer,
  contentType = "application/octet-stream",
  cacheControl = "public, max-age=31536000, immutable",
  timeoutMs = 180000,
  maxAttempts = 4
}) {
  const payloadHash = sha256Hex(buffer);
  const agent = new https.Agent({ keepAlive: false, maxSockets: 4 });
  let lastError = null;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      try {
        const signed = signS3Request({
          method: "PUT",
          s3Endpoint,
          s3Bucket,
          objectKey,
          credentials,
          region: s3Region,
          payloadHash,
          extraHeaders: {
            "Content-Type": contentType,
            "Cache-Control": cacheControl
          }
        });
        const response = await sendHttpBufferRequest({
          url: signed.url,
          method: "PUT",
          headers: signed.headers,
          body: buffer,
          agent: signed.url.startsWith("https://") ? agent : undefined,
          timeoutMs,
          stallTimeoutMs: Math.min(60000, timeoutMs),
          progressLabel: objectKey
        });
        if (response.status < 200 || response.status >= 300) {
          const err = new Error(
            `S3 PUT failed (${objectKey}): HTTP ${response.status} ${response.body.slice(0, 300)}`
          );
          if (response.status >= 500 || response.status === 408 || response.status === 429) {
            throw err;
          }
          throw Object.assign(err, { fatal: true });
        }
        const elapsedSec = Math.max(0.01, (Date.now() - startedAt) / 1000);
        return {
          etag: String(response.headers.etag || ""),
          elapsedSec
        };
      } catch (error) {
        lastError = error;
        if (error?.fatal || attempt >= maxAttempts) {
          throw error;
        }
        const delayMs = attempt * 2000;
        process.stdout.write(
          `[doge-s3-retry] PUT ${objectKey} attempt ${attempt}/${maxAttempts} failed: ${error.message}; retrying in ${delayMs / 1000}s\n`
        );
        await sleep(delayMs);
      }
    }
    throw lastError;
  } finally {
    agent.destroy();
  }
}

async function s3UploadMultipart({
  s3Endpoint,
  s3Bucket,
  s3Region,
  credentials,
  objectKey,
  filePath,
  fileSize,
  contentType = "application/octet-stream",
  cacheControl = "public, max-age=31536000, immutable",
  partSize,
  concurrency,
  timeoutMs = 180000
}) {
  const isCos = isTencentCosEndpoint(s3Endpoint);
  const minPartSize = isCos ? MIN_COS_MULTIPART_SIZE : MIN_S3_MULTIPART_SIZE;
  const effectivePartSize = Math.max(minPartSize, partSize || minPartSize);
  const effectiveConcurrency = concurrency || (isCos ? 8 : 4);
  const startedAll = Date.now();
  const useHttps = !/^http:\/\//i.test(s3Endpoint);
  const agent = useHttps
    ? new https.Agent({ keepAlive: false, maxSockets: Math.max(16, effectiveConcurrency * 2) })
    : new http.Agent({ keepAlive: false, maxSockets: Math.max(16, effectiveConcurrency * 2) });

  // 1. InitiateMultipartUpload
  const initSigned = signS3Request({
    method: "POST",
    s3Endpoint,
    s3Bucket,
    objectKey,
    queryParams: { uploads: "" },
    credentials,
    region: s3Region,
    payloadHash: EMPTY_SHA256,
    extraHeaders: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl
    }
  });
  let initResp;
  try {
    initResp = await sendHttpBufferRequest({
      url: initSigned.url,
      method: "POST",
      headers: initSigned.headers,
      body: Buffer.alloc(0),
      agent,
      timeoutMs: 30000
    });
  } catch (err) {
    agent.destroy();
    throw err;
  }
  const initXml = initResp.body;
  if (initResp.status < 200 || initResp.status >= 300) {
    agent.destroy();
    const err = new Error(
      `S3 CreateMultipartUpload failed: HTTP ${initResp.status} ${initXml.slice(0, 300)}`
    );
    err.status = initResp.status;
    throw err;
  }
  const uploadId = extractXmlTag(initXml, "UploadId");
  if (!uploadId) {
    agent.destroy();
    throw new Error(`S3 CreateMultipartUpload missing UploadId: ${initXml.slice(0, 300)}`);
  }

  const parts = [];
  for (let offset = 0, partNumber = 1; offset < fileSize; offset += effectivePartSize, partNumber += 1) {
    const length = Math.min(effectivePartSize, fileSize - offset);
    parts.push({ partNumber, offset, length });
  }

  const workerCount = Math.min(Math.max(1, effectiveConcurrency), parts.length);
  process.stdout.write(
    `[doge-s3] multipart start: ${parts.length} parts x ${(effectivePartSize / (1024 * 1024)).toFixed(2)} MB ` +
      `(concurrency=${workerCount}, timeout=${Math.round(timeoutMs / 1000)}s)\n`
  );

  const uploadedParts = new Array(parts.length);
  const fileHandle = await fs.promises.open(filePath, "r");
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < parts.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const part = parts[idx];
      const buffer = Buffer.alloc(part.length);
      const readRes = await fileHandle.read(buffer, 0, part.length, part.offset);
      const slice = buffer.subarray(0, readRes.bytesRead);
      const payloadHash = sha256Hex(slice);

      let partEtag = "";
      let lastErr = null;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const partStart = Date.now();
        try {
          const signed = signS3Request({
            method: "PUT",
            s3Endpoint,
            s3Bucket,
            objectKey,
            queryParams: {
              partNumber: String(part.partNumber),
              uploadId
            },
            credentials,
            region: s3Region,
            payloadHash
          });
          const resp = await sendHttpBufferRequest({
            url: signed.url,
            method: "PUT",
            headers: signed.headers,
            body: slice,
            agent,
            timeoutMs,
            stallTimeoutMs: Math.min(60000, timeoutMs),
            progressLabel: `part ${part.partNumber}/${parts.length}`
          });
          if (resp.status < 200 || resp.status >= 300) {
            throw new Error(`HTTP ${resp.status} ${resp.body.slice(0, 200)}`);
          }
          partEtag = String(resp.headers.etag || "");
          if (!partEtag) {
            throw new Error("Missing ETag header in UploadPart response");
          }
          const sec = Math.max(0.01, (Date.now() - partStart) / 1000);
          const kbps = Math.round(slice.length / 1024 / sec);
          process.stdout.write(
            `[doge-s3] part ${part.partNumber}/${parts.length} (${(slice.length / (1024 * 1024)).toFixed(2)} MB) ${sec.toFixed(1)}s (${kbps} KB/s)\n`
          );
          lastErr = null;
          break;
        } catch (error) {
          lastErr = error;
          if (attempt < 4) {
            const delayMs = attempt * 2000;
            process.stdout.write(
              `[doge-s3-retry] part ${part.partNumber}/${parts.length} attempt ${attempt}/4 failed: ${error.message}; retrying in ${delayMs / 1000}s\n`
            );
            await sleep(delayMs);
          }
        }
      }
      if (lastErr) {
        throw new Error(`UploadPart ${part.partNumber} failed: ${lastErr.message}`);
      }
      uploadedParts[idx] = { partNumber: part.partNumber, etag: partEtag };
    }
  }

  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const completeXml =
      `<CompleteMultipartUpload>` +
      uploadedParts
        .map(
          (p) =>
            `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`
        )
        .join("") +
      `</CompleteMultipartUpload>`;
    const completeBuf = Buffer.from(completeXml, "utf8");
    const completeSigned = signS3Request({
      method: "POST",
      s3Endpoint,
      s3Bucket,
      objectKey,
      queryParams: { uploadId },
      credentials,
      region: s3Region,
      payloadHash: sha256Hex(completeBuf),
      extraHeaders: {
        "Content-Type": "application/xml"
      }
    });
    const completeResp = await sendHttpBufferRequest({
      url: completeSigned.url,
      method: "POST",
      headers: completeSigned.headers,
      body: completeBuf,
      agent,
      timeoutMs: 45000
    });
    if (completeResp.status < 200 || completeResp.status >= 300) {
      throw new Error(
        `S3 CompleteMultipartUpload failed: HTTP ${completeResp.status} ${completeResp.body.slice(0, 300)}`
      );
    }
    const elapsedSec = Math.max(0.01, (Date.now() - startedAll) / 1000);
    return { elapsedSec };
  } catch (error) {
    // Best-effort abort so orphaned multipart fragments don't stay in storage
    try {
      const abortSigned = signS3Request({
        method: "DELETE",
        s3Endpoint,
        s3Bucket,
        objectKey,
        queryParams: { uploadId },
        credentials,
        region: s3Region,
        payloadHash: EMPTY_SHA256
      });
      await sendHttpBufferRequest({
        url: abortSigned.url,
        method: "DELETE",
        headers: abortSigned.headers,
        body: Buffer.alloc(0),
        agent,
        timeoutMs: 15000
      });
    } catch {
      // Ignore abort errors
    }
    throw error;
  } finally {
    await fileHandle.close();
    agent.destroy();
  }
}

async function uploadFileToDogeCloudS3({
  tmpToken,
  filePath,
  objectKey,
  contentType = "application/octet-stream",
  cacheControl = "public, max-age=31536000, immutable",
  partSize,
  concurrency,
  timeoutMs = 180000
}) {
  const stat = fs.statSync(filePath);
  const sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
  const isCos = isTencentCosEndpoint(tmpToken.s3Endpoint);
  const threshold = isCos ? MIN_COS_MULTIPART_SIZE : MIN_S3_MULTIPART_SIZE;
  process.stdout.write(`[doge-s3] uploading ${objectKey} (${sizeMB} MB) -> ${tmpToken.s3Bucket}\n`);

  if (stat.size <= threshold) {
    const buffer = fs.readFileSync(filePath);
    const res = await s3PutSingle({
      s3Endpoint: tmpToken.s3Endpoint,
      s3Bucket: tmpToken.s3Bucket,
      s3Region: tmpToken.s3Region,
      credentials: tmpToken.credentials,
      objectKey,
      buffer,
      contentType,
      cacheControl,
      timeoutMs
    });
    const kbps = Math.round(stat.size / 1024 / res.elapsedSec);
    process.stdout.write(
      `[doge-s3] uploaded ${objectKey} (${sizeMB} MB) in ${res.elapsedSec.toFixed(1)}s (${kbps} KB/s)\n`
    );
    return { size: stat.size, elapsedSec: res.elapsedSec };
  }

  try {
    const res = await s3UploadMultipart({
      s3Endpoint: tmpToken.s3Endpoint,
      s3Bucket: tmpToken.s3Bucket,
      s3Region: tmpToken.s3Region,
      credentials: tmpToken.credentials,
      objectKey,
      filePath,
      fileSize: stat.size,
      contentType,
      cacheControl,
      partSize: partSize || threshold,
      concurrency: concurrency || (isCos ? 8 : 4),
      timeoutMs
    });
    const kbps = Math.round(stat.size / 1024 / res.elapsedSec);
    process.stdout.write(
      `[doge-s3] uploaded ${objectKey} (${sizeMB} MB) in ${res.elapsedSec.toFixed(1)}s (${kbps} KB/s)\n`
    );
    return { size: stat.size, elapsedSec: res.elapsedSec };
  } catch (err) {
    // Fallback to single PUT if multipart is rejected by gateway
    if (err?.status === 403 || err?.status === 405 || err?.status === 501) {
      process.stdout.write(
        `[doge-s3] multipart returned HTTP ${err.status}, falling back to single PUT...\n`
      );
      const buffer = fs.readFileSync(filePath);
      const res = await s3PutSingle({
        s3Endpoint: tmpToken.s3Endpoint,
        s3Bucket: tmpToken.s3Bucket,
        s3Region: tmpToken.s3Region,
        credentials: tmpToken.credentials,
        objectKey,
        buffer,
        contentType,
        cacheControl,
        timeoutMs
      });
      return { size: stat.size, elapsedSec: res.elapsedSec };
    }
    throw err;
  }
}

module.exports = {
  buildCanonicalQueryString,
  encodeRfc3986,
  encodeObjectKeyPath,
  resolveRegionFromEndpoint,
  isTencentCosEndpoint,
  signS3Request,
  fetchDogeCloudTmpToken,
  uploadFileToDogeCloudS3
};
