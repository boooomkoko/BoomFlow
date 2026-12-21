import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type {
  DiffViaKeepoutLayer,
  PadCornerVoidAlignMode,
  PadCornerVoidApplyResult,
  PadCornerVoidContext,
  PadCornerVoidEtchLayer,
  PadCornerVoidLayerMode,
  PadCornerVoidMethod,
  PadCornerVoidNetScope,
  PadCornerVoidPayload
} from "@/features/boomflow/types";
import { toFiniteNumber } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

const MIL_TO_MM = 0.0254;

const FALLBACK_ETCH_LAYERS: PadCornerVoidEtchLayer[] = [
  { name: "TOP", layerType: "CONDUCTOR", dynamicShapes: 0, staticShapes: 0 },
  { name: "BOTTOM", layerType: "CONDUCTOR", dynamicShapes: 0, staticShapes: 0 }
];

const FALLBACK_KEEPOUT_LAYERS: DiffViaKeepoutLayer[] = [
  { name: "TOP", isEtch: true, layerType: "CONDUCTOR" },
  { name: "BOTTOM", isEtch: true, layerType: "CONDUCTOR" },
  { name: "ALL", isEtch: false, layerType: "ALL" }
];

interface SizePreset {
  size: number;
  radius: number;
  label: string;
}

const SIZE_PRESETS_MIL: SizePreset[] = [
  { size: 6, radius: 1.5, label: "6×6" },
  { size: 8, radius: 2, label: "8×8" },
  { size: 10, radius: 2.5, label: "10×10" },
  { size: 12, radius: 3, label: "12×12" },
  { size: 15, radius: 3.5, label: "15×15" }
];

const SIZE_PRESETS_MM: SizePreset[] = [
  { size: 0.15, radius: 0.04, label: "0.15" },
  { size: 0.2, radius: 0.05, label: "0.20" },
  { size: 0.254, radius: 0.0635, label: "0.254" },
  { size: 0.3, radius: 0.075, label: "0.30" },
  { size: 0.4, radius: 0.1, label: "0.40" }
];

