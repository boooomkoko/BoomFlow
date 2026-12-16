const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const {
  trim,
  validateVersion,
  assertDesktopVersionsAligned,
  collectDesktopVersions,
  syncDesktopVersion
} = require("./desktop-version.cjs");
const {
  buildOpenSourceCadenceResources
} = require("./build-opensource-cadence-resources.cjs");
const {
  buildPortableBundle,
  parsePortableBuildOptions,
  stripPortableScriptArgs
} = require("./build-portable-bundle.cjs");

function resolvePrivateKey(projectRoot) {
  const existing = trim(process.env.TAURI_SIGNING_PRIVATE_KEY);
  if (existing) {
    return existing;
  }

  const configuredPath =
    trim(process.env.BOOMFLOW_TAURI_LOCAL_SIGNING_KEY_PATH) ||
    path.join(projectRoot, ".tauri-updater", "boomflow-updater.key");

  if (!fs.existsSync(configuredPath)) {
    throw new Error(
      `Local updater private key was not found: ${configuredPath}\n` +
        "You can either:\n" +
        "1. place the key at Frontend/.tauri-updater/boomflow-updater.key\n" +
        "2. set BOOMFLOW_TAURI_LOCAL_SIGNING_KEY_PATH\n" +
        "3. or set TAURI_SIGNING_PRIVATE_KEY directly"
    );
  }

  const privateKey = fs.readFileSync(configuredPath, "utf8");
  if (!trim(privateKey)) {
    throw new Error(`Local updater private key is empty: ${configuredPath}`);
  }
  return privateKey;
}

function quoteForCmdExe(value) {
  const text = String(value);
  if (!text) {
    return '""';
  }
  if (!/[\s"&<>^|()]/.test(text)) {
    return text;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function withTauriConfig(args, configPath) {
  const runnerArgsSeparator = args.indexOf("--");
  if (runnerArgsSeparator === -1) {
    return [...args, "--config", configPath];
  }
  return [
    ...args.slice(0, runnerArgsSeparator),
    "--config",
    configPath,
    ...args.slice(runnerArgsSeparator)
  ];
}

function askVersion(currentVersion) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  const ask = () =>
    new Promise((resolve) => {
      rl.question(
        `\n  Current version: ${currentVersion}\n  Enter build version (press Enter to keep current): `,
        (answer) => resolve(trim(answer))
      );
    });

  return (async () => {
    while (true) {
      const input = await ask();
      if (!input) {
        rl.close();
        return "";
      }
      try {
        validateVersion(input);
        rl.close();
        return input;
      } catch {
        process.stdout.write(`  Invalid version: "${input}", expected format like 0.1.2\n`);
      }
    }
  })();
}

async function main() {
  const projectRoot = process.cwd();
  const versions = collectDesktopVersions(projectRoot);
  const currentVersion = versions.packageJson;

  const inputVersion = await askVersion(currentVersion);
  if (inputVersion && inputVersion !== currentVersion) {
    syncDesktopVersion(projectRoot, inputVersion);
    process.stdout.write(`  Version updated: ${currentVersion} -> ${inputVersion}\n\n`);
  } else {
    assertDesktopVersionsAligned(projectRoot);
    process.stdout.write(`  Using version: ${currentVersion}\n\n`);
  }

  const privateKey = resolvePrivateKey(projectRoot);
  const rawArgs = process.argv.slice(2);
  const portableOptions = parsePortableBuildOptions(rawArgs);
  const forwardArgs = stripPortableScriptArgs(rawArgs);
  const resources = await buildOpenSourceCadenceResources(projectRoot, {
    forceUpdaterArtifacts: true
  });
  const tauriArgs = [
    "tauri",
    "build",
    ...withTauriConfig(forwardArgs, resources.configPath)
  ];

  const env = {
    ...process.env,
    CI: trim(process.env.CI) || "true",
    TAURI_SIGNING_PRIVATE_KEY: privateKey,
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD:
      process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? ""
  };
  delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;

  await new Promise((resolve, reject) => {
    const child =
      process.platform === "win32"
        ? spawn(
            "cmd.exe",
            ["/d", "/s", "/c", ["npx", ...tauriArgs].map(quoteForCmdExe).join(" ")],
            {
              cwd: projectRoot,
              env,
              stdio: "inherit"
            }
          )
        : spawn("npx", tauriArgs, {
            cwd: projectRoot,
            env,
            stdio: "inherit"
          });

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Signed desktop build terminated by signal: ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Signed desktop build failed with exit code ${code}.`));
        return;
      }
      resolve();
    });
  });

  if (!portableOptions.skipPortable) {
    await buildPortableBundle(projectRoot, {
      stageRoot: resources.stageRoot,
      tauriArgs: forwardArgs
    });
  }
}

main().catch((error) => {
  process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
  process.exit(1);
});
