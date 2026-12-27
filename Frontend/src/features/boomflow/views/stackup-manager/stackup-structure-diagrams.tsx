import { memo } from "react";

import type {
  ImpedanceTargetMode,
  ImpedanceTopology,
  LayerPhysicalClass
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

export type Si9000Category = "microstrip" | "coplanar" | "stripline" | "broadside";

export interface Si9000ModelSpec {
  id: string;
  category: Si9000Category;
  topology: ImpedanceTopology;
  mode: ImpedanceTargetMode;
  polarName: string;
  i18nKey: string;
  needsGapG?: boolean;
  isBroadside?: boolean;
}

export const SI9000_MODELS: readonly Si9000ModelSpec[] = [
  // ── 1. Microstrip (6 models) ──
  {
    id: "ms_se",
    category: "microstrip",
    topology: "microstrip",
    mode: "single_ended",
    polarName: "Surface Microstrip 1B",
    i18nKey: "ms_se"
  },
  {
    id: "ms_diff",
    category: "microstrip",
    topology: "microstrip",
    mode: "differential",
    polarName: "Edge-Coupled Surface Microstrip",
    i18nKey: "ms_diff"
  },
  {
    id: "cms_se",
    category: "microstrip",
    topology: "coated_microstrip",
    mode: "single_ended",
    polarName: "Coated Microstrip 1B",
    i18nKey: "cms_se"
  },
  {
    id: "cms_diff",
    category: "microstrip",
    topology: "coated_microstrip",
    mode: "differential",
    polarName: "Edge-Coupled Coated Microstrip",
    i18nKey: "cms_diff"
  },
  {
    id: "ems_se",
    category: "microstrip",
    topology: "embedded_microstrip",
    mode: "single_ended",
    polarName: "Embedded Microstrip 1B",
    i18nKey: "ems_se"
  },
  {
    id: "ems_diff",
    category: "microstrip",
    topology: "embedded_microstrip",
    mode: "differential",
    polarName: "Edge-Coupled Embedded Microstrip",
    i18nKey: "ems_diff"
  },

  // ── 2. Coplanar Waveguide / CPW & CPWG (6 models) ──
  {
    id: "cpw_se",
    category: "coplanar",
    topology: "coplanar_waveguide",
    mode: "single_ended",
    polarName: "Surface CPW (No Ground)",
    i18nKey: "cpw_se",
    needsGapG: true
  },
  {
    id: "cpw_diff",
    category: "coplanar",
    topology: "coplanar_waveguide",
    mode: "differential",
    polarName: "Edge-Coupled CPW (No Ground)",
    i18nKey: "cpw_diff",
    needsGapG: true
  },
  {
    id: "cpwg_se",
    category: "coplanar",
    topology: "coplanar_microstrip",
    mode: "single_ended",
    polarName: "Surface CPWG (With Ground)",
    i18nKey: "cpwg_se",
    needsGapG: true
  },
  {
    id: "cpwg_diff",
    category: "coplanar",
    topology: "coplanar_microstrip",
    mode: "differential",
    polarName: "Edge-Coupled Surface CPWG",
    i18nKey: "cpwg_diff",
    needsGapG: true
  },
  {
    id: "ecpwg_se",
    category: "coplanar",
    topology: "embedded_coplanar",
    mode: "single_ended",
    polarName: "Embedded CPWG (With Ground)",
    i18nKey: "ecpwg_se",
    needsGapG: true
  },
  {
    id: "ecpwg_diff",
    category: "coplanar",
    topology: "embedded_coplanar",
    mode: "differential",
    polarName: "Edge-Coupled Embedded CPWG",
    i18nKey: "ecpwg_diff",
    needsGapG: true
  },

  // ── 3. Stripline (6 models) ──
  {
    id: "sl_se",
    category: "stripline",
    topology: "stripline",
    mode: "single_ended",
    polarName: "Centered Stripline 1B",
    i18nKey: "sl_se"
  },
  {
    id: "sl_diff",
    category: "stripline",
    topology: "stripline",
    mode: "differential",
    polarName: "Edge-Coupled Centered Stripline",
    i18nKey: "sl_diff"
  },
  {
    id: "asl_se",
    category: "stripline",
    topology: "asymmetric_stripline",
    mode: "single_ended",
    polarName: "Offset / Dual-Dk Stripline",
    i18nKey: "asl_se"
  },
  {
    id: "asl_diff",
    category: "stripline",
    topology: "asymmetric_stripline",
    mode: "differential",
    polarName: "Edge-Coupled Offset Stripline",
    i18nKey: "asl_diff"
  },
  {
    id: "cpsl_se",
    category: "stripline",
    topology: "coplanar_stripline",
    mode: "single_ended",
    polarName: "Coplanar Stripline (CPWG)",
    i18nKey: "cpsl_se",
    needsGapG: true
  },
  {
    id: "cpsl_diff",
    category: "stripline",
    topology: "coplanar_stripline",
    mode: "differential",
    polarName: "Edge-Coupled Coplanar Stripline",
    i18nKey: "cpsl_diff",
    needsGapG: true
  },

  // ── 4. Broadside-Coupled 2-Layer Differential (2 models) ──
  {
    id: "bs_sl",
    category: "broadside",
    topology: "broadside_stripline",
    mode: "differential",
    polarName: "Broadside-Coupled Stripline",
    i18nKey: "bs_sl",
    isBroadside: true
  },
  {
    id: "bs_ms",
    category: "broadside",
    topology: "broadside_microstrip",
    mode: "differential",
    polarName: "Broadside-Coupled Microstrip",
    i18nKey: "bs_ms",
    isBroadside: true
  }
];

export function isCpwTopology(topology: ImpedanceTopology | null | undefined): boolean {
  return (
    topology === "coplanar_waveguide" ||
    topology === "coplanar_microstrip" ||
    topology === "embedded_coplanar" ||
    topology === "coplanar_stripline"
  );
}

export function isBroadsideTopology(
  topology: ImpedanceTopology | null | undefined
): boolean {
  return topology === "broadside_stripline" || topology === "broadside_microstrip";
}

export function findSi9000Model(
  topology: ImpedanceTopology | null | undefined,
  mode: ImpedanceTargetMode
): Si9000ModelSpec | null {
  if (!topology) return null;
  return (
    SI9000_MODELS.find((m) => m.topology === topology && m.mode === mode) ??
    SI9000_MODELS.find((m) => m.topology === topology) ??
    null
  );
}

/**
 * Returns only the Polar Si9000 transmission-line models that are physically realizable
 * on a signal layer with the given `layerClass` (`outer` / `inner_stripline` / `inner_embedded`)
 * and `mode` (`single_ended` / `differential`), ordered from standard to specialized.
 */
export function getCompatibleSi9000Models(
  layerClass: LayerPhysicalClass,
  mode: ImpedanceTargetMode,
  detectedTopology?: ImpedanceTopology
): Si9000ModelSpec[] {
  const allowedTopos: ImpedanceTopology[] =
    layerClass === "outer"
      ? [
          "coated_microstrip",
          "microstrip",
          "coplanar_microstrip",
          "coplanar_waveguide",
          ...(mode === "differential" ? (["broadside_microstrip"] as const) : [])
        ]
      : layerClass === "inner_stripline"
        ? [
            detectedTopology === "stripline" ? "stripline" : "asymmetric_stripline",
            "coplanar_stripline",
            "embedded_microstrip",
            "embedded_coplanar",
            ...(mode === "differential" ? (["broadside_stripline"] as const) : [])
          ]
        : [
            "embedded_microstrip",
            "embedded_coplanar",
            "coplanar_waveguide",
            ...(mode === "differential" ? (["broadside_microstrip"] as const) : [])
          ];

  const out: Si9000ModelSpec[] = [];
  for (const topo of allowedTopos) {
    const spec = SI9000_MODELS.find((m) => m.topology === topo && m.mode === mode);
    if (spec) out.push(spec);
  }
  return out;
}

interface StructureDiagramSvgProps {
  topology: ImpedanceTopology;
  mode: ImpedanceTargetMode;
  size?: "mini" | "large";
  className?: string;
  annotations?: {
    w?: string;
    s?: string;
    g?: string;
    er?: string;
  };
}

function trapPoints(cx: number, yBot: number, wBot: number, wTop: number, h: number): string {
  const x1 = cx - wBot / 2;
  const x2 = cx + wBot / 2;
  const x3 = cx + wTop / 2;
  const x4 = cx - wTop / 2;
  const yTop = yBot - h;
  return `${x1},${yBot} ${x2},${yBot} ${x3},${yTop} ${x4},${yTop}`;
}

export const StructureDiagramSvg = memo(function StructureDiagramSvg({
  topology,
  mode,
  size = "mini",
  className,
  annotations
}: StructureDiagramSvgProps) {
  const isDiff = mode === "differential" || isBroadsideTopology(topology);
  const isCpw = isCpwTopology(topology);
  const isNoGnd = topology === "coplanar_waveguide";
  const isStripline =
    topology === "stripline" ||
    topology === "asymmetric_stripline" ||
    topology === "coplanar_stripline" ||
    topology === "broadside_stripline";
  const isAsym = topology === "asymmetric_stripline";
  const isEmbedded =
    topology === "embedded_microstrip" || topology === "embedded_coplanar";
  const isCoated =
    topology === "coated_microstrip" ||
    topology === "coplanar_microstrip" ||
    topology === "broadside_microstrip";
  const isBroadside = isBroadsideTopology(topology);

  // Coordinate space: 160 x 84 (scales crisply to both 46x26 mini and 230x110 large)
  const W_BOX = 160;
  const H_BOX = 84;
  const padX = 8;
  const innerW = W_BOX - 2 * padX;

  const yBotPlane = 72;
  const yTopPlane = 12;
  const planeH = 6;

  // Trace vertical coordinates
  const traceH = isBroadside ? 7 : 8;
  const yTraceBot = isBroadside
    ? isStripline
      ? 55
      : 58
    : isStripline
      ? isAsym
        ? 53
        : 46
      : isEmbedded
        ? 49
        : 47;
  const yTraceTop = yTraceBot - traceH;

  // Second stacked trace for Broadside-Coupled
  const broadsideGap = 10;
  const yUpperBot = yTraceTop - broadsideGap;
  const yUpperTop = yUpperBot - traceH;

  // Horizontal coordinates
  const cx = W_BOX / 2;
  const traceWBot = isBroadside ? 30 : isDiff ? 20 : 28;
  const traceWTop = traceWBot - 3;
  const diffGap = 12;
  const cpwGap = 11;

  const traceCenters =
    isDiff && !isBroadside ? [cx - (traceWBot + diffGap) / 2, cx + (traceWBot + diffGap) / 2] : [cx];

  const leftmostTrace = traceCenters[0] - traceWBot / 2;
  const rightmostTrace = traceCenters[traceCenters.length - 1] + traceWBot / 2;

  const cpwLeftEnd = Math.max(padX + 10, leftmostTrace - cpwGap);
  const cpwRightStart = Math.min(W_BOX - padX - 10, rightmostTrace + cpwGap);

  // Conformal solder mask polygon points
  const maskYSub = (isBroadside ? yUpperBot : yTraceBot) - 4;
  const maskYCap = (isBroadside ? yUpperTop : yTraceTop) - 5;

  const buildMaskPath = () => {
    const xL = padX;
    const xR = W_BOX - padX;
    const yBase = isBroadside ? yUpperBot : yTraceBot;
    if (isBroadside) {
      const tL = cx - traceWTop / 2;
      const tR = cx + traceWTop / 2;
      return `M ${xL},${yBase} L ${xL},${maskYSub} L ${tL - 5},${maskYSub} L ${tL},${maskYCap} L ${tR},${maskYCap} L ${tR + 5},${maskYSub} L ${xR},${maskYSub} L ${xR},${yBase} Z`;
    }
    if (isCpw) {
      return `M ${xL},${yBase} L ${xL},${maskYCap} L ${cpwLeftEnd},${maskYCap} L ${cpwLeftEnd + 3},${maskYSub} L ${leftmostTrace - 3},${maskYSub} L ${leftmostTrace + 1},${maskYCap} L ${rightmostTrace - 1},${maskYCap} L ${rightmostTrace + 3},${maskYSub} L ${cpwRightStart - 3},${maskYSub} L ${cpwRightStart},${maskYCap} L ${xR},${maskYCap} L ${xR},${yBase} Z`;
    }
    if (isDiff) {
      const l1 = traceCenters[0] - traceWTop / 2;
      const r1 = traceCenters[0] + traceWTop / 2;
      const l2 = traceCenters[1] - traceWTop / 2;
      const r2 = traceCenters[1] + traceWTop / 2;
      return `M ${xL},${yBase} L ${xL},${maskYSub} L ${l1 - 5},${maskYSub} L ${l1},${maskYCap} L ${r1},${maskYCap} L ${cx},${maskYSub + 1} L ${l2},${maskYCap} L ${r2},${maskYCap} L ${r2 + 5},${maskYSub} L ${xR},${maskYSub} L ${xR},${yBase} Z`;
    }
    const tL = cx - traceWTop / 2;
    const tR = cx + traceWTop / 2;
    return `M ${xL},${yBase} L ${xL},${maskYSub} L ${tL - 5},${maskYSub} L ${tL},${maskYCap} L ${tR},${maskYCap} L ${tR + 5},${maskYSub} L ${xR},${maskYSub} L ${xR},${yBase} Z`;
  };

  const showLabels = size === "large";

  return (
    <svg
      viewBox={`0 0 ${W_BOX} ${H_BOX}`}
      className={cn(
        "shrink-0 select-none overflow-visible",
        size === "mini" ? "h-7 w-12" : "h-28 w-full max-w-[260px]",
        className
      )}
      aria-hidden="true"
    >
      {/* Upper Dielectric Cover (Stripline / Embedded / Broadside) */}
      {isStripline ? (
        <rect
          x={padX}
          y={yTopPlane + planeH}
          width={innerW}
          height={yTraceBot - (yTopPlane + planeH)}
          fill="currentColor"
          fillOpacity={0.07}
        />
      ) : isEmbedded ? (
        <>
          <rect
            x={padX}
            y={22}
            width={innerW}
            height={yTraceBot - 22}
            fill="currentColor"
            fillOpacity={0.08}
          />
          <line
            x1={padX}
            y1={22}
            x2={W_BOX - padX}
            y2={22}
            stroke="currentColor"
            strokeOpacity={0.28}
            strokeWidth={1}
          />
        </>
      ) : isBroadside ? (
        <rect
          x={padX}
          y={yUpperBot}
          width={innerW}
          height={yTraceBot - yUpperBot}
          fill="currentColor"
          fillOpacity={0.08}
        />
      ) : null}

      {/* Primary Substrate Dielectric */}
      <rect
        x={padX}
        y={yTraceBot}
        width={innerW}
        height={yBotPlane - yTraceBot}
        fill="currentColor"
        fillOpacity={0.13}
      />

      {/* Dielectric Interface Line */}
      <line
        x1={padX}
        y1={yTraceBot}
        x2={W_BOX - padX}
        y2={yTraceBot}
        stroke="currentColor"
        strokeOpacity={0.22}
        strokeWidth={0.9}
      />

      {/* Conformal Solder Mask (Coated Microstrip / Coated CPWG / Broadside MS) */}
      {isCoated ? (
        <path
          d={buildMaskPath()}
          fill="#10b981"
          fillOpacity={0.24}
          stroke="#059669"
          strokeOpacity={0.75}
          strokeWidth={1.1}
        />
      ) : null}

      {/* Upper Reference Plane (Stripline family) */}
      {isStripline ? (
        <rect
          x={padX}
          y={yTopPlane}
          width={innerW}
          height={planeH}
          rx={1.5}
          fill="#0284c7"
          fillOpacity={0.88}
        />
      ) : null}

      {/* Lower Reference Plane (or dashed Air boundary for Ungrounded CPW) */}
      {isNoGnd ? (
        <line
          x1={padX}
          y1={yBotPlane}
          x2={W_BOX - padX}
          y2={yBotPlane}
          stroke="currentColor"
          strokeOpacity={0.35}
          strokeWidth={1.1}
          strokeDasharray="4 3"
        />
      ) : (
        <rect
          x={padX}
          y={yBotPlane}
          width={innerW}
          height={planeH}
          rx={1.5}
          fill="#0284c7"
          fillOpacity={0.88}
        />
      )}

      {/* Coplanar Ground Strips (CPW / CPWG / Embedded CPWG / CPWG Stripline) */}
      {isCpw ? (
        <>
          <rect
            x={padX}
            y={yTraceTop}
            width={cpwLeftEnd - padX}
            height={traceH}
            rx={1}
            fill="#0284c7"
            fillOpacity={0.82}
          />
          <rect
            x={cpwRightStart}
            y={yTraceTop}
            width={W_BOX - padX - cpwRightStart}
            height={traceH}
            rx={1}
            fill="#0284c7"
            fillOpacity={0.82}
          />
        </>
      ) : null}

      {/* Signal Copper Trace(s) — Trapezoidal Etched Cross-Section */}
      {traceCenters.map((tc, i) => (
        <polygon
          key={i}
          points={trapPoints(tc, yTraceBot, traceWBot, traceWTop, traceH)}
          fill="#d97706"
          stroke="#92400e"
          strokeWidth={0.9}
        />
      ))}

      {/* Upper Stacked Signal Trace for Broadside-Coupled */}
      {isBroadside ? (
        <polygon
          points={trapPoints(cx, yUpperBot, traceWBot, traceWTop, traceH)}
          fill="#f59e0b"
          stroke="#92400e"
          strokeWidth={0.9}
        />
      ) : null}

      {/* Detailed Engineering Dimension Callouts (Large Mode) */}
      {showLabels ? (
        <g
          fontSize={8}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fill="currentColor"
          fillOpacity={0.78}
        >
          {/* Width W label */}
          <text
            x={traceCenters[0]}
            y={(isBroadside ? yUpperTop : yTraceTop) - (isCoated ? 8 : 4)}
            textAnchor="middle"
            fontWeight={600}
            fill="#d97706"
          >
            {annotations?.w ? `W=${annotations.w}` : "W"}
          </text>

          {/* Edge-Coupled Gap S */}
          {isDiff && !isBroadside ? (
            <text x={cx} y={yTraceBot + 10} textAnchor="middle" fontWeight={600}>
              {annotations?.s ? `S=${annotations.s}` : "S"}
            </text>
          ) : null}

          {/* Broadside Vertical Coupling Separation Sv */}
          {isBroadside ? (
            <text
              x={cx + traceWBot / 2 + 6}
              y={(yUpperBot + yTraceTop) / 2 + 2.5}
              textAnchor="start"
              fontWeight={600}
            >
              {annotations?.s ? `Sv=${annotations.s}` : "Sv"}
            </text>
          ) : null}

          {/* Coplanar Gap G */}
          {isCpw ? (
            <text
              x={(rightmostTrace + cpwRightStart) / 2}
              y={yTraceTop - 3}
              textAnchor="middle"
              fontWeight={600}
              fill="#0284c7"
            >
              {annotations?.g ? `G=${annotations.g}` : "G"}
            </text>
          ) : null}

          {/* Dielectric / Ground Labels */}
          <text x={padX + 3} y={yBotPlane - 3} textAnchor="start" fontSize={7.5} fillOpacity={0.65}>
            {annotations?.er ? `Er ${annotations.er}` : isNoGnd ? "AIR (No GND)" : "H1 / Er"}
          </text>
          {isStripline ? (
            <text x={W_BOX - padX - 3} y={yTopPlane + planeH + 9} textAnchor="end" fontSize={7.5} fillOpacity={0.65}>
              {isAsym ? "H2 ≠ H1" : "H2"}
            </text>
          ) : null}
          {!isNoGnd ? (
            <text x={W_BOX - padX - 4} y={yBotPlane + 5} textAnchor="end" fontSize={6.5} fill="#ffffff" fontWeight={600}>
              GND
            </text>
          ) : null}
          {isStripline ? (
            <text x={W_BOX - padX - 4} y={yTopPlane + 5} textAnchor="end" fontSize={6.5} fill="#ffffff" fontWeight={600}>
              GND
            </text>
          ) : null}
        </g>
      ) : null}
    </svg>
  );
});
