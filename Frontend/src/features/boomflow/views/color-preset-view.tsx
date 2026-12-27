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
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import {
  adaptColorThemeAsset,
  usePluginSlotAssets,
  type PluginColorThemeModel
} from "@/features/boomflow/hooks/use-plugin-slot-assets";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type {
  BuiltinColorPresetId,
  ColorPresetContext,
  SavedCustomColorPreset
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const STORAGE_KEY = "boomflow-custom-color-presets-v1";

interface BuiltinPresetMeta {
  id: BuiltinColorPresetId;
  // Authentic Allegro 192-palette RGB approximations: [TOP, BOTTOM, IN1, IN2, SILK, GND]
  swatches: [string, string, string, string, string, string];
  defaultGndIndex: number;
}

const BUILTIN_PRESETS: BuiltinPresetMeta[] = [
  {
    id: "ad",
    // Live axlColorGet: TOP=21, BOT=28, IN1=22, IN2=25, SILK=17, OUTLINE=65
    swatches: ["#D80515", "#0070DF", "#E28012", "#00A200", "#FFFF00", "#FF00FF"],
    defaultGndIndex: 34
  },
  {
    id: "kicad",
    // Live axlColorGet: TOP=37, BOT=44, IN1=25, IN2=38, SILK=71, OUTLINE=55
    swatches: ["#FC4E5A", "#3398FF", "#00A200", "#EF9B3F", "#FFFF8C", "#F0F000"],
    defaultGndIndex: 34
  },
  {
    id: "lceda",
    // Live axlColorGet: TOP=1, BOT=44, IN1=42, IN2=38, SILK=55, OUTLINE=47
    swatches: ["#FF0000", "#3398FF", "#00D79B", "#EF9B3F", "#F0F000", "#F200F2"],
    defaultGndIndex: 34
  },
  {
    id: "pads-green",
    // Live axlColorGet: TOP=41, BOT=21, IN1=43, IN2=38, SILK=82, OUTLINE=66
    swatches: ["#00DD00", "#D80515", "#01C0E9", "#EF9B3F", "#FFFFFF", "#D9D9D9"],
    defaultGndIndex: 34
  },
  {
    id: "pads-red",
    // Live axlColorGet: TOP=21, BOT=41, IN1=43, IN2=36, SILK=82, OUTLINE=39
    swatches: ["#D80515", "#00DD00", "#01C0E9", "#CA856A", "#FFFFFF", "#D7D700"],
    defaultGndIndex: 34
  },
  {
    id: "allegro-soft",
    // Live axlColorGet: TOP=58, BOT=60, IN1=53, IN2=54, SILK=82, OUTLINE=71
    swatches: ["#00F4B1", "#62B0FE", "#FC7A84", "#F2B068", "#FFFFFF", "#FFFF8C"],
    defaultGndIndex: 34
  }
];

function loadSavedPresets(): SavedCustomColorPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedCustomColorPreset =>
        Boolean(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.entries === "string" &&
        Array.isArray(item.swatches)
    );
  } catch {
    return [];
  }
}

function persistSavedPresets(list: SavedCustomColorPreset[]) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Ignore quota errors
  }
}

function SwatchStrip({
  swatches,
  labels
}: {
  swatches: string[];
  labels: string[];
}) {
  return (
    <div
      className={cn(
        "inline-flex shrink-0 items-center gap-1 border border-border/70 bg-neutral-950 px-1.5 py-1",
        SHADCN_CONTROL_RADIUS
      )}
    >
      {swatches.slice(0, 6).map((hex, i) => (
        <span
          key={`${hex}-${i}`}
          title={`${labels[i] ?? `L${i + 1}`}: ${hex}`}
          className="size-3 rounded-full ring-1 ring-white/15"
          style={{ backgroundColor: hex }}
        />
      ))}
    </div>
  );
}

