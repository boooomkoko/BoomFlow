# @boomflow/sdk

Zero-dependency ES2022 WebUI iframe SDK and offline Mock Host for BoomFlow Desktop plugins (`ui.webui.iframe.v1`).

## Features

- **Strict `postMessage` handshake**: validates `event.source === window.parent`, binds host `channelToken` + `mountGeneration`, responds with `bf:ready`, and rejects mismatched tokens or stale mount generations.
- **Automatic shadcn theme sync**: applies host dark/light mode, `style-*` theme class (`vega`, `nova`, `lyra`, `maia`, `mira`, `luma`, `rhea`), and CSS custom properties (`--background`, `--foreground`, `--card`, `--card-foreground`, `--border`, `--primary`, `--primary-foreground`, `--secondary`, `--muted`, `--muted-foreground`, `--destructive`, `--radius`, etc.) onto `document.documentElement` on `bf:init` and live `bf:theme` updates.
- **Typed correlated RPC**:
  - `bf.ready()`
  - `bf.host.info()` / `openExternal(httpsUrl)` / `revealInExplorer(path)`
  - `bf.theme.get()` / `bf.theme.onChange(listener)`
  - `bf.locale.get()` / `bf.locale.onChange(listener)`
  - `bf.ui.toast(level, message, description?)`
  - `bf.clipboard.readText()` / `writeText(text)` *(requires `clipboard` permission)*
  - `bf.storage.get(key)` / `set(key, value)` / `delete(key)` / `list()` / `usage()`
  - `bf.dialog.openFile(options?)` / `saveFile(options)` (user-driven native OS file dialogs)
  - `bf.fs.readText(path, opts?)` / `writeText(path, content, opts?)` / `listDir(path?, opts?)` / `stat(path, opts?)` *(scoped to `$designDir`, `$pluginData`, `$tempDir`)*
  - `bf.eda.getSessions(host?)` / `getContext()` / `onEvent(listener)` (live Allegro & Capture session discovery + event stream)
  - `bf.view.highlight(objectKeys, options?)` (read-only EDA highlight & zoom)
  - `bf.pick.start(mode, options?)` / `cancel(pickId)` / `onEvent(listener)` (async Allegro canvas picking)
  - `bf.hotkey.sync(options)` / `clear()` / `setPaused(paused)` / `status()` / `onTrigger(listener)` (window-scoped Capture/Allegro/BoomFlow hotkeys — triggers directly while the EDA window has focus; auto-cleans on unmount)
  - `bf.ir.getBoard(projections?)` / `bf.ir.getSchematic(projections?)`
  - `bf.command.plan(commandId, args?)` / `requestApply(planId, options?)` (host-confirmed `Plan -> Preview -> Apply`)
  - `bf.command.invoke(commandId, args?, options?)` / `cancel(operationOrRequestId?)` (declared native OrCAD Capture Tcl / Allegro SKILL commands, or read-only managed commands)
  - `bf.net.fetch(url, options?)`
  - `bf.log(level, message, details?)`
- **Offline Mock Host (`@boomflow/sdk/mock-host`)**: simulates BoomFlow Desktop's `postMessage` channel, storage isolation + byte quota, IR snapshots, theme pushes, remounts, and spoofed-message rejection tests without running Tauri.

## Quick Usage

```js
import { bf } from "@boomflow/sdk";

await bf.ready();
const [board, schematic] = await Promise.all([
  bf.ir.getBoard(["designMeta", "components", "nets"]),
  bf.ir.getSchematic(["projectMeta", "parts"]),
]);
const plan = await bf.command.plan("my_compare_cmd", { schematicIr: schematic });
await bf.log("info", `Compared ${board.snapshotId} vs ${schematic.snapshotId}`);

// Invoke a declared Capture native Tcl (or Allegro native SKILL) command from a WebUI button
const res = await bf.command.invoke("my_capture_tcl_cmd", { refdes: "U1" });
console.log(res.status, res.response);
```

## Verification

```pwsh
node --test test/sdk.test.mjs
```

## License

MIT
