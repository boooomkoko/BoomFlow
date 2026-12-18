import { useState, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { findTemplateByPackageHint } from "@/features/boomflow/data/package-templates";
import { useLibraryCreatorStore } from "@/features/boomflow/stores/library-creator-store";
import type {
  AiRecognitionResult,
  PinDefinition,
  PinFunction,
  PinSide,
} from "@/features/boomflow/types";

const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB
const MAX_FILES = 5;

const PIN_FUNCTIONS: PinFunction[] = [
  "VCC", "GND", "IO", "INPUT", "OUTPUT", "PASSIVE", "NC",
  "BIDIRECTIONAL", "OPEN_COLLECTOR", "OPEN_EMITTER", "POWER",
];

const PIN_SIDES: PinSide[] = ["left", "right", "top", "bottom"];

interface AiRecognizeFlowProps {
  onBack: () => void;
}

export function AiRecognizeFlow({ onBack }: AiRecognizeFlowProps) {
  const { t } = useTranslation("library-creator");
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AiRecognitionResult | null>(null);
  const [editablePins, setEditablePins] = useState<PinDefinition[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const setEntry = useLibraryCreatorStore((s) => s.setEntry);
  const setStep = useLibraryCreatorStore((s) => s.setStep);
  const selectTemplate = useLibraryCreatorStore((s) => s.selectTemplate);
  const setPartName = useLibraryCreatorStore((s) => s.setPartName);
  const setPinCount = useLibraryCreatorStore((s) => s.setPinCount);
  const setPins = useLibraryCreatorStore((s) => s.setPins);
  const setDimension = useLibraryCreatorStore((s) => s.setDimension);

  const processFiles = useCallback((incoming: File[]) => {
    const valid: File[] = [];
    for (const f of incoming) {
      if (!ACCEPTED_TYPES.includes(f.type)) {
        toast.warning(t("skippedUnsupportedType", { name: f.name }));
        continue;
      }
      if (f.size > MAX_FILE_SIZE) {
        toast.warning(t("skippedFileTooLarge", { name: f.name }));
        continue;
      }
      valid.push(f);
    }
    if (valid.length === 0) return;

    setFiles((prev) => {
      const combined = [...prev, ...valid].slice(0, MAX_FILES);
      if (prev.length + valid.length > MAX_FILES) {
        toast.warning(t("maxImagesAllowed", { max: MAX_FILES }));
      }
      // Build previews for the new combined list
      setPreviews((oldPreviews) => {
        // Revoke old URLs that will be replaced
        oldPreviews.forEach((url) => URL.revokeObjectURL(url));
        return combined.map((file) =>
          file.type.startsWith("image/") ? URL.createObjectURL(file) : ""
        );
      });
      return combined;
    });
    setResult(null);
    setEditablePins([]);
  }, []);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const selected = e.target.files;
      if (selected && selected.length > 0) {
        processFiles(Array.from(selected));
      }
      // Reset input so same file(s) can be re-selected
      e.target.value = "";
    },
    [processFiles]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const dropped = e.dataTransfer.files;
      if (dropped && dropped.length > 0) {
        processFiles(Array.from(dropped));
      }
    },
    [processFiles]
  );

  const handleRemoveFile = useCallback((index: number) => {
    setFiles((prev) => {
      const next = prev.filter((_, i) => i !== index);
      setPreviews((oldPreviews) => {
        if (oldPreviews[index]) URL.revokeObjectURL(oldPreviews[index]);
        return oldPreviews.filter((_, i) => i !== index);
      });
      return next;
    });
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const handleAnalyze = useCallback(async () => {
    if (files.length === 0) return;

    setLoading(true);
    setResult(null);
    setEditablePins([]);

    try {
      // Encode all files to base64
      const images = await Promise.all(
        files.map(async (f) => {
          const buffer = await f.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          return { base64: btoa(binary), mimeType: f.type };
        })
      );

      const res = await boomflowApi.aiRecognize({ images });

      setResult(res);
      setEditablePins(res.pins ?? []);
      toast.success(t("aiRecognitionComplete"));
    } catch (err: unknown) {
      const meta = (err as { meta?: { code?: string; message?: string } })?.meta;
      const nextErrorCode = meta?.code ?? null;
      toast.error(t("aiRecognitionFailed"), {
        description: meta?.message ?? (err instanceof Error ? err.message : undefined)
      });
      if (nextErrorCode === "AI_NOT_CONFIGURED") {
        toast.info(t("aiNotConfigured"));
      }
    } finally {
      setLoading(false);
    }
  }, [files]);

  const handlePinChange = useCallback(
    (index: number, field: keyof PinDefinition, value: string) => {
      setEditablePins((prev) => {
        const next = [...prev];
        next[index] = { ...next[index], [field]: value };
        return next;
      });
    },
    []
  );

  const handleApply = useCallback(() => {
    if (!result) return;

    const resolvedPinCount = result.pinCount || editablePins.length;
    const matchedTemplate = findTemplateByPackageHint(
      result.packageType ?? "",
      resolvedPinCount
    );

    if (matchedTemplate) {
      selectTemplate(matchedTemplate.id, { preserveCurrentValues: true });
    }

    if (result.partName) setPartName(result.partName);
    setPinCount(resolvedPinCount);
    setPins(editablePins);

    const dim = result.dimensions;
    if (dim.bodyLengthMm != null) setDimension("bodyLengthMm", dim.bodyLengthMm);
    if (dim.bodyWidthMm != null) setDimension("bodyWidthMm", dim.bodyWidthMm);
    if (dim.padLengthMm != null) setDimension("padLengthMm", dim.padLengthMm);
    if (dim.padWidthMm != null) setDimension("padWidthMm", dim.padWidthMm);
    if (dim.pitchMm != null) setDimension("pitchMm", dim.pitchMm);

    setEntry("manual");
    setStep("pin-definition");
    if (matchedTemplate) {
      toast.success(t("aiResultsAppliedWithTemplate", { name: matchedTemplate.name }));
      return;
    }
    toast.warning(t("aiResultsAppliedNoTemplate"));
  }, [result, editablePins, selectTemplate, setPartName, setPinCount, setPins, setDimension, setEntry, setStep]);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <IconPlaceholder
            lucide="ChevronLeft"
            hugeicons="ArrowLeft01Icon"
            remixicon="RiArrowLeftSLine"
          />
          {t("back")}
        </Button>
        <p className="text-sm text-muted-foreground">
          {t("uploadDatasheet")}
        </p>
      </div>

      {/* File upload area */}
      {!result && (
        <div
          className={cn(
            "flex flex-col items-center justify-center gap-3 border-2 border-dashed p-6 transition-colors",
            SHADCN_PANEL_RADIUS,
            dragOver
              ? "border-primary bg-primary/5"
              : "border-muted-foreground/25 hover:border-muted-foreground/50",
            files.length > 0 && "border-primary/50 bg-primary/5"
          )}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
        >
          {files.length > 0 ? (
            <>
              {/* Thumbnail grid */}
              <div className="flex flex-wrap gap-3 justify-center">
                {files.map((f, i) => (
                  <div key={`${f.name}-${i}`} className="relative group">
                    <div className={cn("w-28 h-28 border bg-background flex items-center justify-center overflow-hidden", SHADCN_ITEM_RADIUS)}>
                      {previews[i] ? (
                        <img
                          src={previews[i]}
                          alt={f.name}
                          className="max-h-full max-w-full object-contain"
                        />
                      ) : (
                        <IconPlaceholder
                          lucide="FileText"
                          hugeicons="File01Icon"
                          remixicon="RiFileTextLine"
                          className="size-8 text-muted-foreground"
                        />
                      )}
                    </div>
                    {/* Delete button */}
                    <Button
                      type="button"
                      variant="destructive"
                      size="icon-xs"
                      onClick={() => handleRemoveFile(i)}
                      className="absolute -top-1.5 -right-1.5 hidden group-hover:inline-flex"
                      title="Remove"
                    >
                      &times;
                    </Button>
                    <p className="mt-1 w-28 truncate text-center text-[10px] text-muted-foreground" title={f.name}>
                      {f.name}
                    </p>
                    <p className="w-28 text-center text-[10px] text-muted-foreground">
                      {(f.size / 1024).toFixed(1)} KB
                    </p>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                {t("imagesSelected", { count: files.length })}
                {files.length < MAX_FILES && ` (max ${MAX_FILES})`}
              </p>
            </>
          ) : (
            <>
              <IconPlaceholder
                lucide="Upload"
                hugeicons="Upload01Icon"
                remixicon="RiUploadLine"
                className="size-10 text-muted-foreground"
              />
              <p className="text-sm text-muted-foreground">
                {t("dragDropImages", { max: MAX_FILES })}
              </p>
            </>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPTED_TYPES.join(",")}
            multiple
            onChange={handleFileChange}
            className="hidden"
          />
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={files.length >= MAX_FILES}
            >
              <IconPlaceholder
                lucide="FolderOpen"
                hugeicons="Folder01Icon"
                remixicon="RiFolderOpenLine"
              />
              {t("browseFiles")}
            </Button>
            {files.length > 0 && (
              <Button
                size="sm"
                onClick={handleAnalyze}
                disabled={loading}
              >
                {loading ? (
                  <IconPlaceholder
                    lucide="Loader2"
                    hugeicons="Loading01Icon"
                    remixicon="RiLoader4Line"
                    className="animate-spin"
                  />
                ) : (
                  <IconPlaceholder
                    lucide="Brain"
                    hugeicons="AiBeautifyIcon"
                    remixicon="RiRobot2Line"
                  />
                )}
                {loading
                  ? t("analyzing")
                  : files.length === 1
                    ? t("analyze")
                    : t("analyzingImages", { count: files.length })}
              </Button>
            )}
          </div>

          {loading && (
            <p className="text-xs text-muted-foreground">
              {t("analyzingMayTakeTime")}
            </p>
          )}
        </div>
      )}

      {/* Results */}
      {result && (
        <div className="space-y-4">
          {/* Detected info summary */}
          <Card size="sm">
            <CardContent>
              <p className="mb-2 text-sm font-medium">{t("detectedInfo")}</p>
              <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
                <span className="text-muted-foreground">{t("partNameLabel")}</span>
                <span>{result.partName ?? "N/A"}</span>
                <span className="text-muted-foreground">{t("packageType")}</span>
                <span>{result.packageType ?? "N/A"}</span>
                <span className="text-muted-foreground">{t("pinCountLabel")}</span>
                <span>{result.pinCount}</span>
                <span className="text-muted-foreground">{t("bodyDimensions")}</span>
                <span>
                  {result.dimensions.bodyLengthMm ?? "?"} x{" "}
                  {result.dimensions.bodyWidthMm ?? "?"} mm
                </span>
                <span className="text-muted-foreground">{t("padDimensions")}</span>
                <span>
                  {result.dimensions.padLengthMm ?? "?"} x{" "}
                  {result.dimensions.padWidthMm ?? "?"} mm
                </span>
                <span className="text-muted-foreground">{t("pitchLabel")}</span>
                <span>{result.dimensions.pitchMm ?? "?"} mm</span>
              </div>
            </CardContent>
          </Card>

          {/* Editable pin table */}
          {editablePins.length > 0 && (
            <Card size="sm">
              <CardContent>
                <p className="mb-2 text-sm font-medium">
                  {t("pinDefinitions", { count: editablePins.length })}
                </p>
                <ScrollArea
                  orientation="both"
                  viewportClassName="max-h-64"
                >
                  <div className="grid grid-cols-[60px_1fr_1fr_1fr] gap-1 text-xs">
                    {/* Header */}
                    <Label className="px-1 py-1 font-semibold">{t("pinHash")}</Label>
                    <Label className="px-1 py-1 font-semibold">{t("pinName")}</Label>
                    <Label className="px-1 py-1 font-semibold">{t("pinFunction")}</Label>
                    <Label className="px-1 py-1 font-semibold">{t("pinSide")}</Label>

                    {editablePins.map((pin, i) => (
                      <PinRow
                        key={`${pin.pinNumber}-${i}`}
                        pin={pin}
                        index={i}
                        onChange={handlePinChange}
                      />
                    ))}
                  </div>
                </ScrollArea>
              </CardContent>
            </Card>
          )}

          {/* Actions */}
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => {
              setResult(null);
              setEditablePins([]);
              previews.forEach((url) => { if (url) URL.revokeObjectURL(url); });
              setFiles([]);
              setPreviews([]);
            }}>
              <IconPlaceholder
                lucide="RotateCcw"
                hugeicons="ArrowReloadHorizontalIcon"
                remixicon="RiRefreshLine"
              />
              {t("startOver")}
            </Button>
            <Button onClick={handleApply}>
              <IconPlaceholder
                lucide="Check"
                hugeicons="Tick01Icon"
                remixicon="RiCheckLine"
              />
              {t("applyContinue")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Editable pin row ── */

function PinRow({
  pin,
  index,
  onChange,
}: {
  pin: PinDefinition;
  index: number;
  onChange: (index: number, field: keyof PinDefinition, value: string) => void;
}) {
  return (
    <>
      <Input
        value={pin.pinNumber}
        onChange={(e) => onChange(index, "pinNumber", e.target.value)}
        className="px-1 text-xs"
      />
      <Input
        value={pin.pinName}
        onChange={(e) => onChange(index, "pinName", e.target.value)}
        className="px-1 text-xs"
      />
      <Select
        value={pin.pinFunction}
        onValueChange={(v) => onChange(index, "pinFunction", v)}
      >
        <SelectTrigger className="px-1 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {PIN_FUNCTIONS.map((fn) => (
              <SelectItem key={fn} value={fn} className="text-xs">
                {fn}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <Select
        value={pin.side}
        onValueChange={(v) => onChange(index, "side", v)}
      >
        <SelectTrigger className="px-1 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {PIN_SIDES.map((s) => (
              <SelectItem key={s} value={s} className="text-xs">
                {s}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </>
  );
}
