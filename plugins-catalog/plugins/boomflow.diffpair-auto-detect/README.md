# boomflow.diffpair-auto-detect

Official BoomFlow P2 showcase plugin (`runtime: "quickjs"`, `execution: "managed"`) demonstrating `createDiffPair.v1` MutationOps proposals and graceful capability degradation when Constraint Manager write support is unavailable (e.g., SPB 16.6 or lower license tiers).

## Features

- Detects differential net pairs matching `_DP`/`_DN`, `_P`/`_N`, and `+`/`-` suffixes while ignoring unpaired active-low nets (such as `SPI_CS_N`).
- Skips net pairs already declared in `ir.diffPairs` and guards against naming collisions and overlapping matches.
- Checks both `args.applyCreate` / `args.allowWrite` and `ir.supportedFields` write capability tokens:
  - When constraint write is available: emits deterministic `createDiffPair.v1` MutationOps for host `Plan -> Preview -> Apply`.
  - When constraint write is unavailable or disabled: degrades cleanly to a read-only recommendation report with `operations: []` and an explanatory warning (never creating half-pairs).

## License

MIT
