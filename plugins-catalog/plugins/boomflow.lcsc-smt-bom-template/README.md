# boomflow.lcsc-smt-bom-template

Official BoomFlow `bomTemplate` data asset plugin mapping Cadence Allegro / OrCAD Capture BOM properties to the standard JLCPCB / LCSC SMT assembly format.

## Mapped Columns

1. `Comment` (`value` with fallback to `partValue`, `device`, `partNumber`)
2. `Designator` (`designators`, comma-joined)
3. `Footprint` (`footprint` with fallback to `pcbFootprint`, `package`)
4. `LCSC Part #` (`lcscPart` with fallback to `lcsc`, `supplierPart`, `mpn`)
5. `Quantity` (`quantity`)

## Security & Asset Contract

- Pure declarative column mapping (`riskLevel: low`, `permissions: {}`).
- Contains zero Excel/CSV formula characters (`=`, `+`, `-`, `@`), macros, or external references.

## License

MIT
