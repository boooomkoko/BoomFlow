import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { TooltipProvider } from "@/components/ui/tooltip";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import type { DcIrHotspot, DcIrViaResult } from "@/features/boomflow/generated";
import { useResponsiveWide } from "@/features/boomflow/hooks/use-responsive-wide";
import { useAppStore } from "@/features/boomflow/store";
import {
  useDcIrStore,
  type DcIrScaleMode,
  type DcIrSourceMode,
  type DcIrViewMode
} from "@/features/boomflow/stores/dc-ir-store";
import { cn } from "@/lib/utils";

import {
  DC_IR_COLORMAPS,
  decodeBase64ToFloat32,
  decodeBase64ToUint8,
  type DcIrColormapId,
  type DcIrFieldMode,
  type DecodedLayerField
} from "./dc-ir-colormaps";
import { buildDcIrHtmlReport } from "./dc-ir-html-exporter";
import { DcIrResultsPanel } from "./dc-ir-results-panel";
import { DcIrSetupPanel } from "./dc-ir-setup-panel";
import { DcIrViewport2d } from "./dc-ir-viewport-2d";
import { DcIrViewport3d } from "./dc-ir-viewport-3d";

function extractErrMsg(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { message?: string; detail?: string } }).meta;
    if (meta?.message && meta?.detail && meta.detail !== meta.message) {
      return `${meta.message} (${meta.detail})`;
    }
    if (meta?.message) return meta.message;
    if (meta?.detail) return meta.detail;
  }
  return err instanceof Error ? err.message : String(err);
}

