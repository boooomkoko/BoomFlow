# boomflow.ipc-class3-qa-profile

Official BoomFlow `qaProfile` data asset plugin providing IPC-6012 Class 3 high-reliability thresholds for BoomFlow Design QA (Allegro SPB 16.6 - 25.1).

## Core Thresholds

| Rule | Threshold | Unit | Severity |
| :--- | :---: | :---: | :---: |
| Min Trace Width | 5.0 | mil | error |
| Min Trace Space | 5.0 | mil | error |
| Min Via Annular Ring | 4.0 | mil | error |
| Min PTH Annular Ring | 5.0 | mil | error |
| Silk-to-Pad Clearance | 6.0 | mil | error |
| Solder Mask Bridge | 4.0 | mil | error |
| Silkscreen Min Line Width | 5.0 | mil | warning |
| Max Drill Aspect Ratio | 8.0 | ratio | error |
| Board Edge Component Clearance | 1.0 | mm | warning |

## Security & Asset Contract

- Pure numeric values with explicit units and severities (`riskLevel: low`, `permissions: {}`).
- Contains zero embedded scripts, expressions, or overrides of mandatory enterprise policies.

## License

MIT
