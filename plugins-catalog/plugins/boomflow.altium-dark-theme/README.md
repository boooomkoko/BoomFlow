# boomflow.altium-dark-theme

Official BoomFlow `colorTheme` data asset plugin providing a high-contrast Altium Classic Dark palette for Cadence Allegro / OrCAD PCB Editor (SPB 16.6 - 25.1).

## Included Palette Highlights

- **Canvas Background**: `#0B0E14` with subtle `#2A3241` grid
- **Top / Bottom Etch**: Classic Altium Red (`#FF3B30`) and Blue (`#2D7FF9`)
- **Inner Signal & Plane Layers**: Distinct amber, emerald, cyan, violet, teal, and coral hues (`INNER1`-`INNER4`, `GND`, `VCC`)
- **Silkscreen & RefDes**: Bright yellow (`#FFEB3B` / `#FFF176`) on Top, warm tan (`#8D6E63`) on Bottom
- **Board Outline & DRC**: Magenta outline (`#E040FB`) and bright green DRC markers (`#00E676`)

## Security & Asset Contract

- Zero executable code (`riskLevel: low`, `permissions: {}`).
- Installing only registers the read-only preset into BoomFlow's `AssetRegistry<colorTheme>`.
- BoomFlow previews affected layers before applying changes to an active `.brd` design.

## License

MIT
