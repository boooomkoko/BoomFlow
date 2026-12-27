# @boomflow/sdk

Zero-dependency ES2022 WebUI iframe SDK and offline Mock Host for BoomFlow Desktop plugins (`ui.webui.iframe.v1`).

## Features

- **Strict `postMessage` handshake**: validates `event.source === window.parent`, binds host `channelToken` + `mountGeneration`, responds with `bf:ready`, and rejects mismatched tokens or stale mount generations.
- **Automatic shadcn theme sync**: applies host dark/light mode, `style-*` theme class (`vega`, `nova`, `lyra`, `maia`, `mira`, `luma`, `rhea`), and CSS custom properties (`--background`, `--foreground`, `--card`, `--card-foreground`, `--border`, `--primary`, `--primary-foreground`, `--secondary`, `--muted`, `--muted-foreground`, `--destructive`, `--radius`, etc.) onto `document.documentElement` on `bf:init` and live `bf:theme` updates.
- **Typed correlated RPC**:
  - `bf.ready()`
  - `bf.host.info()`
  - `bf.theme.get()` / `bf.theme.onChange(listener)`
  - `bf.storage.get(key)` / `set(key, value)` / `delete(key)` / `list()` / `usage()`
  - `bf.ir.getBoard(projections?)` / `bf.ir.getSchematic(projections?)`
  - `bf.command.plan(commandId, args)`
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
```

## Verification

```pwsh
node --test test/sdk.test.mjs
```

## License

MIT
