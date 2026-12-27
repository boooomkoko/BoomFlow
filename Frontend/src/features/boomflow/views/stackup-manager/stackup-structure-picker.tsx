import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  ImpedanceTargetMode,
  ImpedanceTopology,
  LayerPhysicalClass
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

import {
  findSi9000Model,
  getCompatibleSi9000Models,
  SI9000_MODELS,
  StructureDiagramSvg,
  type Si9000Category,
  type Si9000ModelSpec
} from "./stackup-structure-diagrams";

export interface StructureSelection {
  mode: ImpedanceTargetMode;
  topologyOverride: ImpedanceTopology | null;
}

interface StackupStructurePickerProps {
  mode: ImpedanceTargetMode;
  topologyOverride: ImpedanceTopology | null;
  /** Optional fallback topology shown on the mini icon when `topologyOverride === null`. */
  previewTopology?: ImpedanceTopology;
  /**
   * When set, switches to **Per-Layer Mode** (Impedance Matrix row):
   * locks the SE/Diff mode to the parent rule and strictly filters models to
   * those physically realizable on this layer (`outer` / `inner_stripline` / `inner_embedded`).
   */
  layerClass?: LayerPhysicalClass;
  layerName?: string;
  detectedTopology?: ImpedanceTopology;
  allowAuto?: boolean;
  size?: "default" | "sm" | "xs";
  className?: string;
  onSelect: (selection: StructureSelection) => void;
}

const CATEGORIES: Array<{ id: "all" | Si9000Category; labelKey: string }> = [
  { id: "all", labelKey: "si9000.catAll" },
  { id: "microstrip", labelKey: "si9000.catMicrostrip" },
  { id: "coplanar", labelKey: "si9000.catCoplanar" },
  { id: "stripline", labelKey: "si9000.catStripline" },
  { id: "broadside", labelKey: "si9000.catBroadside" }
];

