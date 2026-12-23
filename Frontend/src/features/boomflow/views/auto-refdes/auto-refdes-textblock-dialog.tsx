import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type { AutoRefDesTextBlockInfo } from "@/features/boomflow/generated";
import {
  FONT_SIZE_PRESETS,
  milToUnit,
  unitToMil,
  type FontDisplayUnit
} from "@/features/boomflow/views/auto-refdes/auto-refdes-presets";
import { cn } from "@/lib/utils";

interface AutoRefDesTextBlockDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  textBlocks: AutoRefDesTextBlockInfo[];
  allegroReady: boolean;
  onSelectForPlacement: (tbId: number) => void;
  onBoardMutated: () => Promise<void>;
}

function extractErr(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.detail) return meta.detail;
    if (meta?.message) return meta.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function AutoRefDesTextBlockDialog({
  open,
  onOpenChange,
  textBlocks,
  allegroReady,
  onSelectForPlacement,
  onBoardMutated
}: AutoRefDesTextBlockDialogProps) {
  const { t } = useTranslation("auto-refdes");
  const [unit, setUnit] = useState<FontDisplayUnit>("mil");
  // null means "create new TextBlock"
  const [editingId, setEditingId] = useState<number | null>(null);
  const [widthMil, setWidthMil] = useState(16);
  const [heightMil, setHeightMil] = useState(25);
  const [photoWidthMil, setPhotoWidthMil] = useState(4.5);
  const [charSpaceMil, setCharSpaceMil] = useState(4);
  const [lineSpaceMil, setLineSpaceMil] = useState(31);
  const [saving, setSaving] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [openingNative, setOpeningNative] = useState(false);

  const loadFromBlock = (tb: AutoRefDesTextBlockInfo) => {
    setEditingId(tb.id);
    setWidthMil(tb.widthMil);
    setHeightMil(tb.heightMil);
    setPhotoWidthMil(tb.photoWidthMil);
    setCharSpaceMil(tb.charSpaceMil);
    setLineSpaceMil(tb.lineSpaceMil > 0 ? tb.lineSpaceMil : Math.round(tb.heightMil * 1.25));
  };

  const startCreateNew = () => {
    setEditingId(null);
    setWidthMil(16);
    setHeightMil(25);
    setPhotoWidthMil(4.5);
    setCharSpaceMil(4);
    setLineSpaceMil(31);
  };

  useEffect(() => {
    if (!open) return;
    if (editingId !== null) {
      const found = textBlocks.find((tb) => tb.id === editingId);
      if (found) {
        loadFromBlock(found);
      }
    }
  }, [open, textBlocks, editingId]);

  const parseDim = (raw: string, fallbackMil: number, minMil: number, maxMil: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallbackMil;
    const mil = unitToMil(n, unit);
    return Math.max(minMil, Math.min(maxMil, mil));
  };

  const handleSave = async () => {
    if (!allegroReady) return;
    setSaving(true);
    try {
      const res = await boomflowApi.autoRefdesUpsertTextBlock({
        id: editingId,
        widthMil,
        heightMil,
        photoWidthMil,
        charSpaceMil,
        lineSpaceMil
      });
      toast.success(
        res.created
          ? t("textBlockDialog.toastCreated", { id: res.id })
          : t("textBlockDialog.toastUpdated", { id: res.id })
      );
      setEditingId(res.id);
      await onBoardMutated();
    } catch (err) {
      toast.error(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCompact = async () => {
    if (!allegroReady) return;
    setCompacting(true);
    try {
      const res = await boomflowApi.autoRefdesCompactTextBlocks();
      toast.success(t("textBlockDialog.toastCompacted", { count: res.removedCount }));
      await onBoardMutated();
    } catch (err) {
      toast.error(extractErr(err));
    } finally {
      setCompacting(false);
    }
  };

  const handleOpenAllegroNative = async () => {
    if (!allegroReady) return;
    setOpeningNative(true);
    try {
      await boomflowApi.autoRefdesDljlOpenTextSetup();
      toast.success(t("textBlockDialog.toastNativeOpened"));
    } catch (err) {
      toast.error(extractErr(err));
    } finally {
      setOpeningNative(false);
    }
  };

  const step = unit === "mm" ? 0.05 : 0.5;
  const busy = saving || compacting || openingNative;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <IconPlaceholder
              lucide="Type"
              hugeicons="TextFontIcon"
              remixicon="RiFontSize2"
              className="size-4 text-primary"
            />
            <span>{t("textBlockDialog.title")}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">{t("textBlockDialog.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {/* Toolbar: Unit Toggle + Create New + Compact Unused */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={editingId === null ? "default" : "outline"}
                disabled={busy}
                onClick={startCreateNew}
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="PlusSignIcon"
                  remixicon="RiAddLine"
                  className="size-3.5"
                />
                <span>{t("textBlockDialog.newBlock")}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!allegroReady || busy}
                onClick={() => void handleCompact()}
              >
                <IconPlaceholder
                  lucide={compacting ? "Loader2" : "Sparkles"}
                  hugeicons={compacting ? "Loading03Icon" : "SparklesIcon"}
                  remixicon={compacting ? "RiLoader4Line" : "RiSparklingLine"}
                  className={cn("size-3.5", compacting && "animate-spin")}
                />
                <span>{t("textBlockDialog.compactUnused")}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!allegroReady || busy}
                onClick={() => void handleOpenAllegroNative()}
              >
                <IconPlaceholder
                  lucide="ExternalLink"
                  hugeicons="LinkSquare02Icon"
                  remixicon="RiExternalLinkLine"
                  className="size-3.5"
                />
                <span>{t("textBlockDialog.allegroNative")}</span>
              </Button>
            </div>

            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={unit}
              onValueChange={(v) => {
                if (v === "mil" || v === "mm") setUnit(v);
              }}
            >
              <ToggleGroupItem value="mil">mil</ToggleGroupItem>
              <ToggleGroupItem value="mm">mm</ToggleGroupItem>
            </ToggleGroup>
          </div>

          {/* Board TextBlocks List */}
          <ScrollArea
            className={cn("border border-border", SHADCN_PANEL_RADIUS)}
            viewportClassName="max-h-[210px] [&>div]:!block"
          >
            <div className="flex flex-col gap-1.5 p-2">
              {textBlocks.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {t("textBlockDialog.empty")}
                </div>
              ) : (
                textBlocks.map((tb) => {
                  const active = editingId === tb.id;
                  return (
                    <Item
                      key={tb.id}
                      variant="outline"
                      size="sm"
                      className={cn(
                        "cursor-pointer transition-colors",
                        active ? "border-primary bg-primary/10" : "hover:bg-muted/40"
                      )}
                      onClick={() => loadFromBlock(tb)}
                    >
                      <ItemContent>
                        <ItemTitle className="font-mono text-xs">
                          <span>#{tb.id}</span>
                          <span className="text-muted-foreground">·</span>
                          <span>
                            {milToUnit(tb.widthMil, unit)}×{milToUnit(tb.heightMil, unit)} {unit}
                          </span>
                          {tb.refdesCount > 0 && (
                            <Badge variant="secondary" className="font-mono text-[10px]">
                              {t("textBlockDialog.usedBy", { count: tb.refdesCount })}
                            </Badge>
                          )}
                        </ItemTitle>
                        <ItemDescription className="font-mono text-[11px]">
                          PW {milToUnit(tb.photoWidthMil, unit)} · CS {milToUnit(tb.charSpaceMil, unit)} ·
                          LS {milToUnit(tb.lineSpaceMil, unit)} {unit}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectForPlacement(tb.id);
                            onOpenChange(false);
                          }}
                        >
                          {t("textBlockDialog.useThis")}
                        </Button>
                      </ItemActions>
                    </Item>
                  );
                })
              )}
            </div>
          </ScrollArea>

          <Separator />

          {/* Editor Panel */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="text-xs font-medium">
                {editingId === null
                  ? t("textBlockDialog.creatingTitle")
                  : t("textBlockDialog.editingTitle", { id: editingId })}
              </Label>
              <div className="flex flex-wrap items-center gap-1">
                {FONT_SIZE_PRESETS.map((p) => (
                  <Button
                    key={p.id}
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setWidthMil(p.widthMil);
                      setHeightMil(p.heightMil);
                      setPhotoWidthMil(p.photoWidthMil);
                      setCharSpaceMil(p.charSpaceMil);
                      setLineSpaceMil(p.lineSpaceMil);
                    }}
                  >
                    {t(p.labelKey)}
                  </Button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">
                  {t("font.width")} ({unit})
                </Label>
                <Input
                  type="number"
                  step={step}
                  value={milToUnit(widthMil, unit)}
                  onChange={(e) => setWidthMil(parseDim(e.target.value, widthMil, 1, 200))}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">
                  {t("font.height")} ({unit})
                </Label>
                <Input
                  type="number"
                  step={step}
                  value={milToUnit(heightMil, unit)}
                  onChange={(e) => {
                    const nextH = parseDim(e.target.value, heightMil, 1.5, 300);
                    setHeightMil(nextH);
                    setLineSpaceMil(Math.max(2, Math.round(nextH * 1.25 * 10) / 10));
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">
                  {t("font.photoWidth")} ({unit})
                </Label>
                <Input
                  type="number"
                  step={step}
                  value={milToUnit(photoWidthMil, unit)}
                  onChange={(e) => setPhotoWidthMil(parseDim(e.target.value, photoWidthMil, 0, 50))}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">
                  {t("font.charSpace")} ({unit})
                </Label>
                <Input
                  type="number"
                  step={step}
                  value={milToUnit(charSpaceMil, unit)}
                  onChange={(e) => setCharSpaceMil(parseDim(e.target.value, charSpaceMil, 0, 100))}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">
                  {t("font.lineSpace")} ({unit})
                </Label>
                <Input
                  type="number"
                  step={step}
                  value={milToUnit(lineSpaceMil, unit)}
                  onChange={(e) => setLineSpaceMil(parseDim(e.target.value, lineSpaceMil, 2, 400))}
                />
              </div>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("textBlockDialog.close")}
          </Button>
          <Button
            type="button"
            disabled={!allegroReady || busy}
            onClick={() => void handleSave()}
          >
            <IconPlaceholder
              lucide={saving ? "Loader2" : "Check"}
              hugeicons={saving ? "Loading03Icon" : "Tick02Icon"}
              remixicon={saving ? "RiLoader4Line" : "RiCheckLine"}
              className={cn("size-4", saving && "animate-spin")}
            />
            <span>
              {editingId === null
                ? t("textBlockDialog.createSave")
                : t("textBlockDialog.updateSave", { id: editingId })}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
