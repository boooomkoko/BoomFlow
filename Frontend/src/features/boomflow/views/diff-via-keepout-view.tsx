import { useCallback, useEffect, useMemo, useState } from "react";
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
import { ScrollArea } from "@/components/ui/scroll-area";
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
  DiffViaKeepoutBatchResult,
  DiffViaKeepoutContext,
  DiffViaKeepoutLayer
} from "@/features/boomflow/types";
import { toFiniteNumber } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

const FALLBACK_LAYERS: DiffViaKeepoutLayer[] = [
  { name: "ALL", isEtch: false, layerType: "ALL" },
  { name: "TOP", isEtch: true, layerType: "CONDUCTOR" },
  { name: "BOTTOM", isEtch: true, layerType: "CONDUCTOR" }
];

const EXPAND_PRESETS_MIL = [4, 6, 8, 10, 12];
const EXPAND_PRESETS_MM = [0.1, 0.15, 0.2, 0.25, 0.3];

function CapsuleSchematicPreview({
  expandDisplay,
  unit,
  title,
  formula
}: {
  expandDisplay: string;
  unit: "mil" | "mm";
  title: string;
  formula: string;
}) {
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
          {formula}
        </Badge>
      </div>
      <svg
        viewBox="0 0 320 88"
        className="h-20 w-full select-none"
        role="img"
        aria-label={title}
      >
        <rect
          x="4"
          y="4"
          width="312"
          height="80"
          rx="8"
          className="fill-muted/40 stroke-border"
          strokeWidth="1"
        />
        <rect
          x="40"
          y="14"
          width="192"
          height="58"
          rx="29"
          className="fill-primary/12 stroke-primary"
          strokeWidth="1.75"
          strokeDasharray="5 3"
        />
        <line
          x1="82"
          y1="43"
          x2="190"
          y2="43"
          className="stroke-muted-foreground/50"
          strokeWidth="1"
          strokeDasharray="3 3"
        />
        <circle
          cx="82"
          cy="43"
          r="16"
          className="fill-background stroke-foreground/80"
          strokeWidth="2"
        />
        <circle
          cx="82"
          cy="43"
          r="6.5"
          className="fill-muted-foreground/25 stroke-foreground/70"
          strokeWidth="1.25"
        />
        <text
          x="82"
          y="46.5"
          textAnchor="middle"
          className="fill-foreground text-[9px] font-semibold"
        >
          P
        </text>
        <circle
          cx="190"
          cy="43"
          r="16"
          className="fill-background stroke-foreground/80"
          strokeWidth="2"
        />
        <circle
          cx="190"
          cy="43"
          r="6.5"
          className="fill-muted-foreground/25 stroke-foreground/70"
          strokeWidth="1.25"
        />
        <text
          x="190"
          y="46.5"
          textAnchor="middle"
          className="fill-foreground text-[9px] font-semibold"
        >
          N
        </text>
        <line
          x1="190"
          y1="27"
          x2="190"
          y2="14"
          className="stroke-primary"
          strokeWidth="1.5"
        />
        <line
          x1="186"
          y1="14"
          x2="194"
          y2="14"
          className="stroke-primary"
          strokeWidth="1.25"
        />
        <line
          x1="186"
          y1="27"
          x2="194"
          y2="27"
          className="stroke-primary"
          strokeWidth="1.25"
        />
        <line
          x1="194"
          y1="20.5"
          x2="242"
          y2="20.5"
          className="stroke-primary/60"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
        <text
          x="246"
          y="24"
          className="fill-primary font-mono text-[10px] font-semibold"
        >
          +{expandDisplay} {unit}
        </text>
        <text
          x="136"
          y="80"
          textAnchor="middle"
          className="fill-muted-foreground font-mono text-[8.5px]"
        >
          ROUTE KEEPOUT (vias_allowed / routes_allowed)
        </text>
      </svg>
    </div>
  );
}

