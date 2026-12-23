import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type { QuickExportContext } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import { collectSelectableAllegroLayers } from "./quick-export-presets";

interface AllegroLayerPickerDialogProps {
  open: boolean;
  title: string;
  description?: string;
  context: QuickExportContext | null;
  selectedLayers: string[];
  defaultLayers?: string[];
  onOpenChange: (open: boolean) => void;
  onConfirm: (layers: string[]) => void;
}

const CLASS_ORDER = [
  "BOARD GEOMETRY",
  "PACKAGE GEOMETRY",
  "REF DES",
  "ETCH",
  "PIN",
  "VIA CLASS",
  "COMPONENT VALUE",
  "MANUFACTURING",
  "DRAWING FORMAT",
  "ROUTE KEEPIN",
  "ROUTE KEEPOUT",
  "PACKAGE KEEPIN",
  "PACKAGE KEEPOUT",
  "VIA KEEPOUT",
  "ANTI ETCH",
  "BOUNDARY",
  "DEVICE TYPE",
  "RIGID FLEX"
];

function splitClassSubclass(full: string): [string, string] {
  const idx = full.indexOf("/");
  if (idx < 0) return ["OTHER", full];
  return [full.slice(0, idx).toUpperCase(), full.slice(idx + 1)];
}

function compareClassNames(a: string, b: string): number {
  const ia = CLASS_ORDER.indexOf(a);
  const ib = CLASS_ORDER.indexOf(b);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.localeCompare(b);
}

