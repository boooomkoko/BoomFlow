import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_SWATCH_RADIUS
} from "@/features/boomflow/constants";
import type { LayerViewContext } from "@/features/boomflow/generated";
import type { SavedLayerSnapshot } from "@/features/boomflow/stores/layer-view-store";
import { cn } from "@/lib/utils";

import {
  getProcessLayerPaths,
  PROCESS_MATRIX_KINDS,
  type ProcessRowKind
} from "./layer-view-helpers";

interface LayerFilmsPanelProps {
  context: LayerViewContext | null;
  snapshots: readonly SavedLayerSnapshot[];
  disabled: boolean;
  settingUpArtwork: boolean;
  onApplyFilm: (filmName: string, overlay: boolean) => void;
  onQuickSetupArtwork: () => void;
  onNavigateQuickExport: () => void;
  onExecuteAction: (action: string, overrideSignalOnly?: boolean) => void;
  onToggleLayers: (layers: string[], mode: "on" | "off" | "toggle", label: string) => void;
  onCaptureSnapshot: (name: string) => Promise<boolean>;
  onApplySnapshot: (snapshot: SavedLayerSnapshot) => void;
  onRemoveSnapshot: (id: string) => void;
}

export function LayerFilmsPanel({
  context,
  snapshots,
  disabled,
  settingUpArtwork,
  onApplyFilm,
  onQuickSetupArtwork,
  onNavigateQuickExport,
  onExecuteAction,
  onToggleLayers,
  onCaptureSnapshot,
  onApplySnapshot,
  onRemoveSnapshot
}: LayerFilmsPanelProps) {
  const { t } = useTranslation("layer-view");
  const [snapName, setSnapName] = useState("");
  const [subclassQuery, setSubclassQuery] = useState("");

  const films = context?.films ?? [];
  const currentFilmName = context?.currentFilmName ?? "";
  const processMatrix = context?.processMatrix;
  const subclasses = context?.subclasses ?? [];

  const filteredSubclasses = useMemo(() => {
    const q = subclassQuery.trim().toLowerCase();
    if (!q) return subclasses.slice(0, 60);
    return subclasses.filter((item) => item.path.toLowerCase().includes(q)).slice(0, 80);
  }, [subclasses, subclassQuery]);

  const handleToggleProcess = (kind: ProcessRowKind, side: "TOP" | "BOTTOM" | "ALL") => {
    const row = processMatrix?.[kind];
    if (side === "ALL") {
      const bothOn = Boolean(row?.top && row?.bottom);
      onToggleLayers(
        [...getProcessLayerPaths(kind, "TOP"), ...getProcessLayerPaths(kind, "BOTTOM")],
        bothOn ? "off" : "on",
        t(`process.${kind}`)
      );
      return;
    }
    const isOn = side === "TOP" ? Boolean(row?.top) : Boolean(row?.bottom);
    onToggleLayers(
      getProcessLayerPaths(kind, side),
      isOn ? "off" : "on",
      `${t(`process.${kind}`)} ${side}`
    );
  };

  const handleSaveSnapshot = async () => {
    const ok = await onCaptureSnapshot(snapName.trim());
    if (ok) {
      setSnapName("");
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Artwork Films + Quick Setup / Gerber Export Linkage */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-xs font-medium">
            <IconPlaceholder
              lucide="FileDown"
              hugeicons="FileExportIcon"
              remixicon="RiFileDownloadLine"
              className="size-3.5 text-muted-foreground"
            />
            <span>{t("films.title")}</span>
            <Badge variant="secondary" className="font-mono text-[10px]">
              {films.length}
            </Badge>
          </CardTitle>
          <CardAction>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled || settingUpArtwork}
                onClick={onQuickSetupArtwork}
                title={t("films.quickSetupTitle")}
              >
                <IconPlaceholder
                  lucide={settingUpArtwork ? "Loader2" : "Sparkles"}
                  hugeicons={settingUpArtwork ? "Loading03Icon" : "SparklesIcon"}
                  remixicon={settingUpArtwork ? "RiLoader4Line" : "RiSparklingLine"}
                  className={cn("size-3", settingUpArtwork && "animate-spin")}
                />
                <span>{t("films.quickSetup")}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onNavigateQuickExport}
                title={t("films.openGerberTitle")}
              >
                <span>{t("films.openGerber")}</span>
                <IconPlaceholder
                  lucide="ExternalLink"
                  hugeicons="LinkSquare02Icon"
                  remixicon="RiExternalLinkLine"
                  className="size-3"
                />
              </Button>
            </div>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-2.5">
          {/* Slide Stepping Bar */}
          {films.length > 0 && (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onExecuteAction("film:prev", false)}
              >
                <IconPlaceholder
                  lucide="ChevronLeft"
                  hugeicons="ArrowLeft01Icon"
                  remixicon="RiArrowLeftSLine"
                  className="size-3"
                />
                <span>{t("films.prev")}</span>
              </Button>
              <div
                className={cn(
                  "flex-1 truncate border border-border/70 bg-muted/25 px-2 py-0.5 text-center font-mono text-[11px]",
                  SHADCN_CONTROL_RADIUS,
                  currentFilmName ? "font-medium text-foreground" : "text-muted-foreground"
                )}
                title={currentFilmName || t("films.noActiveFilm")}
              >
                {currentFilmName || t("films.noActiveFilm")}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onExecuteAction("film:next", false)}
              >
                <span>{t("films.next")}</span>
                <IconPlaceholder
                  lucide="ChevronRight"
                  hugeicons="ArrowRight01Icon"
                  remixicon="RiArrowRightSLine"
                  className="size-3"
                />
              </Button>
            </div>
          )}

          {/* Film Grid */}
          {films.length === 0 ? (
            <div
              className={cn(
                "flex flex-col items-center gap-2 border border-dashed border-border/80 bg-muted/20 px-3 py-4 text-center",
                SHADCN_ITEM_RADIUS
              )}
            >
              <p className="text-xs text-muted-foreground">{t("films.empty")}</p>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={disabled || settingUpArtwork}
                onClick={onQuickSetupArtwork}
              >
                <IconPlaceholder
                  lucide={settingUpArtwork ? "Loader2" : "Sparkles"}
                  hugeicons={settingUpArtwork ? "Loading03Icon" : "SparklesIcon"}
                  remixicon={settingUpArtwork ? "RiLoader4Line" : "RiSparklingLine"}
                  className={cn("size-3", settingUpArtwork && "animate-spin")}
                />
                <span>{t("films.quickSetup")}</span>
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              {films.map((film) => {
                const isActive = currentFilmName === film.name;
                return (
                  <div
                    key={film.name}
                    className={cn(
                      "flex min-w-0 items-center border transition-colors",
                      SHADCN_ITEM_RADIUS,
                      isActive
                        ? "border-primary/60 bg-primary/10"
                        : "border-border/80 bg-card hover:bg-muted/40"
                    )}
                  >
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onApplyFilm(film.name, false)}
                      title={t("films.applyFilmTitle", { name: film.name, count: film.layerCount })}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-1 px-2 py-1 text-left disabled:pointer-events-none disabled:opacity-50"
                    >
                      <span
                        className={cn(
                          "truncate font-mono text-[11px]",
                          isActive ? "font-semibold text-foreground" : "text-foreground/90"
                        )}
                      >
                        {film.name}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {film.layerCount}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onApplyFilm(film.name, true)}
                      title={t("films.overlayFilmTitle", { name: film.name })}
                      className="flex shrink-0 cursor-pointer items-center justify-center border-l border-border/60 px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                    >
                      <IconPlaceholder
                        lucide="Plus"
                        hugeicons="Add01Icon"
                        remixicon="RiAddLine"
                        className="size-3"
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <Separator />

          {/* 4 Quick Scene Presets */}
          <div className="grid grid-cols-4 gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => onExecuteAction("preset:place_top", false)}
            >
              {t("scenes.placeTop")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => onExecuteAction("preset:place_bot", false)}
            >
              {t("scenes.placeBot")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => onExecuteAction("preset:silk_top", false)}
            >
              {t("scenes.silkTop")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => onExecuteAction("preset:silk_bot", false)}
            >
              {t("scenes.silkBot")}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Top / Bottom Process Matrix */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="text-xs font-medium">{t("process.title")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1">
          <div className="grid grid-cols-[minmax(0,1fr)_48px_48px_36px] items-center gap-1 px-1 text-[11px] text-muted-foreground">
            <span>{t("process.colType")}</span>
            <span className="text-center">Top</span>
            <span className="text-center">Bot</span>
            <span className="text-center">All</span>
          </div>
          {PROCESS_MATRIX_KINDS.map((kind) => {
            const row = processMatrix?.[kind];
            const topOn = Boolean(row?.top);
            const botOn = Boolean(row?.bottom);
            const bothOn = topOn && botOn;
            const anyOn = topOn || botOn;
            const swatchHex = row?.colorHex || "#94A3B8";
            return (
              <div
                key={kind}
                className={cn(
                  "grid grid-cols-[minmax(0,1fr)_48px_48px_36px] items-center gap-1 px-1 py-0.5 hover:bg-muted/40",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5 text-xs">
                  <span
                    className="size-2 shrink-0 rounded-full ring-1 ring-black/20 dark:ring-white/25"
                    style={{ backgroundColor: swatchHex }}
                  />
                  <span className="truncate">{t(`process.${kind}`)}</span>
                </span>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={topOn}
                  onClick={() => handleToggleProcess(kind, "TOP")}
                  className={cn(
                    "mx-auto flex h-5 w-10 cursor-pointer items-center justify-center border text-[10px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
                    SHADCN_SWATCH_RADIUS,
                    topOn
                      ? "border-primary/60 bg-primary/15 text-foreground"
                      : "border-border/80 bg-muted/30 text-muted-foreground hover:border-foreground/40"
                  )}
                >
                  {topOn ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={botOn}
                  onClick={() => handleToggleProcess(kind, "BOTTOM")}
                  className={cn(
                    "mx-auto flex h-5 w-10 cursor-pointer items-center justify-center border text-[10px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
                    SHADCN_SWATCH_RADIUS,
                    botOn
                      ? "border-primary/60 bg-primary/15 text-foreground"
                      : "border-border/80 bg-muted/30 text-muted-foreground hover:border-foreground/40"
                  )}
                >
                  {botOn ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={bothOn}
                  onClick={() => handleToggleProcess(kind, "ALL")}
                  className={cn(
                    "mx-auto flex size-5 cursor-pointer items-center justify-center border transition-colors disabled:pointer-events-none disabled:opacity-50",
                    SHADCN_SWATCH_RADIUS,
                    bothOn
                      ? "border-primary bg-primary text-primary-foreground"
                      : anyOn
                        ? "border-primary/60 bg-primary/15 text-primary"
                        : "border-border/80 bg-muted/30 text-transparent hover:border-foreground/40"
                  )}
                >
                  {bothOn ? (
                    <IconPlaceholder
                      lucide="Check"
                      hugeicons="Tick02Icon"
                      remixicon="RiCheckLine"
                      className="size-3"
                    />
                  ) : anyOn ? (
                    <span className="size-1.5 rounded-full bg-primary" />
                  ) : null}
                </button>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Cross-Board Saved Snapshots */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="text-xs font-medium">{t("snapshots.title")}</CardTitle>
          <CardAction>
            <span className="text-[11px] text-muted-foreground">{t("snapshots.subtitle")}</span>
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Input
              value={snapName}
              onChange={(e) => setSnapName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !disabled) {
                  void handleSaveSnapshot();
                }
              }}
              placeholder={t("snapshots.placeholder")}
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => void handleSaveSnapshot()}
            >
              <IconPlaceholder
                lucide="Save"
                hugeicons="FloppyDiskIcon"
                remixicon="RiSave3Line"
                className="size-3.5"
              />
              <span>{t("snapshots.save")}</span>
            </Button>
          </div>
          {snapshots.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {snapshots.map((snap) => (
                <div
                  key={snap.id}
                  className={cn(
                    "inline-flex items-center border border-border/80 bg-muted/25 text-xs",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onApplySnapshot(snap)}
                    className="cursor-pointer px-2 py-0.5 text-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                  >
                    {snap.name}
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveSnapshot(snap.id)}
                    title={t("snapshots.delete")}
                    className="cursor-pointer border-l border-border/60 px-1 py-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <IconPlaceholder
                      lucide="X"
                      hugeicons="Cancel01Icon"
                      remixicon="RiCloseLine"
                      className="size-3"
                    />
                  </button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Other Subclasses Quick Search */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-xs font-medium">
            <IconPlaceholder
              lucide="Search"
              hugeicons="Search01Icon"
              remixicon="RiSearchLine"
              className="size-3.5 text-muted-foreground"
            />
            <span>{t("subclasses.title")}</span>
            <Badge variant="secondary" className="font-mono text-[10px]">
              {subclasses.length}
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Input
              value={subclassQuery}
              onChange={(e) => setSubclassQuery(e.target.value)}
              placeholder={t("subclasses.placeholder")}
              className="min-w-0 flex-1"
            />
            {subclassQuery && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                onClick={() => setSubclassQuery("")}
                title={t("subclasses.clear")}
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-3.5"
                />
              </Button>
            )}
          </div>
          {filteredSubclasses.length === 0 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">
              {t("subclasses.empty")}
            </p>
          ) : (
            <ScrollArea
              className={cn("border border-border/70 bg-muted/15", SHADCN_ITEM_RADIUS)}
              viewportClassName="max-h-40 [&>div]:!block"
            >
              <div className="space-y-0.5 p-1">
                {filteredSubclasses.map((sub) => (
                  <button
                    key={sub.path}
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      onToggleLayers([sub.path], sub.visible ? "off" : "on", sub.path)
                    }
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="size-2 shrink-0 rounded-full ring-1 ring-black/20 dark:ring-white/25"
                        style={{ backgroundColor: sub.colorHex }}
                      />
                      <span
                        className={cn(
                          "truncate font-mono text-[11px]",
                          sub.visible ? "font-medium text-foreground" : "text-muted-foreground"
                        )}
                      >
                        {sub.path}
                      </span>
                    </span>
                    <span
                      className={cn(
                        "shrink-0 font-mono text-[10px]",
                        sub.visible ? "font-medium text-primary" : "text-muted-foreground/70"
                      )}
                    >
                      {sub.visible ? "ON" : "OFF"}
                    </span>
                  </button>
                ))}
              </div>
            </ScrollArea>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
