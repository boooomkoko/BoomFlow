import {
  memo,
  useCallback,
  useMemo,
  useState
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle
} from "@/components/ui/item";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  ImpedanceRuleConfig,
  StackupLayer,
  StackupPreset
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

interface StackupImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presets: StackupPreset[];
  allegroReady: boolean;
  onSelectPreset: (preset: StackupPreset) => void;
  onDeleteTemplate?: (id: string, name: string) => Promise<void>;
  onImported: (
    name: string,
    layers: StackupLayer[],
    suggestedRules?: ImpedanceRuleConfig[],
    format?: string
  ) => void;
  onReadLiveBoard: () => Promise<void>;
}

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.message) return meta.message;
    if (meta?.detail) return meta.detail;
  }
  return err instanceof Error ? err.message : String(err);
}

export const StackupImportDialog = memo(function StackupImportDialog({
  open,
  onOpenChange,
  presets,
  allegroReady,
  onSelectPreset,
  onDeleteTemplate,
  onImported,
  onReadLiveBoard
}: StackupImportDialogProps) {
  const { t } = useTranslation("stackup-manager");

  const [tab, setTab] = useState<"presets" | "file" | "paste">("presets");
  const [vendorFilter, setVendorFilter] = useState<string>("ALL");
  const [pasteText, setPasteText] = useState("");
  const [busy, setBusy] = useState(false);

  const customCount = useMemo(
    () => presets.filter((p) => p.isCustom).length,
    [presets]
  );

  const vendors = useMemo(() => {
    const set = new Set<string>();
    for (const p of presets) set.add(p.vendor);
    return [
      "ALL",
      ...(customCount > 0 ? ["__CUSTOM__"] : []),
      ...Array.from(set)
    ];
  }, [customCount, presets]);

  const effectiveVendorFilter =
    vendorFilter !== "ALL" && !vendors.includes(vendorFilter) ? "ALL" : vendorFilter;

  const filteredPresets = useMemo(() => {
    if (effectiveVendorFilter === "ALL") return presets;
    if (effectiveVendorFilter === "__CUSTOM__") return presets.filter((p) => p.isCustom);
    return presets.filter((p) => p.vendor === effectiveVendorFilter);
  }, [effectiveVendorFilter, presets]);

  const handleChooseFile = useCallback(async () => {
    setBusy(true);
    try {
      const selected = await openDialog({
        multiple: false,
        filters: [
          {
            name: "PCB Stackup Files",
            extensions: [
              "xlsx",
              "xlsm",
              "csv",
              "tsv",
              "txt",
              "tcfx",
              "tcf",
              "xml",
              "ipc2581",
              "kicad_pcb",
              "json",
              "bfstack"
            ]
          }
        ]
      });
      if (!selected || Array.isArray(selected)) return;
      const res = await boomflowApi.stackupImportFile({ path: selected });
      onImported(res.profileName, res.layers, res.suggestedRules, res.sourceFormat);
      for (const warn of res.warnings ?? []) {
        toast.warning(warn);
      }
      onOpenChange(false);
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setBusy(false);
    }
  }, [onImported, onOpenChange]);

  const handleParsePaste = useCallback(async () => {
    if (!pasteText.trim()) return;
    setBusy(true);
    try {
      const res = await boomflowApi.stackupImportText({
        text: pasteText,
        sourceName: "Pasted Stackup"
      });
      onImported(res.profileName, res.layers, res.suggestedRules, res.sourceFormat);
      for (const warn of res.warnings ?? []) {
        toast.warning(warn);
      }
      setPasteText("");
      onOpenChange(false);
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setBusy(false);
    }
  }, [onImported, onOpenChange, pasteText]);

  const handleReadBoardClick = useCallback(async () => {
    setBusy(true);
    try {
      await onReadLiveBoard();
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  }, [onOpenChange, onReadLiveBoard]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("importDialog.title")}</DialogTitle>
          <DialogDescription>{t("importDialog.description")}</DialogDescription>
        </DialogHeader>

        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as typeof tab)}
          className="flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TabsList>
              <TabsTrigger value="presets">{t("importDialog.tabPresets")}</TabsTrigger>
              <TabsTrigger value="file">{t("importDialog.tabFile")}</TabsTrigger>
              <TabsTrigger value="paste">{t("importDialog.tabPaste")}</TabsTrigger>
            </TabsList>

            <Button
              variant="outline"
              size="sm"
              disabled={!allegroReady || busy}
              onClick={() => void handleReadBoardClick()}
            >
              <IconPlaceholder
                lucide="Cpu"
                hugeicons="ChipIcon"
                remixicon="RiCpuLine"
              />
              {t("importDialog.readLiveBoard")}
            </Button>
          </div>

          {/* Tab 1: Built-in Fabricator Presets */}
          <TabsContent value="presets" className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-1">
              {vendors.map((v) => (
                <Button
                  key={v}
                  variant={effectiveVendorFilter === v ? "secondary" : "outline"}
                  size="xs"
                  onClick={() => setVendorFilter(v)}
                >
                  {v === "ALL"
                    ? t("importDialog.vendorAll")
                    : v === "__CUSTOM__"
                      ? t("importDialog.vendorCustom", { count: customCount })
                      : v}
                </Button>
              ))}
            </div>

            <ScrollArea
              className={cn("border border-border", SHADCN_ITEM_RADIUS)}
              viewportClassName="max-h-80 [&>div]:!block"
            >
              <div className="p-1.5">
                <ItemGroup>
                  {filteredPresets.map((preset) => (
                    <Item
                      key={preset.id}
                      variant="outline"
                      size="sm"
                      className="flex-nowrap items-center"
                    >
                      <ItemContent className="min-w-0">
                        <ItemTitle className="w-full min-w-0 flex-wrap gap-1.5">
                          <span
                            className="min-w-0 [overflow-wrap:anywhere]"
                            title={preset.name}
                          >
                            {preset.name}
                          </span>
                        </ItemTitle>
                        <div className="flex flex-wrap items-center gap-1">
                          {preset.isCustom ? (
                            <Badge variant="default">
                              {t("importDialog.badgeCustom")}
                            </Badge>
                          ) : null}
                          <Badge variant="secondary">{preset.vendor}</Badge>
                          <Badge variant="outline" className="font-mono">
                            {preset.minTraceMil}/{preset.minSpaceMil} mil
                          </Badge>
                          {preset.rules && preset.rules.length > 0 ? (
                            <Badge variant="outline">
                              {t("importDialog.badgeWithRules")}
                            </Badge>
                          ) : null}
                        </div>
                        <ItemDescription className="[overflow-wrap:anywhere]">
                          {preset.description}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions className="shrink-0">
                        {preset.isCustom && onDeleteTemplate ? (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            disabled={busy}
                            title={t("importDialog.deleteTemplate")}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                await onDeleteTemplate(preset.id, preset.name);
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            <IconPlaceholder
                              lucide="Trash2"
                              hugeicons="Delete02Icon"
                              remixicon="RiDeleteBinLine"
                            />
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          onClick={() => {
                            onSelectPreset(preset);
                            onOpenChange(false);
                          }}
                        >
                          {t("importDialog.usePreset")}
                        </Button>
                      </ItemActions>
                    </Item>
                  ))}
                </ItemGroup>
              </div>
            </ScrollArea>
          </TabsContent>

          {/* Tab 2: Import Local File (.xlsx, .csv, .tcfx, .xml, .tcf, .kicad_pcb, .json) */}
          <TabsContent value="file" className="flex flex-col gap-3">
            <div
              className={cn(
                "flex flex-col items-center justify-center gap-3 border border-dashed border-border bg-muted/20 p-6 text-center sm:p-8",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="FileSpreadsheet"
                hugeicons="File02Icon"
                remixicon="RiFileExcel2Line"
                className="size-9 text-muted-foreground"
              />
              <Button onClick={() => void handleChooseFile()} disabled={busy}>
                <IconPlaceholder
                  lucide="FileInput"
                  hugeicons="FileImportIcon"
                  remixicon="RiImportLine"
                />
                {t("importDialog.selectFile")}
              </Button>
              <div className="flex max-w-md flex-col items-center gap-1">
                <p className="font-mono text-[11px] text-foreground/80">
                  {t("importDialog.fileFormats")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("importDialog.fileHint")}
                </p>
              </div>
            </div>
          </TabsContent>

          {/* Tab 3: Paste Raw Table */}
          <TabsContent value="paste" className="flex flex-col gap-2.5">
            <span className="text-xs text-muted-foreground">
              {t("importDialog.pasteLabel")}
            </span>
            <Textarea
              rows={9}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={t("importDialog.pastePlaceholder")}
              className="font-mono text-xs"
            />
            <div className="flex justify-end">
              <Button
                onClick={() => void handleParsePaste()}
                disabled={busy || !pasteText.trim()}
              >
                <IconPlaceholder
                  lucide="Sparkles"
                  hugeicons="SparklesIcon"
                  remixicon="RiSparklingLine"
                />
                {t("importDialog.parsePaste")}
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
});
