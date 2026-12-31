import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS,
} from "@/features/boomflow/constants";
import type {
  ExternalComponentSearchResult,
  LcscComponentIr,
  LcscModel3dMesh,
  LcscProgressEvent,
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";
import { LcscFootprintPreviewSvg } from "./lcsc-footprint-preview-svg";
import { LcscModel3dPreview } from "./lcsc-model-3d-preview";
import { LcscPhotoPreview } from "./lcsc-photo-preview";
import { LcscProgressPanel, type LcscStageId } from "./lcsc-progress-panel";
import { LcscSymbolPreviewSvg } from "./lcsc-symbol-preview-svg";

const QUICK_PLACE_STAGES: LcscStageId[] = ["fetch", "olb", "capture"];

export interface LcscQuickPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: ExternalComponentSearchResult | null;
  ir: LcscComponentIr | null;
  loading: boolean;
  error: string | null;
  mesh: LcscModel3dMesh | null;
  meshLoading: boolean;
  meshError: string | null;
  inQueue: boolean;
  captureBridgeReady: boolean;
  quickPlacing: boolean;
  quickPlaceProgress: LcscProgressEvent | null;
  pdfLoading: boolean;
  onRefresh: (code: string) => void;
  onOpenDatasheet: (code: string, symbolName: string, url: string) => void;
  onExpandPreview: (pane: "photo" | "model3d" | "symbol" | "footprint") => void;
  onAddToQueue: (item: ExternalComponentSearchResult) => void;
  onQuickPlaceInCapture: (code: string) => void;
  onExportFootprint: (item: ExternalComponentSearchResult) => void;
}

