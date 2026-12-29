# boomflow.erp-part-enricher

Official BoomFlow P3 showcase plugin (`runtime: "quickjs"`, `execution: "managed"`) demonstrating managed Hook contracts (`enrich:capture.hoverCard` and `check:design_qa`) with strict minimal field projections and zero outbound network access.

## Features

- **`enrich:capture.hoverCard` (priority `50`, `timeoutMs: 1500`)**: Receives minimal `{ mpn, footprint, value }` fields, queries an embedded offline approved vendor list (AVL), and returns structured `[{ label, value, badge, link }]` cards with ERP item code, lifecycle status, stock/price, and footprint/value verification.
- **`check:design_qa` (priority `50`, `timeoutMs: 3000`)**: Audits schematic parts and emits structured `{ ruleId, severity, objectKey, message }` findings for missing MPNs (`ERP_MISSING_MPN`), obsolete/NRND components (`ERP_PART_OBSOLETE`, `ERP_PART_NRND`), catalog package/value conflicts (`ERP_FOOTPRINT_MISMATCH`, `ERP_VALUE_MISMATCH`), and passive package-vs-rating heuristics (`ERP_FOOTPRINT_VALUE_MISMATCH`).
- **Standalone Inspection (`plan`)**: Exposes a declarative tool page and read-only MCP command (`mcp.expose: true`, `mcp.requiresConfirm: false`) for full-design or single-MPN offline ERP lookup.

## Security & Privacy

- Requests `capture.read` only; `network`, `fs.read`, `fs.write`, `process`, and `capture.write` are explicitly `false`.
- Declares minimal `projection` arrays on every hook so unnecessary schematic data never enters the sandbox.

## License

MIT