export function DcIrView() {
  const { t } = useTranslation("dc-ir");
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));

  const sourceMode = useDcIrStore((s) => s.sourceMode);
  const demos = useDcIrStore((s) => s.demos);
  const selectedDemoId = useDcIrStore((s) => s.selectedDemoId);
  const boardContext = useDcIrStore((s) => s.boardContext);
  const selectedNetName = useDcIrStore((s) => s.selectedNetName);
  const geometry = useDcIrStore((s) => s.geometry);
  const terminals = useDcIrStore((s) => s.terminals);
  const solverOptions = useDcIrStore((s) => s.solverOptions);
  const result = useDcIrStore((s) => s.result);
  const baseline = useDcIrStore((s) => s.baseline);

  const viewMode = useDcIrStore((s) => s.viewMode);
  const fieldMode = useDcIrStore((s) => s.fieldMode);
  const scaleMode = useDcIrStore((s) => s.scaleMode);
  const colormap = useDcIrStore((s) => s.colormap);
  const explodeFactor = useDcIrStore((s) => s.explodeFactor);
  const reliefScale = useDcIrStore((s) => s.reliefScale);
  const showStreamlines = useDcIrStore((s) => s.showStreamlines);
  const showVias = useDcIrStore((s) => s.showVias);
  const showSubstrate = useDcIrStore((s) => s.showSubstrate);
  const showContours = useDcIrStore((s) => s.showContours);
  const visibleLayers = useDcIrStore((s) => s.visibleLayers);
  const selectedViaId = useDcIrStore((s) => s.selectedViaId);
  const selectedHotspotId = useDcIrStore((s) => s.selectedHotspotId);

  const setSourceMode = useDcIrStore((s) => s.setSourceMode);
  const setDemos = useDcIrStore((s) => s.setDemos);
  const setSelectedDemoId = useDcIrStore((s) => s.setSelectedDemoId);
  const setBoardContext = useDcIrStore((s) => s.setBoardContext);
  const setSelectedNetName = useDcIrStore((s) => s.setSelectedNetName);
  const setGeometry = useDcIrStore((s) => s.setGeometry);
  const updateTerminal = useDcIrStore((s) => s.updateTerminal);
  const updateSolverOptions = useDcIrStore((s) => s.updateSolverOptions);
  const setResult = useDcIrStore((s) => s.setResult);
  const lockBaselineFromResult = useDcIrStore((s) => s.lockBaselineFromResult);
  const clearBaseline = useDcIrStore((s) => s.clearBaseline);
  const setViewMode = useDcIrStore((s) => s.setViewMode);
  const setFieldMode = useDcIrStore((s) => s.setFieldMode);
  const setScaleMode = useDcIrStore((s) => s.setScaleMode);
  const setColormap = useDcIrStore((s) => s.setColormap);
  const setExplodeFactor = useDcIrStore((s) => s.setExplodeFactor);
  const setReliefScale = useDcIrStore((s) => s.setReliefScale);
  const setShowStreamlines = useDcIrStore((s) => s.setShowStreamlines);
  const setShowVias = useDcIrStore((s) => s.setShowVias);
  const setShowSubstrate = useDcIrStore((s) => s.setShowSubstrate);
  const setShowContours = useDcIrStore((s) => s.setShowContours);
  const toggleLayerVisibility = useDcIrStore((s) => s.toggleLayerVisibility);
  const soloLayerVisibility = useDcIrStore((s) => s.soloLayerVisibility);
  const setSelectedViaId = useDcIrStore((s) => s.setSelectedViaId);
  const setSelectedHotspotId = useDcIrStore((s) => s.setSelectedHotspotId);

  const [loadingBoard, setLoadingBoard] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [solving, setSolving] = useState(false);
  const [active2dLayer, setActive2dLayer] = useState<number>(0);
  const [narrowTab, setNarrowTab] = useState<"setup" | "viewport" | "results">("viewport");
  const [midRightTab, setMidRightTab] = useState<"viewport" | "results">("viewport");
  const [noticeOpen, setNoticeOpen] = useState(true);

  const isThreePane = useResponsiveWide(1120);
  const isTwoPane = useResponsiveWide(768);
  const viewportHostRef = useRef<HTMLDivElement | null>(null);
  const bootInitRef = useRef(false);

  // Decode base64 binary field & true-vector CAD mesh buffers once per solve result
  const decodedLayers = useMemo<DecodedLayerField[]>(() => {
    if (!result) return [];
    return result.layers.map((l) => {
      const mask = decodeBase64ToUint8(l.maskB64);
      const voltage = decodeBase64ToFloat32(l.voltageB64);
      const dropMv = decodeBase64ToFloat32(l.dropMvB64);
      const jMag = decodeBase64ToFloat32(l.jMagB64);
      const tempRise = decodeBase64ToFloat32(l.tempRiseB64);
      return {
        layerIndex: l.layerIndex,
        layerName: l.layerName,
        zMm: l.zMm,
        thicknessMm: l.thicknessMm,
        activeCells: l.activeCells,
        mask,
        voltage,
        dropMv,
        jMag,
        jx: decodeBase64ToFloat32(l.jxB64),
        jy: decodeBase64ToFloat32(l.jyB64),
        tempRise,
        meshXy: decodeBase64ToFloat32(l.meshXyB64 ?? ""),
        wallSeg: decodeBase64ToFloat32(l.wallSegB64 ?? ""),
        pinRects: decodeBase64ToFloat32(l.pinRectsB64 ?? ""),
        vectorShapes: l.vectorShapes ?? [],
        vectorTraces: l.vectorTraces ?? [],
        paddedActive: l.paddedActiveB64 ? decodeBase64ToUint8(l.paddedActiveB64) : mask,
        paddedVoltage: l.paddedVoltageB64 ? decodeBase64ToFloat32(l.paddedVoltageB64) : voltage,
        paddedDropMv: l.paddedDropMvB64 ? decodeBase64ToFloat32(l.paddedDropMvB64) : dropMv,
        paddedJMag: l.paddedJMagB64 ? decodeBase64ToFloat32(l.paddedJMagB64) : jMag,
        paddedTempRise: l.paddedTempRiseB64 ? decodeBase64ToFloat32(l.paddedTempRiseB64) : tempRise
      };
    });
  }, [result]);

  // Keep 2D active layer synced to first non-empty copper layer when result changes
  useEffect(() => {
    if (!result) return;
    const cur = result.layers.find((l) => l.layerIndex === active2dLayer && l.activeCells > 0);
    if (!cur) {
      const best =
        result.layers.find((l) => l.activeCells > 0 && l.layerIndex > 0) ??
        result.layers.find((l) => l.activeCells > 0);
      if (best) setActive2dLayer(best.layerIndex);
    }
  }, [active2dLayer, result]);

  const executeSolve = useCallback(
    async (overrideGeom?: typeof geometry, overrideTerminals?: typeof terminals, silentToast = false) => {
      const targetGeom = overrideGeom ?? useDcIrStore.getState().geometry;
      const targetTerms = overrideTerminals ?? useDcIrStore.getState().terminals;
      const targetOpts = useDcIrStore.getState().solverOptions;
      if (!targetGeom) return;

      setSolving(true);
      try {
        const res = await boomflowApi.dcIrSolve({
          geometry: null,
          terminals: targetTerms,
          options: targetOpts
        });
        setResult(res);
        if (!silentToast) {
          toast.success(
            t("toast.solveSuccess", {
              ms: res.summary.solveMs,
              dof: res.summary.totalDof.toLocaleString(),
              kcl: res.verification.kclErrorPct.toExponential(1)
            })
          );
        }
      } catch (err) {
        toast.error(extractErrMsg(err));
      } finally {
        setSolving(false);
      }
    },
    [setResult, t]
  );

  const handleSelectDemo = useCallback(
    async (demoId: string, silentToast = false) => {
      setSelectedDemoId(demoId);
      setSourceMode("demo");
      setExtracting(true);
      try {
        const geom = await boomflowApi.dcIrLoadDemo({ demoId });
        setGeometry(geom);
        const freshTerms = useDcIrStore.getState().terminals;
        if (!silentToast) {
          toast.info(t("toast.demoLoaded", { name: geom.netName }));
        }
        await executeSolve(geom, freshTerms, silentToast);
      } catch (err) {
        toast.error(extractErrMsg(err));
      } finally {
        setExtracting(false);
      }
    },
    [executeSolve, setGeometry, setSelectedDemoId, setSourceMode, t]
  );

  const handleRefreshBoard = useCallback(async () => {
    if (!bridgeAvailable || !allegroReady) return;
    setLoadingBoard(true);
    try {
      const ctx = await boomflowApi.dcIrGetBoardContext();
      setBoardContext(ctx);
      toast.success(
        t("toast.boardLoaded", {
          name: ctx.designName,
          layers: ctx.layers.length,
          nets: ctx.nets.length
        })
      );
    } catch (err) {
      toast.error(extractErrMsg(err));
    } finally {
      setLoadingBoard(false);
    }
  }, [allegroReady, bridgeAvailable, setBoardContext, t]);

  const handleExtractNet = useCallback(
    async (autoSolve = true, explicitNetName?: string) => {
      const net = explicitNetName ?? useDcIrStore.getState().selectedNetName;
      if (!net || !allegroReady) return;
      setExtracting(true);
      try {
        const geom = await boomflowApi.dcIrExtractNet({ netName: net });
        setGeometry(geom);
        toast.success(
          t("toast.netExtracted", {
            net: geom.netName,
            shapes: geom.shapeCount || geom.shapes.length,
            vias: geom.viaCount || geom.vias.length,
            pins: geom.pinCount || geom.pins.length
          })
        );
        if (autoSolve) {
          const freshTerms = useDcIrStore.getState().terminals;
          await executeSolve(geom, freshTerms);
        }
      } catch (err) {
        toast.error(extractErrMsg(err));
      } finally {
        setExtracting(false);
      }
    },
    [allegroReady, executeSolve, setGeometry, t]
  );

  // If user changed the live net dropdown without clicking Extract first, clicking Run Solve
  // automatically extracts the newly selected net and solves it (prevents stale-net confusion!).
  const handleRunOrExtractSolve = useCallback(async () => {
    const st = useDcIrStore.getState();
    if (
      st.sourceMode === "allegro" &&
      allegroReady &&
      st.selectedNetName &&
      (!st.geometry || st.geometry.isDemo || st.geometry.netName !== st.selectedNetName)
    ) {
      await handleExtractNet(true, st.selectedNetName);
      return;
    }
    await executeSolve();
  }, [allegroReady, executeSolve, handleExtractNet]);

  // Initial load: fetch demo list and auto-solve the default 4L Buck showcase for instant visual wow!
  useEffect(() => {
    if (bootInitRef.current) return;
    bootInitRef.current = true;
    void boomflowApi
      .dcIrListDemos()
      .then((list) => {
        setDemos(list);
        if (!useDcIrStore.getState().result && list.length > 0) {
          void handleSelectDemo(useDcIrStore.getState().selectedDemoId || list[0].id, true);
        }
      })
      .catch(() => {
        // Ignore in web-only mode without Tauri
      });
  }, [handleSelectDemo, setDemos]);

  // Silently fetch live board net list when Allegro connects
  useEffect(() => {
    if (bridgeAvailable && allegroReady && !boardContext) {
      void boomflowApi
        .dcIrGetBoardContext()
        .then((ctx) => setBoardContext(ctx))
        .catch(() => {});
    }
  }, [allegroReady, boardContext, bridgeAvailable, setBoardContext]);

  const handleFocusPoint = useCallback(
    async (xMm: number, yMm: number, layerName: string) => {
      if (!allegroReady || result?.isDemo) return;
      try {
        await boomflowApi.dcIrFocusPoint({
          xMm,
          yMm,
          layerName,
          zoomRadiusMm: 5.5,
          spotlightDim: true
        });
        toast.success(
          t("toast.focused", {
            layer: layerName,
            x: xMm.toFixed(1),
            y: yMm.toFixed(1)
          })
        );
      } catch (err) {
        toast.error(extractErrMsg(err));
      }
    },
    [allegroReady, result?.isDemo, t]
  );

  const handleSelectVia = useCallback(
    (via: DcIrViaResult) => {
      setSelectedViaId(via.id);
      setSelectedHotspotId(null);
      setActive2dLayer(via.startLayer);
    },
    [setSelectedHotspotId, setSelectedViaId]
  );

  const handleSelectHotspot = useCallback(
    (hs: DcIrHotspot) => {
      setSelectedHotspotId(hs.id);
      setSelectedViaId(null);
      setActive2dLayer(hs.layerIndex);
    },
    [setSelectedHotspotId, setSelectedViaId]
  );

  const handleExportReport = useCallback(async () => {
    if (!result) return;
    try {
      let snapshotDataUrl: string | null = null;
      const canvas = viewportHostRef.current?.querySelector("canvas");
      if (canvas) {
        try {
          snapshotDataUrl = canvas.toDataURL("image/png");
        } catch {
          snapshotDataUrl = null;
        }
      }
      const html = buildDcIrHtmlReport(result, snapshotDataUrl);
      const outPath = await saveDialog({
        defaultPath: `${result.netName}_DC_IR_Report.html`,
        filters: [{ name: "HTML Report", extensions: ["html"] }]
      });
      if (!outPath) return;
      await boomflowApi.writeTextFile({ path: outPath, content: html });
      toast.success(t("toast.reportExported"));
    } catch (err) {
      toast.error(extractErrMsg(err));
    }
  }, [result, t]);

  const handleSourceModeChange = useCallback(
    (mode: DcIrSourceMode) => {
      setSourceMode(mode);
      if (mode === "allegro" && allegroReady && !boardContext) {
        void handleRefreshBoard();
      }
    },
    [allegroReady, boardContext, handleRefreshBoard, setSourceMode]
  );

  // Reusable central viewport panel
  const viewportSection = (
    <Card size="sm" className="flex min-h-0 flex-1 flex-col">
      <CardContent className="flex min-h-0 flex-1 flex-col gap-2.5">
        {/* Top Row: View Mode (3D/2D) + Field Quantity + Colormap + Net Status */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={viewMode}
              onValueChange={(v) => {
                if (v === "3d" || v === "2d") setViewMode(v as DcIrViewMode);
              }}
            >
              <ToggleGroupItem value="3d">
                <IconPlaceholder
                  lucide="Box"
                  hugeicons="CubeIcon"
                  remixicon="RiBox3Line"
                  className="size-3.5"
                />
                <span>{t("viewport.mode3d")}</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="2d">
                <IconPlaceholder
                  lucide="Layers"
                  hugeicons="Layers01Icon"
                  remixicon="RiStackLine"
                  className="size-3.5"
                />
                <span>{t("viewport.mode2d")}</span>
              </ToggleGroupItem>
            </ToggleGroup>

            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={fieldMode}
              onValueChange={(v) => {
                if (v === "drop_mv" || v === "voltage_v" || v === "j_mag" || v === "temp_rise") {
                  setFieldMode(v as DcIrFieldMode);
                }
              }}
            >
              <ToggleGroupItem value="drop_mv">{t("viewport.fieldDrop")}</ToggleGroupItem>
              <ToggleGroupItem value="voltage_v">{t("viewport.fieldVoltage")}</ToggleGroupItem>
              <ToggleGroupItem value="j_mag">{t("viewport.fieldCurrent")}</ToggleGroupItem>
              <ToggleGroupItem value="temp_rise">{t("viewport.fieldTemp")}</ToggleGroupItem>
            </ToggleGroup>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={scaleMode}
              onValueChange={(v) => {
                if (v === "limit" || v === "auto") setScaleMode(v as DcIrScaleMode);
              }}
            >
              <ToggleGroupItem value="limit">{t("viewport.scaleLimit")}</ToggleGroupItem>
              <ToggleGroupItem value="auto">{t("viewport.scaleAuto")}</ToggleGroupItem>
            </ToggleGroup>

            <Select value={colormap} onValueChange={(v) => setColormap(v as DcIrColormapId)}>
              <SelectTrigger size="sm" className="w-[152px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DC_IR_COLORMAPS.map((cm) => (
                  <SelectItem key={cm} value={cm}>
                    {t(
                      cm === "ansys_rainbow"
                        ? "colormap.ansysRainbow"
                        : cm === "turbo"
                          ? "colormap.turbo"
                          : cm === "inferno"
                            ? "colormap.inferno"
                            : "colormap.viridis"
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {result && (
              <Badge variant={result.isDemo ? "secondary" : "default"} className="font-mono text-[10px]">
                {result.isDemo ? t("source.demoTag") : t("source.liveTag")} · {result.netName}
              </Badge>
            )}
          </div>
        </div>

        {/* Second Row: 3D Z-Explode / Relief Sliders & Overlay Toggles */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            {viewMode === "3d" && (
              <>
                <div className="flex items-center gap-2">
                  <Label className="shrink-0 text-xs text-muted-foreground">
                    {t("viewport.explode")}
                  </Label>
                  <Slider
                    className="w-24"
                    min={1}
                    max={14}
                    step={0.5}
                    value={[explodeFactor]}
                    onValueChange={(v) => setExplodeFactor(v[0] ?? 4.5)}
                  />
                  <span className="w-8 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {explodeFactor.toFixed(1)}x
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <Label className="shrink-0 text-xs text-muted-foreground">
                    {t("viewport.relief")}
                  </Label>
                  <Slider
                    className="w-20"
                    min={0}
                    max={6}
                    step={0.3}
                    value={[reliefScale]}
                    onValueChange={(v) => setReliefScale(v[0] ?? 0)}
                  />
                </div>
              </>
            )}

            <div className="flex flex-wrap items-center gap-1">
              <Button
                size="xs"
                variant={showStreamlines ? "secondary" : "outline"}
                onClick={() => setShowStreamlines(!showStreamlines)}
              >
                {t("viewport.streamlines")}
              </Button>
              <Button
                size="xs"
                variant={showVias ? "secondary" : "outline"}
                onClick={() => setShowVias(!showVias)}
              >
                {t("viewport.vias")}
              </Button>
              {viewMode === "3d" ? (
                <Button
                  size="xs"
                  variant={showSubstrate ? "secondary" : "outline"}
                  onClick={() => setShowSubstrate(!showSubstrate)}
                >
                  {t("viewport.substrate")}
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant={showContours ? "secondary" : "outline"}
                  onClick={() => setShowContours(!showContours)}
                >
                  {t("viewport.contours")}
                </Button>
              )}
            </div>
          </div>

          {/* Layer Visibility / Selection Chips */}
          {result && (
            <div className="flex flex-wrap items-center gap-1">
              {viewMode === "3d" && (
                <Button size="xs" variant="ghost" onClick={() => soloLayerVisibility(null)}>
                  {t("viewport.layersAll")}
                </Button>
              )}
              {result.layers.map((l) => {
                const active =
                  viewMode === "3d"
                    ? visibleLayers[l.layerIndex] !== false
                    : active2dLayer === l.layerIndex;
                return (
                  <Button
                    key={l.layerIndex}
                    size="xs"
                    variant={active ? "secondary" : "outline"}
                    className={cn(l.activeCells === 0 && "opacity-50")}
                    title={`L${l.layerIndex + 1} ${l.layerName} · ${(l.thicknessMm * 1000).toFixed(1)} µm (${(l.thicknessMm / 0.035).toFixed(2)} oz) · Z=${l.zMm.toFixed(3)} mm`}
                    onClick={() => {
                      if (viewMode === "3d") {
                        toggleLayerVisibility(l.layerIndex);
                      } else {
                        setActive2dLayer(l.layerIndex);
                      }
                    }}
                    onDoubleClick={() => {
                      if (viewMode === "3d") soloLayerVisibility(l.layerIndex);
                    }}
                  >
                    L{l.layerIndex + 1} {l.layerName}
                  </Button>
                );
              })}
            </div>
          )}
        </div>

        {/* Main 3D / 2D Canvas Host */}
        <div ref={viewportHostRef} className="flex min-h-0 flex-1 flex-col">
          {result ? (
            viewMode === "3d" ? (
              <DcIrViewport3d
                result={result}
                decodedLayers={decodedLayers}
                fieldMode={fieldMode}
                scaleMode={scaleMode}
                solverOptions={solverOptions}
                colormap={colormap}
                explodeFactor={explodeFactor}
                reliefScale={reliefScale}
                showStreamlines={showStreamlines}
                showVias={showVias}
                showSubstrate={showSubstrate}
                visibleLayers={visibleLayers}
                selectedViaId={selectedViaId}
                selectedHotspotId={selectedHotspotId}
                onSelectVia={handleSelectVia}
                onFocusPoint={handleFocusPoint}
              />
            ) : (
              <DcIrViewport2d
                result={result}
                decodedLayers={decodedLayers}
                activeLayerIndex={active2dLayer}
                fieldMode={fieldMode}
                scaleMode={scaleMode}
                solverOptions={solverOptions}
                colormap={colormap}
                showStreamlines={showStreamlines}
                showVias={showVias}
                showContours={showContours}
                selectedViaId={selectedViaId}
                selectedHotspotId={selectedHotspotId}
                onSelectVia={handleSelectVia}
                onFocusPoint={handleFocusPoint}
              />
            )
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
              <IconPlaceholder
                lucide="Zap"
                hugeicons="FlashIcon"
                remixicon="RiFlashlightLine"
                className="size-8 text-muted-foreground"
              />
              <div className="text-sm font-medium">{t("viewport.emptyTitle")}</div>
              <p className="max-w-sm text-xs text-muted-foreground">{t("viewport.emptyDesc")}</p>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );

  const setupSection = (
    <DcIrSetupPanel
      sourceMode={sourceMode}
      allegroReady={allegroReady}
      demos={demos}
      selectedDemoId={selectedDemoId}
      boardContext={boardContext}
      selectedNetName={selectedNetName}
      geometry={geometry}
      terminals={terminals}
      solverOptions={solverOptions}
      loadingBoard={loadingBoard}
      extracting={extracting}
      solving={solving}
      onSourceModeChange={handleSourceModeChange}
      onSelectDemo={(id) => void handleSelectDemo(id)}
      onRefreshBoard={() => void handleRefreshBoard()}
      onSelectNet={(net) => {
        setSelectedNetName(net);
      }}
      onExtractNet={() => void handleExtractNet(true)}
      onUpdateTerminal={updateTerminal}
      onUpdateOptions={updateSolverOptions}
      onRunSolve={() => void handleRunOrExtractSolve()}
      onReextractAndSolve={() => void handleExtractNet(true)}
    />
  );

  const resultsSection = result ? (
    <DcIrResultsPanel
      result={result}
      baseline={baseline}
      allegroReady={allegroReady}
      selectedViaId={selectedViaId}
      selectedHotspotId={selectedHotspotId}
      onSelectVia={handleSelectVia}
      onSelectHotspot={handleSelectHotspot}
      onFocusPoint={(x, y, lyr) => void handleFocusPoint(x, y, lyr)}
      onLockBaseline={() => {
        lockBaselineFromResult();
        toast.success(t("toast.baselineSaved"));
      }}
      onClearBaseline={clearBaseline}
      onExportReport={() => void handleExportReport()}
    />
  ) : (
    <Card size="sm" className="flex min-h-0 flex-1 flex-col">
      <CardContent className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        {t("viewport.emptyTitle")}
      </CardContent>
    </Card>
  );

  return (
    <TooltipProvider>
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {isThreePane ? (
          <div className="grid min-h-0 flex-1 grid-cols-[296px_minmax(0,1fr)_336px] gap-3">
            <div className="flex min-h-0 flex-col">{setupSection}</div>
            <div className="flex min-h-0 flex-col">{viewportSection}</div>
            <div className="flex min-h-0 flex-col">{resultsSection}</div>
          </div>
        ) : isTwoPane ? (
          <div className="grid min-h-0 flex-1 grid-cols-[288px_minmax(0,1fr)] gap-3">
            <div className="flex min-h-0 flex-col">{setupSection}</div>
            <Tabs
              value={midRightTab}
              onValueChange={(v) => setMidRightTab(v as "viewport" | "results")}
              className="flex min-h-0 flex-1 flex-col gap-2"
            >
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="viewport">{t("tabs.viewport")}</TabsTrigger>
                <TabsTrigger value="results">{t("tabs.results")}</TabsTrigger>
              </TabsList>
              <TabsContent value="viewport" className="mt-0 flex min-h-0 flex-1 flex-col">
                {viewportSection}
              </TabsContent>
              <TabsContent value="results" className="mt-0 flex min-h-0 flex-1 flex-col">
                {resultsSection}
              </TabsContent>
            </Tabs>
          </div>
        ) : (
          <Tabs
            value={narrowTab}
            onValueChange={(v) => setNarrowTab(v as "setup" | "viewport" | "results")}
            className="flex min-h-0 flex-1 flex-col gap-2"
          >
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="setup">{t("tabs.setup")}</TabsTrigger>
              <TabsTrigger value="viewport">{t("tabs.viewport")}</TabsTrigger>
              <TabsTrigger value="results">{t("tabs.results")}</TabsTrigger>
            </TabsList>
            <TabsContent value="setup" className="mt-0 flex min-h-0 flex-1 flex-col">
              {setupSection}
            </TabsContent>
            <TabsContent value="viewport" className="mt-0 flex min-h-0 flex-1 flex-col">
              {viewportSection}
            </TabsContent>
            <TabsContent value="results" className="mt-0 flex min-h-0 flex-1 flex-col">
              {resultsSection}
            </TabsContent>
          </Tabs>
        )}
      </div>

      <Dialog open={noticeOpen} onOpenChange={setNoticeOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <IconPlaceholder
                lucide="FlaskConical"
                hugeicons="TestTube01Icon"
                remixicon="RiFlaskLine"
                className="size-4 text-amber-500"
              />
              <span>{t("notice.title")}</span>
              <Badge variant="secondary">{t("notice.badge")}</Badge>
            </DialogTitle>
            <DialogDescription>{t("notice.subtitle")}</DialogDescription>
          </DialogHeader>

          <Alert>
            <IconPlaceholder
              lucide="TriangleAlert"
              hugeicons="Alert02Icon"
              remixicon="RiAlertLine"
              className="size-4"
            />
            <AlertTitle>{t("notice.alertTitle")}</AlertTitle>
            <AlertDescription>{t("notice.alertDesc")}</AlertDescription>
          </Alert>

          <DialogFooter>
            <Button onClick={() => setNoticeOpen(false)}>{t("notice.confirm")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}
