import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent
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
  StackupImportAiImageItem,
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
  onImported: (
    name: string,
    layers: StackupLayer[],
    suggestedRules?: ImpedanceRuleConfig[],
    format?: string
  ) => void;
  onReadLiveBoard: () => Promise<void>;
}

function fileToBase64(file: File): Promise<StackupImportAiImageItem> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      const base64 = comma >= 0 ? result.slice(comma + 1) : result;
      resolve({
        base64,
        mimeType: file.type || "image/png"
      });
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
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
  onImported,
  onReadLiveBoard
}: StackupImportDialogProps) {
  const { t } = useTranslation("stackup-manager");

  const [tab, setTab] = useState<"presets" | "file" | "paste" | "ai">("presets");
  const [vendorFilter, setVendorFilter] = useState<string>("ALL");
  const [pasteText, setPasteText] = useState("");
  const [aiImages, setAiImages] = useState<StackupImportAiImageItem[]>([]);
  const [busy, setBusy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const vendors = useMemo(() => {
    const set = new Set<string>();
    for (const p of presets) set.add(p.vendor);
    return ["ALL", ...Array.from(set)];
  }, [presets]);

  const filteredPresets = useMemo(() => {
    if (vendorFilter === "ALL") return presets;
    return presets.filter((p) => p.vendor === vendorFilter);
  }, [presets, vendorFilter]);

  // Support Ctrl+V pasting screenshots directly when AI Vision tab is open
  useEffect(() => {
    if (!open || tab !== "ai") return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/") || item.type === "application/pdf") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length === 0) return;
      e.preventDefault();
      void Promise.all(files.map(fileToBase64)).then((encoded) => {
        setAiImages((prev) => [...prev, ...encoded]);
      });
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [open, tab]);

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
      setPasteText("");
      onOpenChange(false);
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setBusy(false);
    }
  }, [onImported, onOpenChange, pasteText]);

  const handleAiFileChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0) return;
      const encoded = await Promise.all(files.map(fileToBase64));
      setAiImages((prev) => [...prev, ...encoded]);
    },
    []
  );

  const handleRunAiRecognize = useCallback(async () => {
    if (aiImages.length === 0) return;
    setBusy(true);
    try {
      const res = await boomflowApi.stackupImportAiImage({ images: aiImages });
      onImported(res.profileName, res.layers, res.suggestedRules, res.sourceFormat);
      setAiImages([]);
      onOpenChange(false);
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setBusy(false);
    }
  }, [aiImages, onImported, onOpenChange]);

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
              <TabsTrigger value="ai">{t("importDialog.tabAi")}</TabsTrigger>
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
                  variant={vendorFilter === v ? "secondary" : "outline"}
                  size="xs"
                  onClick={() => setVendorFilter(v)}
                >
                  {v === "ALL" ? t("importDialog.vendorAll") : v}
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
                    <Item key={preset.id} variant="outline" size="sm">
                      <ItemContent>
                        <ItemTitle>
                          <span>{preset.name}</span>
                          <Badge variant="secondary">{preset.vendor}</Badge>
                          <Badge variant="outline" className="font-mono">
                            {preset.minTraceMil}/{preset.minSpaceMil} mil
                          </Badge>
                        </ItemTitle>
                        <ItemDescription>{preset.description}</ItemDescription>
                      </ItemContent>
                      <ItemActions>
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
                "flex flex-col items-center justify-center gap-3 border border-dashed border-border bg-muted/20 p-8 text-center",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="FileSpreadsheet"
                hugeicons="File02Icon"
                remixicon="RiFileExcel2Line"
                className="size-9 text-muted-foreground"
              />
              <p className="max-w-md text-xs text-muted-foreground">
                {t("importDialog.fileHint")}
              </p>
              <Button onClick={() => void handleChooseFile()} disabled={busy}>
                <IconPlaceholder
                  lucide="Upload"
                  hugeicons="Upload04Icon"
                  remixicon="RiUpload2Line"
                />
                {t("importDialog.selectFile")}
              </Button>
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

          {/* Tab 4: AI Vision Screenshot / PDF */}
          <TabsContent value="ai" className="flex flex-col gap-3">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,application/pdf"
              multiple
              className="hidden"
              onChange={(e) => void handleAiFileChange(e)}
            />
            <div
              className={cn(
                "flex flex-col items-center justify-center gap-2.5 border border-dashed border-border bg-muted/20 p-6 text-center",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="ScanSearch"
                hugeicons="AiScanIcon"
                remixicon="RiScan2Line"
                className="size-8 text-muted-foreground"
              />
              <span className="text-sm font-medium">
                {t("importDialog.aiDropTitle")}
              </span>
              <p className="max-w-md text-xs text-muted-foreground">
                {t("importDialog.aiDropHint")}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy}
                >
                  <IconPlaceholder
                    lucide="ImagePlus"
                    hugeicons="ImageAdd02Icon"
                    remixicon="RiImageAddLine"
                  />
                  {t("importDialog.aiSelectBtn")}
                </Button>
                {aiImages.length > 0 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setAiImages([])}
                    disabled={busy}
                  >
                    {t("importDialog.aiClear")}
                  </Button>
                ) : null}
              </div>
              {aiImages.length > 0 ? (
                <Badge variant="secondary">
                  {t("importDialog.aiLoadedCount", { count: aiImages.length })}
                </Badge>
              ) : null}
            </div>

            <div className="flex justify-end">
              <Button
                onClick={() => void handleRunAiRecognize()}
                disabled={busy || aiImages.length === 0}
              >
                <IconPlaceholder
                  lucide="Sparkles"
                  hugeicons="SparklesIcon"
                  remixicon="RiSparklingLine"
                />
                {t("importDialog.aiRecognizeBtn")}
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
});
