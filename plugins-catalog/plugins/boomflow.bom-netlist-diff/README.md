# boomflow.bom-netlist-diff

Official BoomFlow P4 WebUI showcase plugin (`renderer: "webui"`, `runtime: "quickjs"`, `execution: "managed"`) demonstrating:

- **Strict WebUI iframe isolation**: served exclusively from `ui/` under `sandbox="allow-scripts"` with `connect-src 'none'`, zero inline scripts, zero forbidden browser storage or network APIs, communicating strictly via `@boomflow/sdk` (`bf.ready()`, `bf.storage.*`, `bf.ir.*`, `bf.command.plan()`, `bf.log()`).
- **Explicit Dual-Snapshot Binding**: explicitly fetches and displays BOTH the Allegro Board IR `snapshotId` (`boardSnapshotId`) and the OrCAD Capture Schematic IR `snapshotId` (`schematicSnapshotId`) before running the diff.
- **Managed QuickJS-ng Comparator (`src/index.js`)**: classifies `matched`, `missing_in_pcb`, `extra_in_pcb`, `footprint_mismatch`, and `value_mismatch`, skips DNP/DNR parts when `ignoreDnp` is enabled, enforces `maxRows` truncation (`truncated: true`), and proposes read-only `highlightItems.v1` operations for mismatched/extra PCB parts.
- **Large-Table Rendering Budget**: caps visible DOM rows at 200 per page with pagination and host-synced CSS custom property theming across all BoomFlow light/dark styles from `400px` sidebar width to desktop workbench width.

## Verification

```pwsh
bfpm check --json plugins-catalog/plugins/boomflow.bom-netlist-diff
bfpm test --json plugins-catalog/plugins/boomflow.bom-netlist-diff
```

## License

MIT
