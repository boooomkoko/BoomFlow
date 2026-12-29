# Schematic Quick DRC (`zanford.capture-quick-drc`)

Read-only managed QuickJS-ng plugin for OrCAD Capture CIS that checks Schematic IR v1 for:
- Duplicate reference designators
- Unannotated parts (`?` or empty refdes)
- Illegal characters in refdes or PCB Footprint
- Missing PCB Footprint assignments
- NC / DNP part audit listing

Also integrates with `check:design_qa` hooks and proposes `highlightItems.v1` to locate errors quickly.