export function DiffViaKeepoutView() {
  const { t } = useTranslation("diff-via-keepout");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [mode, setMode] = useState<"pick" | "batch">("pick");
  const [unit, setUnit] = useState<"mil" | "mm">("mil");
  const [expandValue, setExpandValue] = useState("6");
  const [maxPitch, setMaxPitch] = useState("60");
  const [selectedLayers, setSelectedLayers] = useState<string[]>(["ALL"]);
  const [allowVias, setAllowVias] = useState(true);
  const [allowRoutes, setAllowRoutes] = useState(true);
  const [autoUpdateShape, setAutoUpdateShape] = useState(true);
  const [skipExisting, setSkipExisting] = useState(true);

  const [context, setContext] = useState<DiffViaKeepoutContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);

  const [diffPairScope, setDiffPairScope] = useState<"all" | "custom">("all");
  const [diffPairSearch, setDiffPairSearch] = useState("");
  const [selectedDiffPairs, setSelectedDiffPairs] = useState<string[]>([]);
  const [lastBatchResult, setLastBatchResult] =
    useState<DiffViaKeepoutBatchResult | null>(null);

  const isInteractionLocked = busy || !bridgeAvailable;

  const availableLayers = useMemo<DiffViaKeepoutLayer[]>(() => {
    if (context?.layers && context.layers.length > 0) {
      return context.layers;
    }
    return FALLBACK_LAYERS;
  }, [context]);

  const filteredDiffPairs = useMemo(() => {
    const list = context?.diffPairs ?? [];
    const q = diffPairSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (dp) =>
        dp.name.toLowerCase().includes(q) ||
        dp.net1.toLowerCase().includes(q) ||
        dp.net2.toLowerCase().includes(q)
    );
  }, [context, diffPairSearch]);

  const handleLoadContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        if (!silent) toast.error(t("bridgeNotAvailable"));
        return;
      }
      setLoadingContext(true);
      try {
        const res = await boomflowApi.diffViaKeepoutGetContext();
        setContext(res);
        // Sync selected layers against available board layers
        if (res.layers && res.layers.length > 0) {
          const validNames = new Set(res.layers.map((l) => l.name));
          setSelectedLayers((prev) => {
            const kept = prev.filter((name) => validNames.has(name));
            if (kept.length > 0) return kept;
            const innerPlanes = res.layers
              .filter((l) => l.layerType === "PLANE")
              .map((l) => l.name);
            if (innerPlanes.length > 0) return innerPlanes;
            return validNames.has("ALL") ? ["ALL"] : [res.layers[0].name];
          });
        }
        if (!silent) {
          toast.success(
            t("contextLoadedToast", { design: res.designName || "PCB" })
          );
        }
      } catch (err) {
        if (!silent) {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(t("contextFailedToast"), { description: msg });
        }
      } finally {
        setLoadingContext(false);
      }
    },
    [bridgeAvailable, t]
  );

  useEffect(() => {
    if (bridgeAvailable && !context) {
      void handleLoadContext(true);
    }
  }, [bridgeAvailable, context, handleLoadContext]);

  const handleUnitChange = useCallback(
    (nextUnit: "mil" | "mm") => {
      if (nextUnit === unit) return;
      const curExpand = toFiniteNumber(expandValue, unit === "mil" ? 6 : 0.15);
      const curPitch = toFiniteNumber(maxPitch, unit === "mil" ? 60 : 1.5);
      if (nextUnit === "mm") {
        setExpandValue((curExpand * 0.0254).toFixed(2));
        setMaxPitch((curPitch * 0.0254).toFixed(2));
      } else {
        setExpandValue((curExpand / 0.0254).toFixed(1));
        setMaxPitch((curPitch / 0.0254).toFixed(1));
      }
      setUnit(nextUnit);
    },
    [unit, expandValue, maxPitch]
  );

  const toggleLayer = useCallback((layerName: string) => {
    setSelectedLayers((prev) => {
      if (layerName === "ALL") {
        return prev.includes("ALL") ? [] : ["ALL"];
      }
      const withoutAll = prev.filter((l) => l !== "ALL");
      if (withoutAll.includes(layerName)) {
        return withoutAll.filter((l) => l !== layerName);
      }
      return [...withoutAll, layerName];
    });
  }, []);

  const selectInnerLayers = useCallback(() => {
    const inner = availableLayers
      .filter(
        (l) =>
          l.isEtch &&
          l.name.toUpperCase() !== "TOP" &&
          l.name.toUpperCase() !== "BOTTOM"
      )
      .map((l) => l.name);
    if (inner.length > 0) {
      setSelectedLayers(inner);
    } else {
      setSelectedLayers(["ALL"]);
    }
  }, [availableLayers]);

  const selectPlaneLayers = useCallback(() => {
    const planes = availableLayers
      .filter((l) => l.layerType === "PLANE")
      .map((l) => l.name);
    if (planes.length > 0) {
      setSelectedLayers(planes);
    } else {
      selectInnerLayers();
    }
  }, [availableLayers, selectInnerLayers]);

  const toggleDiffPair = useCallback((name: string) => {
    setSelectedDiffPairs((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]
    );
  }, []);

  const handleStartPick = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const expand = toFiniteNumber(expandValue, -1);
    if (expand < 0) {
      toast.error(t("invalidExpand"));
      return;
    }
    if (selectedLayers.length === 0) {
      toast.error(t("selectAtLeastOneLayer"));
      return;
    }

    const pickToastId = toast.info(t("pickStartedToast"), {
      description: t("pickStartedDetail")
    });

    const result = await runToolAction(() =>
      boomflowApi.diffViaKeepoutStartPick({
        expandValue: expand,
        unit,
        layers: selectedLayers,
        allowVias,
        allowRoutes,
        autoUpdateShape
      })
    );

    toast.dismiss(pickToastId);
    if (result.ok) {
      toast.success(t("pickCompletedToast"));
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [
    bridgeAvailable,
    expandValue,
    unit,
    selectedLayers,
    allowVias,
    allowRoutes,
    autoUpdateShape,
    runToolAction,
    t
  ]);

  const handleRunBatch = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const expand = toFiniteNumber(expandValue, -1);
    if (expand < 0) {
      toast.error(t("invalidExpand"));
      return;
    }
    const pitch = toFiniteNumber(maxPitch, -1);
    if (pitch <= 0) {
      toast.error(t("invalidMaxPitch"));
      return;
    }
    if (selectedLayers.length === 0) {
      toast.error(t("selectAtLeastOneLayer"));
      return;
    }
    if (diffPairScope === "custom" && selectedDiffPairs.length === 0) {
      toast.error(t("selectAtLeastOneDiffPair"));
      return;
    }

    toast.info(t("batchRunningToast"));
    const result = await runToolAction(() =>
      boomflowApi.diffViaKeepoutBatch({
        expandValue: expand,
        maxPitch: pitch,
        unit,
        layers: selectedLayers,
        allowVias,
        allowRoutes,
        autoUpdateShape,
        skipExisting,
        diffPairs: diffPairScope === "custom" ? selectedDiffPairs : undefined
      })
    );

    if (result.ok) {
      setLastBatchResult(result.data);
      if (result.data.shapesCreated > 0) {
        toast.success(
          t("batchSuccessToast", { created: result.data.shapesCreated })
        );
      } else {
        toast.info(
          t("batchEmptyToast", {
            matched: result.data.viaPairsMatched,
            skipped: result.data.shapesSkipped
          })
        );
      }
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [
    bridgeAvailable,
    expandValue,
    maxPitch,
    unit,
    selectedLayers,
    allowVias,
    allowRoutes,
    autoUpdateShape,
    skipExisting,
    diffPairScope,
    selectedDiffPairs,
    runToolAction,
    t
  ]);

  const expandPresets = unit === "mil" ? EXPAND_PRESETS_MIL : EXPAND_PRESETS_MM;
  const expandDisplay = Number.isFinite(Number(expandValue)) && expandValue !== ""
    ? expandValue
    : "0";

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

          {/* Single-row board context status with strict truncation */}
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
                    {t("layersCount", {
                      count: context.layers.filter((l) => l.isEtch).length
                    })}
                  </Badge>
                  <Badge variant="secondary">
                    {t("diffPairsCount", { count: context.diffPairCount })}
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
          {/* Inline schematic preview */}
          <CapsuleSchematicPreview
            expandDisplay={expandDisplay}
            unit={unit}
            title={t("schematicTitle")}
            formula={t("schematicFormula", { expand: expandDisplay, unit })}
          />

          {/* Mode switch: Pick vs Batch */}
          <Tabs
            value={mode}
            onValueChange={(val) => setMode(val as "pick" | "batch")}
            className="w-full min-w-0"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="pick">{t("modePick")}</TabsTrigger>
              <TabsTrigger value="batch">{t("modeBatch")}</TabsTrigger>
            </TabsList>

            {/* Shared parameters with official shadcn spacing */}
            <div className="mt-4 space-y-4">
              {/* Expand + Unit + Presets */}
              <div className="space-y-2">
                <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
                  <Label
                    htmlFor="dvk-expand"
                    className="whitespace-nowrap"
                  >
                    {t("expandClearance")}
                  </Label>
                  <Input
                    id="dvk-expand"
                    type="number"
                    step={unit === "mil" ? "0.5" : "0.05"}
                    min="0"
                    value={expandValue}
                    onChange={(e) => setExpandValue(e.target.value)}
                    disabled={isInteractionLocked}
                    className="min-w-0 font-mono"
                  />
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
                        size="sm"
                        className={cn(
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

                <div className="flex flex-wrap items-center gap-1.5">
                  {expandPresets.map((preset) => {
                    const active =
                      Math.abs(toFiniteNumber(expandValue, -1) - preset) <
                      0.001;
                    return (
                      <Button
                        key={preset}
                        type="button"
                        variant={active ? "secondary" : "outline"}
                        size="sm"
                        className="font-mono text-xs"
                        onClick={() => setExpandValue(String(preset))}
                        disabled={isInteractionLocked}
                      >
                        {preset} {unit}
                      </Button>
                    );
                  })}
                </div>
              </div>

              {/* Target ROUTE KEEPOUT layers */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Label>{t("targetLayers")}</Label>
                    <Badge variant="outline" className="font-mono text-xs">
                      {selectedLayers.length}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setSelectedLayers(["ALL"])}
                      disabled={isInteractionLocked}
                    >
                      {t("selectAll")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={selectInnerLayers}
                      disabled={isInteractionLocked}
                    >
                      {t("selectInner")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={selectPlaneLayers}
                      disabled={isInteractionLocked}
                    >
                      {t("selectPlanes")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      onClick={() => setSelectedLayers([])}
                      disabled={isInteractionLocked}
                    >
                      {t("clearLayers")}
                    </Button>
                  </div>
                </div>

                <div
                  className={cn(
                    "flex flex-wrap gap-2 border border-border bg-muted/20 p-2.5",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  {availableLayers.map((layer) => {
                    const checked = selectedLayers.includes(layer.name);
                    return (
                      <button
                        key={layer.name}
                        type="button"
                        disabled={isInteractionLocked}
                        onClick={() => toggleLayer(layer.name)}
                        className={cn(
                          "inline-flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium transition-colors",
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
                            PLANE
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Single-row keepout property checkboxes */}
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border border-border bg-muted/20 px-3 py-2.5",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <label
                  htmlFor="dvk-allow-vias"
                  title={t("allowViasHint")}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <Checkbox
                    id="dvk-allow-vias"
                    checked={allowVias}
                    onCheckedChange={(v) => setAllowVias(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>{t("allowViasShort", { defaultValue: "允许过孔" })}</span>
                </label>

                <label
                  htmlFor="dvk-allow-routes"
                  title={t("allowRoutesHint")}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <Checkbox
                    id="dvk-allow-routes"
                    checked={allowRoutes}
                    onCheckedChange={(v) => setAllowRoutes(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>
                    {t("allowRoutesShort", { defaultValue: "允许走线" })}
                  </span>
                </label>

                <label
                  htmlFor="dvk-auto-update"
                  title={t("autoUpdateShapeHint")}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <Checkbox
                    id="dvk-auto-update"
                    checked={autoUpdateShape}
                    onCheckedChange={(v) => setAutoUpdateShape(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>
                    {t("autoUpdateShapeShort", { defaultValue: "刷新铜皮" })}
                  </span>
                </label>
              </div>
            </div>

            {/* Pick Mode Tab Content */}
            <TabsContent value="pick" className="mt-4 space-y-3">
              <Button
                type="button"
                className="w-full"
                onClick={() => void handleStartPick()}
                disabled={isInteractionLocked || selectedLayers.length === 0}
              >
                <IconPlaceholder
                  lucide="MousePointerClick"
                  hugeicons="Cursor01Icon"
                  remixicon="RiCursorLine"
                />
                {t("startPickButton")}
              </Button>

              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("pickTipCompact", {
                  defaultValue:
                    "单击差分过孔自动配对，支持框选单对/多对；右键 Done 提交 / Oops 撤销 / Cancel 回滚。"
                })}
              </p>
            </TabsContent>

            {/* Batch Mode Tab Content */}
            <TabsContent value="batch" className="mt-4 space-y-4">
              {/* Max Pitch + Skip Existing aligned cleanly */}
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
                <div className="space-y-1.5">
                  <Label
                    htmlFor="dvk-max-pitch"
                    title={t("maxPairPitchHint")}
                  >
                    {t("maxPairPitch")} ({unit})
                  </Label>
                  <Input
                    id="dvk-max-pitch"
                    type="number"
                    step={unit === "mil" ? "5" : "0.1"}
                    min="0.1"
                    value={maxPitch}
                    onChange={(e) => setMaxPitch(e.target.value)}
                    disabled={isInteractionLocked}
                    className="w-full font-mono"
                  />
                </div>
                <label
                  htmlFor="dvk-skip-existing"
                  title={t("skipExistingHint")}
                  className={cn(
                    "flex h-9 shrink-0 cursor-pointer items-center gap-2 border border-border bg-muted/20 px-3 text-sm whitespace-nowrap",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <Checkbox
                    id="dvk-skip-existing"
                    checked={skipExisting}
                    onCheckedChange={(v) => setSkipExisting(Boolean(v))}
                    disabled={isInteractionLocked}
                  />
                  <span>{t("skipExisting")}</span>
                </label>
              </div>

              {/* Diff Pair Scope Filter */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label>{t("diffPairFilter")}</Label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant={diffPairScope === "all" ? "secondary" : "outline"}
                      size="sm"
                      onClick={() => setDiffPairScope("all")}
                      disabled={isInteractionLocked}
                    >
                      {t("diffPairFilterAll", {
                        count: context?.diffPairCount ?? 0
                      })}
                    </Button>
                    <Button
                      type="button"
                      variant={
                        diffPairScope === "custom" ? "secondary" : "outline"
                      }
                      size="sm"
                      onClick={() => setDiffPairScope("custom")}
                      disabled={
                        isInteractionLocked ||
                        (context?.diffPairs?.length ?? 0) === 0
                      }
                    >
                      {t("diffPairFilterCustom", {
                        selected: selectedDiffPairs.length,
                        total: context?.diffPairCount ?? 0
                      })}
                    </Button>
                  </div>
                </div>

                {context && context.diffPairCount === 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t("noDiffPairsFound")}
                  </p>
                )}

                {diffPairScope === "custom" &&
                  context &&
                  context.diffPairs.length > 0 && (
                    <div
                      className={cn(
                        "space-y-2 border border-border bg-muted/20 p-3",
                        SHADCN_PANEL_RADIUS
                      )}
                    >
                      <div className="space-y-1.5">
                        <Input
                          placeholder={t("searchDiffPairs")}
                          value={diffPairSearch}
                          onChange={(e) => setDiffPairSearch(e.target.value)}
                          className="w-full min-w-0"
                          disabled={isInteractionLocked}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            {selectedDiffPairs.length} / {filteredDiffPairs.length}
                          </span>
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() =>
                                setSelectedDiffPairs(
                                  filteredDiffPairs.map((dp) => dp.name)
                                )
                              }
                              disabled={isInteractionLocked}
                            >
                              {t("selectAllPairs")}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="text-muted-foreground"
                              onClick={() => setSelectedDiffPairs([])}
                              disabled={isInteractionLocked}
                            >
                              {t("clearPairs")}
                            </Button>
                          </div>
                        </div>
                      </div>

                      <ScrollArea className="h-[clamp(144px,26vh,360px)] pr-2">
                        <div className="space-y-1">
                          {filteredDiffPairs.map((dp) => {
                            const checked = selectedDiffPairs.includes(dp.name);
                            const pairViaHint = Math.min(
                              dp.viaCount1,
                              dp.viaCount2
                            );
                            return (
                              <label
                                key={dp.name}
                                className={cn(
                                  "grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-2 py-1.5 text-xs hover:bg-accent/60",
                                  SHADCN_ITEM_RADIUS,
                                  checked && "bg-accent/40"
                                )}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <Checkbox
                                    checked={checked}
                                    onCheckedChange={() =>
                                      toggleDiffPair(dp.name)
                                    }
                                    disabled={isInteractionLocked}
                                  />
                                  <div className="min-w-0 truncate">
                                    <span className="font-medium">
                                      {dp.name}
                                    </span>
                                    <span className="ml-1.5 text-muted-foreground">
                                      {dp.net1} / {dp.net2}
                                    </span>
                                  </div>
                                </div>
                                <Badge
                                  variant="outline"
                                  className="shrink-0 font-mono text-[10px]"
                                >
                                  {pairViaHint} via
                                </Badge>
                              </label>
                            );
                          })}
                        </div>
                      </ScrollArea>
                    </div>
                  )}
              </div>

              <Button
                type="button"
                className="w-full"
                onClick={() => void handleRunBatch()}
                disabled={isInteractionLocked || selectedLayers.length === 0}
              >
                <IconPlaceholder
                  lucide="Zap"
                  hugeicons="ZapIcon"
                  remixicon="RiFlashlightLine"
                />
                {t("runBatchButton")}
              </Button>

              {lastBatchResult && (
                <div
                  className={cn(
                    "grid grid-cols-4 gap-2 border border-border bg-muted/25 p-2.5",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <div
                    className={cn(
                      "border border-border bg-background px-2 py-1.5 text-center",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="text-[11px] text-muted-foreground">
                      {t("statScanned")}
                    </div>
                    <div className="font-mono text-sm font-semibold">
                      {lastBatchResult.diffPairsScanned}
                    </div>
                  </div>
                  <div
                    className={cn(
                      "border border-border bg-background px-2 py-1.5 text-center",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="text-[11px] text-muted-foreground">
                      {t("statMatched")}
                    </div>
                    <div className="font-mono text-sm font-semibold">
                      {lastBatchResult.viaPairsMatched}
                    </div>
                  </div>
                  <div
                    className={cn(
                      "border border-border bg-background px-2 py-1.5 text-center",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="text-[11px] text-muted-foreground">
                      {t("statCreated")}
                    </div>
                    <div className="font-mono text-sm font-semibold text-primary">
                      {lastBatchResult.shapesCreated}
                    </div>
                  </div>
                  <div
                    className={cn(
                      "border border-border bg-background px-2 py-1.5 text-center",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="text-[11px] text-muted-foreground">
                      {t("statSkipped")}
                    </div>
                    <div className="font-mono text-sm font-semibold">
                      {lastBatchResult.shapesSkipped}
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
