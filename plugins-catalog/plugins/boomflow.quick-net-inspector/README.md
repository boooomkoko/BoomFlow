# boomflow.quick-net-inspector

Official BoomFlow native Allegro SKILL plugin with a declarative shadcn `tool-page` surface for fast, read-only board net inspection across Cadence SPB 16.6 - 25.1.

## Features

- Scans `axlDBGetDesign()->nets` in read-only mode (`allegro.read` only; never modifies board geometry).
- Summarizes `pinCount`, `viaCount`, `branchCount`, `clineCount`, and `shapeCount` per net plus board-wide totals and single-pin net counts.
- Supports case-insensitive net name filtering, minimum pin threshold, unconnected net toggle, deterministic sorting (`pinCount`, `viaCount`, `name`), and row limits.
- Cooperative cancellation via `bf_should_cancel()` and progress reporting via `bf_progress()` from `bf_sdk.il`.
- Registers the safe interactive Allegro command `bf_boomflow_net_inspect`.

## Security & Execution Boundary

- **Execution Mode**: `native` (`runtime: "skill"`, host-assigned `riskLevel: "high"` as native Allegro process code).
- **Permissions**: Requests `allegro.read` only; explicitly denies `allegro.write`, `fs.read`, `fs.write`, `network`, `clipboard`, and `process`.
- **MCP**: `mcp.expose: false`, `mcp.requiresConfirm: true`.
- **Source Transparency**: 100% pure 7-bit ASCII open-source SKILL (`isOpaque: false`).

## License

MIT
