const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { trim, assertDesktopVersionsAligned } = require("./desktop-version.cjs");
const {
  fetchDogeCloudTmpToken,
  refreshDogeCloudCdnUrls,
  uploadFileToDogeCloudS3
} = require("./dogecloud-s3.cjs");

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = "true";
      continue;
    }
    args[key] = next;
    index += 1;
  }
  return args;
}

function trimSlashes(value) {
  return trim(value).replace(/\/+$/g, "");
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function fileSHA256Hex(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  await new Promise((resolve, reject) => {
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function requestJSON(url, options = {}, timeoutMs = 45000) {
  const signal =
    options.signal ||
    (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined);
  const response = await fetch(url, { ...options, signal });
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text };
    }
  }
  return { response, payload };
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function formatError(error) {
  if (!error) return "unknown error";
  const cause = error.cause?.code || error.cause?.message || "";
  const base = error.message || String(error);
  return cause && !base.includes(cause) ? `${base} (${cause})` : base;
}

function parseExpectedOffset(detail) {
  const match = String(detail || "").match(/expected=(\d+)/);
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function updaterArtifactPriority(name) {
  const lowerName = String(name || "").toLowerCase();
  if (lowerName.endsWith(".nsis.zip")) return 0;
  if (lowerName.endsWith(".msi.zip")) return 1;
  if (lowerName.endsWith("-setup.exe")) return 2;
  if (lowerName.endsWith(".exe")) return 3;
  return 10;
}

function findUpdaterArtifacts(artifactDir) {
  const fileNames = fs
    .readdirSync(artifactDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const fileNameSet = new Set(fileNames.map((name) => name.toLowerCase()));
  const candidates = [];

  for (const fileName of fileNames) {
    if (!fileName.toLowerCase().endsWith(".sig")) {
      continue;
    }
    const artifactName = fileName.slice(0, -4);
    if (!artifactName || !fileNameSet.has(artifactName.toLowerCase())) {
      continue;
    }
    candidates.push({
      artifactName,
      signatureName: fileName
    });
  }

  candidates.sort((left, right) => {
    const priorityDiff =
      updaterArtifactPriority(left.artifactName) - updaterArtifactPriority(right.artifactName);
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    return left.artifactName.localeCompare(right.artifactName);
  });

  return candidates[0] || null;
}

async function uploadOneFile(context, filename) {
  const filePath = path.join(context.artifactDir, filename);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing artifact: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Artifact is not a file: ${filePath}`);
  }

  const fileSHA = await fileSHA256Hex(filePath);
  process.stdout.write(
    `[init] ${filename} (${formatMB(stat.size)} MB, sha256=${fileSHA.slice(0, 12)}...)\n`
  );
  const initResult = await requestJSON(
    `${context.serverUrl}/api/admin/uploads/init`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${context.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        channel: context.channel,
        platform: context.platform,
        arch: context.arch,
        version: context.version,
        filename,
        size: stat.size,
        sha256: fileSHA
      })
    },
    30000
  );
  if (!initResult.response.ok) {
    throw new Error(
      `Init upload failed (${filename}): ${initResult.response.status} ${JSON.stringify(initResult.payload)}`
    );
  }

  const uploadID = trim(initResult.payload?.uploadId);
  const serverChunkSize = Number(initResult.payload?.chunkSize);
  let chunkSize = context.chunkSize;
  if (Number.isFinite(serverChunkSize) && serverChunkSize > 0) {
    chunkSize = Math.min(chunkSize, serverChunkSize);
  }
  let offset = Number(initResult.payload?.offset);
  if (!uploadID) {
    throw new Error(`Init upload response missing uploadId (${filename}).`);
  }
  if (!Number.isFinite(offset) || offset < 0) {
    offset = 0;
  }
  process.stdout.write(
    `[init-ok] ${filename} uploadId=${uploadID} offset=${formatMB(offset)}/${formatMB(stat.size)} MB chunkSize=${Math.round(chunkSize / 1024)} KB\n`
  );

  const minChunkSize = 256 * 1024;
  const maxChunkAttempts = 5;
  const fileHandle = await fs.promises.open(filePath, "r");
  try {
    let chunkAttempt = 0;
    while (offset < stat.size) {
      const nextChunkSize = Math.min(chunkSize, stat.size - offset);
      const buffer = Buffer.alloc(nextChunkSize);
      const readResult = await fileHandle.read(buffer, 0, nextChunkSize, offset);
      if (!readResult.bytesRead) {
        break;
      }
      const chunk = buffer.subarray(0, readResult.bytesRead);
      const start = offset;
      const end = offset + readResult.bytesRead - 1;
      const startedAt = Date.now();

      let uploadResult;
      try {
        uploadResult = await requestJSON(
          `${context.serverUrl}/api/admin/uploads/${uploadID}`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${context.token}`,
              "Content-Range": `bytes ${start}-${end}/${stat.size}`,
              "X-Chunk-SHA256": sha256Hex(chunk),
              "Content-Type": "application/octet-stream"
            },
            body: chunk
          },
          context.chunkTimeoutMs
        );
      } catch (error) {
        chunkAttempt += 1;
        const reason = formatError(error);
        if (chunkAttempt >= maxChunkAttempts) {
          throw new Error(
            `Chunk upload timed out/errored (${filename} ${start}-${end}) after ${maxChunkAttempts} attempts: ${reason}`
          );
        }
        if (chunkSize > minChunkSize) {
          chunkSize = Math.max(minChunkSize, Math.floor(chunkSize / 2));
        }
        const delayMs = chunkAttempt * 2000;
        process.stdout.write(
          `[chunk-retry] ${filename} ${start}-${end} attempt ${chunkAttempt}/${maxChunkAttempts} failed: ${reason}; next chunkSize=${Math.round(chunkSize / 1024)} KB after ${delayMs / 1000}s\n`
        );
        await sleep(delayMs);
        continue;
      }

      if (!uploadResult.response.ok) {
        const status = uploadResult.response.status;
        const errorCode = uploadResult.payload?.error?.code;
        const detail = uploadResult.payload?.error?.detail;
        if (status === 409 && errorCode === "OFFSET_MISMATCH") {
          const expectedOffset = parseExpectedOffset(detail);
          if (expectedOffset !== null && expectedOffset >= 0) {
            process.stdout.write(
              `[chunk-sync] ${filename} advancing offset ${offset} -> ${expectedOffset}\n`
            );
            offset = expectedOffset;
            chunkAttempt = 0;
            continue;
          }
        }
        if (isRetryableStatus(status)) {
          chunkAttempt += 1;
          if (chunkAttempt < maxChunkAttempts) {
            const delayMs = chunkAttempt * 2000;
            process.stdout.write(
              `[chunk-retry] ${filename} ${start}-${end} HTTP ${status} (attempt ${chunkAttempt}/${maxChunkAttempts}); retrying after ${delayMs / 1000}s\n`
            );
            await sleep(delayMs);
            continue;
          }
        }
        throw new Error(
          `Chunk upload failed (${filename} ${start}-${end}): ${status} ${JSON.stringify(uploadResult.payload)}`
        );
      }

      const nextOffset = Number(uploadResult.payload?.offset);
      if (!Number.isFinite(nextOffset) || nextOffset <= offset) {
        throw new Error(`Chunk upload returned invalid next offset (${filename}).`);
      }
      const elapsedSec = Math.max(0.01, (Date.now() - startedAt) / 1000);
      const speedKBs = Math.round((readResult.bytesRead / 1024) / elapsedSec);
      offset = nextOffset;
      chunkAttempt = 0;
      const pct = ((offset / stat.size) * 100).toFixed(1);
      process.stdout.write(
        `[chunk] ${filename} ${formatMB(offset)}/${formatMB(stat.size)} MB (${pct}%) ${elapsedSec.toFixed(1)}s (${speedKBs} KB/s)\n`
      );
    }
  } finally {
    await fileHandle.close();
  }

  const completeResult = await requestJSON(
    `${context.serverUrl}/api/admin/uploads/${uploadID}/complete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${context.token}`
      }
    },
    30000
  );
  if (!completeResult.response.ok) {
    throw new Error(
      `Complete upload failed (${filename}): ${completeResult.response.status} ${JSON.stringify(completeResult.payload)}`
    );
  }

  process.stdout.write(`Uploaded ${filename} (${formatMB(stat.size)} MB)\n`);
  return uploadID;
}

