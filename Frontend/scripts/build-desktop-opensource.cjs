const { spawn } = require("child_process");
const { buildOpenSourceCadenceResources } = require("./build-opensource-cadence-resources.cjs");
const {
  buildPortableBundle,
  parsePortableBuildOptions,
  stripPortableScriptArgs
} = require("./build-portable-bundle.cjs");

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

function runNpx(projectRoot, args, env) {
  return new Promise((resolve, reject) => {
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", ["npx", ...args].map(quoteForCmdExe).join(" ")], {
            cwd: projectRoot,
            env,
            stdio: "inherit"
          })
        : spawn("npx", args, {
            cwd: projectRoot,
            env,
            stdio: "inherit"
          });

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Open-source desktop build terminated by signal: ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Open-source desktop build failed with exit code ${code}.`));
        return;
      }
      resolve();
    });
  });
}

async function main() {
  const projectRoot = process.cwd();
  const rawArgs = process.argv.slice(2);
  const portableOptions = parsePortableBuildOptions(rawArgs);
  const forwardArgs = stripPortableScriptArgs(rawArgs);
  const resources = await buildOpenSourceCadenceResources(projectRoot);
  const tauriArgs = [
    "tauri",
    "build",
    ...withTauriConfig(forwardArgs, resources.configPath)
  ];
  const env = {
    ...process.env,
    CI: String(process.env.CI || "true").trim() || "true"
  };
  if (!String(env.TAURI_SIGNING_PRIVATE_KEY || "").trim()) {
    delete env.TAURI_SIGNING_PRIVATE_KEY;
    delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  }
  if (!String(env.BOOMFLOW_TAURI_UPDATER_PUBKEY || "").trim()) {
    delete env.BOOMFLOW_TAURI_UPDATER_PUBKEY;
  }

  await runNpx(projectRoot, tauriArgs, env);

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
