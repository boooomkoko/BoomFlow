import { useMemo } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SearchCombobox, type SearchComboboxOption } from "@/components/ui/search-combobox";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

import {
  defaultIbomLayerVisibility,
  fmtIbomDim,
  type CompiledComponent,
  type CompiledIbomBoard,
  type CompiledNetInfo,
  type IbomBoardTheme,
  type IbomLayerVisibility,
  type IbomPalette
} from "./ibom-model";
import type { IbomRightTab } from "./ibom-types";

interface IbomInspectorPanelProps {
  board: CompiledIbomBoard;
  palette: IbomPalette;
  isDark: boolean;
  rightTab: IbomRightTab;
  onRightTabChange: (tab: IbomRightTab) => void;
  layerVis: IbomLayerVisibility;
  onLayerVisChange: (
    next: IbomLayerVisibility | ((prev: IbomLayerVisibility) => IbomLayerVisibility)
  ) => void;
  mirrorBack: boolean;
  onMirrorBackChange: (v: boolean) => void;
  boardTheme: IbomBoardTheme;
  onBoardThemeChange: (theme: IbomBoardTheme) => void;
  rotationDeg: number;
  onRotationDegChange: (deg: number) => void;
  unit: "mm" | "mil";
  activeNet: string | null;
  activeNetInfo: CompiledNetInfo | null;
  onActiveNetChange: (net: string | null) => void;
  selectedComp: CompiledComponent | null;
  highlightedRefs: Set<string>;
  placedRefs: Set<string>;
  bridgeReady: boolean;
  onFocusRef: (ref: string) => void;
  onTogglePlaced: (refs: string[]) => void;
  onLocateInAllegro: (opts: { refdes?: string[]; netName?: string | null }) => void;
}

