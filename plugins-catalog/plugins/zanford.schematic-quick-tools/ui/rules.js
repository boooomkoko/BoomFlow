const partTarget = (_, p) => p.key;
function rule(label, key, mode = "both") {
  return {
    label,
    batch: mode === "online" ? undefined : key,
    online: mode === "batch" ? undefined : key + "Online"
  };
}
function custom(label, name, physical = false) {
  return {
    label,
    custom: "cap" + name + "_capRunDrc",
    batch: physical ? "CustomPhysicalDRC" : "CustomElectricalDRC"
  };
}
export const ruleGroups = [
  {
    key: "RunElectricalRules",
    title: "电气规则",
    rules: [
      rule("单节点网络", "RunElectricRuleSingleNodeNets"),
      rule("缺少驱动源及引脚类型冲突", "RunElectricRuleNoDrivingSource"),
      rule("网络重名", "RunElectricRuleDuplicateNetNames"),
      rule("跨页连接符连接", "RunElectricRuleOffpage"),
      rule("层次端口连接", "RunElectricRulePorts"),
      rule("总线网络未连接", "RunElectricRuleWires"),
      rule("未连接引脚", "RunElectricRuleFloatingPins")
    ]
  },
  {
    key: "RunPhysicalRules",
    title: "物理规则",
    rules: [
      rule("电源引脚可见性", "RunPhysicalRulePwrPinVisibility"),
      rule("PCB 封装属性缺失或非法", "RunPhysicalRulePCBFootprintProp", "batch"),
      rule("在指定路径查找 PCB 封装", "RunPhysicalRulePCBFootprintProp", "online"),
      rule("Normal / Convert 视图同步", "RunPhysicalRuleNormalConvertSync"),
      rule("引脚组分配错误", "RunPhysicalRulePinGroup"),
      rule("高速属性语法", "RunPhysicalRuleHighSpeedProps", "batch"),
      rule("缺少引脚编号", "RunPhysicalRuleMissingPinNumber"),
      rule("零引脚器件", "RunPhysicalRuleDeviceZeroPins"),
      rule("电源与地短接", "RunPhysicalRulePwrGndShort"),
      rule("层次块名称属性一致性", "RunPhysicalRuleNamePropHierBlocks")
    ]
  },
  {
    key: "RunSimulationRules",
    title: "仿真规则",
    rules: [rule("PSpice 模型库路径", "RunSimulationRuleModelLibPath", "online")]
  },
  {
    key: "RunCustomRules",
    title: "自定义 DRC",
    rules: [
      custom("器件引脚不匹配", "DevicePinMismatch"),
      custom("悬空导线", "HangingWires"),
      custom("导线重叠", "OverlapWires"),
      custom("位号前缀不匹配", "PartReferencePrefixMismatch"),
      custom("端口引脚不匹配", "PortPinMismatch"),
      custom("分立器件短接", "ShortedDiscretePart"),
      custom("无效引脚编号", "InvalidPinNumber", true),
      custom("物理短接 PACK-SHORT", "PhysicalShortedPackShort", true)
    ]
  }
];
export const reportGroups = [
  {
    key: "RunElectricalReports",
    title: "电气报告",
    rules: [
      rule("所有网络名称", "RunElectricReportNetNames", "batch"),
      rule("偏离栅格的对象", "RunElectricReportOffGrid", "batch"),
      rule("层次端口与跨页连接符", "RunElectricReportPorts", "batch"),
      rule("可能误导的总线分支连接", "RunElectricReportMisleadingTapConnection", "batch")
    ]
  },
  {
    key: "RunPhysicalReports",
    title: "物理报告",
    rules: [
      rule("可见但未连接的电源引脚", "RunPhysicalReportVisibleUnconnectedPowerPins", "batch"),
      rule("多单元封装中的未用单元", "RunPhysicalReportUnusedPartPkgs", "batch"),
      rule("无效位号", "RunPhysicalReportInvalidRefdes", "batch"),
      rule("重复位号", "RunPhysicalReportIdenticalPartRef", "batch")
    ]
  }
];
export const ercKeys = [
  "IN_PIN",
  "IO_PIN",
  "OUT_PIN",
  "OC_PIN",
  "PAS_PIN",
  "HIZ_PIN",
  "OE_PIN",
  "IN_PORT",
  "IO_PORT",
  "OUT_PORT",
  "OC_PORT",
  "PAS_PORT",
  "HIZ_PORT",
  "OE_PORT",
  "DBGLOBAL",
  "UNCONNECTED"
];
export const ercLabels = [
  "输入",
  "双向",
  "输出",
  "集电极开路",
  "无源",
  "三态",
  "发射极开路",
  "输入端口",
  "双向端口",
  "输出端口",
  "集电极开路端口",
  "无源端口",
  "三态端口",
  "发射极开路端口",
  "电源",
  "未连接"
];
export const exceptionCodes = [
  1589, 1590, 1594, 1595, 1600, 1602, 1603, 1608, 1609, 1610, 1611, 1612, 1613, 1626, 1629, 1632,
  1638, 1829, 1830, 1831
].map((x) => "ORCAP-" + x);
export function choiceList(value, separator = ",") {
  return typeof value === "string"
    ? [
        ...new Set(
          value
            .split(separator)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ]
    : [];
}
export function toggleChoice(original, name, enabled, separator = ",") {
  const list = new Set(choiceList(original, separator));
  if (enabled) list.add(name);
  else list.delete(name);
  return [...list].join(separator);
}
export function readMatrix(raw) {
  if (!raw || typeof raw !== "object") return;
  const source = raw;
  const result = {};
  // Capture's default matrix has blanks above the diagonal. Edit the symmetric pair together.
  for (const [r, k] of ercKeys.entries()) {
    const row = source[k];
    if (!Array.isArray(row) || row.length < r + 1) return;
    result[k] = [];
    for (let c = 0; c <= r; c++) {
      const v = String(row[c]).toUpperCase();
      if (!["-", "W", "E"].includes(v)) return;
      result[k][c] = result[ercKeys[c]][r] = v;
    }
  }
  return result;
}
export function cycleErc(input, r, c) {
  const matrix = readMatrix(input);
  if (!matrix || !ercKeys[r] || !ercKeys[c]) throw new Error("ERC 矩阵数据不完整");
  const v = matrix[ercKeys[r]][c];
  matrix[ercKeys[r]][c] = matrix[ercKeys[c]][r] = v === "W" ? "E" : v === "E" ? "-" : "W";
  return matrix;
}
export function settingsDiff(current, draft) {
  return Object.fromEntries(
    Object.entries(draft).filter(
      ([key, v]) =>
        Object.hasOwn(current, key) &&
        (key === "ERCMatrix"
          ? JSON.stringify(readMatrix(current[key])) !== JSON.stringify(readMatrix(v))
          : v !== current[key])
    )
  );
}
export function validReportPath(path) {
  return (
    /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/])[\s\S]+\.drc$/i.test(path) &&
    !/[?"*<>|\u0000-\u001f]/.test(path) &&
    !path.slice(2).includes(":")
  );
}
export function safeReportPath(path, design) {
  if (typeof path === "string" && validReportPath(path)) return path;
  return design.replace(/\.dsn$/i, ".DRC");
}
export function initialOptions(config, design) {
  const result = { ...config };
  if ("ReportFileName" in result)
    result.ReportFileName = safeReportPath(config.ReportFileName, design);
  return result;
}
// Native reports use mm, Capture geometry uses 10 mil. Some older designs use
// inches or mils. Only attach a target after a unique page and pin match.
const equals = (a, b) => a.trim().toUpperCase() === b.trim().toUpperCase();
const header =
  /^\s*(WARNING|ERROR|FATAL(?: ERROR)?|WARN|警告|错误)\s*(?:\(\s*([A-Z][A-Z0-9_]*-\d+)\s*\))?\s*[:：]\s*(.*)$/i;
