export const drawingStyles = {
  capture: {
    name: "Capture",
    paper: "#ffffff",
    text: "#111111",
    part: "#cc8006",
    pin: "#aa8844",
    wire: "#4200ff",
    power: "#101011",
    signal: "#0000cc",
    node: "#f00",
    chip: "none",
    border: "#242424",
    grid: "transparent",
    focus: "#cf1779"
  },
  ad: {
    name: "AD",
    paper: "#fffcf7",
    text: "#000080",
    part: "#0000fb",
    pin: "#060606",
    wire: "#0000bf",
    power: "#9d1717",
    signal: "#000080",
    node: "#000080",
    chip: "none",
    border: "#171717",
    grid: "#efede9",
    focus: "#dd4800"
  },
  kicad: {
    name: "KiCad",
    paper: "#fffef7",
    text: "#006565",
    part: "#840000",
    pin: "#840000",
    wire: "#008000",
    power: "#840000",
    signal: "#006464",
    node: "#008000",
    chip: "#ffffc2",
    border: "#840000",
    grid: "#8396a455",
    focus: "#ce1a70"
  },
  pads: {
    name: "PADS",
    paper: "#101820",
    text: "#f0f5fa",
    part: "#ffda50",
    pin: "#ffd265",
    wire: "#52e6ed",
    power: "#ff889e",
    signal: "#acf38d",
    node: "#65ecff",
    chip: "#192c3c",
    border: "#a9bfd0",
    grid: "#759bb45c",
    focus: "#ff76cb"
  }
};
export function toCaptureColors(id) {
  const s = drawingStyles[id];
  const grid = { ad: "#dedcd7", kicad: "#bac2ba", pads: "#354c5d" }[id];
  return {
    Background: s.paper,
    Grid: grid,
    Wire: s.wire,
    Bus: s.wire,
    Junction: s.node,
    "Part Body": s.part,
    "Part Body Rectangle": s.part,
    Pin: s.pin,
    "Pin Name": s.signal,
    "Pin Number": s.text,
    "Part Reference": s.text,
    "Part Value": s.text,
    Power: s.power,
    "Power Text": s.power,
    "Comment Graphics": s.border,
    "Comment Text": s.text,
    Alias: s.text,
    "Display Property": s.text,
    "Off-Page Connector": s.power,
    "Off-Page Connector Text": s.text,
    "Hierarchical Port": s.power,
    "Hierarchical Port Text": s.text,
    "Hierarchical Block": s.part,
    "Hierarchical Block Name": s.text,
    "Hierarchical Block Port": s.pin,
    "Title Block": s.border,
    "Title Text": s.text,
    "No Connect": s.pin,
    Selection: s.focus,
    "Connection Square": s.focus,
    "DRC Marker": id === "pads" ? "#ff7385" : "#c41e35"
  };
}
export function detectDrawingStyle(native) {
  if (!native) return "capture";
  for (const preset of ["ad", "kicad", "pads"]) {
    const palette = toCaptureColors(preset);
    if (
      ["Background", "Wire", "Part Body", "Pin Name", "Pin", "Junction"].every(
        (k) => native.colors[k]?.toLowerCase() === palette[k].toLowerCase()
      )
    )
      return preset;
  }
  return "capture";
}
export function drawingPalette(style, native) {
  const base = drawingStyles[style];
  const c = native?.colors || {};
  const dark = style === "pads" || parseInt((c.Background || base.paper).slice(1, 3), 16) < 90;
  return {
    ...base,
    paper: c.Background || base.paper,
    wire: c.Wire || base.wire,
    bus: c.Bus || base.wire,
    text: c["Display Property"] || base.text,
    part: c["Part Body"] || base.part,
    pin: c.Pin || base.pin,
    signal: c["Pin Name"] || base.signal,
    pinNumber: c["Pin Number"] || base.text,
    power: c.Power || base.power,
    powerText: c["Power Text"] || base.power,
    reference: c["Part Reference"] || base.text,
    value: c["Part Value"] || base.text,
    node: c.Junction || base.node,
    focus: c.Selection || base.focus,
    alias: c.Alias || base.text,
    border: c["Title Block"] || base.border,
    port: c["Hierarchical Port"] || base.power,
    block: c["Hierarchical Block"] || base.part,
    comment: c["Comment Text"] || base.text,
    nc: c["No Connect"] || base.pin,
    open: c["Connection Square"] || base.focus,
    commentBlue: dark ? "#a1c9ff" : "#0000ff",
    commentRed: dark ? "#ff798d" : "#ff0000",
    commentCyan: dark ? "#8fddd9" : "#007f80",
    partRect: c["Part Body Rectangle"] || base.part,
    portText: c["Hierarchical Port Text"] || base.text,
    blockName: c["Hierarchical Block Name"] || base.text,
    blockPort: c["Hierarchical Block Port"] || base.pin,
    offPage: c["Off-Page Connector"] || base.power,
    offPageText: c["Off-Page Connector Text"] || base.text,
    commentGraphic: c["Comment Graphics"] || base.border,
    titleText: c["Title Text"] || base.text,
    grid: style === "capture" ? c.Grid || base.grid : base.grid
  };
}
