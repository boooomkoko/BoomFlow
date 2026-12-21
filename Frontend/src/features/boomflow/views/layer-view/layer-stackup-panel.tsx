import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Separator } from "@/components/ui/separator";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_SWATCH_RADIUS
} from "@/features/boomflow/constants";
import type {
  LayerViewConductiveLayer,
  LayerViewContext
} from "@/features/boomflow/generated";
import type { LayerViewPrefs } from "@/features/boomflow/stores/layer-view-store";
import { cn } from "@/lib/utils";

import { getLayerHotkeyBadge, resolveOverlaySideScope } from "./layer-view-helpers";

interface LayerStackupPanelProps {
  context: LayerViewContext | null;
  prefs: LayerViewPrefs;
  disabled: boolean;
  onSoloLayer: (layerIndex: number) => void;
  onToggleLayers: (layers: string[], mode: "on" | "off" | "toggle", label: string) => void;
  onExecuteAction: (action: string, overrideSignalOnly?: boolean) => void;
}

type SwatchCol = "etch" | "pin" | "via" | "drc";

function layerPathForCol(col: SwatchCol, name: string): string {
  switch (col) {
    case "etch":
      return `ETCH/${name}`;
    case "pin":
      return `PIN/${name}`;
    case "via":
      return `VIA CLASS/${name}`;
    case "drc":
      return `DRC ERROR CLASS/${name}`;
  }
}