export function LcscQuickPreviewDialog({
  open,
  onOpenChange,
  item,
  ir,
  loading,
  error,
  mesh,
  meshLoading,
  meshError,
  inQueue,
  captureBridgeReady,
  quickPlacing,
  quickPlaceProgress,
  pdfLoading,
  onRefresh,
  onOpenDatasheet,
  onExpandPreview,
  onAddToQueue,
  onQuickPlaceInCapture,
  onExportFootprint,
}: LcscQuickPreviewDialogProps) {
  const [unitIndexByCode, setUnitIndexByCode] = useState<Record<string, number>>({});

  const code = (item?.lcscCode || ir?.lcscCode || "").trim().toUpperCase();
  const displayMpn = ir?.mpn || item?.mpn || code || "器件预览";
  const datasheetUrl = ir?.datasheetUrl || item?.datasheetUrl || "";
  const isBasic = item?.partClass === "Basic Part";
  const symbolUnitIndex = code ? (unitIndexByCode[code] ?? 0) : 0;
  const totalSymbolPins = ir
    ? ir.symbol.units.reduce((acc, u) => acc + u.pins.length, 0)
    : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(90vh,780px)] w-[calc(100vw-1.5rem)] max-w-[min(92vw,760px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(92vw,760px)]">
        {/* Structured Header */}
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-11 text-left sm:pr-12">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <DialogTitle className="flex flex-wrap items-center gap-1.5 text-sm sm:text-base">
                <span className="truncate" title={displayMpn}>
                  {displayMpn}
                </span>
                {code && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 font-mono text-[11px] font-normal"
                  >
                    {code}
                  </Badge>
                )}
                {(ir?.stepModel || item?.has3dModel) && (
                  <Badge
                    variant="outline"
                    className="shrink-0 text-[10px] font-normal text-emerald-700 dark:text-emerald-400"
                  >
                    3D
                  </Badge>
                )}
                {isBasic && (
                  <Badge
                    variant="outline"
                    className="shrink-0 text-[10px] font-normal text-blue-700 dark:text-blue-400"
                  >
                    基础库
                  </Badge>
                )}
              </DialogTitle>
              <DialogDescription className="truncate text-xs">
                {ir
                  ? `${ir.footprintName} · ${ir.footprint.dimensions.padCount} 焊盘${
                      ir.footprint.dimensions.typicalPitchMm
                        ? ` · 间距 ${ir.footprint.dimensions.typicalPitchMm.toFixed(2)}mm`
                        : ""
                    }${item?.manufacturer ? ` · ${item.manufacturer}` : ""}`
                  : [
                      item?.packageName,
                      item?.manufacturer,
                      typeof item?.price === "number" ? `¥${item.price.toFixed(4)}` : "",
                      typeof item?.stock === "number"
                        ? `库存 ${item.stock.toLocaleString()}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || "立创器件快捷预览与导出"}
              </DialogDescription>
            </div>

            {code && (
              <div className="flex shrink-0 items-center gap-1">
                {datasheetUrl && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={pdfLoading}
                    onClick={() =>
                      onOpenDatasheet(code, ir?.symbolName || displayMpn, datasheetUrl)
                    }
                    title="保存并打开 PDF 数据手册"
                  >
                    {pdfLoading ? "..." : "PDF"}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title="刷新器件数据"
                  disabled={loading}
                  onClick={() => onRefresh(code)}
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="RefreshIcon"
                    remixicon="RiRefreshLine"
                    className={cn(loading && "animate-spin")}
                  />
                </Button>
              </div>
            )}
          </div>
        </DialogHeader>

        {/* Scrollable Quick Preview Body */}
        <ScrollArea
          className="min-h-0 flex-1"
          viewportClassName="[&>div]:!block"
        >
          <div className="space-y-3 p-4">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                <IconPlaceholder
                  lucide="Loader2"
                  hugeicons="Loading01Icon"
                  remixicon="RiLoader4Line"
                  className="size-4 animate-spin"
                />
                <span>正在拉取符号、封装与 3D 预览数据...</span>
              </div>
            ) : error ? (
              <div className="space-y-2.5">
                <Alert variant="destructive">
                  <AlertDescription className="text-xs">{error}</AlertDescription>
                </Alert>
                {code && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onRefresh(code)}
                  >
                    重新加载预览
                  </Button>
                )}
              </div>
            ) : !ir ? (
              <Empty className="py-12">
                <EmptyHeader>
                  <EmptyTitle className="text-sm">暂无器件预览数据</EmptyTitle>
                  <EmptyDescription className="text-xs">
                    点击右上角刷新按钮重试，或直接导出封装。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                {/* 2x2 Quick Preview Grid */}
                <div className="grid grid-cols-2 gap-2.5">
                  {/* Q1: Product Photo */}
                  <div
                    className={cn(
                      "flex flex-col overflow-hidden border bg-card",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                      <span>实物图</span>
                      {ir.productImageUrl && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          title="放大查看实物图"
                          onClick={() => onExpandPreview("photo")}
                        >
                          <IconPlaceholder
                            lucide="Maximize2"
                            hugeicons="ArrowExpand01Icon"
                            remixicon="RiFullscreenLine"
                            className="size-3"
                          />
                        </Button>
                      )}
                    </div>
                    <div className="flex h-32 items-center justify-center overflow-hidden bg-white sm:h-36">
                      {ir.productImageUrl ? (
                        <LcscPhotoPreview src={ir.productImageUrl} alt={ir.mpn} />
                      ) : (
                        <span className="text-xs text-muted-foreground">暂无图片</span>
                      )}
                    </div>
                  </div>

                  {/* Q2: Interactive 3D Model */}
                  <div
                    className={cn(
                      "flex flex-col overflow-hidden border bg-card",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                      <span>3D 模型</span>
                      {mesh && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          title="放大查看 3D 模型"
                          onClick={() => onExpandPreview("model3d")}
                        >
                          <IconPlaceholder
                            lucide="Maximize2"
                            hugeicons="ArrowExpand01Icon"
                            remixicon="RiFullscreenLine"
                            className="size-3"
                          />
                        </Button>
                      )}
                    </div>
                    <div className="flex h-32 items-center justify-center overflow-hidden bg-muted/20 sm:h-36">
                      {!ir.stepModel ? (
                        <span className="text-xs text-muted-foreground">暂无 3D 模型</span>
                      ) : mesh ? (
                        <LcscModel3dPreview
                          mesh={mesh}
                          rotationDeg={[
                            ir.stepModel.rotationXDeg,
                            ir.stepModel.rotationYDeg,
                            ir.stepModel.rotationZDeg,
                          ]}
                          compact
                        />
                      ) : meshLoading ? (
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <IconPlaceholder
                            lucide="Loader2"
                            hugeicons="Loading01Icon"
                            remixicon="RiLoader4Line"
                            className="size-3.5 animate-spin"
                          />
                          <span>加载 3D...</span>
                        </div>
                      ) : (
                        <div className="space-y-1 px-2 text-center">
                          <Badge variant="secondary" className="text-[10px]">
                            支持 STEP 绑定
                          </Badge>
                          {meshError && (
                            <p className="text-[10px] text-muted-foreground">
                              预览暂不可用
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Q3: Schematic Symbol */}
                  <div
                    className={cn(
                      "flex flex-col overflow-hidden border bg-card",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                      <span className="truncate">
                        原理图{" "}
                        <span className="font-mono text-[10px] text-muted-foreground/80">
                          {totalSymbolPins}P
                          {ir.symbol.units.length > 1
                            ? ` · ${ir.symbol.units.length} Part`
                            : ""}
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title="放大查看原理图符号"
                        onClick={() => onExpandPreview("symbol")}
                      >
                        <IconPlaceholder
                          lucide="Maximize2"
                          hugeicons="ArrowExpand01Icon"
                          remixicon="RiFullscreenLine"
                          className="size-3"
                        />
                      </Button>
                    </div>
                    <div className="h-40 overflow-hidden sm:h-44">
                      <LcscSymbolPreviewSvg
                        symbol={ir.symbol}
                        partName={ir.symbolName}
                        compact
                        unitIndex={symbolUnitIndex}
                        onUnitIndexChange={(nextIdx) => {
                          if (!code) return;
                          setUnitIndexByCode((prev) => ({
                            ...prev,
                            [code]: nextIdx,
                          }));
                        }}
                      />
                    </div>
                  </div>

                  {/* Q4: PCB Footprint */}
                  <div
                    className={cn(
                      "flex flex-col overflow-hidden border bg-card",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                      <span>PCB 封装</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title="放大查看 PCB 封装"
                        onClick={() => onExpandPreview("footprint")}
                      >
                        <IconPlaceholder
                          lucide="Maximize2"
                          hugeicons="ArrowExpand01Icon"
                          remixicon="RiFullscreenLine"
                          className="size-3"
                        />
                      </Button>
                    </div>
                    <div className="h-40 overflow-hidden sm:h-44">
                      <LcscFootprintPreviewSvg footprint={ir.footprint} />
                    </div>
                  </div>
                </div>

                {/* Compact Symbol/Footprint/Price Summary */}
                <div
                  className={cn(
                    "grid grid-cols-2 gap-2 bg-muted/40 px-3 py-2 text-xs sm:grid-cols-4",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="min-w-0">
                    <span className="text-[11px] text-muted-foreground">符号名</span>
                    <p className="truncate font-mono text-[11px]" title={ir.symbolName}>
                      {ir.symbolName}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <span className="text-[11px] text-muted-foreground">封装名</span>
                    <p className="truncate font-mono text-[11px]" title={ir.footprintName}>
                      {ir.footprintName}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <span className="text-[11px] text-muted-foreground">参考单价</span>
                    <p className="truncate font-mono text-[11px]">
                      {typeof item?.price === "number" ? `¥${item.price.toFixed(4)}` : "-"}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <span className="text-[11px] text-muted-foreground">现货库存</span>
                    <p className="truncate font-mono text-[11px]">
                      {typeof item?.stock === "number"
                        ? item.stock.toLocaleString()
                        : "-"}
                    </p>
                  </div>
                </div>

                {ir.repairs.length > 0 && (
                  <div
                    className={cn(
                      "space-y-1 border bg-muted/20 px-3 py-2 text-xs",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <p className="font-medium text-foreground">
                      已自动规范 ({ir.repairs.length})
                    </p>
                    {ir.repairs.map((r, i) => (
                      <p
                        key={i}
                        className={cn(
                          "text-[11px] leading-relaxed",
                          r.severity === "warning"
                            ? "text-amber-600 dark:text-amber-400"
                            : "text-muted-foreground"
                        )}
                      >
                        · {r.message}
                      </p>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </ScrollArea>

        {/* Structured Footer: Quick Actions (Queue, Place in Capture, Export Footprint) */}
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-col gap-2 rounded-none border-t border-border bg-muted/40 px-4 py-2.5 sm:flex-col">
          {quickPlacing && quickPlaceProgress && (
            <LcscProgressPanel
              progress={quickPlaceProgress}
              stages={QUICK_PLACE_STAGES}
              className="w-full bg-background/80"
            />
          )}
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {item && (
                <Button
                  type="button"
                  size="sm"
                  variant={inQueue ? "secondary" : "outline"}
                  disabled={inQueue}
                  onClick={() => onAddToQueue(item)}
                >
                  <IconPlaceholder
                    lucide={inQueue ? "Check" : "Plus"}
                    hugeicons={inQueue ? "Tick01Icon" : "PlusSignIcon"}
                    remixicon={inQueue ? "RiCheckLine" : "RiAddLine"}
                    className="size-3.5"
                  />
                  <span>{inQueue ? "已在清单" : "加入清单"}</span>
                </Button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!code || !captureBridgeReady || quickPlacing}
                title={
                  !code
                    ? "无有效器件编号"
                    : captureBridgeReady
                      ? `仅生成 ${code} 原理图符号 (.olb) 并直接放入当前 OrCAD 原理图`
                      : "请先启动 OrCAD Capture 并打开原理图页面"
                }
                onClick={() => {
                  if (code) onQuickPlaceInCapture(code);
                }}
              >
                {quickPlacing ? (
                  <IconPlaceholder
                    lucide="Loader2"
                    hugeicons="Loading01Icon"
                    remixicon="RiLoader4Line"
                    className="size-3.5 animate-spin"
                  />
                ) : (
                  <IconPlaceholder
                    lucide="Component"
                    hugeicons="Chip01Icon"
                    remixicon="RiCpuLine"
                    className="size-3.5"
                  />
                )}
                <span>{quickPlacing ? "处理中..." : "放入 Capture"}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!item || quickPlacing}
                onClick={() => {
                  if (item) onExportFootprint(item);
                }}
              >
                <IconPlaceholder
                  lucide="Download"
                  hugeicons="Download01Icon"
                  remixicon="RiDownloadLine"
                  className="size-3.5"
                />
                <span>导出封装</span>
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
