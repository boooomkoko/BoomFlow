const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const {
  CADENCE_RESOURCE_STAGE,
  buildOpenSourceCadenceResources
} = require("./build-opensource-cadence-resources.cjs");

const PORTABLE_MARKER_NAME = ".portable";
const PORTABLE_README_NAME = "PORTABLE-README.txt";
const PORTABLE_CLEANUP_SCRIPT_NAME = "cleanup-cadence-hooks.cmd";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date) {
  const safeDate = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, safeDate.getFullYear()));
  const month = safeDate.getMonth() + 1;
  const day = safeDate.getDate();
  const hours = safeDate.getHours();
  const minutes = safeDate.getMinutes();
  const seconds = Math.floor(safeDate.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function trim(value) {
  return String(value || "").trim();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function removeIfExists(target) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function copyDirRecursive(source, target) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    ensureDir(target);
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      copyDirRecursive(path.join(source, entry.name), path.join(target, entry.name));
    }
    return;
  }
  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
}

function collectFilesRecursive(rootDir, currentDir = rootDir, result = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, fullPath, result);
    } else if (entry.isFile()) {
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      result.push({ fullPath, relPath });
    }
  }
  return result;
}

function createZipArchive(sourceDir, zipPath) {
  const files = collectFilesRecursive(sourceDir);
  if (files.length === 0) {
    throw new Error(`Cannot create empty portable ZIP from: ${sourceDir}`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const rawData = fs.readFileSync(file.fullPath);
    const stat = fs.statSync(file.fullPath);
    const { dosTime, dosDate } = toDosTimeDate(stat.mtime);
    const crc = crc32(rawData);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const flags = 0x0800; // UTF-8 filename encoding

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by: 2.0 MS-DOS
    centralHeader.writeUInt16LE(20, 6); // version needed: 2.0
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0x20, 38); // external attrs (archive)
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
    if (offset > 0xffffffff) {
      throw new Error("Portable ZIP exceeds standard ZIP32 4 GiB limit.");
    }
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  ensureDir(path.dirname(zipPath));
  const tempPath = `${zipPath}.tmp`;
  fs.writeFileSync(tempPath, Buffer.concat([...localParts, ...centralParts, eocd]));
  removeIfExists(zipPath);
  fs.renameSync(tempPath, zipPath);
  return {
    zipPath,
    entryCount: files.length,
    sizeBytes: fs.statSync(zipPath).size
  };
}

function stripPortableScriptArgs(args) {
  return (Array.isArray(args) ? args : []).filter(
    (token) => token !== "--no-portable" && token !== "--prepare-resources"
  );
}

function parsePortableBuildOptions(args) {
  const tokens = Array.isArray(args) ? args : [];
  let debug = false;
  let targetTriple = "";
  let skipPortable = false;
  let prepareResources = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--") {
      break;
    }
    if (token === "--debug" || token === "-d") {
      debug = true;
    } else if (token === "--no-portable" || token === "--no-bundle") {
      skipPortable = true;
    } else if (token === "--prepare-resources") {
      prepareResources = true;
    } else if ((token === "--target" || token === "-t") && tokens[i + 1]) {
      targetTriple = trim(tokens[i + 1]);
      i += 1;
    } else if (token.startsWith("--target=")) {
      targetTriple = trim(token.slice("--target=".length));
    }
  }

  return {
    profile: debug ? "debug" : "release",
    targetTriple,
    skipPortable,
    prepareResources
  };
}

function resolveArchLabel(targetTriple) {
  const triple = trim(targetTriple);
  if (triple) {
    if (/aarch64|arm64/i.test(triple)) return "arm64";
    if (/^i[3-6]86/i.test(triple)) return "x86";
    if (/x86_64|amd64/i.test(triple)) return "x64";
  }
  if (process.arch === "arm64") return "arm64";
  if (process.arch === "ia32") return "x86";
  return "x64";
}