function buildContentHashedArtifactName(fileName, sha8) {
  const hashTag = trim(sha8).slice(0, 8).toLowerCase();
  if (!hashTag) return fileName;
  const suffixPatterns = [
    /(\.nsis\.zip\.sig)$/i,
    /(\.msi\.zip\.sig)$/i,
    /(\.exe\.sig)$/i,
    /(\.zip\.sig)$/i,
    /(\.nsis\.zip)$/i,
    /(\.msi\.zip)$/i,
    /(\.exe)$/i,
    /(\.zip)$/i,
    /(\.sig)$/i
  ];
  for (const pattern of suffixPatterns) {
    if (pattern.test(fileName)) {
      return fileName.replace(pattern, `.${hashTag}$1`);
    }
  }
  return `${fileName}.${hashTag}`;
}

async function verifyCdnArtifactReachable(url, expectedSize, maxAttempts = 4) {
  let lastStatus = 0;
  let lastErr = "";
  let sawSizeMismatch = false;
  let lastActualSize = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await fetch(url, {
        method: "HEAD",
        signal: AbortSignal.timeout(20000)
      });
      lastStatus = resp.status;
      if (resp.ok) {
        const lenHeader = Number(resp.headers.get("content-length"));
        if (Number.isFinite(lenHeader) && lenHeader > 0 && lenHeader !== expectedSize) {
          sawSizeMismatch = true;
          lastActualSize = lenHeader;
          throw new Error(
            `CDN Content-Length mismatch for ${url}: expected=${expectedSize}, actual=${lenHeader}`
          );
        }
        process.stdout.write(
          `[doge-cdn-ok] Verified ${url} (HTTP ${resp.status}, ${formatMB(expectedSize)} MB)\n`
        );
        return;
      }
      lastErr = `HTTP ${resp.status}`;
    } catch (error) {
      lastErr = formatError(error);
    }
    if (attempt < maxAttempts) {
      await sleep(attempt * 1500);
    }
  }
  const err = new Error(
    `Uploaded artifact is not reachable via CDN URL ${url} after retries (last=${lastErr || lastStatus}). ` +
      "Check DogeCloud bucket binding, CDN HTTPS, and CNAME settings."
  );
  err.staleCacheMismatch = sawSizeMismatch;
  err.actualSize = lastActualSize;
  throw err;
}

