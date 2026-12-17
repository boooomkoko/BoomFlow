import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  DesignQaContext,
  DesignQaThresholds,
  DesignQaWaiverEntry
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

import { OUTER_THICKNESS_OPTIONS, PCB_THICKNESS_OPTIONS } from "./qa-presets";

interface QaConfigDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: string;
  context: DesignQaContext | null;
  thresholds: DesignQaThresholds;
  waivers: DesignQaWaiverEntry[];
  onChangeThresholds: (next: DesignQaThresholds) => void;
  onResetDefaults: () => void;
  onRemoveWaiver: (issueId: string) => void;
  onClearAllWaivers: () => void;
}

const AUTO_FILM_VALUE = "__AUTO__";
const NONE_FILM_VALUE = "*None";

export function QaConfigDrawer({
  open,
  onOpenChange,
  initialTab = "params",
  context,
  thresholds,
  waivers,
  onChangeThresholds,
  onResetDefaults,
  onRemoveWaiver,
  onClearAllWaivers
}: QaConfigDrawerProps) {
  const { t } = useTranslation("design-qa");

  const patch = (partial: Partial<DesignQaThresholds>) => {
    onChangeThresholds({ ...thresholds, ...partial });
  };

  const numPatch = (key: keyof DesignQaThresholds, raw: string, fallback: number) => {
    const val = Number.parseFloat(raw);
    if (Number.isFinite(val) && val > 0) {
      patch({ [key]: val } as Partial<DesignQaThresholds>);
    } else if (raw.trim() === "") {
      patch({ [key]: fallback } as Partial<DesignQaThresholds>);
    }
  };

  const intPatch = (key: keyof DesignQaThresholds, raw: string, fallback: number) => {
    const val = Number.parseInt(raw, 10);
    if (Number.isFinite(val) && val >= 10) {
      patch({ [key]: val } as Partial<DesignQaThresholds>);
    } else if (raw.trim() === "") {
      patch({ [key]: fallback } as Partial<DesignQaThresholds>);
    }
  };

  const films = context?.artworkFilms ?? [];

  const artworkFields: Array<{
    key: "solderTopArtwork" | "solderBotArtwork" | "silkTopArtwork" | "silkBotArtwork";
    labelKey: string;
    recommended: string;
  }> = [
    {
      key: "solderTopArtwork",
      labelKey: "config.solderTopArtwork",
      recommended: context?.recommendedFilms.solderTop || ""
    },
    {
      key: "solderBotArtwork",
      labelKey: "config.solderBotArtwork",
      recommended: context?.recommendedFilms.solderBottom || ""
    },
    {
      key: "silkTopArtwork",
      labelKey: "config.silkTopArtwork",
      recommended: context?.recommendedFilms.silkTop || ""
    },
    {
      key: "silkBotArtwork",
      labelKey: "config.silkBotArtwork",
      recommended: context?.recommendedFilms.silkBottom || ""
    }
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[82vh] max-w-2xl flex-col gap-3 p-4">
        <DialogHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="text-sm font-semibold">{t("config.title")}</DialogTitle>
            <Button size="xs" variant="outline" onClick={onResetDefaults}>
              <IconPlaceholder
                lucide="RotateCcw"
                hugeicons="RotateLeft01Icon"
                remixicon="RiAnticlockwiseLine"
                className="size-3"
              />
              {t("config.resetDefaults")}
            </Button>
          </div>
          <DialogDescription className="text-xs">
            {t("config.subtitle", { design: context?.designName || "-" })}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue={initialTab} key={initialTab} className="flex min-h-0 flex-1 flex-col">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="params" className="text-xs">
              {t("config.tabParams")}
            </TabsTrigger>
            <TabsTrigger value="artwork" className="text-xs">
              {t("config.tabArtwork")}
            </TabsTrigger>
            <TabsTrigger value="waivers" className="text-xs">
              {t("config.tabWaivers", { count: waivers.length })}
            </TabsTrigger>
          </TabsList>

          <ScrollArea className="mt-3 max-h-[54vh] pr-3">
            <TabsContent value="params" className="mt-0 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">{t("config.silkMinWidthMil")}</Label>
                  <Input
                    type="number"
                    step="0.5"
                    min="0.5"
                    className="h-8 font-mono text-xs"
                    value={thresholds.silkMinWidthMil}
                    onChange={(e) => numPatch("silkMinWidthMil", e.target.value, 4.0)}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("config.originOffsetMil")}</Label>
                  <Input
                    type="number"
                    step="0.5"
                    min="0.5"
                    className="h-8 font-mono text-xs"
                    value={thresholds.originOffsetMil}
                    onChange={(e) => numPatch("originOffsetMil", e.target.value, 5.0)}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("config.pcbThickness")}</Label>
                  <Select
                    value={thresholds.pcbThickness || "1.6MM"}
                    onValueChange={(v) => patch({ pcbThickness: v })}
                  >
                    <SelectTrigger className="h-8 font-mono text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PCB_THICKNESS_OPTIONS.map((opt) => (
                        <SelectItem key={opt} value={opt} className="font-mono text-xs">
                          {opt}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("config.outerThickness")}</Label>
                  <Select
                    value={thresholds.outerThickness || "1OZ"}
                    onValueChange={(v) => patch({ outerThickness: v })}
                  >
                    <SelectTrigger className="h-8 font-mono text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {OUTER_THICKNESS_OPTIONS.map((opt) => (
                        <SelectItem key={opt} value={opt} className="font-mono text-xs">
                          {opt}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("config.maxItems")}</Label>
                  <Input
                    type="number"
                    step="50"
                    min="10"
                    max="5000"
                    className="h-8 font-mono text-xs"
                    value={thresholds.maxItems}
                    onChange={(e) => intPatch("maxItems", e.target.value, 500)}
                  />
                </div>
              </div>
            </TabsContent>

            <TabsContent value="artwork" className="mt-0 space-y-3">
              {artworkFields.map((item) => {
                const currentVal = thresholds[item.key] || AUTO_FILM_VALUE;
                return (
                  <div key={item.key} className="space-y-1.5">
                    <Label className="text-xs">{t(item.labelKey)}</Label>
                    <Select
                      value={currentVal}
                      onValueChange={(v) =>
                        patch({ [item.key]: v === AUTO_FILM_VALUE ? "" : v })
                      }
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={AUTO_FILM_VALUE} className="text-xs">
                          {t("config.filmAuto")}
                          {item.recommended ? ` (${item.recommended})` : ` (${t("config.filmNone")})`}
                        </SelectItem>
                        <SelectItem value={NONE_FILM_VALUE} className="text-xs">
                          {t("config.filmNone")}
                        </SelectItem>
                        {films.map((f) => (
                          <SelectItem key={f.name} value={f.name} className="font-mono text-xs">
                            {t("config.filmLayerCount", { name: f.name, count: f.layers.length })}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                );
              })}

              {films.length > 0 && (
                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  {films.slice(0, 12).map((f) => (
                    <div
                      key={f.name}
                      className={cn(
                        "border border-border/60 bg-muted/25 px-2.5 py-1.5 text-[11px]",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="font-mono font-medium text-foreground">{f.name}</div>
                      <div className="mt-0.5 truncate text-muted-foreground">
                        {f.layers.join(" · ") || "-"}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            <TabsContent value="waivers" className="mt-0 space-y-2">
              {waivers.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {t("config.noWaivers")}
                </p>
              ) : (
                <>
                  <div className="flex justify-end">
                    <Button size="xs" variant="destructive" onClick={onClearAllWaivers}>
                      <IconPlaceholder
                        lucide="Trash2"
                        hugeicons="Delete02Icon"
                        remixicon="RiDeleteBinLine"
                        className="size-3"
                      />
                      {t("config.clearAllWaivers")}
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    {waivers.map((w) => (
                      <div
                        key={w.issueId}
                        className={cn(
                          "flex items-start justify-between gap-2 border border-border/70 bg-card px-2.5 py-2 text-xs",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline" className="text-[10px]">
                              {t(`rules.${w.ruleId}.name`, { defaultValue: w.ruleId })}
                            </Badge>
                            <span className="truncate font-mono text-[11px] text-muted-foreground">
                              {w.issueId}
                            </span>
                          </div>
                          <div className="text-[11px] text-foreground">{w.reason}</div>
                        </div>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => onRemoveWaiver(w.issueId)}
                        >
                          <IconPlaceholder
                            lucide="X"
                            hugeicons="Cancel01Icon"
                            remixicon="RiCloseLine"
                            className="size-3.5"
                          />
                        </Button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