export const StackupStructurePicker = memo(function StackupStructurePicker({
  mode,
  topologyOverride,
  previewTopology,
  layerClass,
  layerName,
  detectedTopology,
  allowAuto = true,
  size = "default",
  className,
  onSelect
}: StackupStructurePickerProps) {
  const { t } = useTranslation("stackup-manager");
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<"all" | Si9000Category>("all");

  const isPerLayerMode = layerClass !== undefined;
  const isCustomOverride = topologyOverride !== null;

  const activeModel = useMemo(
    () => findSi9000Model(topologyOverride, mode),
    [mode, topologyOverride]
  );

  const compatibleModels = useMemo(() => {
    if (!layerClass) return [];
    return getCompatibleSi9000Models(layerClass, mode, detectedTopology);
  }, [detectedTopology, layerClass, mode]);

  const filteredModels = useMemo(() => {
    if (isPerLayerMode) return compatibleModels;
    if (category === "all") return SI9000_MODELS;
    return SI9000_MODELS.filter((m) => m.category === category);
  }, [category, compatibleModels, isPerLayerMode]);

  const autoTopo: ImpedanceTopology =
    detectedTopology ?? previewTopology ?? "coated_microstrip";
  const triggerTopo: ImpedanceTopology = topologyOverride ?? autoTopo;

  const triggerLabel = isPerLayerMode
    ? t(`impedance.topologies.${triggerTopo}`)
    : activeModel
      ? t(`si9000.models.${activeModel.i18nKey}`)
      : mode === "differential"
        ? t("si9000.autoDiff")
        : t("si9000.autoSe");

  const handlePickAuto = (nextMode: ImpedanceTargetMode) => {
    onSelect({ mode: nextMode, topologyOverride: null });
    setOpen(false);
  };

  const handlePickModel = (model: Si9000ModelSpec) => {
    onSelect({ mode: isPerLayerMode ? mode : model.mode, topologyOverride: model.topology });
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={isPerLayerMode && isCustomOverride ? "secondary" : "outline"}
          size={size}
          className={cn(
            "justify-between gap-1 font-normal",
            isPerLayerMode && isCustomOverride && "border-primary/40 bg-primary/8 text-foreground",
            isPerLayerMode && !isCustomOverride && "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
            className
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <StructureDiagramSvg
              topology={triggerTopo}
              mode={mode}
              size="mini"
              className={cn("shrink-0", size === "xs" ? "h-3.5 w-6" : "h-4 w-7")}
            />
            <span
              className={cn(
                "truncate",
                size === "xs" ? "text-[11px]" : "text-xs font-medium",
                isCustomOverride && "font-medium text-foreground"
              )}
            >
              {triggerLabel}
            </span>
          </span>
          <IconPlaceholder
            lucide="ChevronDownIcon"
            hugeicons="UnfoldMoreIcon"
            remixicon="RiArrowDownSLine"
            className={cn("shrink-0 opacity-60", size === "xs" ? "size-3" : "size-3.5")}
          />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={4}
        className={cn(
          "p-2.5",
          isPerLayerMode
            ? "w-[min(420px,calc(100vw-24px))]"
            : "w-[min(460px,calc(100vw-24px))]"
        )}
      >
        <div className="flex flex-col gap-2">
          {isPerLayerMode ? (
            <>
              {/* Per-Layer Context Header */}
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-semibold text-foreground">
                  {t("si9000.layerCompatibleHeader", {
                    layer: layerName ?? "",
                    layerClass: t(`si9000.layerClasses.${layerClass}`),
                    mode:
                      mode === "differential"
                        ? t("impedance.modeDiff")
                        : t("impedance.modeSe")
                  })}
                </span>
                <Badge variant={mode === "differential" ? "secondary" : "outline"}>
                  {mode === "differential" ? "Diff" : "SE"}
                </Badge>
              </div>

              {/* Per-Layer Auto Option (1-click revert to stackup-matched topology) */}
              {allowAuto ? (
                <button
                  type="button"
                  onClick={() => handlePickAuto(mode)}
                  className={cn(
                    "flex items-center gap-2 border px-2 py-1.5 text-left transition-colors hover:bg-accent/60",
                    SHADCN_ITEM_RADIUS,
                    !isCustomOverride
                      ? "border-primary bg-primary/8 text-foreground"
                      : "border-border bg-card text-foreground"
                  )}
                >
                  <StructureDiagramSvg
                    topology={autoTopo}
                    mode={mode}
                    size="mini"
                    className="h-6 w-11 shrink-0"
                  />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs font-semibold">
                      {t("si9000.layerAutoTitle")}
                    </span>
                    <span className="truncate text-[10px] text-muted-foreground">
                      {t("si9000.layerAutoCurrent", {
                        topo: t(`impedance.topologies.${autoTopo}`)
                      })}
                    </span>
                  </div>
                  {!isCustomOverride ? (
                    <Badge variant="secondary" className="shrink-0">
                      {t("impedance.autoBadge")}
                    </Badge>
                  ) : null}
                </button>
              ) : null}

              <span className="border-t border-border/60 pt-1.5 text-[10px] text-muted-foreground">
                {t("si9000.layerPickerHint")}
              </span>
            </>
          ) : (
            <>
              {/* Full Sandbox Mode: Auto Quick Row + Category Tabs */}
              {allowAuto ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t("si9000.autoGroupLabel")}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(["single_ended", "differential"] as const).map((m) => {
                      const selected = topologyOverride === null && mode === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => handlePickAuto(m)}
                          className={cn(
                            "flex items-center gap-2 border px-2 py-1.5 text-left transition-colors hover:bg-accent/60",
                            SHADCN_ITEM_RADIUS,
                            selected
                              ? "border-primary bg-primary/8 text-foreground"
                              : "border-border bg-card text-foreground"
                          )}
                        >
                          <StructureDiagramSvg
                            topology="coated_microstrip"
                            mode={m}
                            size="mini"
                            className="h-6 w-10 shrink-0"
                          />
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate text-xs font-semibold">
                              {m === "differential"
                                ? t("si9000.autoDiff")
                                : t("si9000.autoSe")}
                            </span>
                            <span className="truncate text-[10px] text-muted-foreground">
                              {t("si9000.autoDesc")}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                {CATEGORIES.map((c) => (
                  <Button
                    key={c.id}
                    type="button"
                    variant={category === c.id ? "secondary" : "ghost"}
                    size="xs"
                    onClick={() => setCategory(c.id)}
                  >
                    {t(c.labelKey)}
                  </Button>
                ))}
              </div>
            </>
          )}

          {/* Polar Si9000 Models Visual Grid */}
          <ScrollArea
            className="w-full"
            viewportClassName="max-h-72 [&>div]:!block"
          >
            <div className="grid grid-cols-1 gap-1.5 p-0.5 sm:grid-cols-2">
              {filteredModels.map((model) => {
                const selected =
                  topologyOverride === model.topology && mode === model.mode;
                return (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => handlePickModel(model)}
                    className={cn(
                      "flex items-center gap-2 border px-2 py-1.5 text-left transition-colors hover:bg-accent/60",
                      SHADCN_ITEM_RADIUS,
                      selected
                        ? "border-primary bg-primary/8"
                        : "border-border/80 bg-card"
                    )}
                  >
                    <StructureDiagramSvg
                      topology={model.topology}
                      mode={model.mode}
                      size="mini"
                      className="h-7 w-12 shrink-0"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate text-xs font-medium text-foreground">
                          {t(`si9000.models.${model.i18nKey}`)}
                        </span>
                        {!isPerLayerMode ? (
                          <Badge
                            variant={
                              model.mode === "differential" ? "secondary" : "outline"
                            }
                            className="shrink-0 px-1 py-0 text-[9px]"
                          >
                            {model.mode === "differential" ? "Diff" : "SE"}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">
                        {model.polarName}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </ScrollArea>
        </div>
      </PopoverContent>
    </Popover>
  );
});