function formatConverted(value: number, targetUnit: "mil" | "mm"): string {
  const digits = targetUnit === "mm" ? 4 : 2;
  const rounded = Number(value.toFixed(digits));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function PadCornerSchematicPreview({
  widthNum,
  heightNum,
  radiusNum,
  offsetXNum,
  offsetYNum,
  unit,
  alignMode,
  voidMethod,
  title,
  footerText
}: {
  widthNum: number;
  heightNum: number;
  radiusNum: number;
  offsetXNum: number;
  offsetYNum: number;
  unit: "mil" | "mm";
  alignMode: PadCornerVoidAlignMode;
  voidMethod: PadCornerVoidMethod;
  title: string;
  footerText: string;
}) {
  const uid = useId().replace(/:/g, "");
  const maskId = `pcv-mask-${uid}`;
  const hatchId = `pcv-hatch-${uid}`;
  const keepoutHatchId = `pcv-khatch-${uid}`;

  // Convert to mil for consistent visual scale against a reference 48×26 mil SMD pad
  const factor = unit === "mm" ? 1 / MIL_TO_MM : 1;
  const wMil = Math.max(2, Math.min(28, (widthNum > 0 ? widthNum : 10) * factor));
  const hMil = Math.max(2, Math.min(28, (heightNum > 0 ? heightNum : 10) * factor));
  const rMil = Math.max(0, Math.min(Math.min(wMil, hMil) / 2, Math.max(0, radiusNum) * factor));
  const oxMil = Math.max(-10, Math.min(10, offsetXNum * factor));
  const oyMil = Math.max(-10, Math.min(10, offsetYNum * factor));

  // Reference pad centered at (126, 50) in 320×112 viewBox leaving clean right margin for callout
  const scale = 1.8;
  const padCx = 126;
  const padCy = 50;
  const padW = 92;
  const padH = 44;
  const padHw = padW / 2;
  const padHh = padH / 2;

  const vw = Math.max(8, Math.min(28, wMil * scale));
  const vh = Math.max(8, Math.min(28, hMil * scale));
  const vr = Math.min(vw / 2, vh / 2, (rMil / Math.max(wMil, 0.001)) * vw);
  const ox = oxMil * scale * 0.55;
  const oy = oyMil * scale * 0.55;

  let baseX = padHw + ox;
  let baseY = padHh + oy;
  if (alignMode === "outer") {
    baseX = padHw + vw / 2 + ox;
    baseY = padHh + vh / 2 + oy;
  } else if (alignMode === "inner") {
    baseX = Math.max(0, padHw - vw / 2) + ox;
    baseY = Math.max(0, padHh - vh / 2) + oy;
  }

  const corners = [
    { sx: -1, sy: -1 },
    { sx: 1, sy: -1 },
    { sx: 1, sy: 1 },
    { sx: -1, sy: 1 }
  ].map(({ sx, sy }) => {
    const cx = padCx + sx * baseX;
    const cy = padCy + sy * baseY;
    return {
      key: `${sx}_${sy}`,
      cx,
      cy,
      x: cx - vw / 2,
      y: cy - vh / 2,
      vx: padCx + sx * padHw,
      vy: padCy + sy * padHh
    };
  });

  const tr = corners[1];
  const dimLabel = `${formatConverted(widthNum > 0 ? widthNum : 0, unit)}×${formatConverted(
    heightNum > 0 ? heightNum : 0,
    unit
  )} ${unit}`;
  const clampedR = Math.min(
    Math.max(0, radiusNum),
    Math.min(widthNum > 0 ? widthNum : 0, heightNum > 0 ? heightNum : 0) / 2
  );
  const rLabel = `R${formatConverted(clampedR, unit)}`;

  return (
    <div
      className={cn(
        "min-w-0 space-y-2 border border-border bg-muted/30 p-3",
        SHADCN_PANEL_RADIUS
      )}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <span className="truncate text-xs font-medium text-foreground">
          {title}
        </span>
        <Badge variant="secondary" className="font-mono text-[11px]">
          {dimLabel} · {rLabel}
        </Badge>
      </div>

      <svg
        viewBox="0 0 320 112"
        className="h-[104px] w-full select-none"
        role="img"
        aria-label={title}
      >
        <defs>
          <pattern
            id={hatchId}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="8"
              className="stroke-primary/18"
              strokeWidth="1.5"
            />
          </pattern>
          <pattern
            id={keepoutHatchId}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="5"
              className="stroke-primary/45"
              strokeWidth="1"
            />
          </pattern>
          <mask id={maskId}>
            <rect x="4" y="4" width="312" height="92" rx="6" fill="white" />
            {corners.map((c) => (
              <rect
                key={c.key}
                x={c.x}
                y={c.y}
                width={vw}
                height={vh}
                rx={vr}
                ry={vr}
                fill="black"
              />
            ))}
          </mask>
        </defs>

        {/* Substrate backdrop */}
        <rect
          x="4"
          y="4"
          width="312"
          height="92"
          rx="6"
          className="fill-background stroke-border"
          strokeWidth="1"
        />

        {/* Copper pour with 4 rounded corner cutouts punched via mask */}
        <g mask={`url(#${maskId})`}>
          <rect
            x="10"
            y="9"
            width="232"
            height="82"
            rx="4"
            className="fill-primary/12 stroke-primary/35"
            strokeWidth="1"
          />
          <rect
            x="10"
            y="9"
            width="232"
            height="82"
            rx="4"
            fill={`url(#${hatchId})`}
          />
        </g>

        {/* Reference SMD Pad */}
        <rect
          x={padCx - padHw}
          y={padCy - padHh}
          width={padW}
          height={padH}
          rx="1.5"
          className="fill-foreground/12 stroke-foreground/80"
          strokeWidth="1.6"
        />
        <text
          x={padCx}
          y={padCy + 3.5}
          textAnchor="middle"
          className="fill-foreground/85 font-mono text-[10px] font-semibold tracking-wider"
        >
          PAD
        </text>

        {/* Corner cutout outlines */}
        {corners.map((c) => (
          <g key={c.key}>
            <rect
              x={c.x}
              y={c.y}
              width={vw}
              height={vh}
              rx={vr}
              ry={vr}
              fill={voidMethod === "keepout" ? `url(#${keepoutHatchId})` : "none"}
              className={
                voidMethod === "keepout"
                  ? "stroke-primary"
                  : "stroke-destructive/85 dark:stroke-primary"
              }
              strokeWidth="1.4"
              strokeDasharray={voidMethod === "keepout" ? "3.5 2" : "none"}
            />
            {/* Exact pad corner vertex crosshair */}
            <circle
              cx={c.vx}
              cy={c.vy}
              r="1.6"
              className="fill-foreground/75"
            />
          </g>
        ))}

        {/* Right-side callout to top-right corner cutout */}
        <line
          x1={Math.min(244, tr.x + vw + 2)}
          y1={tr.cy}
          x2="248"
          y2={tr.cy}
          className="stroke-muted-foreground/70"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
        <text
          x="252"
          y={tr.cy - 2}
          className="fill-foreground font-mono text-[8.5px] font-semibold"
        >
          {formatConverted(widthNum > 0 ? widthNum : 0, unit)}×
          {formatConverted(heightNum > 0 ? heightNum : 0, unit)}
        </text>
        <text
          x="252"
          y={tr.cy + 8.5}
          className="fill-muted-foreground font-mono text-[8px]"
        >
          {rLabel} {unit}
        </text>

        {/* Footer method label */}
        <text
          x="160"
          y="107"
          textAnchor="middle"
          className="fill-muted-foreground font-mono text-[8.5px]"
        >
          {footerText}
        </text>
      </svg>
    </div>
  );
}

export function PadCornerVoidView() {
  const { t } = useTranslation("pad-corner-void");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [tab, setTab] = useState<"pick" | "selected">("pick");
  const [unit, setUnit] = useState<"mil" | "mm">("mil");
  const [widthValue, setWidthValue] = useState("10");
  const [heightValue, setHeightValue] = useState("10");
  const [lockSquare, setLockSquare] = useState(true);
  const [radiusValue, setRadiusValue] = useState("2.5");
  const [alignMode, setAlignMode] = useState<PadCornerVoidAlignMode>("center");
  const [showOffset, setShowOffset] = useState(false);
  const [offsetX, setOffsetX] = useState("0");
  const [offsetY, setOffsetY] = useState("0");

  const [voidMethod, setVoidMethod] = useState<PadCornerVoidMethod>("void");
  const [layerMode, setLayerMode] = useState<PadCornerVoidLayerMode>("auto");
  const [selectedEtchLayers, setSelectedEtchLayers] = useState<string[]>(["TOP"]);
  const [selectedKeepoutLayers, setSelectedKeepoutLayers] = useState<string[]>(["TOP"]);
  const [netScope, setNetScope] = useState<PadCornerVoidNetScope>("all");

  const [allowPins, setAllowPins] = useState(true);
  const [allowVias, setAllowVias] = useState(true);
  const [allowRoutes, setAllowRoutes] = useState(true);
  const [skipExisting, setSkipExisting] = useState(true);
  const [autoUpdateShape, setAutoUpdateShape] = useState(true);

  const [context, setContext] = useState<PadCornerVoidContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);
  const [lastResult, setLastResult] = useState<PadCornerVoidApplyResult | null>(null);

  const isInteractionLocked = busy || !bridgeAvailable;

  const etchLayers = useMemo<PadCornerVoidEtchLayer[]>(() => {
    if (context?.etchLayers && context.etchLayers.length > 0) {
      return context.etchLayers;
    }
    return FALLBACK_ETCH_LAYERS;
  }, [context]);

  const keepoutLayers = useMemo<DiffViaKeepoutLayer[]>(() => {
    if (context?.keepoutLayers && context.keepoutLayers.length > 0) {
      return context.keepoutLayers;
    }
    return FALLBACK_KEEPOUT_LAYERS;
  }, [context]);

  const totalShapesCount = useMemo(
    () =>
      etchLayers.reduce(
        (sum, l) => sum + (l.dynamicShapes || 0) + (l.staticShapes || 0),
        0
      ),
    [etchLayers]
  );

  const activeSelectedLayers =
    voidMethod === "keepout" ? selectedKeepoutLayers : selectedEtchLayers;

  const handleLoadContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        if (!silent) toast.error(t("bridgeNotAvailable"));
        return;
      }
      setLoadingContext(true);
      try {
        const res = await boomflowApi.padCornerVoidGetContext();
        setContext(res);
        if (res.etchLayers?.length) {
          const validEtch = new Set(res.etchLayers.map((l) => l.name));
          setSelectedEtchLayers((prev) => {
            const kept = prev.filter((name) => validEtch.has(name));
            return kept.length > 0 ? kept : [res.etchLayers[0].name];
          });
        }
        if (res.keepoutLayers?.length) {
          const validRk = new Set(res.keepoutLayers.map((l) => l.name));
          setSelectedKeepoutLayers((prev) => {
            const kept = prev.filter((name) => validRk.has(name));
            return kept.length > 0 ? kept : [res.keepoutLayers[0].name];
          });
        }
        if (!silent) {
          toast.success(t("contextLoadedToast", { design: res.designName }));
        }
      } catch (error) {
        if (!silent) {
          const msg = error instanceof Error ? error.message : String(error);
          toast.error(t("contextFailedToast"), { description: msg });
        }
      } finally {
        setLoadingContext(false);
      }
    },
    [bridgeAvailable, t]
  );

  useEffect(() => {
    if (bridgeAvailable) {
      void handleLoadContext(true);
    }
  }, [bridgeAvailable, handleLoadContext]);

  const handleUnitChange = useCallback(
    (nextUnit: "mil" | "mm") => {
      if (nextUnit === unit) return;
      const ratio = nextUnit === "mm" ? MIL_TO_MM : 1 / MIL_TO_MM;
      const w = toFiniteNumber(widthValue, NaN);
      const h = toFiniteNumber(heightValue, NaN);
      const r = toFiniteNumber(radiusValue, NaN);
      const ox = toFiniteNumber(offsetX, NaN);
      const oy = toFiniteNumber(offsetY, NaN);
      if (Number.isFinite(w)) setWidthValue(formatConverted(w * ratio, nextUnit));
      if (Number.isFinite(h)) setHeightValue(formatConverted(h * ratio, nextUnit));
      if (Number.isFinite(r)) setRadiusValue(formatConverted(r * ratio, nextUnit));
      if (Number.isFinite(ox)) setOffsetX(formatConverted(ox * ratio, nextUnit));
      if (Number.isFinite(oy)) setOffsetY(formatConverted(oy * ratio, nextUnit));
      setUnit(nextUnit);
    },
    [unit, widthValue, heightValue, radiusValue, offsetX, offsetY]
  );

  const handleWidthChange = useCallback(
    (val: string) => {
      setWidthValue(val);
      if (lockSquare) {
        setHeightValue(val);
      }
    },
    [lockSquare]
  );

  const handleHeightChange = useCallback(
    (val: string) => {
      setHeightValue(val);
      if (lockSquare) {
        setWidthValue(val);
      }
    },
    [lockSquare]
  );

  const handleToggleLockSquare = useCallback(() => {
    setLockSquare((prev) => {
      const next = !prev;
      if (next) {
        setHeightValue(widthValue);
      }
      return next;
    });
  }, [widthValue]);

  const handleApplySizePreset = useCallback((preset: SizePreset) => {
    setLockSquare(true);
    setWidthValue(String(preset.size));
    setHeightValue(String(preset.size));
    setRadiusValue(String(preset.radius));
  }, []);

  const toggleEtchLayer = useCallback((name: string) => {
    setSelectedEtchLayers((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]
    );
  }, []);

  const toggleKeepoutLayer = useCallback((name: string) => {
    setSelectedKeepoutLayers((prev) => {
      if (name === "ALL") {
        return prev.includes("ALL") ? [] : ["ALL"];
      }
      const withoutAll = prev.filter((item) => item !== "ALL");
      return withoutAll.includes(name)
        ? withoutAll.filter((item) => item !== name)
        : [...withoutAll, name];
    });
  }, []);

  const selectOuterLayers = useCallback(() => {
    const names = (voidMethod === "keepout" ? keepoutLayers : etchLayers)
      .map((l) => l.name)
      .filter((n) => n.toUpperCase() === "TOP" || n.toUpperCase() === "BOTTOM");
    if (voidMethod === "keepout") {
      setSelectedKeepoutLayers(names);
    } else {
      setSelectedEtchLayers(names);
    }
  }, [voidMethod, etchLayers, keepoutLayers]);

  const selectInnerLayers = useCallback(() => {
    const names = etchLayers
      .map((l) => l.name)
      .filter((n) => n.toUpperCase() !== "TOP" && n.toUpperCase() !== "BOTTOM");
    if (voidMethod === "keepout") {
      setSelectedKeepoutLayers(names);
    } else {
      setSelectedEtchLayers(names);
    }
  }, [voidMethod, etchLayers]);

  const selectPlaneLayers = useCallback(() => {
    const names = etchLayers
      .filter((l) => l.layerType === "PLANE")
      .map((l) => l.name);
    if (voidMethod === "keepout") {
      setSelectedKeepoutLayers(names);
    } else {
      setSelectedEtchLayers(names);
    }
  }, [voidMethod, etchLayers]);

  const buildValidatedPayload = useCallback((): PadCornerVoidPayload | null => {
    const w = toFiniteNumber(widthValue, NaN);
    const h = toFiniteNumber(heightValue, NaN);
    const r = toFiniteNumber(radiusValue, NaN);
    const ox = offsetX.trim() === "" ? 0 : toFiniteNumber(offsetX, NaN);
    const oy = offsetY.trim() === "" ? 0 : toFiniteNumber(offsetY, NaN);

    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) {
      toast.error(t("invalidSize"));
      return null;
    }
    if (!Number.isFinite(r) || r < 0) {
      toast.error(t("invalidRadius"));
      return null;
    }
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) {
      toast.error(t("invalidOffset"));
      return null;
    }
    if (layerMode === "manual" && activeSelectedLayers.length === 0) {
      toast.error(t("selectAtLeastOneLayer"));
      return null;
    }

    return {
      widthValue: w,
      heightValue: h,
      radiusValue: r,
      unit,
      alignMode,
      offsetX: ox,
      offsetY: oy,
      voidMethod,
      layerMode,
      layers: layerMode === "manual" ? activeSelectedLayers : [],
      netScope,
      allowPins,
      allowVias,
      allowRoutes,
      autoUpdateShape,
      skipExisting
    };
  }, [
    widthValue,
    heightValue,
    radiusValue,
    offsetX,
    offsetY,
    unit,
    alignMode,
    voidMethod,
    layerMode,
    activeSelectedLayers,
    netScope,
    allowPins,
    allowVias,
    allowRoutes,
    autoUpdateShape,
    skipExisting,
    t
  ]);

  const handleStartPick = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const payload = buildValidatedPayload();
    if (!payload) return;

    const clampedR = Math.min(
      payload.radiusValue,
      Math.min(payload.widthValue, payload.heightValue) / 2
    );
    const pickToastId = toast.info(t("pickStartedToast"), {
      description: t("pickStartedDetail", {
        w: formatConverted(payload.widthValue, payload.unit),
        h: formatConverted(payload.heightValue, payload.unit),
        r: formatConverted(clampedR, payload.unit),
        unit: payload.unit
      })
    });

    const result = await runToolAction(() =>
      boomflowApi.padCornerVoidStartPick(payload)
    );
    toast.dismiss(pickToastId);
    if (result.ok) {
      toast.success(t("pickCompletedToast"));
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [bridgeAvailable, buildValidatedPayload, runToolAction, t]);

  const handleApplySelected = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const payload = buildValidatedPayload();
    if (!payload) return;

    toast.info(t("applyRunningToast"));
    const result = await runToolAction(() =>
      boomflowApi.padCornerVoidApplySelected(payload)
    );
    if (result.ok) {
      const data = result.data;
      setLastResult(data);
      if (data.voidMethod === "keepout" && data.keepoutsCreated > 0) {
        toast.success(
          t("applySuccessKeepoutToast", {
            created: data.keepoutsCreated,
            pins: data.pinsProcessed
          })
        );
      } else if (data.cornersVoided > 0) {
        toast.success(
          t("applySuccessVoidToast", {
            voided: data.cornersVoided,
            pins: data.pinsProcessed,
            shapes: data.shapesModified
          })
        );
      } else {
        toast.info(
          t("applyEmptyToast", {
            skipped: data.cornersSkipped,
            noCopper: data.cornersNoCopper
          })
        );
      }
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [bridgeAvailable, buildValidatedPayload, runToolAction, t]);

  const widthNum = toFiniteNumber(widthValue, 10);
  const heightNum = toFiniteNumber(heightValue, 10);
  const radiusNum = toFiniteNumber(radiusValue, 2.5);
  const offsetXNum = toFiniteNumber(offsetX, 0);
  const offsetYNum = toFiniteNumber(offsetY, 0);
  const maxRadius = Math.max(0, Math.min(widthNum > 0 ? widthNum : 0, heightNum > 0 ? heightNum : 0) / 2);
  const isRadiusOverMax = radiusNum > maxRadius + 0.0001 && maxRadius > 0;
  const hasNonZeroOffset = Math.abs(offsetXNum) > 0.0001 || Math.abs(offsetYNum) > 0.0001;

  const sizePresets = unit === "mil" ? SIZE_PRESETS_MIL : SIZE_PRESETS_MM;

  const keepoutPropsText = useMemo(() => {
    const props: string[] = [];
    if (allowPins) props.push("pins");
    if (allowVias) props.push("vias");
    if (allowRoutes) props.push("routes");
    return props.length > 0
      ? t("schematicFooterKeepout", { props: props.join("/") + "_allowed" })
      : t("schematicFooterKeepoutNone");
  }, [allowPins, allowVias, allowRoutes, t]);

  const manualLayersEmpty = layerMode === "manual" && activeSelectedLayers.length === 0;

  return (
    <div className="w-full min-w-0 space-y-4">
      <Card className="w-full min-w-0 overflow-hidden">
        <CardHeader className="space-y-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <CardTitle className="truncate">{t("title")}</CardTitle>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleLoadContext(false)}
              disabled={isInteractionLocked || loadingContext}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", loadingContext && "animate-spin")}
              />
              {loadingContext ? t("refreshing") : t("refreshBoard")}
            </Button>
          </div>

          <div
            className={cn(
              "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border border-border bg-muted/30 px-3 py-2 text-xs",
              SHADCN_ITEM_RADIUS
            )}
          >
            {context ? (
              <>
                <span
                  className="truncate font-medium text-foreground"
                  title={context.designName}
                >
                  {context.designName}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge variant="secondary">
                    {t("layersCount", { count: context.etchLayers.length })}
                  </Badge>
                  <Badge variant="secondary">
                    {t("shapesCount", { count: totalShapesCount })}
                  </Badge>
                </div>
              </>
            ) : (
              <span className="col-span-2 truncate text-muted-foreground">
                {bridgeAvailable ? t("boardNotLoaded") : t("bridgeNotAvailable")}
              </span>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Dynamic interactive SVG preview */}
          <PadCornerSchematicPreview
            widthNum={widthNum}
            heightNum={heightNum}
            radiusNum={radiusNum}
            offsetXNum={offsetXNum}
            offsetYNum={offsetYNum}
            unit={unit}
            alignMode={alignMode}
            voidMethod={voidMethod}
            title={t("schematicTitle")}
            footerText={
              voidMethod === "keepout"
                ? keepoutPropsText
                : t("schematicFooterVoid")
            }
          />

          {/* Action mode tabs */}
          <Tabs
            value={tab}
            onValueChange={(val) => setTab(val as "pick" | "selected")}
            className="w-full min-w-0"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="pick">{t("modePick")}</TabsTrigger>
              <TabsTrigger value="selected">{t("modeSelected")}</TabsTrigger>
            </TabsList>

            <div className="mt-4 space-y-4">
              {/* Voiding method switch */}
              <div className="space-y-1.5">
                <Label>{t("voidMethodLabel")}</Label>
                <div
                  className={cn(
                    "grid grid-cols-2 gap-1 border border-input bg-muted/40 p-0.5",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {(
                    [
                      { id: "void", label: t("methodVoid"), hint: t("methodVoidHint") },
                      { id: "keepout", label: t("methodKeepout"), hint: t("methodKeepoutHint") }
                    ] as const
                  ).map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant="ghost"
                      title={item.hint}
                      className={cn(
                        "min-w-0 truncate text-xs",
                        voidMethod === item.id
                          ? "bg-background text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      onClick={() => setVoidMethod(item.id)}
                      disabled={isInteractionLocked}
                    >
                      {item.label}
                    </Button>
                  ))}
                </div>
              </div>

              {/* Cutout size W × H + lock + unit + presets */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="pcv-width">{t("sizeLabel")}</Label>
                  <div
                    className={cn(
                      "inline-flex shrink-0 items-center border border-input bg-muted/40 p-0.5",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    {(["mil", "mm"] as const).map((u) => (
                      <Button
                        key={u}
                        type="button"
                        variant="ghost"
                        size="xs"
                        className={cn(
                          "px-2 text-xs",
                          unit === u
                            ? "bg-background text-foreground shadow-xs hover:bg-background"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                        onClick={() => handleUnitChange(u)}
                        disabled={isInteractionLocked}
                      >
                        {u}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <Input
                    id="pcv-width"
                    type="number"
                    step={unit === "mil" ? "0.5" : "0.01"}
                    min="0.01"
                    placeholder={t("widthPlaceholder")}
                    value={widthValue}
                    onChange={(e) => handleWidthChange(e.target.value)}
                    disabled={isInteractionLocked}
                    className="min-w-0 flex-1 font-mono"
                  />
                  <Button
                    type="button"
                    variant={lockSquare ? "secondary" : "outline"}
                    size="icon"
                    className="shrink-0"
                    title={lockSquare ? t("unlockSquare") : t("lockSquare")}
                    onClick={handleToggleLockSquare}
                    disabled={isInteractionLocked}
                  >
                    <IconPlaceholder
                      lucide={lockSquare ? "Link2" : "Unlink2"}
                      hugeicons={lockSquare ? "Link01Icon" : "Unlink01Icon"}
                      remixicon={lockSquare ? "RiLinkM" : "RiLinkUnlinkM"}
                      className="size-3.5"
                    />
                  </Button>
                  <Input
                    id="pcv-height"
                    type="number"
                    step={unit === "mil" ? "0.5" : "0.01"}
                    min="0.01"
                    placeholder={t("heightPlaceholder")}
                    value={heightValue}
                    onChange={(e) => handleHeightChange(e.target.value)}
                    disabled={isInteractionLocked}
                    className="min-w-0 flex-1 font-mono"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {sizePresets.map((preset) => {
                    const active =
                      Math.abs(widthNum - preset.size) < 0.001 &&
                      Math.abs(heightNum - preset.size) < 0.001;
                    return (
                      <Button
                        key={preset.label}
                        type="button"
                        variant={active ? "secondary" : "outline"}
                        size="xs"
                        className="px-2 font-mono text-xs"
                        onClick={() => handleApplySizePreset(preset)}
                        disabled={isInteractionLocked}
                      >
                        {preset.label}
                      </Button>
                    );
                  })}
                </div>
              </div>

              {/* Corner radius R + quick ratio buttons */}
              <div className="space-y-1.5">
                <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
                  <Label htmlFor="pcv-radius" className="whitespace-nowrap">
                    {t("radiusLabel")}
                  </Label>
                  <Input
                    id="pcv-radius"
                    type="number"
                    step={unit === "mil" ? "0.5" : "0.01"}
                    min="0"
                    value={radiusValue}
                    onChange={(e) => setRadiusValue(e.target.value)}
                    disabled={isInteractionLocked}
                    className="min-w-0 font-mono"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { ratio: 0, label: t("radiusSharp") },
                    { ratio: 0.2, label: "20%" },
                    { ratio: 0.25, label: "25%" },
                    { ratio: 0.35, label: "35%" },
                    { ratio: 0.5, label: t("radiusCircle") }
                  ].map((chip) => {
                    const targetR = Math.min(widthNum, heightNum) * chip.ratio;
                    const active =
                      Number.isFinite(targetR) &&
                      Math.abs(radiusNum - targetR) < (unit === "mm" ? 0.002 : 0.05);
                    return (
                      <Button
                        key={chip.label}
                        type="button"
                        variant={active ? "secondary" : "outline"}
                        size="xs"
                        className="px-2 font-mono text-[11px]"
                        onClick={() =>
                          setRadiusValue(
                            formatConverted(Math.max(0, targetR), unit)
                          )
                        }
                        disabled={isInteractionLocked}
                      >
                        {chip.label}
                      </Button>
                    );
                  })}
                </div>
                {isRadiusOverMax && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400">
                    {t("radiusClampedHint", {
                      max: formatConverted(maxRadius, unit),
                      unit
                    })}
                  </p>
                )}
              </div>

              {/* Corner alignment + expandable fine offset */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label>{t("alignLabel")}</Label>
                  <Button
                    type="button"
                    variant={showOffset || hasNonZeroOffset ? "secondary" : "ghost"}
                    size="xs"
                    className="px-2 text-[11px]"
                    onClick={() => setShowOffset((v) => !v)}
                    disabled={isInteractionLocked}
                  >
                    <IconPlaceholder
                      lucide="SlidersHorizontal"
                      hugeicons="SlidersHorizontalIcon"
                      remixicon="RiEqualizerLine"
                      className="size-3"
                    />
                    {t("offsetToggle")}
                  </Button>
                </div>

                <div
                  className={cn(
                    "grid grid-cols-3 gap-1 border border-input bg-muted/40 p-0.5",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {(
                    [
                      { id: "center", label: t("alignCenter"), hint: t("alignCenterHint") },
                      { id: "outer", label: t("alignOuter"), hint: t("alignOuterHint") },
                      { id: "inner", label: t("alignInner"), hint: t("alignInnerHint") }
                    ] as const
                  ).map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant="ghost"
                      title={item.hint}
                      className={cn(
                        "min-w-0 truncate px-1.5 text-xs",
                        alignMode === item.id
                          ? "bg-background text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      onClick={() => setAlignMode(item.id)}
                      disabled={isInteractionLocked}
                    >
                      {item.label}
                    </Button>
                  ))}
                </div>

                {showOffset && (
                  <div
                    className={cn(
                      "space-y-2 border border-border bg-muted/20 p-2.5",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <div className="flex items-end gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <Label htmlFor="pcv-ox" className="text-xs">
                          {t("offsetXLabel")} ({unit})
                        </Label>
                        <Input
                          id="pcv-ox"
                          type="number"
                          step={unit === "mil" ? "0.5" : "0.01"}
                          value={offsetX}
                          onChange={(e) => setOffsetX(e.target.value)}
                          disabled={isInteractionLocked}
                          className="min-w-0 font-mono text-xs"
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <Label htmlFor="pcv-oy" className="text-xs">
                          {t("offsetYLabel")} ({unit})
                        </Label>
                        <Input
                          id="pcv-oy"
                          type="number"
                          step={unit === "mil" ? "0.5" : "0.01"}
                          value={offsetY}
                          onChange={(e) => setOffsetY(e.target.value)}
                          disabled={isInteractionLocked}
                          className="min-w-0 font-mono text-xs"
                        />
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        className="shrink-0 px-2 text-xs text-muted-foreground"
                        onClick={() => {
                          setOffsetX("0");
                          setOffsetY("0");
                        }}
                        disabled={isInteractionLocked || !hasNonZeroOffset}
                      >
                        {t("offsetReset")}
                      </Button>
                    </div>
                    <p className="text-[11px] leading-snug text-muted-foreground">
                      {t("offsetHint")}
                    </p>
                  </div>
                )}
              </div>

              {/* Target layers: auto vs manual */}
              <div className="space-y-2">
                <Label>{t("targetLayersLabel")}</Label>
                <div
                  className={cn(
                    "grid grid-cols-2 gap-1 border border-input bg-muted/40 p-0.5",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {(
                    [
                      { id: "auto", label: t("layerModeAuto") },
                      { id: "manual", label: t("layerModeManual") }
                    ] as const
                  ).map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={cn(
                        "min-w-0 truncate text-xs",
                        layerMode === item.id
                          ? "bg-background text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      onClick={() => setLayerMode(item.id)}
                      disabled={isInteractionLocked}
                    >
                      {item.label}
                    </Button>
                  ))}
                </div>

                {layerMode === "auto" ? (
                  <p className="text-[11px] leading-snug text-muted-foreground">
                    {voidMethod === "keepout"
                      ? t("layerAutoHintKeepout")
                      : t("layerAutoHintVoid")}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {activeSelectedLayers.length}
                      </Badge>
                      <div className="flex flex-wrap items-center gap-0.5">
                        {voidMethod === "keepout" && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="px-1.5 text-[11px]"
                            onClick={() => setSelectedKeepoutLayers(["ALL"])}
                            disabled={isInteractionLocked}
                          >
                            {t("selectAll")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="px-1.5 text-[11px]"
                          onClick={selectOuterLayers}
                          disabled={isInteractionLocked}
                        >
                          {t("selectOuter")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="px-1.5 text-[11px]"
                          onClick={selectInnerLayers}
                          disabled={isInteractionLocked}
                        >
                          {t("selectInner")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="px-1.5 text-[11px]"
                          onClick={selectPlaneLayers}
                          disabled={isInteractionLocked}
                        >
                          {t("selectPlanes")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="px-1.5 text-[11px] text-muted-foreground"
                          onClick={() =>
                            voidMethod === "keepout"
                              ? setSelectedKeepoutLayers([])
                              : setSelectedEtchLayers([])
                          }
                          disabled={isInteractionLocked}
                        >
                          {t("clearLayers")}
                        </Button>
                      </div>
                    </div>

                    <div
                      className={cn(
                        "flex flex-wrap gap-1.5 border border-border bg-muted/20 p-2",
                        SHADCN_PANEL_RADIUS
                      )}
                    >
                      {voidMethod === "keepout"
                        ? keepoutLayers.map((layer) => {
                            const checked = selectedKeepoutLayers.includes(layer.name);
                            return (
                              <button
                                key={layer.name}
                                type="button"
                                disabled={isInteractionLocked}
                                onClick={() => toggleKeepoutLayer(layer.name)}
                                className={cn(
                                  "inline-flex items-center gap-1 border px-2 py-1 text-xs font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  checked
                                    ? "border-primary bg-primary/12 text-primary"
                                    : "border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground",
                                  isInteractionLocked && "pointer-events-none opacity-50"
                                )}
                              >
                                <span>{layer.name}</span>
                                {layer.layerType === "PLANE" && (
                                  <span
                                    className={cn(
                                      "text-[10px]",
                                      checked
                                        ? "text-primary/80"
                                        : "text-muted-foreground"
                                    )}
                                  >
                                    P
                                  </span>
                                )}
                              </button>
                            );
                          })
                        : etchLayers.map((layer) => {
                            const checked = selectedEtchLayers.includes(layer.name);
                            const shpCount =
                              (layer.dynamicShapes || 0) + (layer.staticShapes || 0);
                            return (
                              <button
                                key={layer.name}
                                type="button"
                                disabled={isInteractionLocked}
                                onClick={() => toggleEtchLayer(layer.name)}
                                title={`Dynamic: ${layer.dynamicShapes}, Static: ${layer.staticShapes}`}
                                className={cn(
                                  "inline-flex items-center gap-1 border px-2 py-1 text-xs font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  checked
                                    ? "border-primary bg-primary/12 text-primary"
                                    : "border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground",
                                  isInteractionLocked && "pointer-events-none opacity-50"
                                )}
                              >
                                <span>{layer.name}</span>
                                {context && (
                                  <span
                                    className={cn(
                                      "font-mono text-[10px]",
                                      checked
                                        ? "text-primary/80"
                                        : "text-muted-foreground"
                                    )}
                                  >
                                    ({shpCount})
                                  </span>
                                )}
                              </button>
                            );
                          })}
                    </div>
                  </div>
                )}
              </div>

              {/* Net scope (Manual Void mode only) */}
              {voidMethod === "void" && (
                <div className="space-y-1.5">
                  <Label>{t("netScopeLabel")}</Label>
                  <div
                    className={cn(
                      "grid grid-cols-2 gap-1 border border-input bg-muted/40 p-0.5",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    {(
                      [
                        { id: "all", label: t("netScopeAll") },
                        { id: "same", label: t("netScopeSame") }
                      ] as const
                    ).map((item) => (
                      <Button
                        key={item.id}
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={cn(
                          "min-w-0 truncate text-xs",
                          netScope === item.id
                            ? "bg-background text-foreground shadow-xs hover:bg-background"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                        onClick={() => setNetScope(item.id)}
                        disabled={isInteractionLocked}
                      >
                        {item.label}
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              {/* Checkboxes strip */}
              <div
                className={cn(
                  "flex flex-wrap items-center gap-x-4 gap-y-2 border border-border bg-muted/20 px-3 py-2.5",
                  SHADCN_PANEL_RADIUS
                )}
              >
                {voidMethod === "keepout" && (
                  <>
                    <label
                      htmlFor="pcv-allow-pins"
                      title={t("allowPinsHint")}
                      className="flex cursor-pointer items-center gap-2 text-xs"
                    >
                      <Checkbox
                        id="pcv-allow-pins"
                        checked={allowPins}
                        onCheckedChange={(v) => setAllowPins(Boolean(v))}
                        disabled={isInteractionLocked}
                      />
                      <span>{t("allowPinsShort")}</span>
                    </label>
                    <label
                      htmlFor="pcv-allow-vias"
                      title={t("allowViasHint")}
                      className="flex cursor-pointer items-center gap-2 text-xs"
                    >
                      <Checkbox
                        id="pcv-allow-vias"
                        checked={allowVias}
                        onCheckedChange={(v) => setAllowVias(Boolean(v))}
                        disabled={isInteractionLocked}
                      />
                      <span>{t("allowViasShort")}</span>
                    </label>
                    <label
                      htmlFor="pcv-allow-routes"
                      title={t("allowRoutesHint")}
                      className="flex cursor-pointer items-center gap-2 text-xs"
                    >
                      <Checkbox
                        id="pcv-allow-routes"
                        checked={allowRoutes}
                        onCheckedChange={(v) => setAllowRoutes(Boolean(v))}
                        disabled={isInteractionLocked}
                      />
                      <span>{t("allowRoutesShort")}</span>
                    </label>
                  </>
                )}

                <label
                  htmlFor="pcv-skip-existing"
                  title={t("skipExistingHint")}
                  className="flex cursor-pointer items-center gap-2 text-xs"
                >
                  <Checkbox
                    id="pcv-skip-existing"
                    checked={skipExisting}
                    onCheckedChange={(v) => setSkipExisting(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>{t("skipExistingShort")}</span>
                </label>

                <label
                  htmlFor="pcv-auto-update"
                  title={t("autoUpdateHint")}
                  className="flex cursor-pointer items-center gap-2 text-xs"
                >
                  <Checkbox
                    id="pcv-auto-update"
                    checked={autoUpdateShape}
                    onCheckedChange={(v) => setAutoUpdateShape(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>{t("autoUpdateShort")}</span>
                </label>
              </div>
            </div>

            {/* Interactive Pick / Box-Select Tab */}
            <TabsContent value="pick" className="mt-4 space-y-3">
              <Button
                type="button"
                className="w-full"
                onClick={() => void handleStartPick()}
                disabled={isInteractionLocked || manualLayersEmpty}
              >
                <IconPlaceholder
                  lucide="MousePointerClick"
                  hugeicons="Cursor01Icon"
                  remixicon="RiCursorLine"
                />
                {t("startPickButton")}
              </Button>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("pickTipCompact")}
              </p>
            </TabsContent>

            {/* Apply to Current Selection Tab */}
            <TabsContent value="selected" className="mt-4 space-y-3">
              <div
                className={cn(
                  "flex items-center justify-between gap-2 border border-border bg-muted/20 px-3 py-2 text-xs",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <span className="min-w-0 text-muted-foreground">
                  {context
                    ? t("selectedInfo", { count: context.selectedPinCount })
                    : t("selectedRefreshTip")}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {context && (
                    <Badge variant="outline" className="font-mono">
                      {context.selectedPinCount}
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title={loadingContext ? t("refreshing") : t("refreshBoard")}
                    onClick={() => void handleLoadContext(false)}
                    disabled={isInteractionLocked || loadingContext}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRefreshLine"
                      className={cn("size-3", loadingContext && "animate-spin")}
                    />
                  </Button>
                </div>
              </div>

              <Button
                type="button"
                className="w-full"
                onClick={() => void handleApplySelected()}
                disabled={isInteractionLocked || manualLayersEmpty}
              >
                <IconPlaceholder
                  lucide="Zap"
                  hugeicons="ZapIcon"
                  remixicon="RiFlashlightLine"
                />
                {t("applySelectedButton")}
              </Button>

              {lastResult && (
                <div
                  className={cn(
                    "space-y-2 border border-border bg-muted/20 p-3",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {t("resultTitle")}
                    </span>
                    {lastResult.voidMethod === "void" && (
                      <Badge variant="secondary" className="font-mono text-[11px]">
                        {t("shapesModifiedBadge", { count: lastResult.shapesModified })}
                      </Badge>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div
                      className={cn(
                        "border border-border bg-background px-2.5 py-2",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="text-[11px] text-muted-foreground">
                        {t("statPins")}
                      </div>
                      <div className="font-mono text-sm font-semibold text-foreground">
                        {lastResult.pinsProcessed}
                      </div>
                    </div>
                    <div
                      className={cn(
                        "border border-border bg-background px-2.5 py-2",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="text-[11px] text-muted-foreground">
                        {lastResult.voidMethod === "keepout"
                          ? t("statKeepouts")
                          : t("statVoided")}
                      </div>
                      <div className="font-mono text-sm font-semibold text-primary">
                        {lastResult.voidMethod === "keepout"
                          ? lastResult.keepoutsCreated
                          : lastResult.cornersVoided}
                      </div>
                    </div>
                    <div
                      className={cn(
                        "border border-border bg-background px-2.5 py-2",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="text-[11px] text-muted-foreground">
                        {t("statSkipped")}
                      </div>
                      <div className="font-mono text-sm font-semibold text-foreground">
                        {lastResult.cornersSkipped}
                      </div>
                    </div>
                    <div
                      className={cn(
                        "border border-border bg-background px-2.5 py-2",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="text-[11px] text-muted-foreground">
                        {t("statNoCopper")}
                      </div>
                      <div className="font-mono text-sm font-semibold text-foreground">
                        {lastResult.cornersNoCopper}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