function readDesktopMetadata(projectRoot) {
  const tauriConfPath = path.join(projectRoot, "src-tauri", "tauri.conf.json");
  const cargoTomlPath = path.join(projectRoot, "src-tauri", "Cargo.toml");
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const cargoToml = fs.readFileSync(cargoTomlPath, "utf8");

  const productName = trim(tauriConf.productName) || "BoomFlow";
  const version = trim(tauriConf.version);
  if (!version) {
    throw new Error(`Missing version in ${tauriConfPath}`);
  }

  const packageMatch = cargoToml.match(/^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m);
  const binaryName = trim(packageMatch ? packageMatch[1] : "") || "boomflow";
  return { productName, version, binaryName };
}

function resolveCargoTargetProfileDir(projectRoot, profile, targetTriple) {
  const configuredTargetDir = trim(process.env.CARGO_TARGET_DIR);
  const cargoTargetRoot = configuredTargetDir
    ? path.resolve(projectRoot, configuredTargetDir)
    : path.join(projectRoot, "src-tauri", "target");
  return targetTriple
    ? path.join(cargoTargetRoot, targetTriple, profile)
    : path.join(cargoTargetRoot, profile);
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function buildPortableMarkerContent(version) {
  return [
    `BoomFlow v${version} Portable Mode Marker`,
    "Keep this file next to BoomFlow.exe to store all settings, caches, custom SKILL scripts,",
    'and WebView2 profile data inside the sibling "data" directory instead of AppData.',
    ""
  ].join("\r\n");
}

function buildPortableReadmeContent(productName, version) {
  return [
    `${productName} v${version} 便携版 / Portable Edition`,
    "================================================================",
    "",
    "[中文说明]",
    `1. 免安装运行：直接双击 ${productName}.exe 启动，无需管理员权限，不写入开始菜单或卸载注册表。`,
    "   注意：请务必将压缩包解压到纯英文路径（例如 C:\\BoomFlow 或 D:\\BoomFlow），路径中不要包含中文，",
    "   否则 Cadence Allegro 无法识别中文脚本路径，会导致桥接失败或建库报错。",
    "2. 独立便携数据：请保留同级目录中的 .portable 文件。所有配置（settings.json）、封装/iBOM 缓存、",
    "   自定义 SKILL 脚本以及界面偏好（WebView2）均保存在同级 data\\ 文件夹内，整目录拷走即用。",
    "3. 版本升级：检测到新版本后，请前往 GitHub Releases 下载最新便携版 ZIP，直接解压覆盖本目录即可",
    "   （现有 data\\ 文件夹不会被覆盖）。若 Cadence 脚本有更新，请在「设置 -> 修复桥接」重新部署并重启 Allegro / Capture。",
    `4. 清理卸载：如需彻底删除便携版，建议先双击 ${PORTABLE_CLEANUP_SCRIPT_NAME}（或运行 ${productName}.exe --uninstall-cleanup）`,
    "   清理写入 allegro.ilinit 与 OrCAD capAutoLoad 的启动钩子，再删除整个文件夹。",
    "5. 运行要求：Windows 10 / 11 (x64)，依赖系统内置 Microsoft Edge WebView2 Runtime。",
    "",
    "[English Guide]",
    `1. No-Install Launch: Double-click ${productName}.exe directly. No installer or admin rights required.`,
    "   Note: Extract to an English-only / pure-ASCII path (e.g. C:\\BoomFlow or D:\\BoomFlow) with no Chinese",
    "   or non-ASCII characters, otherwise Cadence Allegro cannot load bridge scripts.",
    "2. Self-Contained Data: Keep the .portable marker next to the executable. All settings, caches,",
    "   custom SKILL scripts, and WebView2 UI state are stored in the sibling data\\ folder.",
    "3. Upgrading: Download the latest *-portable.zip from GitHub Releases and extract it over this",
    "   folder (your data\\ folder is preserved). Re-run Fix Bridge in Settings if Cadence scripts changed.",
    `4. Clean Removal: Run ${PORTABLE_CLEANUP_SCRIPT_NAME} (or "${productName}.exe --uninstall-cleanup")`,
    "   before deleting this folder to cleanly remove Cadence allegro.ilinit / capAutoLoad startup hooks.",
    "5. Requirements: Windows 10 / 11 (x64) with Microsoft Edge WebView2 Runtime.",
    ""
  ].join("\r\n");
}

function buildCleanupScriptContent(productName) {
  return [
    "@echo off",
    "setlocal",
    'set "APP_DIR=%~dp0"',
    'if "%APP_DIR:~-1%"=="\\" set "APP_DIR=%APP_DIR:~0,-1%"',
    `echo [${productName} Portable] Cleaning up Cadence bridge hooks (allegro.ilinit / capAutoLoad)...`,
    `start "" /wait "%APP_DIR%\\${productName}.exe" --uninstall-cleanup "%APP_DIR%"`,
    "if errorlevel 1 (",
    `  echo [${productName} Portable] Cleanup failed with exit code %ERRORLEVEL%.`,
    "  pause",
    "  exit /b %ERRORLEVEL%",
    ")",
    `echo [${productName} Portable] Cleanup completed. You can now safely delete this folder.`,
    "pause",
    ""
  ].join("\r\n");
}

function findNsisInstallerInfo(targetProfileDir, productName, version, archLabel) {
  const nsisDir = path.join(targetProfileDir, "bundle", "nsis");
  if (!fs.existsSync(nsisDir)) {
    return null;
  }
  const expectedName = `${productName}_${version}_${archLabel}-setup.exe`;
  const expectedPath = path.join(nsisDir, expectedName);
  if (fs.existsSync(expectedPath)) {
    return {
      installerPath: expectedPath,
      sigPath: fs.existsSync(`${expectedPath}.sig`) ? `${expectedPath}.sig` : ""
    };
  }
  const files = fs.readdirSync(nsisDir);
  const fallback = files.find((name) => /-setup\.exe$/i.test(name) && name.includes(version));
  if (!fallback) {
    return null;
  }
  const fallbackPath = path.join(nsisDir, fallback);
  return {
    installerPath: fallbackPath,
    sigPath: fs.existsSync(`${fallbackPath}.sig`) ? `${fallbackPath}.sig` : ""
  };
}

async function buildPortableBundle(projectRoot, options = {}) {
  const parsed = parsePortableBuildOptions(options.tauriArgs || []);
  const profile = options.profile || parsed.profile;
  const targetTriple = options.targetTriple ?? parsed.targetTriple;
  const archLabel = resolveArchLabel(targetTriple);
  const { productName, version, binaryName } = readDesktopMetadata(projectRoot);
  const targetProfileDir = resolveCargoTargetProfileDir(projectRoot, profile, targetTriple);

  const sourceExePath = path.join(targetProfileDir, `${binaryName}.exe`);
  if (!fs.existsSync(sourceExePath)) {
    throw new Error(
      `Compiled desktop binary not found for portable bundle: ${sourceExePath}\n` +
        "Run `npm run build:desktop` first or pass `--debug` if packaging a debug build."
    );
  }

  const stageRoot = options.stageRoot || path.join(projectRoot, CADENCE_RESOURCE_STAGE);
  const stageCadenceRoot = path.join(stageRoot, "Cadence");
  if (!fs.existsSync(stageCadenceRoot)) {
    if (options.prepareResourcesIfMissing) {
      await buildOpenSourceCadenceResources(projectRoot);
    } else {
      throw new Error(`Staged Cadence resources were not found: ${stageCadenceRoot}`);
    }
  }

  const safeProductName = productName.replace(/[<>:"/\\|?*]+/g, "_");
  const baseName = `${safeProductName}_${version}_${archLabel}-portable`;
  const portableBundleRoot = path.join(targetProfileDir, "bundle", "portable");
  const portableDir = path.join(portableBundleRoot, baseName);
  const portableZipPath = path.join(portableBundleRoot, `${baseName}.zip`);

  removeIfExists(portableDir);
  removeIfExists(portableZipPath);
  ensureDir(portableDir);

  fs.copyFileSync(sourceExePath, path.join(portableDir, `${safeProductName}.exe`));
  copyDirRecursive(stageCadenceRoot, path.join(portableDir, "Cadence"));
  // Portable ZIP is ready to use immediately even if Allegro/Capture starts before BoomFlow.exe:
  // promote staged current.next.txt directly into current.txt inside the portable tree.
  const portableNextPointer = path.join(portableDir, "Cadence", "current.next.txt");
  const portableLivePointer = path.join(portableDir, "Cadence", "current.txt");
  const pointerText = fs.readFileSync(portableNextPointer, "utf8");
  const id = pointerText.match(/^runtime=([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/m)?.[1];
  if (!id || id.includes("..")) throw new Error("Invalid staged Cadence runtime pointer");
  const runtimeCadence = path.join(portableDir, "Cadence", "runtime", id, "Cadence");
  const manifest = JSON.parse(fs.readFileSync(path.join(runtimeCadence, "runtime_meta.json"), "utf8"));
  const entries = Object.entries(manifest.payloadFiles || {});
  if (manifest.runtimeId !== id || !entries.length || entries.length !== manifest.payloadFileCount) {
    throw new Error("Incomplete Cadence runtime manifest");
  }
  for (const [name, hash] of entries) {
    const contents = fs.readFileSync(path.join(runtimeCadence, name));
    if (crypto.createHash("sha256").update(contents).digest("hex") !== hash) {
      throw new Error(`Portable runtime verification failed for ${name}`);
    }
  }
  fs.writeFileSync(path.join(runtimeCadence, ".complete"), `${id}\r\n`, "utf8");
  fs.renameSync(portableNextPointer, portableLivePointer);
  fs.writeFileSync(
    path.join(portableDir, PORTABLE_MARKER_NAME),
    buildPortableMarkerContent(version),
    "utf8"
  );
  fs.writeFileSync(
    path.join(portableDir, PORTABLE_README_NAME),
    buildPortableReadmeContent(safeProductName, version),
    "utf8"
  );
  fs.writeFileSync(
    path.join(portableDir, PORTABLE_CLEANUP_SCRIPT_NAME),
    buildCleanupScriptContent(safeProductName),
    "utf8"
  );

  const zipResult = createZipArchive(portableDir, portableZipPath);
  const nsisInfo = findNsisInstallerInfo(targetProfileDir, safeProductName, version, archLabel);

  const summaryLines = [
    "",
    "  Portable bundle packaged successfully:",
    `    Portable Dir: ${portableDir}`,
    `    Portable ZIP: ${zipResult.zipPath} (${formatMB(zipResult.sizeBytes)} MB, ${zipResult.entryCount} files)`
  ];
  if (nsisInfo) {
    const setupSize = formatMB(fs.statSync(nsisInfo.installerPath).size);
    summaryLines.push(`    NSIS Setup:   ${nsisInfo.installerPath} (${setupSize} MB)`);
    if (nsisInfo.sigPath) {
      summaryLines.push(`    Updater Sig:  ${nsisInfo.sigPath}`);
    }
  }
  summaryLines.push("");
  process.stdout.write(`${summaryLines.join("\n")}\n`);

  return {
    portableBundleRoot,
    portableDir,
    portableZipPath: zipResult.zipPath,
    entryCount: zipResult.entryCount,
    sizeBytes: zipResult.sizeBytes,
    nsisInfo
  };
}

module.exports = {
  PORTABLE_MARKER_NAME,
  PORTABLE_README_NAME,
  PORTABLE_CLEANUP_SCRIPT_NAME,
  createZipArchive,
  parsePortableBuildOptions,
  stripPortableScriptArgs,
  resolveArchLabel,
  buildPortableBundle
};

if (require.main === module) {
  const cliArgs = process.argv.slice(2);
  const parsed = parsePortableBuildOptions(cliArgs);
  (async () => {
    const projectRoot = process.cwd();
    if (parsed.prepareResources) {
      await buildOpenSourceCadenceResources(projectRoot);
    }
    await buildPortableBundle(projectRoot, {
      tauriArgs: cliArgs,
      prepareResourcesIfMissing: true
    });
  })().catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
