const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const CADENCE_RESOURCE_STAGE = path.join("src-tauri", "generated", "opensource-cadence");
const OPENSOURCE_TAURI_CONFIG = path.join("src-tauri", "generated", "tauri.opensource-resources.json");
const NSIS_RESOURCE_MANIFEST = path.join("src-tauri", "generated", "boomflow-resource-manifest.nsh");
const GO_ENV = "BOOMFLOW_GO";
const BRIDGE_SERVER_EXE = "boomflow_bridge_server.exe";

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

function copyRecursive(source, target, filter) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    ensureDir(target);
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      copyRecursive(
        path.join(source, entry.name),
        path.join(target, entry.name),
        filter
      );
    }
    return;
  }

  if (!filter(source)) {
    return;
  }

  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
}

function findOnPath(commandName) {
  const pathEnv = process.env.PATH || "";
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, commandName.endsWith(ext) ? commandName : `${commandName}${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return "";
}

function resolveGo() {
  const configured = trim(process.env[GO_ENV]);
  if (configured) {
    if (!fs.existsSync(configured)) {
      throw new Error(`${GO_ENV} does not exist: ${configured}`);
    }
    return configured;
  }

  const pathCandidate = findOnPath("go.exe") || findOnPath("go");
  if (pathCandidate) return pathCandidate;

  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    localAppData ? path.join(localAppData, "Programs", "go", "bin", "go.exe") : "",
    "C:\\Program Files\\Go\\bin\\go.exe",
    "D:\\Program Files\\Go\\bin\\go.exe"
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return "";
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: options.stdio || "inherit",
      cwd: options.cwd,
      env: options.env || process.env,
      shell: false
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`${command} terminated by signal ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`${command} failed with exit code ${code}`));
        return;
      }
      resolve();
    });
  });
}

async function buildNativeBridgeServer(repoRoot, outputPath) {
  const nativeRoot = path.join(repoRoot, "Native", "cadence_bridge_server");
  const goMod = path.join(nativeRoot, "go.mod");
  const prebuiltPath = path.join(repoRoot, "Cadence", BRIDGE_SERVER_EXE);

  const goPath = resolveGo();
  if (goPath && fs.existsSync(goMod)) {
    ensureDir(path.dirname(outputPath));
    await run(
      goPath,
      ["build", "-trimpath", "-ldflags=-s -w", "-o", outputPath, "."],
      {
        cwd: nativeRoot,
        env: { ...process.env, CGO_ENABLED: "0" }
      }
    );
    if (!fs.existsSync(outputPath)) {
      throw new Error(`Native bridge server build did not create binary: ${outputPath}`);
    }
    return outputPath;
  }

  if (fs.existsSync(prebuiltPath)) {
    ensureDir(path.dirname(outputPath));
    fs.copyFileSync(prebuiltPath, outputPath);
    return outputPath;
  }

  throw new Error(
    [
      `Cannot build ${BRIDGE_SERVER_EXE} because Go was not found.`,
      `Install Go 1.21+ or set ${GO_ENV}=path\\to\\go.exe.`
    ].join("\n")
  );
}

function collectStagedFilesSorted(baseDir, currentDir = baseDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectStagedFilesSorted(baseDir, fullPath, acc);
    } else if (entry.isFile()) {
      const relWin = path.relative(baseDir, fullPath).replace(/\//g, "\\");
      const size = fs.statSync(fullPath).size;
      acc.push({ relWin, size });
    }
  }
  return acc;
}