const coordinates =
  /^\s*(.+?),\s*(.+?)\s+\(\s*([-+]?\d+(?:\.\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?)\s*\)\s*$/;
function locate(sheets, point, detail) {
  const pages = point
    ? sheets.filter(
        (s) =>
          equals(s.schematicName, point[1]) &&
          (equals(s.rawPageName, point[2]) || equals(s.pageName, point[2]))
      )
    : sheets;
  const refs = new Set(detail.toUpperCase().match(/[A-Z_][A-Z_0-9-]*\d+[A-Z]?/g) || []);
  const all = pages.flatMap((sheet) => sheet.parts.map((part) => ({ sheet, part })));
  const named = all.filter((a) => refs.has(a.part.ref.toUpperCase()));
  if (!point) return named.length === 1 ? named[0] : undefined;
  const x = Number(point[3]),
    y = Number(point[4]);
  const hits = [];
  for (const link of named.length ? named : all) {
    for (const pin of link.part.pins) {
      if (
        [0.254, 10, 0.01].some(
          (scale) =>
            Math.abs(pin.pos[0] - x / scale) <= 0.05 && Math.abs(pin.pos[1] - y / scale) <= 0.05
        )
      ) {
        hits.push({ ...link, pin });
      }
    }
  }
  if (hits.length === 1) return hits[0];
  return named.length === 1 ? named[0] : undefined;
}
export function parseDrcReport(report, sheets) {
  const lines = report.replace(/^\uFEFF/, "").split(/\r?\n/);
  const issues = [];
  let unmatched = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(header);
    if (!match) {
      if (/^\s*(?:ERROR|WARNING|WARN|FATAL|警告|错误)\b/i.test(lines[i])) unmatched++;
      continue;
    }
    const severity = /^W|^警/i.test(match[1]) ? "warn" : "error";
    const code = match[2]?.toUpperCase() ?? "Capture";
    const more = [];
    const points = [];
    for (
      let j = i + 1;
      j < lines.length && /^\s+\S/.test(lines[j]) && !header.test(lines[j]);
      j++
    ) {
      const point = lines[j].match(coordinates);
      if (point) points.push(point);
      else more.push(lines[j].trim());
    }
    const detail = [match[3], ...more].join(" ").trim();
    const links = (points.length ? points : [null]).map((p) => locate(sheets, p, detail));
    const hit = links.find((x) => x !== undefined);
    const primary = points[0];
    const target = hit
      ? hit.part.ref + (hit.pin?.number ? " · " + hit.pin.number + " 脚" : "")
      : primary?.[2] || code;
    issues.push({
      id: "native-" + i,
      ruleId: "capture_native",
      ruleLabel: code,
      severity,
      target,
      schematic: hit?.sheet.schematicName || primary?.[1] || "",
      page: hit?.sheet.rawPageName || primary?.[2] || "",
      detail: [detail, ...points.map((p) => p[0].trim())].join("\n"),
      location: hit ? partTarget(hit.sheet, hit.part) : undefined,
      pin: hit?.pin
    });
  }
  const recognized =
    issues.length > 0 ||
    /^\s*(?:Checking (?:Schematic|Entire Design|Electrical Rules|Physical Rules|For )|INFO\(ORCAP-|Reporting |Report for )/im.test(
      report
    );
  return { issues, recognized, unmatched };
}