export function IbomInspectorPanel({
  board,
  palette,
  isDark,
  rightTab,
  onRightTabChange,
  layerVis,
  onLayerVisChange,
  mirrorBack,
  onMirrorBackChange,
  boardTheme,
  onBoardThemeChange,
  rotationDeg,
  onRotationDegChange,
  unit,
  activeNet,
  activeNetInfo,
  onActiveNetChange,
  selectedComp,
  highlightedRefs,
  placedRefs,
  bridgeReady,
  onFocusRef,
  onTogglePlaced,
  onLocateInAllegro
}: IbomInspectorPanelProps) {
  const netOptions = useMemo<SearchComboboxOption[]>(
    () =>
      board.netNames.map((name) => {
        const info = board.netMap.get(name);
        return {
          value: name,
          label: name,
          searchKey: name.toLowerCase(),
          meta: info ? `${info.pins.length}P` : undefined
        };
      }),
    [board]
  );

  const layerItems: Array<{
    key: keyof IbomLayerVisibility;
    label: string;
    swatch: string;
    count: number;
  }> = [
    { key: "edges", label: "板框与挖槽 (Edges)", swatch: palette.edge, count: board.counts.edges },
    {
      key: "pads",
      label: "元器件焊盘 (Pads)",
      swatch: palette.padSmd,
      count: board.counts.padsF + board.counts.padsB
    },
    {
      key: "tracks",
      label: "表层走线与过孔 (Tracks)",
      swatch: palette.netHighlight,
      count: board.counts.tracksF + board.counts.tracksB
    },
    {
      key: "zones",
      label: "表层铺铜区域 (Zones)",
      swatch: palette.placedTint,
      count: board.counts.zonesF + board.counts.zonesB
    },
    {
      key: "soldermask",
      label: "阻焊开窗露铜 (Solder Mask)",
      swatch: palette.exposedCopper,
      count: board.counts.smF + board.counts.smB
    },
    {
      key: "silkscreen",
      label: "丝印层 (Silkscreen)",
      swatch: palette.silk,
      count: board.counts.silkF + board.counts.silkB
    },
    {
      key: "fabrication",
      label: "装配层 (Fabrication)",
      swatch: palette.fab,
      count: board.counts.fabF + board.counts.fabB
    },
    {
      key: "refDes",
      label: "位号文字 (RefDes)",
      swatch: palette.silk,
      count: board.counts.refTexts
    },
    {
      key: "values",
      label: "数值文字 (Value)",
      swatch: palette.fab,
      count: board.counts.valTexts
    }
  ];

  const hasSelection = Boolean(selectedComp || activeNet);

  return (
    <ScrollArea className="min-h-0 flex-1 bg-card" viewportClassName="[&>div]:!block [&>div]:!w-full">
      <div className="space-y-3 p-3 text-xs">
        <Tabs value={rightTab} onValueChange={(v) => onRightTabChange(v as IbomRightTab)}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="layers" className="text-xs">
              图层 / 显示
            </TabsTrigger>
            <TabsTrigger value="inspect" className="gap-1.5 text-xs">
              <span>器件 / 网络</span>
              {hasSelection && <span className="size-1.5 rounded-full bg-primary" />}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="layers" className="mt-3 space-y-3">
            {/* Layer Toggles */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium">显示图层</span>
                <div className="flex gap-2 text-[11px]">
                  <button
                    type="button"
                    className="cursor-pointer text-primary hover:underline"
                    onClick={() =>
                      onLayerVisChange({
                        edges: true,
                        pads: true,
                        tracks: true,
                        zones: true,
                        soldermask: true,
                        silkscreen: true,
                        fabrication: true,
                        refDes: true,
                        values: true,
                        highlightPin1: true,
                        showBbox: true,
                        dimOthers: layerVis.dimOthers
                      })
                    }
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="cursor-pointer text-muted-foreground hover:text-foreground"
                    onClick={() => onLayerVisChange(defaultIbomLayerVisibility())}
                  >
                    默认
                  </button>
                </div>
              </div>
              {layerItems.map((it) => (
                <label
                  key={it.key}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 py-0.5",
                    it.count === 0 && "opacity-45"
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Checkbox
                      checked={layerVis[it.key]}
                      onCheckedChange={(v) =>
                        onLayerVisChange((prev) => ({ ...prev, [it.key]: v === true }))
                      }
                    />
                    <span
                      className="size-2.5 shrink-0 rounded-[2px] border border-border/50"
                      style={{ background: it.swatch }}
                    />
                    <span className="truncate text-[11px]">{it.label}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {it.count}
                  </span>
                </label>
              ))}
            </div>

            <Separator />

            {/* Visual preferences */}
            <div className="space-y-1.5 text-[11px]">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.highlightPin1}
                  onCheckedChange={(v) =>
                    onLayerVisChange((p) => ({ ...p, highlightPin1: v === true }))
                  }
                />
                <span>高亮 Pin 1 标记</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.showBbox}
                  onCheckedChange={(v) =>
                    onLayerVisChange((p) => ({ ...p, showBbox: v === true }))
                  }
                />
                <span>显示器件外框与已贴标记</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.dimOthers}
                  onCheckedChange={(v) =>
                    onLayerVisChange((p) => ({ ...p, dimOthers: v === true }))
                  }
                />
                <span>高亮时淡化背景元素</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={mirrorBack}
                  onCheckedChange={(v) => onMirrorBackChange(v === true)}
                />
                <span>背面 (B) 水平镜像视角</span>
              </label>
            </div>

            <Separator />

            {/* PCB Color Theme & Rotation */}
            <div className="space-y-2">
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">画布配色方案</Label>
                <div className="grid grid-cols-3 gap-1">
                  {(
                    [
                      {
                        value: "auto" as const,
                        label: "跟随主题",
                        bg: isDark ? "#111827" : "#ffffff",
                        accent: isDark ? "#38bdf8" : "#0284c7"
                      },
                      {
                        value: "classic-dark" as const,
                        label: "经典深色",
                        bg: "#252c30",
                        accent: "#d4b24c"
                      },
                      {
                        value: "green-pcb" as const,
                        label: "绿油沉金",
                        bg: "#0b331d",
                        accent: "#d4a63e"
                      }
                    ] as const
                  ).map((opt) => (
                    <Button
                      key={opt.value}
                      type="button"
                      size="sm"
                      variant={boardTheme === opt.value ? "secondary" : "outline"}
                      className="justify-center gap-1 px-1.5 text-[11px]"
                      onClick={() => onBoardThemeChange(opt.value)}
                    >
                      <span
                        className="inline-flex size-2.5 shrink-0 items-center justify-center rounded-[2px] border border-border/60"
                        style={{ background: opt.bg }}
                      >
                        <span
                          className="size-1 rounded-full"
                          style={{ background: opt.accent }}
                        />
                      </span>
                      <span className="truncate">{opt.label}</span>
                    </Button>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">旋转方向</span>
                  <span className="font-mono">{rotationDeg}°</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {[0, 90, 180, 270].map((deg) => (
                    <Button
                      key={deg}
                      type="button"
                      size="xs"
                      variant={rotationDeg === deg ? "secondary" : "outline"}
                      className="px-1 font-mono text-[11px]"
                      onClick={() => onRotationDegChange(deg)}
                    >
                      {deg}°
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            <Separator />

            {/* Board Metadata Summary */}
            <div className="space-y-1 font-mono text-[11px] tabular-nums">
              <div className="font-sans text-xs font-medium text-foreground">单板概览</div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">外形尺寸</span>
                <span>
                  {fmtIbomDim(board.boardWidthMm, unit, 1)}×{fmtIbomDim(board.boardHeightMm, unit, 1)}{" "}
                  {unit}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">总器件</span>
                <span>
                  {board.stats.totalComponents} (F:{board.stats.topComponents} / B:
                  {board.stats.bottomComponents})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">BOM 种数</span>
                <span>{board.stats.uniqueBomRows}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">网络总数</span>
                <span>{board.stats.netCount}</span>
              </div>
              {board.stats.dnpComponents > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">DNP / NC</span>
                  <span className="text-amber-500">{board.stats.dnpComponents}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">原生单位</span>
                <span>{board.metadata.units || "mm"}</span>
              </div>
              {board.metadata.revision && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">版本</span>
                  <span>{board.metadata.revision}</span>
                </div>
              )}
              {board.metadata.date && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">导出日期</span>
                  <span>{board.metadata.date}</span>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="inspect" className="mt-3 space-y-3">
            {/* Net Selector & Highlight Inspector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium">网络高亮追踪</span>
                {activeNet && (
                  <button
                    type="button"
                    className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => onActiveNetChange(null)}
                  >
                    清除
                  </button>
                )}
              </div>
              <SearchCombobox
                mode="select"
                value={activeNet || ""}
                onChange={(val) => onActiveNetChange(val || null)}
                options={netOptions}
                placeholder="搜索或选择网络名..."
                emptyText="未找到匹配的网络"
                chevronTitle="展开网络列表"
                clearTitle="清除网络高亮"
                inputClassName="font-mono text-xs"
              />
              {activeNetInfo && (
                <div
                  className={cn(
                    "space-y-1.5 border border-sky-500/40 bg-sky-500/6 p-2",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                      {activeNetInfo.name}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {activeNetInfo.pins.length} 引脚 · {activeNetInfo.trackCount} 线
                    </span>
                  </div>
                  {bridgeReady && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="w-full text-[11px]"
                      onClick={() => onLocateInAllegro({ netName: activeNetInfo.name })}
                    >
                      <IconPlaceholder
                        lucide="Crosshair"
                        hugeicons="Target01Icon"
                        remixicon="RiCrosshair2Line"
                        className="size-3"
                      />
                      <span>在 Allegro 中高亮此网络</span>
                    </Button>
                  )}
                  {activeNetInfo.pins.length > 0 && (
                    <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto pt-0.5">
                      {activeNetInfo.pins.slice(0, 60).map((p, idx) => (
                        <button
                          key={`${p.ref}-${p.pin}-${idx}`}
                          type="button"
                          onClick={() => onFocusRef(p.ref)}
                          className={cn(
                            "cursor-pointer border border-border bg-background/80 px-1.5 py-0.5 font-mono text-[10px] hover:border-primary",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          {p.ref}
                          {p.pin ? `.${p.pin}` : ""}
                        </button>
                      ))}
                      {activeNetInfo.pins.length > 60 && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          +{activeNetInfo.pins.length - 60}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <Separator />

            {/* Selected Component Inspector */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium">选中器件详情</span>
                {selectedComp && (
                  <Badge variant="outline" className="px-1.5 font-mono text-[10px]">
                    {selectedComp.layer === "F" ? "TOP (F)" : "BOT (B)"}
                  </Badge>
                )}
              </div>

              {!selectedComp ? (
                <div className="text-[11px] text-muted-foreground">
                  点击左侧 BOM 行或画布上的元器件查看详细参数与网络连接
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="space-y-0.5 font-mono text-[11px] tabular-nums">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">位号</span>
                      <span className="font-semibold">{selectedComp.ref}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">数值</span>
                      <span className="break-all text-right">{selectedComp.val || "-"}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">封装</span>
                      <span className="break-all text-right">{selectedComp.footprint || "-"}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">引脚数</span>
                      <span>{selectedComp.pinCount}</span>
                    </div>
                    {selectedComp.footprintObj && (
                      <>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">原点</span>
                          <span>
                            {fmtIbomDim(selectedComp.footprintObj.center[0], unit)},{" "}
                            {fmtIbomDim(-selectedComp.footprintObj.center[1], unit)} {unit}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">角度</span>
                          <span>{selectedComp.footprintObj.bbox.angle.toFixed(1)}°</span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Quick Checklist + Allegro Locate */}
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant={placedRefs.has(selectedComp.ref) ? "secondary" : "outline"}
                      className="flex-1 text-[11px]"
                      onClick={() => onTogglePlaced([selectedComp.ref])}
                    >
                      {placedRefs.has(selectedComp.ref) ? "已贴片 ✓" : "标记已贴片"}
                    </Button>
                    {bridgeReady && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="flex-1 text-[11px]"
                        onClick={() => onLocateInAllegro({ refdes: [selectedComp.ref] })}
                      >
                        <IconPlaceholder
                          lucide="Crosshair"
                          hugeicons="Target01Icon"
                          remixicon="RiCrosshair2Line"
                          className="size-3"
                        />
                        <span>Allegro 定位</span>
                      </Button>
                    )}
                  </div>

                  {bridgeReady && highlightedRefs.size > 1 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="w-full text-[11px]"
                      onClick={() =>
                        onLocateInAllegro({ refdes: Array.from(highlightedRefs) })
                      }
                    >
                      <IconPlaceholder
                        lucide="Crosshair"
                        hugeicons="Target01Icon"
                        remixicon="RiCrosshair2Line"
                        className="size-3"
                      />
                      <span>在 Allegro 高亮本组全部 ({highlightedRefs.size} 颗)</span>
                    </Button>
                  )}

                  {/* Connected Nets */}
                  {selectedComp.nets.length > 0 && (
                    <div className="space-y-1 pt-0.5">
                      <div className="text-[11px] text-muted-foreground">
                        连接网络（点击高亮）
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {selectedComp.nets.map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => onActiveNetChange(activeNet === n ? null : n)}
                            className={cn(
                              "max-w-full cursor-pointer truncate border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                              SHADCN_CONTROL_RADIUS,
                              activeNet === n
                                ? "border-sky-500 bg-sky-500 text-white"
                                : "border-border bg-muted/40 text-foreground hover:border-sky-500/60"
                            )}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Extra Properties */}
                  {Object.keys(selectedComp.extra_fields).length > 0 && (
                    <div className="space-y-1 border-t border-border pt-2">
                      <div className="text-[11px] font-medium text-foreground">Allegro 属性字段</div>
                      <div className="space-y-0.5 font-mono text-[10px]">
                        {Object.entries(selectedComp.extra_fields).map(([k, v]) => (
                          <div key={k} className="flex justify-between gap-2">
                            <span className="shrink-0 text-muted-foreground">{k}</span>
                            <span className="break-all text-right">{v || "-"}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </ScrollArea>
  );
}
