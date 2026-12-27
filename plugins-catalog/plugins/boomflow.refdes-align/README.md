# boomflow.refdes-align

Official BoomFlow P2 showcase plugin (`runtime: "quickjs"`, `execution: "managed"`) demonstrating managed `Plan -> Preview -> Apply` board writes via `moveRefdes.v1` MutationOps, `visibleWhen` declarative form predicates, and `number-unit` length conversion.

## Features

- Aligns unlocked component reference designators either to component center (`mode: "center"`) or to a unit-bearing offset (`mode: "offset"` with `offsetX` / `offsetY` in `mm`, `mil`, `inch`, or `um`).
- Emits `moveRefdes.v1` MutationOps guarded by exact `{ xDb, yDb, locked: false }` preconditions so concurrent manual edits are detected by BoomFlow's host `MutationEngine`.
- Automatically skips locked refdes texts and already-aligned labels to produce minimal, deterministic plans.
- Supports `refdesPrefix`, `layerFilter`, and `onlySelected` scoping.
- Declares `transaction: "interactive_undo"`, `backup: "on_first_write"`, and `mcp: { expose: true, requiresConfirm: true }`.

## Declarative Form Highlights

- `radio-card` mode switcher (`center` vs `offset`).
- `number-unit` offset controls dynamically shown via `visibleWhen: { "op": "eq", "field": "mode", "value": "offset" }`.
- `plan-diff-card` result view displaying frozen `moveRefdes.v1` proposals before user confirmation.

## License

MIT
