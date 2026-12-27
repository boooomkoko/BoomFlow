# boomflow.teardrop-assistant

Official BoomFlow P3 showcase plugin (`runtime: "skill"`, `execution: "native"`) demonstrating a native Allegro SKILL tool paired with a declarative shadcn form, explicit pre-write preview counts, `bf_should_cancel()` cooperative cancellation checkpoints, and `interactive_undo` + `on_first_write` recovery declarations.

## Features

- **Preview-First Safety (`mode: "preview"`)**: Scans all eligible pins, vias, cline junctions, and existing teardrops without modifying the board.
- **Tapered Teardrop Generation (`mode: "add"`)**: Creates smooth polygon fillets at pin/via-to-cline junctions using SPB 16.6-25.1 compatible `axlPathStart`/`axlPathLine`/`axlDBCreateShape` APIs with unit-safe `bf_to_db_units` conversion.
- **Safe Removal (`mode: "remove"`)**: Deletes existing fillet shapes or shapes tagged with `BOOMFLOW_TEARDROP` within the selected filter scope.
- **Pure ASCII & Namespaced**: 100% pure 7-bit ASCII source with all global procedures strictly prefixed `boomflow_teardrop_assistant_*` and safe interactive command `bf_boomflow_teardrop`.

## Security & Execution Boundary

- **Execution Mode**: `native` (`riskLevel: "high"` as native Allegro SKILL code; requires explicit user consent).
- **MCP**: `mcp.expose: false`, `mcp.requiresConfirm: true` (production MCP blocks native writes).
- **Recovery**: Requests `transaction: "interactive_undo"` and `backup: "on_first_write"`; host negotiates actual SPB undo capability.

## License

MIT
