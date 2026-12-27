import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@/components/ui/collapsible";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { SilkVectorPreview } from "@/features/boomflow/components/silk-vector-preview";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { useAppStore } from "@/features/boomflow/store";
import {
  buildSilkImageOptions,
  buildSilkOutputOptions,
  FONT_SIZE_PRESETS,
  isBottomLayerSubclass,
  parseSilkPreviewBuffer,
  useSilkToolStore
} from "@/features/boomflow/stores/silk-tool-store";
import type {
  SilkMode,
  SilkOutputKind,
  SilkPlaceMode,
  SilkState,
  SilkStructureMode,
  SilkTextAlign
} from "@/features/boomflow/types";
import { resolveCanvasFontFamilyStyle } from "@/features/boomflow/utils";

const MM_PER_MIL = 0.0254;
const PANEL_RADIUS = SHADCN_PANEL_RADIUS;
const ITEM_RADIUS = SHADCN_ITEM_RADIUS;
const CATEGORY_ORDER = [
  "常用标识",
  "欧盟标识",
  "北美认证",
  "国内认证",
  "国际认证",
  "其他标识"
];

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybeMeta = (err as { meta?: { message?: string; detail?: string } }).meta;
    if (maybeMeta?.message) {
      return maybeMeta.detail ? `${maybeMeta.message} (${maybeMeta.detail})` : maybeMeta.message;
    }
    if ("message" in err && typeof (err as { message?: unknown }).message === "string") {
      return (err as { message: string }).message;
    }
  }
  return typeof err === "string" && err ? err : fallback;
}

function parseOptionalPositive(raw: string): number | null {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
}

