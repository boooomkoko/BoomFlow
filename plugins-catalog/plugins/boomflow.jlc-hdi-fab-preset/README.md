# boomflow.jlc-hdi-fab-preset

Official BoomFlow `fabPreset` data asset plugin for JLCPCB 6-10 layer HDI PCB fabrication targeting Cadence Allegro Quick Export (SPB 16.6 - 25.1).

## Included Parameters

- **Stackup Scope**: 6 to 10 layers with impedance control enabled
- **Gerber / Drill Precision**: RS-274X & Excellon2 with automatic `2:5` (imperial) / `4:4` (metric) formatting and leading-zero suppression
- **Process Spec**: ENIG surface finish, IPC-6012 Class 2 acceptance, resin-plugged and copper-capped VIPPO vias
- **HDI Drill Handling**: Separate PTH/NPTH, blind/buried drill spans, HDI drill legend arrangement, and IPC-D-356 netlist export

## Security & Asset Contract

- Declarative JSON parameters only (`riskLevel: low`, `permissions: {}`).
- Contains zero post-processing commands, executables, or filesystem paths outside flat naming placeholders.
- Export directory is always chosen interactively by the user inside BoomFlow Quick Export.

## License

MIT
