# boomflow.ad-shortcuts-pack

Official BoomFlow `envShortcuts` data asset plugin offering Altium Designer-inspired session keybindings for Cadence Allegro / OrCAD PCB Editor (SPB 16.6 - 25.1).

## Key Highlights

- `w` -> `allegro.route.connect` (Interactive Routing)
- `m` / `s` / `d` / `c` -> Move / Slide / Delete / Copy
- `r` / `l` -> Rotate 90 / Mirror side
- `q` / `g` / `f` -> Toggle units (mil/mm) / Cycle grid / Zoom fit
- `Ctrl+m` -> Measure distance
- `Shift+s` -> Single-layer focus mode toggle
- `Shift+c` -> Clear highlight/filter

## Security & Asset Contract

- Strictly binds to host-audited `commandId` identifiers with `scope: "session"`.
- Contains zero raw Allegro shell strings, zero compound macros, and zero executable scripts.
- BoomFlow previews key conflicts and backs up `pcbenv/env` before any persistent write.

## License

MIT