function parseOptionalNonNegative(raw: string): number | null {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : null;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function resolveFontPreviewFamily(family: string, english?: string): string {
  const combined = english && english !== family ? `${family} & ${english}` : family;
  return resolveCanvasFontFamilyStyle(combined);
}

export function SilkToolView() {
  const { t, i18n } = useTranslation("silk-tool");
  const isZh = i18n.language.startsWith("zh");

  const silk = useSilkToolStore((s) => s.silk);
  const setSilk = useSilkToolStore((s) => s.setSilk);
  const fonts = useSilkToolStore((s) => s.fonts);
  const logos = useSilkToolStore((s) => s.logos);
  const allegroLayers = useSilkToolStore((s) => s.allegroLayers);
  const preview = useSilkToolStore((s) => s.preview);
  const previewLoading = useSilkToolStore((s) => s.previewLoading);
  const previewError = useSilkToolStore((s) => s.previewError);
  const selectedLogoId = useSilkToolStore((s) => s.selectedLogoId);
  const loadedImageName = useSilkToolStore((s) => s.loadedImageName);
  const loadedImageThumb = useSilkToolStore((s) => s.loadedImageThumb);
  const loadedIsVector = useSilkToolStore((s) => s.loadedIsVector);
  const loadedIsBuiltin = useSilkToolStore((s) => s.loadedIsBuiltin);
  const imageAspect = useSilkToolStore((s) => s.imageAspect);
  const placing = useSilkToolStore((s) => s.placing);
  const canUndo = useSilkToolStore((s) => s.canUndo);

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const appendLog = useAppStore((s) => s.appendLog);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const reqSeqRef = useRef(0);
  const rebuildTimerRef = useRef<number | null>(null);

  const updateSilk = useCallback(
    <K extends keyof SilkState>(field: K, value: SilkState[K]) => {
      setSilk((prev) => ({ ...prev, [field]: value }));
    },
    [setSilk]
  );

  // Initial load: DirectWrite system fonts, 16 built-in marks, and live Allegro layers
  useEffect(() => {
    const store = useSilkToolStore.getState();
    void store.loadFonts();
    void store.loadLogos();
    if (bridgeAvailable) {
      void store.loadAllegroLayers();
    }
  }, [bridgeAvailable]);

  const applyPreviewBuffer = useCallback(
    (seq: number, buf: ArrayBuffer, syncImageDims = false) => {
      if (seq !== reqSeqRef.current) return;
      const parsed = parseSilkPreviewBuffer(buf);
      const store = useSilkToolStore.getState();
      store.setPreview(parsed);
      store.setPreviewError("");
      store.setPreviewLoading(false);

      const { meta } = parsed;
      if (meta.name || meta.thumb || typeof meta.vector === "boolean") {
        store.setLoadedMeta({
          loadedImageName: meta.name ?? store.loadedImageName,
          loadedImageThumb: meta.thumb ?? store.loadedImageThumb,
          loadedIsVector: meta.vector ?? store.loadedIsVector,
          loadedIsBuiltin: meta.builtin ?? store.loadedIsBuiltin,
          imageAspect: meta.aspect && meta.aspect > 0 ? meta.aspect : store.imageAspect
        });
      }
      if (syncImageDims && meta.fitW && meta.fitH) {
        setSilk((prev) => ({
          ...prev,
          imageWidthMm: Number(meta.fitW!.toFixed(2)),
          imageHeightMm: Number(meta.fitH!.toFixed(2))
        }));
      }
    },
    [setSilk]
  );

  // Trigger text vector build
  const runTextBuild = useCallback(
    async (state: SilkState) => {
      if (!state.text.trim()) {
        useSilkToolStore.getState().setPreview(null);
        useSilkToolStore.getState().setPreviewError("");
        return;
      }
      const seq = ++reqSeqRef.current;
      useSilkToolStore.getState().setPreviewLoading(true);
      try {
        const buf = await boomflowApi.silkBuildText({
          text: state.text,
          family: state.font || "Microsoft YaHei",
          sizeMm: state.sizeMm,
          fontPoints: state.fontPoints,
          customWidthMm: parseOptionalPositive(state.customWidthMm),
          customHeightMm: parseOptionalPositive(state.customHeightMm),
          spacingMm: Number.isFinite(state.spacingMm) ? state.spacingMm : 0,
          lineSpacingMm: parseOptionalNonNegative(state.lineSpacingMm),
          align: state.align,
          bold: state.bold,
          italic: state.italic,
          underline: state.underline,
          mirrorH: state.mirrorH,
          mirrorV: state.mirrorV,
          angle: Number.isFinite(state.angle) ? state.angle : 0,
          output: buildSilkOutputOptions(state)
        });
        applyPreviewBuffer(seq, buf);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        useSilkToolStore.getState().setPreviewLoading(false);
        useSilkToolStore.getState().setPreviewError(extractErrorMessage(err, t("silkFailed")));
      }
    },
    [applyPreviewBuffer, t]
  );

  // Trigger image/SVG/logo rebuild when parameters change
  const runImageRebuild = useCallback(
    async (state: SilkState) => {
      const store = useSilkToolStore.getState();
      if (!store.loadedImageName) return;
      const seq = ++reqSeqRef.current;
      store.setPreviewLoading(true);
      try {
        const buf = await boomflowApi.silkRebuildImage({
          opts: buildSilkImageOptions(state),
          output: buildSilkOutputOptions(state)
        });
        applyPreviewBuffer(seq, buf);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        useSilkToolStore.getState().setPreviewLoading(false);
        useSilkToolStore.getState().setPreviewError(extractErrorMessage(err, t("silkFailed")));
      }
    },
    [applyPreviewBuffer, t]
  );

  // Debounced auto-preview on parameter changes
  useEffect(() => {
    if (rebuildTimerRef.current !== null) {
      window.clearTimeout(rebuildTimerRef.current);
    }
    rebuildTimerRef.current = window.setTimeout(() => {
      const st = useSilkToolStore.getState();
      if (silk.mode === "text") {
        void runTextBuild(silk);
      } else if (silk.mode === "image") {
        if (st.loadedImageName && !st.loadedIsBuiltin) {
          void runImageRebuild(silk);
        } else {
          st.setPreview(null);
          st.setPreviewError("");
        }
      } else if (silk.mode === "logo") {
        if (st.loadedImageName && st.loadedIsBuiltin) {
          void runImageRebuild(silk);
        } else {
          st.setPreview(null);
          st.setPreviewError("");
        }
      }
    }, 110);
    return () => {
      if (rebuildTimerRef.current !== null) {
        window.clearTimeout(rebuildTimerRef.current);
      }
    };
  }, [silk, runTextBuild, runImageRebuild]);

  // Load image/SVG from file picker
  const handlePickImage = useCallback(async () => {
    try {
      const path = await boomflowApi.pickSilkImage();
      if (!path) return;
      const seq = ++reqSeqRef.current;
      const store = useSilkToolStore.getState();
      store.setPreviewLoading(true);
      store.setLoadedMeta({ selectedLogoId: null });
      const buf = await boomflowApi.silkLoadImageFile({
        path,
        opts: buildSilkImageOptions(store.silk),
        output: buildSilkOutputOptions(store.silk)
      });
      applyPreviewBuffer(seq, buf, true);
      appendLog(`[silk] Loaded vector/image file: ${path}`);
    } catch (err) {
      useSilkToolStore.getState().setPreviewLoading(false);
      const msg = extractErrorMessage(err, t("silkFailed"));
      useSilkToolStore.getState().setPreviewError(msg);
      toast.error(msg);
    }
  }, [appendLog, applyPreviewBuffer, t]);

  // Paste from Windows clipboard
  const handlePasteClipboard = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const store = useSilkToolStore.getState();
    store.setPreviewLoading(true);
    store.setLoadedMeta({ selectedLogoId: null });
    try {
      const buf = await boomflowApi.silkPasteClipboardImage({
        opts: buildSilkImageOptions(store.silk),
        output: buildSilkOutputOptions(store.silk)
      });
      if (store.silk.mode !== "image") {
        updateSilk("mode", "image");
      }
      applyPreviewBuffer(seq, buf, true);
      toast.success(t("clipboardPasted"));
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      useSilkToolStore.getState().setPreviewLoading(false);
      toast.warning(extractErrorMessage(err, t("clipboardEmpty")));
    }
  }, [applyPreviewBuffer, t, updateSilk]);

  // Load File object (drag-drop or browser Ctrl+V)
  const handleLoadBrowserFile = useCallback(
    async (file: File) => {
      const seq = ++reqSeqRef.current;
      const store = useSilkToolStore.getState();
      store.setPreviewLoading(true);
      store.setLoadedMeta({ selectedLogoId: null });
      try {
        const dataBase64 = await fileToBase64(file);
        const buf = await boomflowApi.silkLoadImageBytes({
          dataBase64,
          name: file.name || "pasted.png",
          opts: buildSilkImageOptions(store.silk),
          output: buildSilkOutputOptions(store.silk)
        });
        if (store.silk.mode !== "image") {
          updateSilk("mode", "image");
        }
        applyPreviewBuffer(seq, buf, true);
        toast.success(t("clipboardPasted"));
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        useSilkToolStore.getState().setPreviewLoading(false);
        const msg = extractErrorMessage(err, t("silkFailed"));
        useSilkToolStore.getState().setPreviewError(msg);
        toast.error(msg);
      }
    },
    [applyPreviewBuffer, t, updateSilk]
  );

  // Global Ctrl+V paste handler for images/SVGs
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      const imgItem = items.find(
        (item) => item.type.startsWith("image/") || item.type === "image/svg+xml"
      );
      if (!imgItem) return;
      const file = imgItem.getAsFile();
      if (!file) return;
      e.preventDefault();
      void handleLoadBrowserFile(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleLoadBrowserFile]);

  // Select built-in PCB standard mark
  const handleSelectLogo = useCallback(
    async (logoId: string) => {
      const seq = ++reqSeqRef.current;
      const store = useSilkToolStore.getState();
      store.setPreviewLoading(true);
      store.setLoadedMeta({ selectedLogoId: logoId });
      try {
        const buf = await boomflowApi.silkSelectLogo({
          idOrName: logoId,
          opts: buildSilkImageOptions(store.silk),
          output: buildSilkOutputOptions(store.silk)
        });
        applyPreviewBuffer(seq, buf, true);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        useSilkToolStore.getState().setPreviewLoading(false);
        const msg = extractErrorMessage(err, t("silkFailed"));
        useSilkToolStore.getState().setPreviewError(msg);
        toast.error(msg);
      }
    },
    [applyPreviewBuffer, t]
  );

  // Place into Allegro (Cursor placement box or XY coordinates — synchronous over TCP Bridge)
  const handlePlace = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeRequired"));
      return;
    }
    if (!preview || !preview.meta.sourceId) {
      toast.error(t("previewRequired"));
      return;
    }
    const store = useSilkToolStore.getState();
    store.setPlacing(true);
    if (silk.placeMode === "pick") {
      toast.info(t("nativeMoveStarted"), { description: t("nativeMoveDesc") });
    }
    try {
      const res = await boomflowApi.silkPlaceVector({
        sourceId: preview.meta.sourceId,
        layerClass: silk.layerClass,
        layerSubclass: silk.layerSubclass,
        output: buildSilkOutputOptions(silk),
        placeMode: silk.placeMode,
        xMm: silk.xMm,
        yMm: silk.yMm
      });
      if (res.status === "cancelled") {
        appendLog(`[silk] Placement cancelled in Allegro (${res.jobId})`);
        toast.warning(t("silkCancelled"));
      } else {
        store.setCanUndo(true);
        appendLog(`[silk] Placed vector silkscreen (${res.jobId}): ${res.message}`);
        toast.success(t("silkPlaced"), {
          description: t("silkPlacedEntities", { count: res.entities })
        });
      }
    } catch (err) {
      const msg = extractErrorMessage(err, t("checkAllegroAndLogs"));
      appendLog(`[error][silk] ${msg}`);
      toast.error(t("silkFailed"), { description: msg });
    } finally {
      store.setPlacing(false);
    }
  }, [appendLog, bridgeAvailable, preview, silk, t]);

  // Explicit Undo last silk placement
  const handleUndo = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeRequired"));
      return;
    }
    try {
      await boomflowApi.silkUndoLast();
      useSilkToolStore.getState().setCanUndo(false);
      appendLog("[silk] Undid last silkscreen placement.");
      toast.success(t("undoSuccess"));
    } catch (err) {
      const msg = extractErrorMessage(err, t("checkAllegroAndLogs"));
      appendLog(`[error][silk-undo] ${msg}`);
      toast.error(t("undoFailed"), { description: msg });
    }
  }, [appendLog, bridgeAvailable, t]);

  const handleRefreshLayers = useCallback(async () => {
    const ok = await useSilkToolStore.getState().loadAllegroLayers();
    if (ok) {
      toast.success(t("layersRefreshed"));
    } else {
      toast.warning(t("bridgeRequired"));
    }
  }, [t]);

  // Font list with current fallback so Select never renders blank before DirectWrite finishes
  const availableFonts = useMemo(() => {
    if (!silk.font) return fonts;
    const exists = fonts.some((f) => f.family === silk.font || f.english === silk.font);
    return exists ? fonts : [{ family: silk.font, english: silk.font, coverage: "" }, ...fonts];
  }, [fonts, silk.font]);

  const selectedFontEntry = useMemo(
    () =>
      availableFonts.find((f) => f.family === silk.font || f.english === silk.font) ?? null,
    [availableFonts, silk.font]
  );

  // Derived grouped layers (class -> subclasses)
  const layerClasses = useMemo(() => {
    const seen = new Set<string>();
    for (const item of allegroLayers) seen.add(item.layerClass);
    if (silk.layerClass) seen.add(silk.layerClass);
    return Array.from(seen);
  }, [allegroLayers, silk.layerClass]);

  const layerSubclasses = useMemo(() => {
    const subs = allegroLayers
      .filter((item) => item.layerClass === silk.layerClass)
      .map((item) => item.layerSubclass);
    if (silk.layerSubclass && !subs.includes(silk.layerSubclass)) {
      subs.unshift(silk.layerSubclass);
    }
    return subs;
  }, [allegroLayers, silk.layerClass, silk.layerSubclass]);

  const handleLayerClassChange = useCallback(
    (nextClass: string) => {
      const subs = allegroLayers
        .filter((item) => item.layerClass === nextClass)
        .map((item) => item.layerSubclass);
      const nextSub =
        subs.find((s) => s === silk.layerSubclass) ||
        subs.find((s) => s === "SILKSCREEN_TOP") ||
        subs[0] ||
        silk.layerSubclass;
      setSilk((prev) => ({ ...prev, layerClass: nextClass, layerSubclass: nextSub }));
    },
    [allegroLayers, setSilk, silk.layerSubclass]
  );

  // Grouped 16 built-in marks
  const groupedLogos = useMemo(() => {
    const map = new Map<string, typeof logos>();
    for (const cat of CATEGORY_ORDER) map.set(cat, []);
    for (const item of logos) {
      const list = map.get(item.category) ?? [];
      list.push(item);
      map.set(item.category, list);
    }
    return Array.from(map.entries()).filter(([, items]) => items.length > 0);
  }, [logos]);

  // Unit conversion helpers for Width / Height inputs
  const toDisplayUnit = (mm: number) =>
    silk.unit === "mil" ? Number((mm / MM_PER_MIL).toFixed(1)) : Number(mm.toFixed(2));
  const fromDisplayUnit = (val: number) => (silk.unit === "mil" ? val * MM_PER_MIL : val);

  const handleWidthInput = (raw: string) => {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return;
    const widthMm = fromDisplayUnit(num);
    setSilk((prev) => ({
      ...prev,
      imageWidthMm: Number(widthMm.toFixed(3)),
      imageHeightMm: prev.keepRatio
        ? Number((widthMm / Math.max(imageAspect, 1e-4)).toFixed(3))
        : prev.imageHeightMm
    }));
  };

  const handleHeightInput = (raw: string) => {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return;
    const heightMm = fromDisplayUnit(num);
    setSilk((prev) => ({
      ...prev,
      imageHeightMm: Number(heightMm.toFixed(3)),
      imageWidthMm: prev.keepRatio
        ? Number((heightMm * Math.max(imageAspect, 1e-4)).toFixed(3))
        : prev.imageWidthMm
    }));
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleLoadBrowserFile(file);
    }
  };

  const isBottom = isBottomLayerSubclass(silk.layerSubclass);
  const effectiveOutputKind: SilkOutputKind =
    silk.mode !== "text" && silk.outputKind === "knockout" ? "shape" : silk.outputKind;
  const currentPresetValue =
    silk.fontPoints !== null && FONT_SIZE_PRESETS.some((p) => p.pt === silk.fontPoints)
      ? String(silk.fontPoints)
      : "custom";
  const mirrorValues = useMemo(() => {
    const vals: string[] = [];
    if (silk.mirrorH) vals.push("h");
    if (silk.mirrorV) vals.push("v");
    return vals;
  }, [silk.mirrorH, silk.mirrorV]);

  const textStyleValues = useMemo(() => {
    const vals: string[] = [];
    if (silk.bold) vals.push("bold");
    if (silk.italic) vals.push("italic");
    if (silk.underline) vals.push("underline");
    return vals;
  }, [silk.bold, silk.italic, silk.underline]);

  const canPlace = bridgeAvailable && !busy && !placing && Boolean(preview?.meta.sourceId);

  const renderDimensionRow = (idPrefix: string) => (
    <div className="min-w-0 space-y-2.5">
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <Field className="min-w-0">
          <FieldLabel htmlFor={`${idPrefix}-width`}>
            {t("width")} ({silk.unit})
          </FieldLabel>
          <Input
            id={`${idPrefix}-width`}
            type="number"
            step={silk.unit === "mil" ? "5" : "0.5"}
            min="0.2"
            value={toDisplayUnit(silk.imageWidthMm)}
            onChange={(e) => handleWidthInput(e.target.value)}
            className="w-full min-w-0"
          />
        </Field>
        <Field className="min-w-0">
          <FieldLabel htmlFor={`${idPrefix}-height`}>
            {t("height")} ({silk.unit})
          </FieldLabel>
          <Input
            id={`${idPrefix}-height`}
            type="number"
            step={silk.unit === "mil" ? "5" : "0.5"}
            min="0.2"
            value={toDisplayUnit(silk.imageHeightMm)}
            onChange={(e) => handleHeightInput(e.target.value)}
            className="w-full min-w-0"
          />
        </Field>
      </div>
      <Field orientation="horizontal">
        <Checkbox
          id={`${idPrefix}-keep-ratio`}
          checked={silk.keepRatio}
          onCheckedChange={(v) => updateSilk("keepRatio", Boolean(v))}
        />
        <FieldLabel htmlFor={`${idPrefix}-keep-ratio`} className="cursor-pointer font-normal">
          {t("keepRatio")}
        </FieldLabel>
      </Field>
    </div>
  );

  const footerActions = (
    <div className="flex items-center gap-2">
      <Button
        type="button"
        disabled={!canPlace}
        onClick={() => void handlePlace()}
        className="flex-1"
      >
        {placing ? t("placingActive") : t("placeSilk")}
      </Button>
      <Button
        type="button"
        variant="outline"
        disabled={!bridgeAvailable || placing || !canUndo}
        onClick={() => void handleUndo()}
      >
        <IconPlaceholder
          lucide="Undo2"
          hugeicons="UndoIcon"
          remixicon="RiArrowGoBackLine"
        />
        {t("undoLast")}
      </Button>
    </div>
  );

  return (
    <ToolActionLayout
      className={dragOver ? "ring-2 ring-inset ring-primary/50" : undefined}
      contentClassName="space-y-4"
      actions={footerActions}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <Tabs
        value={silk.mode}
        onValueChange={(v) => updateSilk("mode", v as SilkMode)}
        className="w-full min-w-0 space-y-4"
      >
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="text">{t("tabText")}</TabsTrigger>
          <TabsTrigger value="image">{t("tabImage")}</TabsTrigger>
          <TabsTrigger value="logo">{t("tabLogo")}</TabsTrigger>
        </TabsList>

        {/* Primary Card: Vector Preview + Mode Controls */}
        <Card className="w-full min-w-0">
          <CardContent className="min-w-0 space-y-4">
            {!bridgeAvailable ? (
              <FieldDescription>{t("bridgeRequired")}</FieldDescription>
            ) : null}

            <SilkVectorPreview
              preview={preview}
              loading={previewLoading}
              error={previewError}
              unit={silk.unit}
              onToggleUnit={() => updateSilk("unit", silk.unit === "mm" ? "mil" : "mm")}
              show1206Ref={silk.show1206Ref}
              onToggle1206Ref={() => updateSilk("show1206Ref", !silk.show1206Ref)}
            />

            <Separator />

            {/* ── TEXT TAB ── */}
            <TabsContent value="text" forceMount className="mt-0 data-[state=inactive]:hidden">
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor="silk-text-input">{t("silkText")}</FieldLabel>
                  <Textarea
                    id="silk-text-input"
                    rows={2}
                    value={silk.text}
                    onChange={(e) => updateSilk("text", e.target.value)}
                    placeholder={t("enterSilkText")}
                    className="min-h-16 resize-y"
                  />
                </Field>

                {/* System Font with live native typeface preview + Bold / Italic / Underline */}
                <div className="flex min-w-0 items-end gap-2">
                  <Field className="min-w-0 flex-1">
                    <FieldLabel htmlFor="silk-font">{t("font")}</FieldLabel>
                    <Select value={silk.font} onValueChange={(v) => updateSilk("font", v)}>
                      <SelectTrigger
                        id="silk-font"
                        className="w-full"
                        style={{
                          fontFamily: resolveFontPreviewFamily(
                            selectedFontEntry?.family ?? silk.font,
                            selectedFontEntry?.english
                          )
                        }}
                      >
                        <SelectValue placeholder={t("selectFont")}>
                          {silk.font ? (
                            <span
                              className="block truncate"
                              style={{
                                fontFamily: resolveFontPreviewFamily(
                                  selectedFontEntry?.family ?? silk.font,
                                  selectedFontEntry?.english
                                )
                              }}
                            >
                              {selectedFontEntry?.family ?? silk.font}
                            </span>
                          ) : null}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent
                        position="popper"
                        align="start"
                        className="max-h-64 min-w-[var(--radix-select-trigger-width)] max-w-[300px]"
                      >
                        <SelectGroup>
                          {availableFonts.map((f) => (
                            <SelectItem key={f.family} value={f.family} className="py-1.5">
                              <span className="inline-flex max-w-full items-baseline gap-1.5 truncate">
                                <span
                                  className="truncate text-sm"
                                  style={{
                                    fontFamily: resolveFontPreviewFamily(f.family, f.english)
                                  }}
                                >
                                  {f.family}
                                </span>
                                {f.coverage ? (
                                  <span className="shrink-0 font-sans text-[10px] text-muted-foreground">
                                    {f.coverage}
                                  </span>
                                ) : null}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>

                  <div className="shrink-0">
                    <ToggleGroup
                      type="multiple"
                      variant="outline"
                      value={textStyleValues}
                      onValueChange={(vals) =>
                        setSilk((prev) => ({
                          ...prev,
                          bold: vals.includes("bold"),
                          italic: vals.includes("italic"),
                          underline: vals.includes("underline")
                        }))
                      }
                    >
                      <ToggleGroupItem
                        value="bold"
                        aria-label={t("toggleBold")}
                        title={t("toggleBold")}
                      >
                        <IconPlaceholder
                          lucide="Bold"
                          hugeicons="TextBoldIcon"
                          remixicon="RiBold"
                        />
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="italic"
                        aria-label={t("toggleItalic")}
                        title={t("toggleItalic")}
                      >
                        <IconPlaceholder
                          lucide="Italic"
                          hugeicons="TextItalicIcon"
                          remixicon="RiItalic"
                        />
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="underline"
                        aria-label={t("toggleUnderline")}
                        title={t("toggleUnderline")}
                      >
                        <IconPlaceholder
                          lucide="Underline"
                          hugeicons="TextUnderlineIcon"
                          remixicon="RiUnderline"
                        />
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                </div>

                {/* Font size preset + Alignment */}
                <div className="flex min-w-0 items-end gap-2">
                  <Field className="min-w-0 flex-1">
                    <FieldLabel htmlFor="silk-font-preset">{t("fontSizePreset")}</FieldLabel>
                    <Select
                      value={currentPresetValue}
                      onValueChange={(v) => {
                        if (v === "custom") {
                          updateSilk("fontPoints", null);
                        } else {
                          const pt = Number(v);
                          if (Number.isFinite(pt)) {
                            setSilk((prev) => ({
                              ...prev,
                              fontPoints: pt,
                              customHeightMm: "",
                              customWidthMm: ""
                            }));
                          }
                        }
                      }}
                    >
                      <SelectTrigger id="silk-font-preset" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper" align="start">
                        <SelectGroup>
                          <SelectItem value="custom">{t("customFontSize")}</SelectItem>
                          {FONT_SIZE_PRESETS.map((preset) => (
                            <SelectItem key={preset.pt} value={String(preset.pt)}>
                              {isZh ? preset.labelZh : preset.labelEn}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>

                  <div className="shrink-0">
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      value={silk.align}
                      onValueChange={(val) => {
                        if (val) updateSilk("align", val as SilkTextAlign);
                      }}
                    >
                      <ToggleGroupItem value="left" aria-label={t("alignLeft")} title={t("alignLeft")}>
                        <IconPlaceholder
                          lucide="AlignLeft"
                          hugeicons="TextAlignLeftIcon"
                          remixicon="RiAlignLeft"
                        />
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="center"
                        aria-label={t("alignCenter")}
                        title={t("alignCenter")}
                      >
                        <IconPlaceholder
                          lucide="AlignCenter"
                          hugeicons="TextAlignCenterIcon"
                          remixicon="RiAlignCenter"
                        />
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="right"
                        aria-label={t("alignRight")}
                        title={t("alignRight")}
                      >
                        <IconPlaceholder
                          lucide="AlignRight"
                          hugeicons="TextAlignRightIcon"
                          remixicon="RiAlignRight"
                        />
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                </div>

                {/* Custom Height / Width */}
                <div className="grid grid-cols-2 gap-2">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="silk-custom-height">
                      {t("customHeight")} (mm)
                    </FieldLabel>
                    <Input
                      id="silk-custom-height"
                      type="number"
                      step="0.2"
                      min="0.2"
                      placeholder={t("autoPlaceholder")}
                      value={silk.customHeightMm}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const num = parseOptionalPositive(raw);
                        setSilk((prev) => ({
                          ...prev,
                          customHeightMm: raw,
                          fontPoints: num ? null : prev.fontPoints,
                          sizeMm: num ?? prev.sizeMm
                        }));
                      }}
                    />
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="silk-custom-width">
                      {t("customWidth")} (mm)
                    </FieldLabel>
                    <Input
                      id="silk-custom-width"
                      type="number"
                      step="0.5"
                      min="0.2"
                      placeholder={t("autoPlaceholder")}
                      value={silk.customWidthMm}
                      onChange={(e) => updateSilk("customWidthMm", e.target.value)}
                    />
                  </Field>
                </div>

                {/* Character & Line Spacing */}
                <div className="grid grid-cols-2 gap-2">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="silk-char-spacing">
                      {t("charSpacing")} (mm)
                    </FieldLabel>
                    <Input
                      id="silk-char-spacing"
                      type="number"
                      step="0.1"
                      value={silk.spacingMm}
                      onChange={(e) => updateSilk("spacingMm", Number(e.target.value) || 0)}
                    />
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="silk-line-spacing">
                      {t("lineSpacing")} (mm)
                    </FieldLabel>
                    <Input
                      id="silk-line-spacing"
                      type="number"
                      step="0.2"
                      min="0"
                      placeholder={t("autoPlaceholder")}
                      value={silk.lineSpacingMm}
                      onChange={(e) => updateSilk("lineSpacingMm", e.target.value)}
                    />
                  </Field>
                </div>
              </FieldGroup>
            </TabsContent>

            {/* ── IMAGE / SVG TAB ── */}
            <TabsContent value="image" forceMount className="mt-0 min-w-0 data-[state=inactive]:hidden">
              <FieldGroup className="min-w-0 gap-4">
                <div className="grid min-w-0 grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-w-0"
                    onClick={() => void handlePickImage()}
                  >
                    <IconPlaceholder
                      lucide="FolderOpen"
                      hugeicons="FolderOpenIcon"
                      remixicon="RiFolderOpenLine"
                    />
                    <span className="truncate">{t("pickImage")}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-w-0"
                    onClick={() => void handlePasteClipboard()}
                  >
                    <IconPlaceholder
                      lucide="ClipboardPaste"
                      hugeicons="ClipboardIcon"
                      remixicon="RiClipboardLine"
                    />
                    <span className="truncate">{t("pasteImage")}</span>
                  </Button>
                </div>

                {loadedImageName && !loadedIsBuiltin ? (
                  <div className={`flex min-w-0 items-center gap-3 border bg-muted/20 p-2.5 ${PANEL_RADIUS}`}>
                    {loadedImageThumb ? (
                      <img
                        src={loadedImageThumb}
                        alt={loadedImageName}
                        className={`size-10 shrink-0 border bg-background object-contain ${ITEM_RADIUS}`}
                      />
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate font-medium">{loadedImageName}</div>
                      <Badge variant="secondary">
                        {loadedIsVector ? t("vectorSourceBadge") : t("bitmapBadge")}
                      </Badge>
                    </div>
                  </div>
                ) : (
                  <FieldDescription>{t("dropImageHint")}</FieldDescription>
                )}

                {renderDimensionRow("image")}

                {/* Advanced Recognition / SVG Settings */}
                <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="min-w-0">
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full justify-between"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                        <IconPlaceholder
                          lucide="SlidersHorizontal"
                          hugeicons="SlidersHorizontalIcon"
                          remixicon="RiEqualizerLine"
                        />
                        <span className="truncate">{t("advancedSettings")}</span>
                      </span>
                      <IconPlaceholder
                        lucide={advancedOpen ? "ChevronDown" : "ChevronRight"}
                        hugeicons={advancedOpen ? "ArrowDown01Icon" : "ArrowRight01Icon"}
                        remixicon={advancedOpen ? "RiArrowDownSLine" : "RiArrowRightSLine"}
                      />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className={`mt-3 min-w-0 border bg-muted/20 p-3 ${PANEL_RADIUS}`}>
                    <FieldGroup className="gap-3">
                      {loadedIsVector ? (
                        <>
                          <Field>
                            <FieldLabel htmlFor="silk-svg-error">{t("svgCurveError")}</FieldLabel>
                            <Input
                              id="silk-svg-error"
                              type="number"
                              step="0.0001"
                              min="0.00001"
                              value={silk.svgErrorMm}
                              onChange={(e) =>
                                updateSilk(
                                  "svgErrorMm",
                                  Math.max(0.00001, Number(e.target.value) || 0.0001)
                                )
                              }
                            />
                          </Field>
                          <Field orientation="horizontal">
                            <Checkbox
                              id="silk-svg-white-cutout"
                              checked={silk.svgWhiteCutout}
                              onCheckedChange={(v) => updateSilk("svgWhiteCutout", Boolean(v))}
                            />
                            <FieldLabel
                              htmlFor="silk-svg-white-cutout"
                              className="cursor-pointer font-normal"
                            >
                              {t("svgWhiteCutout")}
                            </FieldLabel>
                          </Field>
                        </>
                      ) : (
                        <>
                          <Field>
                            <FieldLabel htmlFor="silk-structure-mode">
                              {t("structureMode")}
                            </FieldLabel>
                            <Select
                              value={silk.structureMode}
                              onValueChange={(v) =>
                                updateSilk("structureMode", v as SilkStructureMode)
                              }
                            >
                              <SelectTrigger id="silk-structure-mode" className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  <SelectItem value="auto">{t("modeAuto")}</SelectItem>
                                  <SelectItem value="lines">{t("modeLines")}</SelectItem>
                                  <SelectItem value="silhouette">{t("modeSilhouette")}</SelectItem>
                                  <SelectItem value="artwork">{t("modeArtwork")}</SelectItem>
                                  <SelectItem value="tone">{t("modeTone")}</SelectItem>
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </Field>

                          {silk.structureMode !== "silhouette" ? (
                            <Field>
                              <div className="flex items-center justify-between">
                                <FieldLabel>{t("detailStrength")}</FieldLabel>
                                <span className="font-mono text-muted-foreground">
                                  {silk.detailStrength}
                                </span>
                              </div>
                              <Slider
                                value={[silk.detailStrength]}
                                min={0}
                                max={100}
                                step={1}
                                onValueChange={(vals) =>
                                  updateSilk("detailStrength", vals[0] ?? 60)
                                }
                              />
                            </Field>
                          ) : null}

                          <Field orientation="horizontal">
                            <Checkbox
                              id="silk-auto-threshold"
                              checked={silk.autoThreshold}
                              onCheckedChange={(v) => updateSilk("autoThreshold", Boolean(v))}
                            />
                            <FieldLabel
                              htmlFor="silk-auto-threshold"
                              className="cursor-pointer font-normal"
                            >
                              {t("autoThreshold")}
                            </FieldLabel>
                          </Field>

                          {!silk.autoThreshold ? (
                            <Field>
                              <div className="flex items-center justify-between">
                                <FieldLabel>{t("manualThreshold")}</FieldLabel>
                                <span className="font-mono text-muted-foreground">
                                  {silk.threshold}
                                </span>
                              </div>
                              <Slider
                                value={[silk.threshold]}
                                min={1}
                                max={254}
                                step={1}
                                onValueChange={(vals) => updateSilk("threshold", vals[0] ?? 128)}
                              />
                            </Field>
                          ) : null}

                          <div className="grid grid-cols-2 gap-2">
                            <Field orientation="horizontal">
                              <Checkbox
                                id="silk-invert"
                                checked={silk.invert}
                                onCheckedChange={(v) => updateSilk("invert", Boolean(v))}
                              />
                              <FieldLabel
                                htmlFor="silk-invert"
                                className="cursor-pointer font-normal"
                              >
                                {t("invertSubject")}
                              </FieldLabel>
                            </Field>
                            <Field orientation="horizontal">
                              <Checkbox
                                id="silk-denoise"
                                checked={silk.denoise}
                                onCheckedChange={(v) => updateSilk("denoise", Boolean(v))}
                              />
                              <FieldLabel
                                htmlFor="silk-denoise"
                                className="cursor-pointer font-normal"
                              >
                                {t("denoise")}
                              </FieldLabel>
                            </Field>
                            <Field orientation="horizontal">
                              <Checkbox
                                id="silk-crop"
                                checked={silk.crop}
                                onCheckedChange={(v) => updateSilk("crop", Boolean(v))}
                              />
                              <FieldLabel
                                htmlFor="silk-crop"
                                className="cursor-pointer font-normal"
                              >
                                {t("cropMargin")}
                              </FieldLabel>
                            </Field>
                            <Field orientation="horizontal">
                              <Checkbox
                                id="silk-subpixel"
                                checked={silk.subpixel}
                                onCheckedChange={(v) => updateSilk("subpixel", Boolean(v))}
                              />
                              <FieldLabel
                                htmlFor="silk-subpixel"
                                className="cursor-pointer font-normal"
                              >
                                {t("subpixelSmooth")}
                              </FieldLabel>
                            </Field>
                          </div>
                        </>
                      )}
                    </FieldGroup>
                  </CollapsibleContent>
                </Collapsible>
              </FieldGroup>
            </TabsContent>

            {/* ── BUILT-IN PCB MARKS TAB ── */}
            <TabsContent value="logo" forceMount className="mt-0 min-w-0 data-[state=inactive]:hidden">
              <FieldGroup className="min-w-0 gap-4">
                <FieldDescription>{t("logoHint")}</FieldDescription>
                <ScrollArea className={`h-[clamp(224px,34vh,440px)] w-full border ${PANEL_RADIUS}`}>
                  <div className="space-y-3 p-3">
                    {groupedLogos.map(([cat, items]) => (
                      <div key={cat} className="space-y-1.5">
                        <div className="font-medium text-muted-foreground">{cat}</div>
                        <div className="grid grid-cols-3 gap-2">
                          {items.map((mark) => {
                            const active = selectedLogoId === mark.id;
                            return (
                              <button
                                key={mark.id}
                                type="button"
                                onClick={() => void handleSelectLogo(mark.id)}
                                className={`flex flex-col items-center gap-1 border p-2 text-center transition-colors ${ITEM_RADIUS} ${
                                  active
                                    ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                                    : "border-border bg-background hover:bg-muted"
                                }`}
                              >
                                <img
                                  src={mark.thumbnail}
                                  alt={mark.name}
                                  className="size-8 object-contain dark:invert"
                                />
                                <span className="line-clamp-1 w-full leading-tight">
                                  {mark.name.replace("认证", "").replace("标识", "")}
                                </span>
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {mark.heightMm}mm
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </ScrollArea>
                {selectedLogoId ? renderDimensionRow("logo") : null}
              </FieldGroup>
            </TabsContent>
          </CardContent>
        </Card>
      </Tabs>

      {/* Secondary Card: Output, Transform, Layer & Placement */}
      <Card className="w-full min-w-0">
        <CardHeader>
          <CardTitle>{t("outputAndTransform")}</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0">
          <FieldGroup className="min-w-0 gap-4">
            {/* Output Mode: Shape / Line / Knockout */}
            <Field>
              <FieldLabel>{t("outputMode")}</FieldLabel>
              <ToggleGroup
                type="single"
                variant="outline"
                value={effectiveOutputKind}
                onValueChange={(v) => {
                  if (v) updateSilk("outputKind", v as SilkOutputKind);
                }}
                className="w-full"
              >
                <ToggleGroupItem value="shape" className="flex-1">
                  {t("modeShape")}
                </ToggleGroupItem>
                <ToggleGroupItem value="line" className="flex-1">
                  {t("modeLine")}
                </ToggleGroupItem>
                {silk.mode === "text" ? (
                  <ToggleGroupItem value="knockout" className="flex-1">
                    {t("modeKnockout")}
                  </ToggleGroupItem>
                ) : null}
              </ToggleGroup>
            </Field>

            {effectiveOutputKind === "line" ? (
              <div className="grid grid-cols-2 gap-2">
                <Field className="min-w-0">
                  <FieldLabel htmlFor="silk-stroke-width">{t("strokeWidthMm")}</FieldLabel>
                  <Input
                    id="silk-stroke-width"
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={silk.strokeWidthMm}
                    onChange={(e) =>
                      updateSilk("strokeWidthMm", Math.max(0.01, Number(e.target.value) || 0.08))
                    }
                  />
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor="silk-hatch-gap">{t("hatchGapMm")}</FieldLabel>
                  <Input
                    id="silk-hatch-gap"
                    type="number"
                    step="0.01"
                    min="0"
                    value={silk.hatchGapMm}
                    onChange={(e) =>
                      updateSilk("hatchGapMm", Math.max(0, Number(e.target.value) || 0))
                    }
                  />
                </Field>
              </div>
            ) : null}

            {/* Transform: Mirror H/V + Rotate -90/+90 + Angle */}
            <Field>
              <FieldLabel htmlFor="silk-angle">{t("transform")}</FieldLabel>
              <div className="flex items-center gap-2">
                <ToggleGroup
                  type="multiple"
                  variant="outline"
                  value={mirrorValues}
                  onValueChange={(vals) =>
                    setSilk((prev) => ({
                      ...prev,
                      mirrorH: vals.includes("h"),
                      mirrorV: vals.includes("v")
                    }))
                  }
                >
                  <ToggleGroupItem value="h" aria-label={t("mirrorH")} title={t("mirrorH")}>
                    <IconPlaceholder
                      lucide="FlipHorizontal2"
                      hugeicons="FlipHorizontalIcon"
                      remixicon="RiFlipHorizontalLine"
                    />
                  </ToggleGroupItem>
                  <ToggleGroupItem value="v" aria-label={t("mirrorV")} title={t("mirrorV")}>
                    <IconPlaceholder
                      lucide="FlipVertical2"
                      hugeicons="FlipVerticalIcon"
                      remixicon="RiFlipVerticalLine"
                    />
                  </ToggleGroupItem>
                </ToggleGroup>

                <ButtonGroup>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => updateSilk("angle", (((silk.angle - 90) % 360) + 360) % 360)}
                    aria-label={t("rotateCCW")}
                    title={t("rotateCCW")}
                  >
                    <IconPlaceholder
                      lucide="RotateCcw"
                      hugeicons="RotateLeft01Icon"
                      remixicon="RiAnticlockwiseLine"
                    />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => updateSilk("angle", (silk.angle + 90) % 360)}
                    aria-label={t("rotateCW")}
                    title={t("rotateCW")}
                  >
                    <IconPlaceholder
                      lucide="RotateCw"
                      hugeicons="RotateRight01Icon"
                      remixicon="RiClockwiseLine"
                    />
                  </Button>
                </ButtonGroup>

                <Input
                  id="silk-angle"
                  type="number"
                  step="1"
                  value={silk.angle}
                  onChange={(e) => updateSilk("angle", Number(e.target.value) || 0)}
                  aria-label={t("angle")}
                  className="min-w-0 flex-1"
                />
              </div>
            </Field>

            <Separator />

            {/* Target Layer */}
            <Field>
              <FieldLabel htmlFor="silk-layer-class">{t("layerClass")}</FieldLabel>
              <div className="flex items-center gap-2">
                <Select value={silk.layerClass} onValueChange={handleLayerClassChange}>
                  <SelectTrigger id="silk-layer-class" className="w-full flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {layerClasses.map((cls) => (
                        <SelectItem key={cls} value={cls}>
                          {cls}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => void handleRefreshLayers()}
                  title={t("refreshLayers")}
                  aria-label={t("refreshLayers")}
                  disabled={!bridgeAvailable}
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="RefreshIcon"
                    remixicon="RiRefreshLine"
                  />
                </Button>
              </div>
            </Field>

            <Field>
              <FieldLabel htmlFor="silk-layer-subclass">{t("layerSubclass")}</FieldLabel>
              <Select
                value={silk.layerSubclass}
                onValueChange={(val) => updateSilk("layerSubclass", val)}
              >
                <SelectTrigger id="silk-layer-subclass" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {layerSubclasses.map((sub) => (
                      <SelectItem key={sub} value={sub}>
                        {sub}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>

            {isBottom ? (
              <Field orientation="horizontal">
                <Checkbox
                  id="silk-auto-mirror-bottom"
                  checked={silk.autoMirrorBottom}
                  onCheckedChange={(v) => updateSilk("autoMirrorBottom", Boolean(v))}
                />
                <FieldLabel
                  htmlFor="silk-auto-mirror-bottom"
                  className="cursor-pointer font-normal"
                >
                  {t("autoMirrorBottom")}
                </FieldLabel>
              </Field>
            ) : null}

            {/* Placement Mode (native BoomFlow FieldLabel + Field orientation="horizontal" RadioGroup) */}
            <Field>
              <FieldLabel>{t("placeMode")}</FieldLabel>
              <RadioGroup
                value={silk.placeMode}
                onValueChange={(val) => updateSilk("placeMode", val as SilkPlaceMode)}
                className="grid grid-cols-2 gap-2"
              >
                <FieldLabel htmlFor="silk-place-pick">
                  <Field orientation="horizontal">
                    <RadioGroupItem value="pick" id="silk-place-pick" />
                    <div className="font-medium">{t("pickNative")}</div>
                  </Field>
                </FieldLabel>
                <FieldLabel htmlFor="silk-place-xy">
                  <Field orientation="horizontal">
                    <RadioGroupItem value="xy" id="silk-place-xy" />
                    <div className="font-medium">{t("xyCoords")}</div>
                  </Field>
                </FieldLabel>
              </RadioGroup>
            </Field>

            {silk.placeMode === "xy" ? (
              <div className="grid grid-cols-2 gap-2">
                <Field className="min-w-0">
                  <FieldLabel htmlFor="silk-x-mm">{t("xMm")}</FieldLabel>
                  <Input
                    id="silk-x-mm"
                    type="number"
                    step="0.1"
                    value={silk.xMm}
                    onChange={(e) => updateSilk("xMm", Number(e.target.value) || 0)}
                  />
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor="silk-y-mm">{t("yMm")}</FieldLabel>
                  <Input
                    id="silk-y-mm"
                    type="number"
                    step="0.1"
                    value={silk.yMm}
                    onChange={(e) => updateSilk("yMm", Number(e.target.value) || 0)}
                  />
                </Field>
              </div>
            ) : null}
          </FieldGroup>
        </CardContent>
      </Card>
    </ToolActionLayout>
  );
}