export function AllegroLayerPickerDialog({
  open,
  title,
  description,
  context,
  selectedLayers,
  defaultLayers,
  onOpenChange,
  onConfirm
}: AllegroLayerPickerDialogProps) {
  const { t } = useTranslation("quick-export");
  const [draft, setDraft] = useState<string[]>(selectedLayers);
  const [search, setSearch] = useState("");
  const [activeClass, setActiveClass] = useState<string>("BOARD GEOMETRY");
  const [searchClassFilter, setSearchClassFilter] = useState<string>("ALL");
  const [manualLayer, setManualLayer] = useState("");

  const allLayers = useMemo(() => {
    const base = collectSelectableAllegroLayers(context);
    const seen = new Set(base.map((l) => l.toUpperCase()));
    const merged = [...base];
    for (const item of draft) {
      if (item.trim() && !seen.has(item.trim().toUpperCase())) {
        seen.add(item.trim().toUpperCase());
        merged.push(item.trim());
      }
    }
    return merged;
  }, [context, draft]);

  const layersByClass = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const layer of allLayers) {
      const [cls] = splitClassSubclass(layer);
      const arr = map.get(cls);
      if (arr) arr.push(layer);
      else map.set(cls, [layer]);
    }
    return Array.from(map.entries()).sort(([a], [b]) => compareClassNames(a, b));
  }, [allLayers]);

  useEffect(() => {
    if (!open) return;
    setDraft([...selectedLayers]);
    setSearch("");
    setSearchClassFilter("ALL");
    setManualLayer("");
    // Default to the first class present in current selection (ordered by CLASS_ORDER),
    // falling back to BOARD GEOMETRY / first available class.
    const selectedClasses = Array.from(
      new Set(selectedLayers.map((l) => splitClassSubclass(l)[0]))
    ).sort(compareClassNames);
    if (selectedClasses.length > 0) {
      setActiveClass(selectedClasses[0]);
    } else if (layersByClass.length > 0) {
      setActiveClass(layersByClass[0][0]);
    } else {
      setActiveClass("ALL");
    }
  }, [open, selectedLayers]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedUpperSet = useMemo(() => new Set(draft.map((l) => l.toUpperCase())), [draft]);

  const selectedCountByClass = useMemo(() => {
    const map = new Map<string, number>();
    for (const layer of draft) {
      const [cls] = splitClassSubclass(layer);
      map.set(cls, (map.get(cls) ?? 0) + 1);
    }
    return map;
  }, [draft]);

  const query = search.trim().toLowerCase();
  const isSearching = query.length > 0;
  const effectiveClass = isSearching ? searchClassFilter : activeClass;

  // Left sidebar class entries (filtered to matched classes when searching)
  const sidebarClasses = useMemo(() => {
    const result: Array<{ cls: string; total: number; selected: number }> = [];
    for (const [cls, layers] of layersByClass) {
      const matched = isSearching
        ? layers.filter((l) => l.toLowerCase().includes(query))
        : layers;
      if (isSearching && matched.length === 0) continue;
      result.push({
        cls,
        total: matched.length,
        selected: selectedCountByClass.get(cls) ?? 0
      });
    }
    return result;
  }, [layersByClass, isSearching, query, selectedCountByClass]);

  const totalVisibleInSidebar = useMemo(
    () => sidebarClasses.reduce((sum, item) => sum + item.total, 0),
    [sidebarClasses]
  );

  // Right pane grouped subclasses
  const rightGroups = useMemo(() => {
    const groups: Array<[string, string[]]> = [];
    for (const [cls, layers] of layersByClass) {
      if (effectiveClass !== "ALL" && cls !== effectiveClass) continue;
      const filtered = isSearching
        ? layers.filter((l) => l.toLowerCase().includes(query))
        : layers;
      if (filtered.length > 0) {
        groups.push([cls, filtered]);
      }
    }
    return groups;
  }, [layersByClass, effectiveClass, isSearching, query]);

  const rightTotalCount = useMemo(
    () => rightGroups.reduce((sum, [, arr]) => sum + arr.length, 0),
    [rightGroups]
  );

  const singleClassLayers =
    effectiveClass !== "ALL" && rightGroups.length === 1 ? rightGroups[0][1] : null;
  const allSingleClassChecked =
    singleClassLayers !== null &&
    singleClassLayers.length > 0 &&
    singleClassLayers.every((l) => selectedUpperSet.has(l.toUpperCase()));

  const toggleLayer = (layer: string, checked: boolean) => {
    const upper = layer.toUpperCase();
    setDraft((prev) => {
      if (checked) {
        if (prev.some((l) => l.toUpperCase() === upper)) return prev;
        return [...prev, layer];
      }
      return prev.filter((l) => l.toUpperCase() !== upper);
    });
  };

  const handleToggleClassBatch = (layers: string[], checkAll: boolean) => {
    setDraft((prev) => {
      if (checkAll) {
        const seen = new Set(prev.map((l) => l.toUpperCase()));
        const next = [...prev];
        for (const ly of layers) {
          if (!seen.has(ly.toUpperCase())) {
            seen.add(ly.toUpperCase());
            next.push(ly);
          }
        }
        return next;
      }
      const removeSet = new Set(layers.map((l) => l.toUpperCase()));
      return prev.filter((l) => !removeSet.has(l.toUpperCase()));
    });
  };

  const handleAddManual = () => {
    const raw = manualLayer.trim();
    if (!raw || !raw.includes("/")) return;
    const upper = raw.toUpperCase();
    const [cls] = splitClassSubclass(raw);
    setDraft((prev) => (prev.some((l) => l.toUpperCase() === upper) ? prev : [...prev, raw]));
    setManualLayer("");
    setSearch("");
    setSearchClassFilter("ALL");
    setActiveClass(cls);
  };

  const handleSelectSidebarClass = (cls: string) => {
    if (isSearching) {
      setSearchClassFilter(cls);
    } else {
      setActiveClass(cls);
    }
  };

  const handleJumpToLayerClass = (layer: string) => {
    const [cls] = splitClassSubclass(layer);
    setSearch("");
    setSearchClassFilter("ALL");
    setActiveClass(cls);
  };

  const renderSubclassItem = (layer: string) => {
    const checked = selectedUpperSet.has(layer.toUpperCase());
    const [, sub] = splitClassSubclass(layer);
    const isDynamicOutline = sub === "{OUTLINE}";
    return (
      <label
        key={layer}
        title={layer}
        className={cn(
          "flex min-w-0 cursor-pointer items-center gap-2 border px-2 py-1.5 text-xs transition-colors select-none",
          SHADCN_ITEM_RADIUS,
          checked
            ? "border-primary/45 bg-primary/6 text-foreground"
            : "border-border/50 bg-muted/10 text-muted-foreground hover:bg-muted/30 hover:text-foreground"
        )}
      >
        <Checkbox
          checked={checked}
          onCheckedChange={(v) => toggleLayer(layer, v === true)}
          className="shrink-0"
        />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{sub}</span>
        {isDynamicOutline && (
          <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
            {t("layerPicker.dynamicOutlineBadge")}
          </Badge>
        )}
      </label>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-3xl">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-sm">
            <IconPlaceholder
              lucide="Layers"
              hugeicons="Layers01Icon"
              remixicon="RiStackLine"
              className="size-4 shrink-0 text-primary"
            />
            <span>{title}</span>
            <Badge variant="secondary" className="h-5 shrink-0 px-1.5 font-mono text-[10px]">
              {t("layerPicker.selectedCount", { count: draft.length })}
            </Badge>
          </DialogTitle>
          {description && <DialogDescription className="text-xs">{description}</DialogDescription>}
        </DialogHeader>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5">
          {/* Search + Manual Custom Subclass Input */}
          <div className="grid shrink-0 grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setSearchClassFilter("ALL");
                }}
                placeholder={t("layerPicker.searchPlaceholder")}
                className="w-full text-xs"
              />
              {search && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  onClick={() => {
                    setSearch("");
                    setSearchClassFilter("ALL");
                  }}
                  title={t("layerPicker.clearSearch")}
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
            <div className="flex items-center gap-1.5">
              <Input
                value={manualLayer}
                onChange={(e) => setManualLayer(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddManual();
                  }
                }}
                placeholder={t("layerPicker.manualPlaceholder")}
                className="w-full font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                disabled={!manualLayer.trim().includes("/")}
                onClick={handleAddManual}
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="Add01Icon"
                  remixicon="RiAddLine"
                  className="size-3.5"
                />
                {t("layerPicker.addCustom")}
              </Button>
            </div>
          </div>

          {/* Selected Layer Chips (click label to jump to its CLASS, click x to remove) */}
          {draft.length > 0 && (
            <div
              className={cn(
                "shrink-0 space-y-1 border border-border/65 bg-muted/20 p-2",
                SHADCN_ITEM_RADIUS
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t("layerPicker.selectedTitle")}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setDraft([])}
                  className="text-[11px]"
                >
                  {t("layerPicker.clearAll")}
                </Button>
              </div>
              <div className="flex max-h-16 flex-wrap gap-1 overflow-y-auto">
                {draft.map((ly) => (
                  <Badge
                    key={ly}
                    variant="secondary"
                    className="gap-1 px-1.5 py-0.5 font-mono text-[10px]"
                  >
                    <button
                      type="button"
                      onClick={() => handleJumpToLayerClass(ly)}
                      className="cursor-pointer hover:underline"
                      title={ly}
                    >
                      {ly}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleLayer(ly, false)}
                      className="cursor-pointer rounded-xs opacity-70 hover:opacity-100"
                      aria-label={`Remove ${ly}`}
                    >
                      ×
                    </button>
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {/* Left CLASS / Right SUBCLASS Split Picker */}
          <div
            className={cn(
              "grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-hidden border border-border/70 bg-card sm:grid-cols-[204px_minmax(0,1fr)]",
              SHADCN_ITEM_RADIUS
            )}
          >
            {/* Left Column: CLASS List */}
            <div className="flex min-h-0 min-w-0 flex-col border-b border-border/60 sm:border-r sm:border-b-0">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1.5">
                <span className="text-[11px] font-semibold text-foreground">
                  {t("layerPicker.classHeader")}
                </span>
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  {sidebarClasses.length}
                </span>
              </div>
              <ScrollArea
                className="min-h-0 min-w-0 w-full flex-1"
                viewportClassName="max-h-[22vh] sm:h-[44vh] sm:max-h-[44vh] [&>div]:!block"
              >
                <div className="space-y-0.5 p-1.5">
                  <button
                    type="button"
                    onClick={() => handleSelectSidebarClass("ALL")}
                    className={cn(
                      "flex w-full items-center justify-between gap-1.5 px-2 py-1.5 text-left text-[11px] transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      effectiveClass === "ALL"
                        ? "bg-primary text-primary-foreground font-medium"
                        : "text-foreground/85 hover:bg-muted/60"
                    )}
                  >
                    <span className="truncate">
                      {isSearching ? t("layerPicker.allMatches") : t("layerPicker.allClasses")}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 font-mono text-[10px] tabular-nums",
                        effectiveClass === "ALL"
                          ? "text-primary-foreground/80"
                          : "text-muted-foreground"
                      )}
                    >
                      {totalVisibleInSidebar}
                    </span>
                  </button>

                  {sidebarClasses.map(({ cls, total, selected }) => {
                    const isActive = effectiveClass === cls;
                    return (
                      <button
                        key={cls}
                        type="button"
                        title={cls}
                        onClick={() => handleSelectSidebarClass(cls)}
                        className={cn(
                          "flex w-full items-center justify-between gap-1.5 px-2 py-1.5 text-left transition-colors",
                          SHADCN_CONTROL_RADIUS,
                          isActive
                            ? "bg-primary text-primary-foreground font-medium"
                            : "text-foreground/85 hover:bg-muted/60"
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px]">{cls}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          {selected > 0 && (
                            <span
                              className={cn(
                                "rounded-full px-1.5 py-0 font-mono text-[9px] font-semibold leading-4 tabular-nums",
                                isActive
                                  ? "bg-primary-foreground/20 text-primary-foreground"
                                  : "bg-primary/15 text-primary"
                              )}
                            >
                              {selected}
                            </span>
                          )}
                          <span
                            className={cn(
                              "font-mono text-[10px] tabular-nums",
                              isActive ? "text-primary-foreground/75" : "text-muted-foreground"
                            )}
                          >
                            {total}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </ScrollArea>
            </div>

            {/* Right Column: SUBCLASS Checklist */}
            <div className="flex min-h-0 min-w-0 flex-col">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-[11px] font-semibold text-foreground">
                    {effectiveClass === "ALL"
                      ? isSearching
                        ? t("layerPicker.allMatches")
                        : t("layerPicker.subclassHeader")
                      : effectiveClass}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    ({rightTotalCount})
                  </span>
                </div>
                {singleClassLayers && singleClassLayers.length > 0 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="shrink-0 text-[11px]"
                    onClick={() =>
                      handleToggleClassBatch(singleClassLayers, !allSingleClassChecked)
                    }
                  >
                    {allSingleClassChecked
                      ? t("layerPicker.clearClassAll")
                      : t("layerPicker.selectClassAll")}
                  </Button>
                )}
              </div>

              <ScrollArea
                className="min-h-0 min-w-0 w-full flex-1"
                viewportClassName="h-[44vh] max-h-[44vh] [&>div]:!block"
              >
                <div className="p-2.5">
                  {rightGroups.length === 0 ? (
                    <p className="py-12 text-center text-xs text-muted-foreground">
                      {t("layerPicker.noMatch")}
                    </p>
                  ) : effectiveClass !== "ALL" && rightGroups.length === 1 ? (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {rightGroups[0][1].map(renderSubclassItem)}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {rightGroups.map(([cls, layers]) => (
                        <div key={cls} className="space-y-1.5">
                          <div className="flex items-center justify-between border-b border-border/50 pb-1">
                            <span className="font-mono text-[11px] font-semibold text-foreground">
                              {cls}
                            </span>
                            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                              {layers.length}
                            </span>
                          </div>
                          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                            {layers.map(renderSubclassItem)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </ScrollArea>
            </div>
          </div>
        </div>

        <DialogFooter className="shrink-0 flex-row items-center justify-between gap-2 sm:justify-between">
          <div>
            {defaultLayers && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setDraft([...defaultLayers])}
              >
                <IconPlaceholder
                  lucide="RotateCcw"
                  hugeicons="RotateLeft01Icon"
                  remixicon="RiRestartLine"
                  className="size-3.5"
                />
                {t("layerPicker.resetDefault")}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onConfirm(draft);
                onOpenChange(false);
              }}
            >
              <IconPlaceholder
                lucide="Check"
                hugeicons="Tick01Icon"
                remixicon="RiCheckLine"
                className="size-3.5"
              />
              {t("common.confirm")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