export function ColorPresetView() {
  const { t } = useTranslation("color-preset");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [activeTab, setActiveTab] = useState<"builtin" | "custom">("builtin");
  const [selectedPreset, setSelectedPreset] =
    useState<BuiltinColorPresetId>("ad");
  const [highlightGnd, setHighlightGnd] = useState(true);
  const [resetPalette, setResetPalette] = useState(true);
  const [globalPct, setGlobalPct] = useState(70);
  const [shapePct, setShapePct] = useState(30);

  const [context, setContext] = useState<ColorPresetContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);
  const [hasBackup, setHasBackup] = useState(false);

  const [customPresets, setCustomPresets] = useState<SavedCustomColorPreset[]>(
    () => loadSavedPresets()
  );
  const [customName, setCustomName] = useState("");
  const [capturing, setCapturing] = useState(false);

  const { assets: rawColorThemeAssets } = usePluginSlotAssets("colorTheme");
  const pluginColorThemes = useMemo(
    () =>
      rawColorThemeAssets
        .map(adaptColorThemeAsset)
        .filter((item): item is PluginColorThemeModel => item !== null),
    [rawColorThemeAssets]
  );

  const isInteractionLocked = busy || !bridgeAvailable;

  const swatchLabels = [
    t("swatchLabels.top"),
    t("swatchLabels.bottom"),
    t("swatchLabels.inner1"),
    t("swatchLabels.inner2"),
    t("swatchLabels.silk"),
    t("swatchLabels.gnd")
  ];

  const handleLoadContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        if (!silent) toast.error(t("bridgeNotAvailable"));
        return;
      }
      setLoadingContext(true);
      try {
        const res = await boomflowApi.colorPresetGetContext();
        setContext(res);
        setHasBackup(Boolean(res.hasBackup));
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

  const handleApplyPreset = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const meta = BUILTIN_PRESETS.find((p) => p.id === selectedPreset);
    const transparencyGlobal = Math.round((globalPct * 255) / 100);
    const transparencyShape = Math.round((shapePct * 255) / 100);
    const result = await runToolAction(() =>
      boomflowApi.colorPresetApply({
        presetId: selectedPreset,
        highlightGnd,
        gndColor: meta?.defaultGndIndex ?? 34,
        transparencyGlobal,
        transparencyShape,
        resetPalette
      })
    );
    if (result.ok) {
      setHasBackup(Boolean(result.data.hasBackup));
      toast.success(
        t("applySuccessToast", { layers: result.data.layersUpdated }),
        result.data.gndNetsColored > 0
          ? {
              description: t("applySuccessWithGnd", {
                gnd: result.data.gndNetsColored
              })
            }
          : undefined
      );
      return;
    }
    toast.error(t("applyFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [
    bridgeAvailable,
    selectedPreset,
    highlightGnd,
    globalPct,
    shapePct,
    resetPalette,
    runToolAction,
    t
  ]);

  const handleRestoreBackup = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const result = await runToolAction(() =>
      boomflowApi.colorPresetRestoreBackup()
    );
    if (result.ok) {
      toast.success(
        t("restoreSuccessToast", { layers: result.data.layersRestored })
      );
      return;
    }
    toast.error(t("restoreFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [bridgeAvailable, runToolAction, t]);

  const handleCaptureBoard = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    setCapturing(true);
    try {
      const res = await boomflowApi.colorPresetCaptureBoard();
      const trimmedName =
        customName.trim() ||
        `${res.designName || "PCB"} (${new Date().toLocaleDateString()})`;
      const entry: SavedCustomColorPreset = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: trimmedName,
        sourceDesign: res.designName || "unnamed.brd",
        layerCount: res.layerCount,
        entries: res.entries,
        swatches: res.swatches,
        transparencyGlobal: res.transparencyGlobal,
        transparencyShape: res.transparencyShape,
        createdAt: Date.now()
      };
      const next = [entry, ...customPresets];
      setCustomPresets(next);
      persistSavedPresets(next);
      setCustomName("");
      toast.success(t("captureSuccessToast", { name: trimmedName }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t("captureFailedToast"), { description: msg });
    } finally {
      setCapturing(false);
    }
  }, [bridgeAvailable, customName, customPresets, t]);

  const handleApplyCustom = useCallback(
    async (preset: SavedCustomColorPreset) => {
      if (!bridgeAvailable) {
        toast.error(t("bridgeNotAvailable"));
        return;
      }
      const result = await runToolAction(() =>
        boomflowApi.colorPresetApplyCustom({
          entries: preset.entries,
          transparencyGlobal: preset.transparencyGlobal,
          transparencyShape: preset.transparencyShape
        })
      );
      if (result.ok) {
        setHasBackup(Boolean(result.data.hasBackup));
        toast.success(
          t("applySuccessToast", { layers: result.data.layersUpdated })
        );
        return;
      }
      toast.error(t("applyFailedToast"), {
        description: result.error.detail || result.error.message
      });
    },
    [bridgeAvailable, runToolAction, t]
  );

  const handleApplyPluginTheme = useCallback(
    async (theme: PluginColorThemeModel) => {
      if (!bridgeAvailable) {
        toast.error(t("bridgeNotAvailable"));
        return;
      }
      const transparencyGlobal = Math.round((globalPct * 255) / 100);
      const transparencyShape = Math.round((shapePct * 255) / 100);
      const result = await runToolAction(() =>
        boomflowApi.colorPresetApplyCustom({
          entries: theme.entries,
          transparencyGlobal,
          transparencyShape
        })
      );
      if (result.ok) {
        setHasBackup(Boolean(result.data.hasBackup));
        toast.success(
          t("applySuccessToast", { layers: result.data.layersUpdated }),
          { description: `${theme.name} (${theme.pluginId})` }
        );
        return;
      }
      toast.error(t("applyFailedToast"), {
        description: result.error.detail || result.error.message
      });
    },
    [bridgeAvailable, globalPct, shapePct, runToolAction, t]
  );

  const handleDeleteCustom = useCallback(
    (preset: SavedCustomColorPreset) => {
      const next = customPresets.filter((item) => item.id !== preset.id);
      setCustomPresets(next);
      persistSavedPresets(next);
      toast.info(t("deletedToast", { name: preset.name }));
    },
    [customPresets, t]
  );

  const footerActions =
    activeTab === "builtin" ? (
      <div className="flex items-center gap-2">
        <Button
          type="button"
          className="flex-1"
          onClick={() => void handleApplyPreset()}
          disabled={isInteractionLocked}
        >
          <IconPlaceholder
            lucide="Palette"
            hugeicons="PaintBoardIcon"
            remixicon="RiPaletteLine"
          />
          {t("applyButton")}
        </Button>
        {hasBackup ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleRestoreBackup()}
            disabled={isInteractionLocked}
          >
            <IconPlaceholder
              lucide="Undo2"
              hugeicons="UndoIcon"
              remixicon="RiArrowGoBackLine"
              className="size-4"
            />
            {t("restoreButton")}
          </Button>
        ) : null}
      </div>
    ) : hasBackup ? (
      <Button
        type="button"
        variant="outline"
        className="w-full"
        onClick={() => void handleRestoreBackup()}
        disabled={isInteractionLocked}
      >
        <IconPlaceholder
          lucide="Undo2"
          hugeicons="UndoIcon"
          remixicon="RiArrowGoBackLine"
          className="size-4"
        />
        {t("restoreButton")}
      </Button>
    ) : null;

  return (
    <ToolActionLayout contentClassName="space-y-4" actions={footerActions}>
      <Card className="w-full min-w-0 overflow-hidden">
        <CardHeader className="space-y-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <CardTitle className="truncate">{t("title")}</CardTitle>
            <div className="flex shrink-0 items-center gap-1.5">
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
                    {t("layerCountBadge", { count: context.layerCount })}
                  </Badge>
                  <Badge variant="secondary">
                    {t("gndCountBadge", { count: context.gndNetCount })}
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
          <Tabs
            value={activeTab}
            onValueChange={(val) => setActiveTab(val as "builtin" | "custom")}
            className="w-full min-w-0"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="builtin">{t("tabBuiltin")}</TabsTrigger>
              <TabsTrigger value="custom">{t("tabCustom")}</TabsTrigger>
            </TabsList>

            <TabsContent value="builtin" className="mt-4 space-y-4">
              {/* 5 authentic built-in color schemes with dark PCB swatch strips */}
              <div className="space-y-2" role="radiogroup" aria-label={t("tabBuiltin")}>
                {BUILTIN_PRESETS.map((preset) => {
                  const selected = selectedPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setSelectedPreset(preset.id)}
                      className={cn(
                        "grid w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border px-3 py-2.5 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
                        SHADCN_ITEM_RADIUS,
                        selected
                          ? "border-primary bg-primary/5"
                          : "border-border bg-card hover:border-foreground/20 hover:bg-accent/40"
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {t(`presets.${preset.id}.name`)}
                          </span>
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {t(`presets.${preset.id}.desc`)}
                        </div>
                      </div>
                      <SwatchStrip
                        swatches={preset.swatches}
                        labels={swatchLabels}
                      />
                    </button>
                  );
                })}
              </div>

              {pluginColorThemes.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      插件配色包
                    </span>
                    <Badge variant="secondary">{pluginColorThemes.length}</Badge>
                  </div>
                  <div className="space-y-2">
                    {pluginColorThemes.map((theme) => (
                      <div
                        key={theme.assetKey}
                        className={cn(
                          "space-y-2 border border-border bg-card p-3",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">
                                {theme.name}
                              </span>
                              <Badge variant="secondary" className="shrink-0">
                                插件
                              </Badge>
                            </div>
                            <div className="truncate text-xs text-muted-foreground">
                              {theme.pluginId} v{theme.pluginVersion} · {theme.layerCount} 层
                            </div>
                          </div>
                          <SwatchStrip
                            swatches={theme.swatches}
                            labels={swatchLabels}
                          />
                        </div>
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => void handleApplyPluginTheme(theme)}
                            disabled={isInteractionLocked}
                          >
                            {t("applyCustom")}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Display & GND Options */}
              <div
                className={cn(
                  "space-y-3 border border-border bg-muted/20 p-3",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <label
                    htmlFor="cp-gnd"
                    title={t("highlightGndHint")}
                    className="flex cursor-pointer items-center gap-2 text-sm"
                  >
                    <Checkbox
                      id="cp-gnd"
                      checked={highlightGnd}
                      onCheckedChange={(v) => setHighlightGnd(Boolean(v))}
                      disabled={isInteractionLocked}
                    />
                    <span>{t("highlightGnd")}</span>
                  </label>

                  <label
                    htmlFor="cp-reset"
                    title={t("resetPaletteHint")}
                    className="flex cursor-pointer items-center gap-2 text-sm"
                  >
                    <Checkbox
                      id="cp-reset"
                      checked={resetPalette}
                      onCheckedChange={(v) => setResetPalette(Boolean(v))}
                      disabled={isInteractionLocked}
                    />
                    <span>{t("resetPalette")}</span>
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-1">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <Label className="text-xs text-muted-foreground">
                        {t("globalAlpha")}
                      </Label>
                      <span className="font-mono tabular-nums text-foreground">
                        {globalPct}%
                      </span>
                    </div>
                    <Slider
                      value={[globalPct]}
                      min={15}
                      max={100}
                      step={1}
                      onValueChange={(vals) =>
                        setGlobalPct(vals[0] ?? 70)
                      }
                      disabled={isInteractionLocked}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <Label className="text-xs text-muted-foreground">
                        {t("shapeAlpha")}
                      </Label>
                      <span className="font-mono tabular-nums text-foreground">
                        {shapePct}%
                      </span>
                    </div>
                    <Slider
                      value={[shapePct]}
                      min={10}
                      max={100}
                      step={1}
                      onValueChange={(vals) =>
                        setShapePct(vals[0] ?? 30)
                      }
                      disabled={isInteractionLocked}
                    />
                  </div>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("lastBackupNote")}
              </p>
            </TabsContent>

            <TabsContent value="custom" className="mt-4 space-y-4">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                <Input
                  placeholder={t("customNamePlaceholder")}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  disabled={isInteractionLocked || capturing}
                  className="min-w-0"
                />
                <Button
                  type="button"
                  onClick={() => void handleCaptureBoard()}
                  disabled={isInteractionLocked || capturing}
                >
                  <IconPlaceholder
                    lucide="Pipette"
                    hugeicons="ColorPickerIcon"
                    remixicon="RiSipLine"
                    className="size-4"
                  />
                  {capturing ? t("capturing") : t("captureButton")}
                </Button>
              </div>

              {customPresets.length === 0 ? (
                <div
                  className={cn(
                    "border border-dashed border-border bg-muted/20 px-4 py-8 text-center",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <p className="text-sm font-medium text-foreground">
                    {t("customEmptyTitle")}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {t("customEmptyHint")}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {customPresets.map((preset) => (
                    <div
                      key={preset.id}
                      className={cn(
                        "space-y-2 border border-border bg-card p-3",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-foreground">
                            {preset.name}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">
                            {t("customLayersMeta", {
                              count: preset.layerCount,
                              design: preset.sourceDesign
                            })}
                          </div>
                        </div>
                        <SwatchStrip
                          swatches={preset.swatches}
                          labels={swatchLabels}
                        />
                      </div>
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => handleDeleteCustom(preset)}
                        >
                          {t("deleteCustom")}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleApplyCustom(preset)}
                          disabled={isInteractionLocked}
                        >
                          {t("applyCustom")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </ToolActionLayout>
  );
}