export function LayerStackupPanel({
  context,
  prefs,
  disabled,
  onSoloLayer,
  onToggleLayers,
  onExecuteAction
}: LayerStackupPanelProps) {
  const { t } = useTranslation("layer-view");
  const layers = context?.layers ?? [];
  const overlays = context?.overlays;

  const handleToggleColumn = (col: SwatchCol) => {
    if (layers.length === 0) return;
    const allOn = layers.every((l) => l[col]);
    const paths = layers.map((l) => layerPathForCol(col, l.name));
    onToggleLayers(paths, allOn ? "off" : "on", col.toUpperCase());
  };

  const handleToggleAllMatrix = () => {
    if (layers.length === 0) return;
    const allOn = layers.every((l) => l.etch && l.pin && l.via && l.drc);
    const paths: string[] = [];
    for (const l of layers) {
      paths.push(
        `ETCH/${l.name}`,
        `PIN/${l.name}`,
        `VIA CLASS/${l.name}`,
        `DRC ERROR CLASS/${l.name}`
      );
    }
    onToggleLayers(paths, allOn ? "off" : "on", "All Conductors");
  };

  const handleToggleRowAll = (layer: LayerViewConductiveLayer) => {
    const allOn = layer.etch && layer.pin && layer.via && layer.drc;
    onToggleLayers(
      [
        `ETCH/${layer.name}`,
        `PIN/${layer.name}`,
        `VIA CLASS/${layer.name}`,
        `DRC ERROR CLASS/${layer.name}`
      ],
      allOn ? "off" : "on",
      layer.name
    );
  };

  const handleToggleCell = (layer: LayerViewConductiveLayer, col: SwatchCol) => {
    const path = layerPathForCol(col, layer.name);
    onToggleLayers([path], layer[col] ? "off" : "on", `${layer.name} ${col.toUpperCase()}`);
  };

  const overlayScope = resolveOverlaySideScope(context);
  const overlayScopeHint =
    layers.length === 0
      ? t("overlays.hint")
      : overlayScope === "top"
        ? t("overlays.hintTop")
        : overlayScope === "bottom"
          ? t("overlays.hintBottom")
          : t("overlays.hintBoth");

  const sideAwareTooltip = (label: string, active: boolean) => {
    if (active) {
      return t("overlays.tooltipOff", { label });
    }
    const scopeText =
      overlayScope === "top"
        ? t("overlays.scopeTop")
        : overlayScope === "bottom"
          ? t("overlays.scopeBottom")
          : t("overlays.scopeBoth");
    return t("overlays.tooltipOnScoped", { scope: scopeText, label });
  };

  const overlayItems: {
    key: "silk" | "mask" | "place" | "keepout" | "drc" | "outline";
    action: string;
    label: string;
    title: string;
    active: boolean;
  }[] = [
    {
      key: "silk",
      action: "overlay:silk",
      label: t("overlays.silk"),
      title: sideAwareTooltip(t("overlays.silk"), Boolean(overlays?.silk)),
      active: Boolean(overlays?.silk)
    },
    {
      key: "mask",
      action: "overlay:mask",
      label: t("overlays.mask"),
      title: sideAwareTooltip(t("overlays.mask"), Boolean(overlays?.mask)),
      active: Boolean(overlays?.mask)
    },
    {
      key: "place",
      action: "overlay:place",
      label: t("overlays.place"),
      title: sideAwareTooltip(t("overlays.place"), Boolean(overlays?.place)),
      active: Boolean(overlays?.place)
    },
    {
      key: "keepout",
      action: "overlay:keepout",
      label: t("overlays.keepout"),
      title: sideAwareTooltip(t("overlays.keepout"), Boolean(overlays?.keepout)),
      active: Boolean(overlays?.keepout)
    },
    {
      key: "drc",
      action: "overlay:drc",
      label: t("overlays.drc"),
      title: overlays?.drc
        ? t("overlays.tooltipOff", { label: t("overlays.drc") })
        : t("overlays.tooltipOnCurrent", { label: t("overlays.drc") }),
      active: Boolean(overlays?.drc)
    },
    {
      key: "outline",
      action: "overlay:outline",
      label: t("overlays.outline"),
      title: overlays?.outline
        ? t("overlays.tooltipOff", { label: t("overlays.outline") })
        : t("overlays.tooltipOnSimple", { label: t("overlays.outline") }),
      active: Boolean(overlays?.outline)
    }
  ];

  const colAllState = (col: SwatchCol) => {
    if (layers.length === 0) return "none" as const;
    const onCount = layers.filter((l) => l[col]).length;
    if (onCount === layers.length) return "all" as const;
    if (onCount > 0) return "some" as const;
    return "none" as const;
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Stack-Up Color Swatch Matrix */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-xs font-medium">
            <IconPlaceholder
              lucide="Layers"
              hugeicons="Layers01Icon"
              remixicon="RiStackLine"
              className="size-3.5 text-muted-foreground"
            />
            <span>{t("stackup.title")}</span>
            {layers.length > 0 && (
              <Badge variant="secondary" className="font-mono text-[10px]">
                {layers.length}L
              </Badge>
            )}
          </CardTitle>
          <CardAction>
            <span className="text-[11px] text-muted-foreground">
              {t("stackup.clickHint")}
            </span>
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {layers.length === 0 ? (
            <div
              className={cn(
                "border border-dashed border-border/80 bg-muted/20 px-3 py-6 text-center text-xs text-muted-foreground",
                SHADCN_ITEM_RADIUS
              )}
            >
              {t("stackup.empty")}
            </div>
          ) : (
            <div className="space-y-1">
              {/* Column Master Headers */}
              <div className="grid grid-cols-[minmax(0,1fr)_30px_30px_30px_30px_28px] items-center gap-1 px-1 pb-0.5 text-[11px] text-muted-foreground">
                <span className="truncate font-medium">{t("stackup.colLayer")}</span>
                {(["etch", "pin", "via", "drc"] as const).map((col) => {
                  const st = colAllState(col);
                  return (
                    <button
                      key={col}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleToggleColumn(col)}
                      title={t("stackup.toggleColTitle", { col: col.toUpperCase() })}
                      className={cn(
                        "cursor-pointer px-0.5 py-0.5 text-center font-medium transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
                        SHADCN_CONTROL_RADIUS,
                        st === "all" && "text-foreground"
                      )}
                    >
                      {col === "drc" ? "DRC" : col.charAt(0).toUpperCase() + col.slice(1)}
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={disabled}
                  onClick={handleToggleAllMatrix}
                  title={t("stackup.toggleAllTitle")}
                  className={cn(
                    "cursor-pointer px-0.5 py-0.5 text-center font-medium transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  All
                </button>
              </div>

              {/* Layer Rows */}
              <div className="space-y-1">
                {layers.map((layer) => {
                  const isCurrent =
                    context?.currentLayerIndex === layer.index && !context?.currentFilmName;
                  const allCellsOn = layer.etch && layer.pin && layer.via && layer.drc;
                  const anyCellOn = layer.etch || layer.pin || layer.via || layer.drc;
                  const hotkeyBadge = getLayerHotkeyBadge(layer, layers, prefs);

                  return (
                    <div
                      key={`${layer.index}-${layer.name}`}
                      className={cn(
                        "grid grid-cols-[minmax(0,1fr)_30px_30px_30px_30px_28px] items-center gap-1 px-1 py-0.5 transition-colors",
                        SHADCN_ITEM_RADIUS,
                        isCurrent ? "bg-accent/70" : "hover:bg-muted/45"
                      )}
                    >
                      {/* Clickable Layer Name -> Solo */}
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => onSoloLayer(layer.index)}
                        title={t("stackup.soloLayerTitle", { name: layer.name })}
                        className={cn(
                          "flex min-w-0 cursor-pointer items-center gap-1.5 px-1 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        <span
                          className="size-2 shrink-0 rounded-full ring-1 ring-black/20 dark:ring-white/25"
                          style={{ backgroundColor: layer.colorHex }}
                        />
                        <span
                          className={cn(
                            "truncate font-mono text-xs",
                            isCurrent || anyCellOn
                              ? "font-medium text-foreground"
                              : "text-muted-foreground"
                          )}
                        >
                          {layer.name}
                        </span>
                        {layer.isPlane && (
                          <span className="shrink-0 rounded bg-muted px-1 text-[9px] font-medium text-muted-foreground">
                            {layer.isNegative ? t("stackup.negShort") : "P"}
                          </span>
                        )}
                        {hotkeyBadge && (
                          <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/85">
                            {hotkeyBadge}
                          </span>
                        )}
                      </button>

                      {/* 4 Real RGB Color Swatches */}
                      {(["etch", "pin", "via", "drc"] as const).map((col) => {
                        const visible = layer[col];
                        const hex = col === "drc" ? layer.drcColorHex : layer.colorHex;
                        return (
                          <button
                            key={col}
                            type="button"
                            disabled={disabled}
                            aria-pressed={visible}
                            onClick={() => handleToggleCell(layer, col)}
                            title={`${layer.name} · ${col.toUpperCase()} (${visible ? "ON" : "OFF"})`}
                            className={cn(
                              "mx-auto flex size-5 cursor-pointer items-center justify-center border transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                              SHADCN_SWATCH_RADIUS,
                              visible
                                ? "border-black/25 shadow-2xs hover:brightness-110 dark:border-white/25"
                                : "border-border/80 bg-muted/35 hover:border-foreground/40"
                            )}
                            style={visible ? { backgroundColor: hex } : undefined}
                          />
                        );
                      })}

                      {/* Row All Toggle */}
                      <button
                        type="button"
                        disabled={disabled}
                        aria-pressed={allCellsOn}
                        onClick={() => handleToggleRowAll(layer)}
                        title={t("stackup.toggleRowTitle", { name: layer.name })}
                        className={cn(
                          "mx-auto flex size-5 cursor-pointer items-center justify-center border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                          SHADCN_SWATCH_RADIUS,
                          allCellsOn
                            ? "border-primary bg-primary text-primary-foreground"
                            : anyCellOn
                              ? "border-primary/60 bg-primary/15 text-primary"
                              : "border-border/80 bg-muted/30 text-transparent hover:border-foreground/40"
                        )}
                      >
                        {allCellsOn ? (
                          <IconPlaceholder
                            lucide="Check"
                            hugeicons="Tick02Icon"
                            remixicon="RiCheckLine"
                            className="size-3"
                          />
                        ) : anyCellOn ? (
                          <span className="size-1.5 rounded-full bg-primary" />
                        ) : null}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Quick Switch + Sticky Overlays */}
      <Card size="sm">
        <CardContent className="space-y-2.5">
          <div className="grid grid-cols-4 gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || layers.length === 0}
              onClick={() => onExecuteAction("preset:top", false)}
            >
              {t("quick.top")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || layers.length === 0}
              onClick={() => onExecuteAction("preset:bot", false)}
            >
              {t("quick.bottom")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || layers.length === 0}
              onClick={() => onExecuteAction("preset:both", false)}
            >
              {t("quick.both")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || layers.length === 0}
              onClick={() => onExecuteAction("preset:swap", false)}
              title={t("quick.swapTitle")}
            >
              <IconPlaceholder
                lucide="ArrowLeftRight"
                hugeicons="ArrowLeftRightIcon"
                remixicon="RiArrowLeftRightLine"
                className="size-3"
              />
              <span>{t("quick.swap")}</span>
            </Button>
          </div>

          <Separator />

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>{t("overlays.title")}</span>
              <span>{overlayScopeHint}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {overlayItems.map((ov) => (
                <Button
                  key={ov.key}
                  type="button"
                  size="xs"
                  variant={ov.active ? "secondary" : "outline"}
                  disabled={disabled}
                  onClick={() => onExecuteAction(ov.action, false)}
                  title={ov.title}
                  className={cn(ov.active && "ring-1 ring-primary/40")}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      ov.active ? "bg-primary" : "bg-muted-foreground/40"
                    )}
                  />
                  <span>{ov.label}</span>
                </Button>
              ))}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onExecuteAction("overlay:rats_on", false)}
              >
                {t("overlays.ratsOn")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onExecuteAction("overlay:rats_off", false)}
              >
                {t("overlays.ratsOff")}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
