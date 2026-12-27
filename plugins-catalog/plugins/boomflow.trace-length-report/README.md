# boomflow.trace-length-report

Official BoomFlow P2 showcase plugin (`runtime: "quickjs"`, `execution: "managed"`) demonstrating read-only Canonical Board IR analysis, declarative `result-table` output, and view-only `highlightItems.v1` operations.

## Features

- Computes exact Euclidean length for straight line segments and exact circular arc length (`radius * |sweepDeg| * pi / 180`) for arc segments.
- Computes via vertical Z-length separately by summing intermediate stackup layer `thicknessMm` values between `startLayer` and `endLayer`.
- Never treats missing (`null`) stackup layer thickness as `0`; marks `verticalLengthUnknown: true`, sets `viaVerticalLengthMm: null`, and appends a structured warning naming the missing layer.
- Emits a read-only `highlightItems.v1` operation for the longest matched net when `highlightTopNet` is enabled.
- Safe for read-only Local MCP Gateway discovery (`mcp.expose: true`, `mcp.requiresConfirm: false`).

## Offline Test Fixture

See [tests/fixtures/sample_board.fixture.json](./tests/fixtures/sample_board.fixture.json) for a 4-layer Board IR v1 sample containing line tracks, arc tracks, a blind via across known prepreg (`0.12 mm`), and a through via crossing a `CORE_1` layer with `thicknessMm: null`.

## License

MIT