async function publishViaDogeCloudCDN(context, updaterArtifacts, filesToUpload, notes) {
  process.stdout.write(
    `[doge-cdn] Using DogeCloud bucket "${context.dogeBucket}" + CDN ${context.downloadBaseUrl}\n`
  );
  const tmpToken = await fetchDogeCloudTmpToken({
    accessKey: context.dogeAccessKey,
    secretKey: context.dogeSecretKey,
    bucketName: context.dogeBucket,
    scopePrefix: "*"
  });
  process.stdout.write(
    `[doge-cdn] Acquired temp S3 credentials (s3Bucket=${tmpToken.s3Bucket}, endpoint=${tmpToken.s3Endpoint})\n`
  );

  const objectPrefix = `ota/${context.channel}/${context.platform}/${context.arch}`;
  const uploadedMeta = [];
  for (const fileName of filesToUpload) {
    const filePath = path.join(context.artifactDir, fileName);
    const stat = fs.statSync(filePath);
    const fileSHA = await fileSHA256Hex(filePath);
    const objectKey = `${objectPrefix}/${fileName}`;
    const contentType = fileName.toLowerCase().endsWith(".sig")
      ? "text/plain; charset=utf-8"
      : "application/octet-stream";

    await uploadFileToDogeCloudS3({
      tmpToken,
      filePath,
      objectKey,
      contentType,
      timeoutMs: Math.max(180000, context.chunkTimeoutMs)
    });
    uploadedMeta.push({
      fileName,
      filePath,
      contentType,
      size: stat.size,
      sha256: fileSHA
    });
  }

  const installerMeta = uploadedMeta.find((m) => m.fileName === updaterArtifacts.artifactName);
  const installerPath = path.join(context.artifactDir, updaterArtifacts.artifactName);
  const installerSize = installerMeta ? installerMeta.size : fs.statSync(installerPath).size;
  const installerSha8 = (installerMeta ? installerMeta.sha256 : await fileSHA256Hex(installerPath)).slice(0, 8);
  let publishedArtifactName = updaterArtifacts.artifactName;
  let externalArtifacts = uploadedMeta.map((m) => ({
    filename: m.fileName,
    size: m.size,
    sha256: m.sha256
  }));

  const cdnInstallerUrl = `${context.downloadBaseUrl}/${objectPrefix}/${encodeURIComponent(updaterArtifacts.artifactName)}`;
  try {
    await verifyCdnArtifactReachable(cdnInstallerUrl, installerSize, 3);
  } catch (verifyErr) {
    if (!verifyErr?.staleCacheMismatch) {
      throw verifyErr;
    }

    process.stdout.write(
      `[doge-cdn] Detected stale CDN cache on overwritten release (${updaterArtifacts.artifactName}: ` +
        `expected=${installerSize}, cached=${verifyErr.actualSize}). Triggering CDN URL refresh...\n`
    );

    const canonicalUrls = uploadedMeta.map(
      (m) => `${context.downloadBaseUrl}/${objectPrefix}/${encodeURIComponent(m.fileName)}`
    );
    try {
      const refreshRes = await refreshDogeCloudCdnUrls({
        accessKey: context.dogeAccessKey,
        secretKey: context.dogeSecretKey,
        urls: canonicalUrls
      });
      process.stdout.write(
        `[doge-cdn] CDN refresh submitted (taskId=${refreshRes.taskId ?? "n/a"}, urls=${refreshRes.urls.length})\n`
      );
    } catch (refreshErr) {
      process.stdout.write(
        `[doge-cdn] WARNING: CDN refresh API failed (${formatError(refreshErr)}); will use content-hashed CDN alias.\n`
      );
    }

    // Use a content-hashed filename alias so no CDN edge node can ever serve stale immutable bytes
    // with a mismatched signature during cache purge propagation.
    const hashedArtifacts = [];
    for (const item of uploadedMeta) {
      const hashedName = buildContentHashedArtifactName(item.fileName, installerSha8);
      await uploadFileToDogeCloudS3({
        tmpToken,
        filePath: item.filePath,
        objectKey: `${objectPrefix}/${hashedName}`,
        contentType: item.contentType,
        timeoutMs: Math.max(180000, context.chunkTimeoutMs)
      });
      hashedArtifacts.push({
        filename: hashedName,
        size: item.size,
        sha256: item.sha256
      });
    }

    publishedArtifactName = buildContentHashedArtifactName(updaterArtifacts.artifactName, installerSha8);
    externalArtifacts = hashedArtifacts;
    const hashedCdnUrl = `${context.downloadBaseUrl}/${objectPrefix}/${encodeURIComponent(publishedArtifactName)}`;
    process.stdout.write(`[doge-cdn] Verifying cache-busted CDN artifact ${hashedCdnUrl}\n`);
    await verifyCdnArtifactReachable(hashedCdnUrl, installerSize, 4);
  }

  const sigPath = path.join(context.artifactDir, updaterArtifacts.signatureName);
  const updaterSignature = fs.readFileSync(sigPath, "utf8").trim();
  if (!updaterSignature) {
    throw new Error(`Signature file is empty: ${sigPath}`);
  }

  const publishResult = await requestJSON(
    `${context.serverUrl}/api/admin/releases/publish`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${context.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        channel: context.channel,
        platform: context.platform,
        arch: context.arch,
        version: context.version,
        notes,
        downloadBaseUrl: context.downloadBaseUrl,
        updaterArtifact: publishedArtifactName,
        updaterSignature,
        externalArtifacts
      })
    },
    30000
  );

  if (!publishResult.response.ok) {
    const errMsg = JSON.stringify(publishResult.payload);
    const isLegacyServer =
      publishResult.response.status === 400 &&
      /uploadIds is required/i.test(errMsg);
    if (isLegacyServer) {
      process.stdout.write(
        `[doge-cdn] WARNING: OTA server at ${context.serverUrl} does not yet support externalArtifacts (please update Backend binary). Falling back to legacy chunked upload...\n`
      );
      return null;
    }
    throw new Error(
      `External CDN publish failed: ${publishResult.response.status} ${errMsg}`
    );
  }

  return publishResult.payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  assertDesktopVersionsAligned(process.cwd());
  const packageJSON = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")
  );

  const serverUrl = trimSlashes(
    args.server ||
      process.env.BOOMFLOW_OTA_SERVER_URL ||
      process.env.BOOMFLOW_RESOURCE_OTA_SERVER_URL ||
      "https://ota.flow.boooom.cn"
  );
  const token = trim(
    args.token ||
      process.env.BOOMFLOW_OTA_ADMIN_TOKEN ||
      process.env.BOOMFLOW_RESOURCE_OTA_ADMIN_TOKEN
  );
  const artifactDir = path.resolve(
    process.cwd(),
    trim(args.artifactDir || process.env.BOOMFLOW_TAURI_OTA_ARTIFACT_DIR) ||
      "src-tauri/target/release/bundle/nsis"
  );
  const channel = trim(args.channel || process.env.BOOMFLOW_TAURI_OTA_CHANNEL || "stable");
  const platform = trim(args.platform || process.env.BOOMFLOW_TAURI_OTA_PLATFORM || "windows");
  const arch = trim(args.arch || process.env.BOOMFLOW_TAURI_OTA_ARCH || "x86_64");
  const version = trim(args.version || process.env.BOOMFLOW_TAURI_OTA_VERSION || packageJSON.version);
  let notes = trim(args.notes || process.env.BOOMFLOW_TAURI_OTA_NOTES);
  const notesFileArg = trim(
    args["notes-file"] || args.notesFile || process.env.BOOMFLOW_TAURI_OTA_NOTES_FILE
  );
  if (!notes && notesFileArg) {
    const notesPath = path.resolve(process.cwd(), notesFileArg);
    if (fs.existsSync(notesPath)) {
      notes = fs.readFileSync(notesPath, "utf8").replace(/\r\n/g, "\n").trim();
    }
  }
  const chunkSize = Number(
    args.chunkSize ||
      process.env.BOOMFLOW_TAURI_OTA_CHUNK_SIZE ||
      process.env.BOOMFLOW_RESOURCE_OTA_CHUNK_SIZE ||
      4 * 1024 * 1024
  );
  const chunkTimeoutMs = Number(
    args.timeoutMs || process.env.BOOMFLOW_TAURI_OTA_TIMEOUT_MS || 45000
  );
  const dogeAccessKey = trim(args.dogeAccessKey || process.env.DOGECLOUD_ACCESS_KEY);
  const dogeSecretKey = trim(args.dogeSecretKey || process.env.DOGECLOUD_SECRET_KEY);
  const dogeBucket = trim(
    args.dogeBucket || process.env.BOOMFLOW_DOGECLOUD_BUCKET || process.env.DOGECLOUD_BUCKET
  );
  const downloadBaseUrl = trimSlashes(
    args.downloadBaseUrl ||
      process.env.BOOMFLOW_OTA_DOWNLOAD_BASE_URL ||
      process.env.DOGECLOUD_CDN_BASE_URL
  );

  if (!serverUrl) {
    throw new Error("Missing OTA server URL. Use --server or BOOMFLOW_OTA_SERVER_URL.");
  }
  if (!token) {
    throw new Error("Missing OTA admin token. Use --token or BOOMFLOW_OTA_ADMIN_TOKEN.");
  }
  if (!version) {
    throw new Error("Missing desktop app version. Use --version or package.json version.");
  }
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid chunk size: ${chunkSize}`);
  }
  if (!fs.existsSync(artifactDir)) {
    throw new Error(`Artifact directory does not exist: ${artifactDir}`);
  }

  const updaterArtifacts = findUpdaterArtifacts(artifactDir);
  if (!updaterArtifacts) {
    throw new Error(
      `No signed updater artifact pair found in ${artifactDir}. Expected files like *.nsis.zip and *.nsis.zip.sig`
      + " or *-setup.exe and *-setup.exe.sig"
    );
  }

  const filesToUpload = [updaterArtifacts.artifactName, updaterArtifacts.signatureName];
  process.stdout.write(
    `Publishing desktop OTA ${version} (${channel}/${platform}/${arch}) to ${serverUrl}\n`
  );
  process.stdout.write(`Artifacts: ${filesToUpload.join(", ")}\n`);

  const context = {
    serverUrl,
    token,
    artifactDir,
    channel,
    platform,
    arch,
    version,
    chunkSize,
    chunkTimeoutMs: Number.isFinite(chunkTimeoutMs) && chunkTimeoutMs > 0 ? chunkTimeoutMs : 45000,
    dogeAccessKey,
    dogeSecretKey,
    dogeBucket,
    downloadBaseUrl
  };

  if (dogeAccessKey && dogeSecretKey && dogeBucket && downloadBaseUrl) {
    const cdnPayload = await publishViaDogeCloudCDN(
      context,
      updaterArtifacts,
      filesToUpload,
      notes
    );
    if (cdnPayload) {
      process.stdout.write(`Publish success (DogeCloud CDN): ${JSON.stringify(cdnPayload)}\n`);
      return;
    }
  }

  const uploadIDs = [];
  for (const fileName of filesToUpload) {
    uploadIDs.push(await uploadOneFile(context, fileName));
  }

  const publishResult = await requestJSON(`${serverUrl}/api/admin/releases/publish`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      channel,
      platform,
      arch,
      version,
      notes,
      uploadIds: uploadIDs
    })
  });
  if (!publishResult.response.ok) {
    throw new Error(
      `Publish failed: ${publishResult.response.status} ${JSON.stringify(publishResult.payload)}`
    );
  }

  process.stdout.write(`Publish success: ${JSON.stringify(publishResult.payload)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message || String(error)}\n`);
  process.exit(1);
});