function createNsisResourceManifest(projectRoot, stageRoot) {
  const manifestPath = path.join(projectRoot, NSIS_RESOURCE_MANIFEST);
  ensureDir(path.dirname(manifestPath));
  const files = collectStagedFilesSorted(stageRoot);
  const lines = [
    "; Auto-generated by Frontend/scripts/build-opensource-cadence-resources.cjs - DO NOT EDIT",
    `!define BOOMFLOW_STAGED_RESOURCE_COUNT ${files.length}`,
    "!macro BoomFlowVerifyStagedResources errPathVar errCodeVar",
    "  !define bfStagedVerifyUid ${__LINE__}",
    "  StrCpy ${errPathVar} \"\"",
    "  StrCpy ${errCodeVar} 0"
  ];
  for (const file of files) {
    const escapedPath = file.relWin.replace(/\$/g, "$$").replace(/"/g, "$\\\"");
    lines.push(
      `  !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\\${escapedPath}" ${file.size} \${errPathVar} \${errCodeVar}`,
      `  \${If} \${errCodeVar} <> 0`,
      `    Goto bf_staged_verify_fail_\${bfStagedVerifyUid}`,
      `  \${EndIf}`
    );
  }
  lines.push(
    "  Goto bf_staged_verify_ok_${bfStagedVerifyUid}",
    "  bf_staged_verify_fail_${bfStagedVerifyUid}:",
    "  bf_staged_verify_ok_${bfStagedVerifyUid}:",
    "  !undef bfStagedVerifyUid",
    "!macroend",
    ""
  );
  fs.writeFileSync(manifestPath, `\uFEFF${lines.join("\r\n")}`, "utf8");
  return { manifestPath, fileCount: files.length };
}

function createOpenSourceTauriConfig(projectRoot, stageRoot, options = {}) {
  const configPath = path.join(projectRoot, OPENSOURCE_TAURI_CONFIG);
  ensureDir(path.dirname(configPath));
  const relativeSource = path
    .relative(path.join(projectRoot, "src-tauri"), path.join(stageRoot, "Cadence"))
    .replace(/\\/g, "/");
  const hasSigningKey = Boolean(
    options.forceUpdaterArtifacts ||
      trim(process.env.TAURI_SIGNING_PRIVATE_KEY) ||
      trim(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH)
  );
  const payload = {
    bundle: {
      createUpdaterArtifacts: hasSigningKey,
      resources: {
        [relativeSource]: "Cadence"
      }
    }
  };
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { configPath, hasSigningKey };
}

async function buildOpenSourceCadenceResources(projectRoot, options = {}) {
  const repoRoot = path.resolve(projectRoot, "..");
  const sourceCadenceRoot = path.join(repoRoot, "Cadence");
  const stageRoot = path.join(projectRoot, CADENCE_RESOURCE_STAGE);
  const stageCadenceRoot = path.join(stageRoot, "Cadence");

  if (!fs.existsSync(sourceCadenceRoot)) {
    throw new Error(`Cadence source directory was not found: ${sourceCadenceRoot}`);
  }

  removeIfExists(stageRoot);
  ensureDir(stageCadenceRoot);

  copyRecursive(sourceCadenceRoot, stageCadenceRoot, (filePath) => {
    const normalized = filePath.replace(/\\/g, "/");
    if (/\/Cadence\/allegro\/tcp_bridge_server\.js$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/capture_router_server\.js$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/debug_bridge\.py$/i.test(normalized)) return false;
    if (/\/Cadence\/capture\/BRIDGE_DEBUG\.md$/i.test(normalized)) return false;
    if (/\/OFF-PAGE\.OLBlck$/i.test(normalized)) return false;
    if (/~$/.test(normalized)) return false;
    return true;
  });

  await buildNativeBridgeServer(repoRoot, path.join(stageCadenceRoot, BRIDGE_SERVER_EXE));

  const { configPath } = createOpenSourceTauriConfig(projectRoot, stageRoot, options);
  const { manifestPath, fileCount } = createNsisResourceManifest(projectRoot, stageRoot);
  process.stdout.write(
    [
      "  Open-source Cadence resources prepared:",
      `    Stage: ${stageCadenceRoot}`,
      `    Tauri config: ${configPath}`,
      `    NSIS manifest: ${manifestPath} (${fileCount} files)`,
      "    Cadence scripts: plain SKILL/Tcl",
      `    Bridge server: ${BRIDGE_SERVER_EXE} (zero Node.js runtime dependency)`,
      ""
    ].join("\n")
  );
  return { stageRoot, configPath, manifestPath, fileCount };
}

module.exports = {
  CADENCE_RESOURCE_STAGE,
  OPENSOURCE_TAURI_CONFIG,
  NSIS_RESOURCE_MANIFEST,
  GO_ENV,
  BRIDGE_SERVER_EXE,
  buildNativeBridgeServer,
  createNsisResourceManifest,
  buildOpenSourceCadenceResources
};

if (require.main === module) {
  buildOpenSourceCadenceResources(process.cwd()).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
