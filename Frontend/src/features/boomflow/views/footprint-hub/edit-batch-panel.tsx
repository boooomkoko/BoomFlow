import { memo, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SearchCombobox, type SearchComboboxOption } from "@/components/ui/search-combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  BatchFileReceipt,
  FootprintCatalogItem,
  NormalizeOps,
  PinEditOp,
  PlaceBoundEditOp,
  TextEditOp
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import type { LiveTextDraft } from "./footprint-canvas";
import { fmtDim, fmtHeightDim, parseHeightToMm, type CompiledFootprint, type CompiledPin } from "./geometry";
import type { PadCreatePreset } from "./pad-editor-dialog";

const COMMON_TEXT_LAYERS: { value: string; meta: string }[] = [
  { value: "REF DES/SILKSCREEN_TOP", meta: "顶丝印位号" },
  { value: "REF DES/ASSEMBLY_TOP", meta: "顶装配位号" },
  { value: "COMPONENT VALUE/SILKSCREEN_TOP", meta: "顶丝印器件值" },
  { value: "COMPONENT VALUE/ASSEMBLY_TOP", meta: "顶装配器件值" },
  { value: "PACKAGE GEOMETRY/SILKSCREEN_TOP", meta: "顶封装丝印" },
  { value: "PACKAGE GEOMETRY/ASSEMBLY_TOP", meta: "顶封装装配" },
  { value: "DEVICE TYPE/ASSEMBLY_TOP", meta: "顶器件类型" },
  { value: "USER PART NUMBER/ASSEMBLY_TOP", meta: "顶料号字符" },
  { value: "REF DES/SILKSCREEN_BOTTOM", meta: "底丝印位号" },
  { value: "REF DES/ASSEMBLY_BOTTOM", meta: "底装配位号" }
];

const HEIGHT_PRESETS_MM = ["0.8", "1.2", "1.6", "2.0", "3.0", "5.0"];
const HEIGHT_PRESETS_MIL = ["30", "50", "65", "80", "120", "200"];

function formatHeightForAllegro(raw: string, unit: "mm" | "mil"): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const m = trimmed.match(/^([+-]?\d+(?:\.\d+)?)\s*(mm|millimeters?|mil|mils|in|inch|inches|cm|um)?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const uRaw = (m[2] || "").toLowerCase();
  let uNorm = unit === "mil" ? "MIL" : "MM";
  if (uRaw === "mm" || uRaw.startsWith("millimeter")) uNorm = "MM";
  else if (uRaw === "mil" || uRaw === "mils") uNorm = "MIL";
  else if (uRaw === "in" || uRaw.startsWith("inch")) uNorm = "IN";
  else if (uRaw === "cm") uNorm = "CM";
  else if (uRaw === "um") uNorm = "UM";
  const numStr = String(Math.round(num * 1000) / 1000);
  return `${numStr} ${uNorm}`;
}

interface EditBatchPanelProps {
  activeItem: FootprintCatalogItem | null;
  footprint: CompiledFootprint | null;
  selectedPin: CompiledPin | null;
  selectedTextIdx: number | null;
  onSelectText: (idx: number | null) => void;
  liveTextDraft: LiveTextDraft | null;
  setLiveTextDraft: Dispatch<SetStateAction<LiveTextDraft | null>>;
  onUpsertPendingText: (op: TextEditOp) => void;
  checkedDraItems: FootprintCatalogItem[];
  padNames: string[];
  unit: "mm" | "mil";
  busy: boolean;
  pendingPins: PinEditOp[];
  setPendingPins: Dispatch<SetStateAction<PinEditOp[]>>;
  pendingTexts: TextEditOp[];
  setPendingTexts: Dispatch<SetStateAction<TextEditOp[]>>;
  pendingPlaceBound: PlaceBoundEditOp | null;
  setPendingPlaceBound: Dispatch<SetStateAction<PlaceBoundEditOp | null>>;
  onEditPadstack: (padName: string) => void;
  onCreatePadstack: (preset?: PadCreatePreset) => void;
  onApplyDraEdits: (payload: {
    pinEdits: PinEditOp[];
    textEdits: TextEditOp[];
    placeBoundEdit?: PlaceBoundEditOp | null;
    createBackup: boolean;
    compilePsm: boolean;
  }) => Promise<boolean>;
  onBatchNormalize: (payload: {
    draPaths: string[];
    ops: NormalizeOps;
    createBackup: boolean;
    compilePsm: boolean;
  }) => Promise<BatchFileReceipt[]>;
  onBatchCompile: (draPaths: string[]) => void;
  onRefreshInBoard: (symbolName: string) => void;
  onOpenInAllegro: (draPath: string) => void;
}

function toMm(valStr: string, unit: "mm" | "mil"): number | null {
  const n = Number(valStr);
  if (!Number.isFinite(n)) return null;
  return unit === "mil" ? n * 0.0254 : n;
}

export const EditBatchPanel = memo(function EditBatchPanel({
  activeItem,
  footprint,
  selectedPin,
  selectedTextIdx,
  onSelectText,
  liveTextDraft,
  setLiveTextDraft,
  onUpsertPendingText,
  checkedDraItems,
  padNames,
  unit,
  busy,
  pendingPins,
  setPendingPins,
  pendingTexts,
  setPendingTexts,
  pendingPlaceBound,
  setPendingPlaceBound,
  onEditPadstack,
  onCreatePadstack,
  onApplyDraEdits,
  onBatchNormalize,
  onBatchCompile,
  onRefreshInBoard,
  onOpenInAllegro
}: EditBatchPanelProps) {
  const [subTab, setSubTab] = useState<"single" | "batch">("single");
  const [createBackup, setCreateBackup] = useState(true);
  const [compilePsm, setCompilePsm] = useState(true);

  // Single-pin draft
  const [pinNum, setPinNum] = useState("");
  const [pinX, setPinX] = useState("0");
  const [pinY, setPinY] = useState("0");
  const [pinRot, setPinRot] = useState("0");
  const [pinPs, setPinPs] = useState("");

  // Controlled string mirrors for text numeric inputs (allow smooth typing while syncing canvas drags)
  const [txtX, setTxtX] = useState("0");
  const [txtY, setTxtY] = useState("0");
  const [txtRot, setTxtRot] = useState("0");

  // Single PLACE_BOUND_TOP height draft
  const [pbMaxStr, setPbMaxStr] = useState("");
  const [pbMinStr, setPbMinStr] = useState("");
  const [pbCreateIfMissing, setPbCreateIfMissing] = useState(true);

  // Batch normalize controls
  const [enSilkW, setEnSilkW] = useState(false);
  const [silkW, setSilkW] = useState("0.15");
  const [enTb, setEnTb] = useState(false);
  const [normTb, setNormTb] = useState("1");
  const [centerRef, setCenterRef] = useState(false);
  const [centerVal, setCenterVal] = useState(false);
  const [enOrigin, setEnOrigin] = useState(false);
  const [originMode, setOriginMode] = useState<"pins_center" | "pin1" | "place_bound_center">("pins_center");
  const [enRepPad, setEnRepPad] = useState(false);
  const [repFrom, setRepFrom] = useState("");
  const [repTo, setRepTo] = useState("");
  const [enHeight, setEnHeight] = useState(false);
  const [heightMax, setHeightMax] = useState("");
  const [receipts, setReceipts] = useState<BatchFileReceipt[]>([]);

  useEffect(() => {
    setPinNum("");
    setPinX("0");
    setPinY("0");
    setPinRot("0");
    setPinPs("");
  }, [activeItem?.id]);

  // Prefill PLACE_BOUND_TOP max/min height from current footprint item (converted to current display unit)
  useEffect(() => {
    if (!activeItem) {
      setPbMaxStr("");
      setPbMinStr("");
      setPbCreateIfMissing(true);
      return;
    }
    const maxMm = parseHeightToMm(activeItem.placeBoundHeightMax, activeItem.units, unit);
    const minMm = parseHeightToMm(activeItem.placeBoundHeightMin, activeItem.units, unit);
    setPbMaxStr(
      maxMm !== null
        ? fmtDim(maxMm, unit, unit === "mil" ? 1 : 2).replace(/\.?0+$/, "")
        : (activeItem.placeBoundHeightMax || "")
    );
    setPbMinStr(
      minMm !== null
        ? fmtDim(minMm, unit, unit === "mil" ? 1 : 2).replace(/\.?0+$/, "")
        : (activeItem.placeBoundHeightMin || "")
    );
    setPbCreateIfMissing(!activeItem.hasPlaceBound);
  }, [
    activeItem?.id,
    activeItem?.hasPlaceBound,
    activeItem?.placeBoundHeightMax,
    activeItem?.placeBoundHeightMin,
    activeItem?.units,
    unit
  ]);

  // Switch back to single-edit sub-tab when user selects a text directly on the canvas
  useEffect(() => {
    if (selectedTextIdx !== null) {
      setSubTab("single");
    }
  }, [selectedTextIdx]);

  useEffect(() => {
    if (!selectedPin) {
      setPinNum("");
      setPinX("0");
      setPinY("0");
      setPinRot("0");
      setPinPs("");
      return;
    }
    setPinNum(selectedPin.num);
    setPinX(fmtDim(selectedPin.x, unit, 3));
    setPinY(fmtDim(selectedPin.y, unit, 3));
    setPinRot(String(selectedPin.r));
    setPinPs(selectedPin.ps);
  }, [selectedPin, unit]);

  // Keep numeric text inputs synced with external draft changes (selection, canvas drag, unit switch, quick buttons)
  const draftIdentity = liveTextDraft
    ? `${liveTextDraft.sourceIdx ?? "new"}:${liveTextDraft.origLayer}:${liveTextDraft.origText}`
    : "";
  useEffect(() => {
    if (!liveTextDraft) {
      setTxtX("0");
      setTxtY("0");
      setTxtRot("0");
      return;
    }
    setTxtX(fmtDim(liveTextDraft.xMm, unit, 3));
    setTxtY(fmtDim(liveTextDraft.yMm, unit, 3));
    setTxtRot(String(Math.round(liveTextDraft.rotation * 100) / 100));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftIdentity, unit]);

  useEffect(() => {
    if (!liveTextDraft) return;
    setTxtX((prev) => {
      const parsed = toMm(prev, unit);
      if (parsed !== null && Math.abs(parsed - liveTextDraft.xMm) < 5e-4) return prev;
      return fmtDim(liveTextDraft.xMm, unit, 3);
    });
    setTxtY((prev) => {
      const parsed = toMm(prev, unit);
      if (parsed !== null && Math.abs(parsed - liveTextDraft.yMm) < 5e-4) return prev;
      return fmtDim(liveTextDraft.yMm, unit, 3);
    });
    setTxtRot((prev) => {
      const parsed = Number(prev);
      if (Number.isFinite(parsed) && Math.abs(parsed - liveTextDraft.rotation) < 1e-3) return prev;
      return String(Math.round(liveTextDraft.rotation * 100) / 100);
    });
  }, [liveTextDraft?.xMm, liveTextDraft?.yMm, liveTextDraft?.rotation, unit]);

  const stagePinUpdate = () => {
    if (!selectedPin) return;
    const xMm = toMm(pinX, unit);
    const yMm = toMm(pinY, unit);
    const rot = Number(pinRot);
    if (xMm === null || yMm === null || !Number.isFinite(rot)) {
      toast.error("请输入有效的坐标与角度数值");
      return;
    }
    const op: PinEditOp = {
      op: "update",
      origNumber: selectedPin.num,
      origXMm: selectedPin.x,
      origYMm: selectedPin.y,
      number: pinNum.trim(),
      xMm,
      yMm,
      rotation: rot,
      padstack: pinPs.trim()
    };
    setPendingPins((prev) => [
      ...prev.filter(
        (p) =>
          !(
            p.origNumber === selectedPin.num &&
            Math.hypot(p.origXMm - selectedPin.x, p.origYMm - selectedPin.y) < 0.01
          )
      ),
      op
    ]);
  };

  const stagePinDelete = () => {
    if (!selectedPin) return;
    setPendingPins((prev) => [
      ...prev.filter(
        (p) =>
          !(
            p.op !== "add" &&
            p.origNumber === selectedPin.num &&
            Math.hypot(p.origXMm - selectedPin.x, p.origYMm - selectedPin.y) < 0.01
          )
      ),
      {
        op: "delete",
        origNumber: selectedPin.num,
        origXMm: selectedPin.x,
        origYMm: selectedPin.y,
        number: selectedPin.num,
        xMm: selectedPin.x,
        yMm: selectedPin.y,
        rotation: selectedPin.r,
        padstack: selectedPin.ps
      }
    ]);
  };

  const handleStartAddText = () => {
    onSelectText(null);
    const defaultTb = footprint?.textBlocks[0]?.id || "1";
    const defaultY = footprint ? Math.round((footprint.bb[3] + 0.4) * 100) / 100 : 0;
    const defaultX = footprint ? Math.round(((footprint.bb[0] + footprint.bb[2]) / 2) * 100) / 100 : 0;
    setLiveTextDraft({
      sourceIdx: null,
      origLayer: "REF DES/SILKSCREEN_TOP",
      origText: "",
      origXMm: defaultX,
      origYMm: defaultY,
      layer: "REF DES/SILKSCREEN_TOP",
      text: "#REF",
      xMm: defaultX,
      yMm: defaultY,
      rotation: 0,
      justify: "CENTER",
      mirrored: false,
      textBlock: defaultTb
    });
  };

  const patchLiveText = (patch: Partial<LiveTextDraft>) => {
    if (!liveTextDraft) return;
    const next: LiveTextDraft = { ...liveTextDraft, ...patch };
    setLiveTextDraft(next);
    if (next.sourceIdx !== null) {
      const matchLayer = next.origLayer.toUpperCase();
      setPendingTexts((list) => {
        const idx = list.findIndex(
          (t) =>
            t.op === "update" &&
            (t.origLayer || t.layer).toUpperCase() === matchLayer &&
            t.origText === next.origText &&
            Math.hypot(t.origXMm - next.origXMm, t.origYMm - next.origYMm) < 0.08
        );
        if (idx === -1) return list;
        const layer = next.layer.trim();
        if (!layer || !layer.includes("/") || !next.text.trim()) return list;
        const updated: TextEditOp = {
          op: "update",
          origLayer: next.origLayer,
          layer,
          origText: next.origText,
          origXMm: next.origXMm,
          origYMm: next.origYMm,
          text: next.text,
          xMm: next.xMm,
          yMm: next.yMm,
          rotation: next.rotation,
          justify: (next.justify || "LEFT").toLowerCase(),
          mirrored: next.mirrored,
          textBlock: next.textBlock.trim() || "1"
        };
        const copy = list.slice();
        copy[idx] = updated;
        return copy;
      });
    }
  };

  const applyQuickTextPos = (mode: "origin" | "top" | "bottom") => {
    if (!liveTextDraft) return;
    if (mode === "origin") {
      patchLiveText({ xMm: 0, yMm: 0 });
      return;
    }
    const bb = footprint?.bb;
    if (!bb) {
      patchLiveText({ xMm: 0, yMm: 0 });
      return;
    }
    const tb = footprint?.textBlocks.find((b) => b.id === liveTextDraft.textBlock);
    const hMm = tb && tb.h > 0.05 ? tb.h : 1.0;
    const cx = Math.round(((bb[0] + bb[2]) / 2) * 100) / 100;
    const y =
      mode === "top"
        ? Math.round((bb[3] + 0.35) * 100) / 100
        : Math.round((bb[1] - hMm - 0.35) * 100) / 100;
    patchLiveText({ xMm: cx, yMm: y, justify: "CENTER" });
  };

  const stageTextSave = () => {
    if (!liveTextDraft) return;
    const xMm = toMm(txtX, unit);
    const yMm = toMm(txtY, unit);
    const rot = Number(txtRot);
    const layer = liveTextDraft.layer.trim();
    if (!layer || !layer.includes("/")) {
      toast.error("所在层需使用 Allegro 的 CLASS/SUBCLASS 格式，例如 REF DES/SILKSCREEN_TOP");
      return;
    }
    if (!liveTextDraft.text.trim()) {
      toast.error("字符内容不能为空");
      return;
    }
    if (xMm === null || yMm === null || !Number.isFinite(rot)) {
      toast.error("请输入有效的字符坐标与角度");
      return;
    }
    const isAdd = liveTextDraft.sourceIdx === null;
    onUpsertPendingText({
      op: isAdd ? "add" : "update",
      origLayer: isAdd ? layer : liveTextDraft.origLayer,
      layer,
      origText: isAdd ? liveTextDraft.text : liveTextDraft.origText,
      origXMm: isAdd ? xMm : liveTextDraft.origXMm,
      origYMm: isAdd ? yMm : liveTextDraft.origYMm,
      text: liveTextDraft.text,
      xMm,
      yMm,
      rotation: rot,
      justify: (liveTextDraft.justify || "LEFT").toLowerCase(),
      mirrored: liveTextDraft.mirrored,
      textBlock: liveTextDraft.textBlock.trim() || "1"
    });
    if (isAdd) {
      setLiveTextDraft(null);
    }
  };

  const stageTextDelete = () => {
    if (!liveTextDraft || liveTextDraft.sourceIdx === null) return;
    onUpsertPendingText({
      op: "delete",
      origLayer: liveTextDraft.origLayer,
      layer: liveTextDraft.origLayer,
      origText: liveTextDraft.origText,
      origXMm: liveTextDraft.origXMm,
      origYMm: liveTextDraft.origYMm,
      text: liveTextDraft.origText,
      xMm: liveTextDraft.origXMm,
      yMm: liveTextDraft.origYMm,
      rotation: liveTextDraft.rotation,
      justify: (liveTextDraft.justify || "LEFT").toLowerCase(),
      mirrored: liveTextDraft.mirrored,
      textBlock: liveTextDraft.textBlock.trim() || "1"
    });
    onSelectText(null);
  };

  const stagePlaceBoundUpdate = () => {
    if (!activeItem) return;
    const formattedMax = formatHeightForAllegro(pbMaxStr, unit);
    if (formattedMax === null) {
      toast.error("最大高度格式无效，请输入非负数值（如 1.20 或 1.20 mm）");
      return;
    }
    const formattedMin = formatHeightForAllegro(pbMinStr, unit);
    if (formattedMin === null) {
      toast.error("最小高度格式无效，请输入非负数值（如 0.10 或留空）");
      return;
    }
    if (!formattedMax && !formattedMin && activeItem.hasPlaceBound && !activeItem.placeBoundHeightMax && !activeItem.placeBoundHeightMin) {
      toast.error("请输入器件最大高度 MAX");
      return;
    }
    const heightMax: string | null = formattedMax
      ? formattedMax
      : activeItem.placeBoundHeightMax
        ? ""
        : null;
    const heightMin: string | null = formattedMin
      ? formattedMin
      : activeItem.placeBoundHeightMin
        ? ""
        : null;
    if (heightMax === null && heightMin === null && !(pbCreateIfMissing && !activeItem.hasPlaceBound)) {
      toast.error("请输入器件最大高度 MAX");
      return;
    }
    setPendingPlaceBound({
      heightMax,
      heightMin,
      createIfMissing: !activeItem.hasPlaceBound && pbCreateIfMissing
    });
  };

  const handleSaveSingle = async () => {
    if (pendingPins.length === 0 && pendingTexts.length === 0 && !pendingPlaceBound) return;
    const ok = await onApplyDraEdits({
      pinEdits: pendingPins,
      textEdits: pendingTexts,
      placeBoundEdit: pendingPlaceBound,
      createBackup,
      compilePsm
    });
    if (ok) {
      setPendingPins([]);
      setPendingTexts([]);
      setPendingPlaceBound(null);
    }
  };

  const handleRunBatch = async () => {
    if (checkedDraItems.length === 0) {
      toast.error("请先在左侧勾选至少一个含 .dra 的封装");
      return;
    }
    const ops: NormalizeOps = {
      centerRefDes: centerRef,
      centerValue: centerVal
    };
    if (enSilkW) {
      const wMm = toMm(silkW, unit);
      if (!wMm || wMm <= 0) {
        toast.error("丝印线宽必须大于 0");
        return;
      }
      ops.silkWidthMm = wMm;
    }
    if (enTb && normTb.trim()) ops.refDesTextBlock = normTb.trim();
    if (enOrigin) ops.originMode = originMode;
    if (enRepPad) {
      if (!repFrom.trim() || !repTo.trim()) {
        toast.error("请填写原焊盘名与目标焊盘名");
        return;
      }
      ops.replacePadFrom = repFrom.trim();
      ops.replacePadTo = repTo.trim();
    }
    if (enHeight && heightMax.trim()) {
      const normH = formatHeightForAllegro(heightMax, unit);
      if (!normH) {
        toast.error("PLACE_BOUND 最大高度格式无效，请输入正数（如 1.20 或 1.20 mm）");
        return;
      }
      ops.placeBoundHeightMax = normH;
    }
    if (
      !ops.silkWidthMm &&
      !ops.refDesTextBlock &&
      !ops.centerRefDes &&
      !ops.centerValue &&
      !ops.originMode &&
      !ops.replacePadFrom &&
      !ops.placeBoundHeightMax
    ) {
      toast.error("请至少勾选一项规范化规则");
      return;
    }
    const res = await onBatchNormalize({
      draPaths: checkedDraItems.map((i) => i.draPath as string),
      ops,
      createBackup,
      compilePsm
    });
    setReceipts(res);
  };

  const pendingCount = pendingPins.length + pendingTexts.length + (pendingPlaceBound ? 1 : 0);
  const heightPresets = unit === "mil" ? HEIGHT_PRESETS_MIL : HEIGHT_PRESETS_MM;
  const padOptions = useMemo<SearchComboboxOption[]>(
    () => padNames.map((name) => ({ value: name, label: name, searchKey: name.toLowerCase() })),
    [padNames]
  );
  const padChevronTitle = padNames.length > 0 ? `选择本地 .pad (${padNames.length})` : "未扫描到本地 .pad";

  const textLayerOptions = useMemo<SearchComboboxOption[]>(() => {
    const seen = new Set<string>();
    const out: SearchComboboxOption[] = [];
    for (const item of COMMON_TEXT_LAYERS) {
      seen.add(item.value.toUpperCase());
      out.push({
        value: item.value,
        label: item.value,
        meta: item.meta,
        searchKey: `${item.value.toLowerCase()} ${item.meta}`
      });
    }
    for (const t of footprint?.texts || []) {
      const key = t.lyName.toUpperCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        value: t.lyName,
        label: t.lyName,
        meta: "当前封装",
        searchKey: `${key.toLowerCase()} 当前封装`
      });
    }
    return out;
  }, [footprint?.texts]);

  const textBlockOptions = useMemo<SearchComboboxOption[]>(
    () =>
      (footprint?.textBlocks || []).map((tb) => ({
        value: tb.id,
        label: tb.id,
        meta: tb.h > 0 ? `${fmtDim(tb.h, unit, 2)}${unit}` : undefined,
        searchKey: `${tb.id} tb${tb.id} ${tb.h}`
      })),
    [footprint?.textBlocks, unit]
  );

  return (
    <div className="space-y-3 text-xs">
      <Tabs value={subTab} onValueChange={(v) => setSubTab(v as "single" | "batch")}>
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="single" className="text-xs">
            单件微调
            {pendingCount > 0 && (
              <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[10px]">
                {pendingCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="batch" className="text-xs">
            批量规范 ({checkedDraItems.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="single" className="mt-3 space-y-3">
          {!activeItem || !activeItem.draPath ? (
            <div className={cn("border border-dashed border-border p-3 text-muted-foreground", SHADCN_ITEM_RADIUS)}>
              {activeItem
                ? "该条目仅有 .psm 编译产物，缺少同名 .dra 源文件，仅支持只读预览/对比。"
                : "请先选择一个含 .dra 的封装。"}
            </div>
          ) : (
            <>
              {/* Pin editor */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium">焊盘 / 引脚微调</span>
                  <span className="text-[11px] text-muted-foreground">
                    {selectedPin ? `已选 Pin ${selectedPin.num || "MECH"}` : "在画布点选焊盘"}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">引脚号</Label>
                    <Input
                      disabled={!selectedPin}
                      value={pinNum}
                      onChange={(e) => setPinNum(e.target.value)}
                      placeholder="先点选焊盘"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">旋转 (°)</Label>
                    <Input
                      disabled={!selectedPin}
                      value={pinRot}
                      onChange={(e) => setPinRot(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">X ({unit})</Label>
                    <Input
                      disabled={!selectedPin}
                      value={pinX}
                      onChange={(e) => setPinX(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">Y ({unit})</Label>
                    <Input
                      disabled={!selectedPin}
                      value={pinY}
                      onChange={(e) => setPinY(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-[11px] text-muted-foreground">Padstack 焊盘名</Label>
                  <SearchCombobox
                    mode="free"
                    value={pinPs}
                    onChange={setPinPs}
                    options={padOptions}
                    placeholder="输入或选择本地 .pad"
                    emptyText="无匹配的本地 .pad，可直接输入自定义名称"
                    chevronTitle={padChevronTitle}
                    maxVisible={80}
                    inputClassName="font-mono"
                  />
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!pinPs.trim()}
                      onClick={() => onEditPadstack(pinPs.trim())}
                      title="打开 .pad 焊盘编辑器（修改铜皮尺寸、阻焊开窗、钢网、异形 .ssm 与钻孔）"
                      className="min-w-0 flex-1 justify-center gap-1.5 border-primary/40 bg-primary/8 text-[11px] font-medium text-primary hover:bg-primary/15 hover:text-primary"
                    >
                      <IconPlaceholder
                        lucide="SlidersHorizontal"
                        hugeicons="FilterHorizontalIcon"
                        remixicon="RiEqualizerLine"
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">
                        {pinPs.trim() ? `编辑 .pad (${pinPs.trim()})` : "编辑 .pad"}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => onCreatePadstack(selectedPin?.th ? "pth" : "smd")}
                      title="直接新建一个全新的 .pad 焊盘（SMD / PTH / Via）"
                      className="shrink-0 px-2 text-[11px]"
                    >
                      + 新建
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="flex-1 text-[11px]"
                    disabled={!selectedPin}
                    onClick={stagePinUpdate}
                    title="暂存修改并在画布上实时预览新位置/角度"
                  >
                    暂存修改
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="px-2.5 text-[11px] text-destructive"
                    disabled={!selectedPin}
                    onClick={stagePinDelete}
                    title="标记删除该焊盘（画布上实时标红叉）"
                  >
                    删除
                  </Button>
                </div>
              </div>

              <Separator />

              {/* Text editor */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-medium">位号 / 字符编辑</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="px-2 text-[11px]"
                    onClick={() => {
                      if (liveTextDraft?.sourceIdx === null) {
                        setLiveTextDraft(null);
                      } else {
                        handleStartAddText();
                      }
                    }}
                    title="新增一条位号、器件值或丝印/装配字符，可在画布上直接拖拽定位"
                  >
                    {liveTextDraft?.sourceIdx === null ? "取消新增" : "+ 新增"}
                  </Button>
                </div>

                <Select
                  value={selectedTextIdx !== null ? String(selectedTextIdx) : ""}
                  onValueChange={(val) => onSelectText(val === "" ? null : Number(val))}
                >
                  <SelectTrigger className="w-full min-w-0 text-xs">
                    <SelectValue placeholder="选择字符，或在画布直接点选..." />
                  </SelectTrigger>
                  <SelectContent>
                    {(footprint?.texts || []).map((t) => {
                      const staged = pendingTexts.find(
                        (pt) =>
                          pt.op !== "add" &&
                          (pt.origLayer || pt.layer).toUpperCase() === t.lyName.toUpperCase() &&
                          pt.origText === t.text &&
                          Math.hypot(pt.origXMm - t.x, pt.origYMm - t.y) < 0.08
                      );
                      const sub = t.lyName.split("/").pop() || t.lyName;
                      return (
                        <SelectItem key={t.idx} value={String(t.idx)} className="font-mono text-xs">
                          {t.text} ({sub})
                          {staged ? (staged.op === "delete" ? " · 待删" : " · 已改") : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>

                {liveTextDraft && (
                  <div className="space-y-2">
                    {liveTextDraft.sourceIdx === null && (
                      <div className={cn("flex items-center justify-between border border-sky-500/35 bg-sky-500/8 px-2 py-1 text-[11px] text-sky-700 dark:text-sky-300", SHADCN_CONTROL_RADIUS)}>
                        <span>新建字符 · 可在画布直接拖拽定位</span>
                      </div>
                    )}

                    <div className="space-y-1">
                      <Label className="text-[11px] text-muted-foreground">字符内容</Label>
                      <Input
                        value={liveTextDraft.text}
                        onChange={(e) => patchLiveText({ text: e.target.value })}
                        placeholder="如 #REF / #VAL / U*"
                        className="font-mono text-xs"
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <Label className="text-[11px] text-muted-foreground">所在层 (CLASS/SUBCLASS)</Label>
                        {liveTextDraft.sourceIdx !== null &&
                          liveTextDraft.layer.trim().toUpperCase() !== liveTextDraft.origLayer.toUpperCase() && (
                            <span className="font-mono text-[10px] text-sky-600 dark:text-sky-400">已切换层</span>
                          )}
                      </div>
                      <SearchCombobox
                        mode="free"
                        value={liveTextDraft.layer}
                        onChange={(val) => patchLiveText({ layer: val })}
                        options={textLayerOptions}
                        placeholder="选择或输入 Allegro 图层..."
                        emptyText="可直接输入自定义 CLASS/SUBCLASS"
                        chevronTitle="选择常用丝印 / 装配 / 位号图层"
                        maxVisible={30}
                        inputClassName="font-mono text-[11px]"
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="grid grid-cols-2 gap-1.5">
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">X ({unit})</Label>
                          <Input
                            value={txtX}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setTxtX(raw);
                              const mm = toMm(raw, unit);
                              if (mm !== null) patchLiveText({ xMm: mm });
                            }}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">Y ({unit})</Label>
                          <Input
                            value={txtY}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setTxtY(raw);
                              const mm = toMm(raw, unit);
                              if (mm !== null) patchLiveText({ yMm: mm });
                            }}
                            className="font-mono text-xs"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-1 pt-0.5">
                        <span className="truncate text-[10px] text-muted-foreground" title="选中后可在中间画布直接拖动虚线框；按住 Shift 锁定水平/垂直移动">
                          画布可拖（Shift 正交）
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => applyQuickTextPos("origin")}
                            title="移动到封装原点 (0, 0)"
                            className={cn(
                              "cursor-pointer border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            原点
                          </button>
                          <button
                            type="button"
                            onClick={() => applyQuickTextPos("top")}
                            title="居中放置到封装外框顶部上方"
                            className={cn(
                              "cursor-pointer border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            顶中
                          </button>
                          <button
                            type="button"
                            onClick={() => applyQuickTextPos("bottom")}
                            title="居中放置到封装外框底部下方"
                            className={cn(
                              "cursor-pointer border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            底中
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">旋转 (°)</Label>
                        <div className="flex items-center gap-1">
                          <Input
                            value={txtRot}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setTxtRot(raw);
                              const n = Number(raw);
                              if (Number.isFinite(n)) patchLiveText({ rotation: n });
                            }}
                            className="min-w-0 flex-1 font-mono text-xs"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            className="shrink-0 px-1.5 font-mono text-[10px]"
                            title="逆时针旋转 90°"
                            onClick={() => {
                              const next = (((liveTextDraft.rotation || 0) + 90) % 360 + 360) % 360;
                              patchLiveText({ rotation: next });
                            }}
                          >
                            +90°
                          </Button>
                        </div>
                      </div>
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">TextBlock</Label>
                        <SearchCombobox
                          mode="free"
                          value={liveTextDraft.textBlock}
                          onChange={(val) => patchLiveText({ textBlock: val })}
                          options={textBlockOptions}
                          placeholder="如 1 / 17"
                          emptyText="可直接输入编号"
                          chevronTitle={
                            textBlockOptions.length > 0
                              ? `选择当前封装已定义的 TextBlock (${textBlockOptions.length})`
                              : "当前封装无 TextBlock 列表，可直接输入编号"
                          }
                          maxVisible={40}
                          inputClassName="font-mono text-xs"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1.5">
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        size="sm"
                        value={(liveTextDraft.justify || "LEFT").toUpperCase()}
                        onValueChange={(v) => {
                          if (v) patchLiveText({ justify: v });
                        }}
                        className="flex-1"
                      >
                        <ToggleGroupItem value="LEFT" className="flex-1 text-[10px]">
                          左对齐
                        </ToggleGroupItem>
                        <ToggleGroupItem value="CENTER" className="flex-1 text-[10px]">
                          居中
                        </ToggleGroupItem>
                        <ToggleGroupItem value="RIGHT" className="flex-1 text-[10px]">
                          右对齐
                        </ToggleGroupItem>
                      </ToggleGroup>
                      <Button
                        type="button"
                        size="sm"
                        variant={liveTextDraft.mirrored ? "secondary" : "outline"}
                        className="shrink-0 px-2 text-[10px]"
                        onClick={() => patchLiveText({ mirrored: !liveTextDraft.mirrored })}
                        title="切换字符水平镜像（通常用于底层丝印/装配文字）"
                      >
                        镜像
                      </Button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="flex-1 text-[11px]"
                        onClick={stageTextSave}
                      >
                        {liveTextDraft.sourceIdx === null ? "暂存新增字符" : "暂存字符修改"}
                      </Button>
                      {liveTextDraft.sourceIdx !== null ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="px-2.5 text-[11px] text-destructive"
                          onClick={stageTextDelete}
                          title="标记删除该字符（画布上实时标红叉）"
                        >
                          删除
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="px-2.5 text-[11px]"
                          onClick={() => setLiveTextDraft(null)}
                        >
                          取消
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <Separator />

              {/* PLACE_BOUND_TOP height editor */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-medium">器件高度 (PLACE_BOUND_TOP)</span>
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[10px]",
                      activeItem.placeBoundHeightMax
                        ? "text-muted-foreground"
                        : "font-sans text-amber-600 dark:text-amber-400"
                    )}
                    title={activeItem.placeBoundHeightMax ? `原生属性：${activeItem.placeBoundHeightMax}` : undefined}
                  >
                    {activeItem.placeBoundHeightMax
                      ? `当前 ${fmtHeightDim(activeItem.placeBoundHeightMax, activeItem.units, unit, 2)}`
                      : activeItem.hasPlaceBound
                        ? "未填写高度"
                        : "缺少占位框"}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">最大高度 MAX ({unit})</Label>
                    <Input
                      value={pbMaxStr}
                      onChange={(e) => setPbMaxStr(e.target.value)}
                      placeholder={unit === "mil" ? "如 50" : "如 1.20"}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">最小高度 MIN ({unit})</Label>
                    <Input
                      value={pbMinStr}
                      onChange={(e) => setPbMinStr(e.target.value)}
                      placeholder="可选"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[10px] text-muted-foreground">常用 MAX:</span>
                  {heightPresets.map((val) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setPbMaxStr(val)}
                      className={cn(
                        "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                        SHADCN_CONTROL_RADIUS
                      )}
                    >
                      {val}
                    </button>
                  ))}
                  <span className="font-mono text-[10px] text-muted-foreground">{unit}</span>
                </div>
                {!activeItem.hasPlaceBound && (
                  <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground">
                    <Checkbox
                      checked={pbCreateIfMissing}
                      onCheckedChange={(v) => setPbCreateIfMissing(v === true)}
                    />
                    <span>按封装外框自动补建 PLACE_BOUND_TOP 轮廓</span>
                  </label>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="w-full text-[11px]"
                  onClick={stagePlaceBoundUpdate}
                  title="暂存 PACKAGE_HEIGHT_MAX / MIN 修改，写入 .dra 后立即消除缺高度告警"
                >
                  暂存高度修改
                </Button>
              </div>

              {/* Pending edits queue */}
              {pendingCount > 0 && (
                <div className={cn("space-y-1 border border-primary/40 bg-primary/5 p-2", SHADCN_ITEM_RADIUS)}>
                  <div className="flex items-center justify-between text-[11px] font-medium">
                    <span>待写入变更 ({pendingCount})</span>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setPendingPins([]);
                        setPendingTexts([]);
                        setPendingPlaceBound(null);
                      }}
                    >
                      清空
                    </button>
                  </div>
                  {pendingPins.map((p, idx) => (
                    <div key={`pp-${idx}`} className="flex items-center justify-between gap-1 font-mono text-[11px]">
                      <span
                        className={cn("truncate", p.op === "delete" && "text-destructive")}
                        title={
                          p.op === "delete"
                            ? `删除 Pin ${p.origNumber} (${fmtDim(p.origXMm, unit, 2)}, ${fmtDim(p.origYMm, unit, 2)})`
                            : `Pin ${p.origNumber}→${p.number} (${fmtDim(p.xMm, unit, 2)}, ${fmtDim(p.yMm, unit, 2)}) ${p.rotation}° ${p.padstack}`
                        }
                      >
                        {p.op === "delete"
                          ? `− 删 Pin ${p.origNumber || "MECH"}`
                          : `~ Pin ${p.origNumber || "MECH"}${p.number !== p.origNumber ? `→${p.number}` : ""} (${fmtDim(p.xMm, unit, 2)},${fmtDim(p.yMm, unit, 2)})`}
                      </span>
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => setPendingPins((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {pendingTexts.map((t, idx) => {
                    const sub = t.layer.split("/").pop() || t.layer;
                    const origSub = (t.origLayer || t.layer).split("/").pop() || t.layer;
                    const layerChanged =
                      t.op === "update" &&
                      Boolean(t.origLayer) &&
                      t.origLayer!.toUpperCase() !== t.layer.toUpperCase();
                    const tip =
                      t.op === "delete"
                        ? `删除字符 "${t.origText}" (${t.origLayer || t.layer}) @ (${fmtDim(t.origXMm, unit, 2)}, ${fmtDim(t.origYMm, unit, 2)} ${unit})`
                        : t.op === "add"
                          ? `新增字符 "${t.text}" → ${t.layer} @ (${fmtDim(t.xMm, unit, 2)}, ${fmtDim(t.yMm, unit, 2)} ${unit}) ${t.rotation}° TB${t.textBlock}`
                          : `修改字符 "${t.origText}"→"${t.text}" ${layerChanged ? `${t.origLayer}→${t.layer}` : t.layer} @ (${fmtDim(t.xMm, unit, 2)}, ${fmtDim(t.yMm, unit, 2)} ${unit}) ${t.rotation}° TB${t.textBlock}`;
                    return (
                      <div key={`pt-${idx}`} className="flex items-center justify-between gap-1 font-mono text-[11px]">
                        <span
                          className={cn(
                            "truncate",
                            t.op === "delete" && "text-destructive",
                            t.op === "add" && "text-sky-600 dark:text-sky-400"
                          )}
                          title={tip}
                        >
                          {t.op === "delete"
                            ? `− 删字 "${t.origText}" (${origSub})`
                            : t.op === "add"
                              ? `+ 增字 "${t.text}" (${sub})`
                              : `~ 字 "${t.text}"${layerChanged ? ` →${sub}` : ""} (${fmtDim(t.xMm, unit, 2)},${fmtDim(t.yMm, unit, 2)})`}
                        </span>
                        <button
                          type="button"
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => setPendingTexts((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                  {pendingPlaceBound && (
                    <div className="flex items-center justify-between gap-1 font-mono text-[11px]">
                      <span
                        className="truncate text-emerald-600 dark:text-emerald-400"
                        title={`PLACE_BOUND_TOP${pendingPlaceBound.createIfMissing ? "（缺少时自动补建占位框）" : ""} · ${
                          pendingPlaceBound.heightMax
                            ? `MAX=${pendingPlaceBound.heightMax}`
                            : pendingPlaceBound.heightMax === ""
                              ? "清除MAX"
                              : ""
                        }${
                          pendingPlaceBound.heightMin
                            ? ` MIN=${pendingPlaceBound.heightMin}`
                            : pendingPlaceBound.heightMin === ""
                              ? " 清除MIN"
                              : ""
                        }`}
                      >
                        {pendingPlaceBound.createIfMissing ? "+ 补建占位框 · " : "~ 高度 "}
                        {[
                          pendingPlaceBound.heightMax
                            ? `MAX ${fmtHeightDim(pendingPlaceBound.heightMax, activeItem.units, unit, 2)}`
                            : pendingPlaceBound.heightMax === ""
                              ? "清MAX"
                              : "",
                          pendingPlaceBound.heightMin
                            ? `MIN ${fmtHeightDim(pendingPlaceBound.heightMin, activeItem.units, unit, 2)}`
                            : pendingPlaceBound.heightMin === ""
                              ? "清MIN"
                              : ""
                        ]
                          .filter(Boolean)
                          .join(" / ")}
                      </span>
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => setPendingPlaceBound(null)}
                      >
                        ×
                      </button>
                    </div>
                  )}
                </div>
              )}

              <Separator />

              <div className="space-y-2">
                <label className="flex cursor-pointer items-center justify-between">
                  <span>修改前备份至 .boomflow_backup</span>
                  <Switch checked={createBackup} onCheckedChange={setCreateBackup} />
                </label>
                <label className="flex cursor-pointer items-center justify-between">
                  <span>保存后同步编译 .psm</span>
                  <Switch checked={compilePsm} onCheckedChange={setCompilePsm} />
                </label>
              </div>

              <div className="sticky bottom-0 z-10 -mx-3 -mb-3 space-y-1.5 border-t border-border/70 bg-card/92 px-3 pt-2.5 pb-3 shadow-[0_-10px_24px_-14px_rgba(0,0,0,0.18)] supports-backdrop-filter:bg-card/80 supports-backdrop-filter:backdrop-blur-md dark:shadow-[0_-10px_28px_-12px_rgba(0,0,0,0.55)]">
                <Button type="button" className="w-full text-xs" disabled={busy || pendingCount === 0} onClick={() => void handleSaveSingle()}>
                  <IconPlaceholder lucide="Save" hugeicons="FloppyDiskIcon" remixicon="RiSaveLine" className="mr-1.5 size-3.5" />
                  {busy ? "Allegro 写入中..." : `写入保存 .dra (${pendingCount})`}
                </Button>
                <div className="grid grid-cols-2 gap-1.5">
                  <Button type="button" size="sm" variant="outline" className="text-[11px]" disabled={busy} onClick={() => onRefreshInBoard(activeItem.name)}>
                    刷新当前 .brd
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="text-[11px]" onClick={() => onOpenInAllegro(activeItem.draPath as string)}>
                    Allegro 精修
                  </Button>
                </div>
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="batch" className="mt-3 space-y-2.5">
          <div className="text-[11px] text-muted-foreground">
            对左侧已勾选的 <span className="font-mono font-medium text-foreground">{checkedDraItems.length}</span> 个 .dra 批量执行规范化（自动跳过实心极性圆点以免改坏一脚标）。
          </div>

          <div className="space-y-2">
            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={enSilkW} onCheckedChange={(v) => setEnSilkW(v === true)} />
                <span>统一丝印线宽 ({unit})</span>
              </label>
              {enSilkW && (
                <Input value={silkW} onChange={(e) => setSilkW(e.target.value)} placeholder={unit === "mil" ? "6" : "0.15"} className="font-mono text-xs" />
              )}
            </div>

            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={enTb} onCheckedChange={(v) => setEnTb(v === true)} />
                <span>统一位号 / 值 TextBlock 编号</span>
              </label>
              {enTb && (
                <Input value={normTb} onChange={(e) => setNormTb(e.target.value)} placeholder="1" className="font-mono text-xs" />
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox checked={centerRef} onCheckedChange={(v) => setCenterRef(v === true)} />
              <span>REF DES 位号归中到 (0, 0)</span>
            </label>

            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox checked={centerVal} onCheckedChange={(v) => setCenterVal(v === true)} />
              <span>COMPONENT VALUE 归中到 (0, 0)</span>
            </label>

            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={enOrigin} onCheckedChange={(v) => setEnOrigin(v === true)} />
                <span>原点归一</span>
              </label>
              {enOrigin && (
                <Select value={originMode} onValueChange={(v) => setOriginMode(v as typeof originMode)}>
                  <SelectTrigger className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pins_center">全部焊盘几何中心</SelectItem>
                    <SelectItem value="pin1">Pin 1 / A1 中心</SelectItem>
                    <SelectItem value="place_bound_center">PLACE_BOUND 中心</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </div>

            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={enRepPad} onCheckedChange={(v) => setEnRepPad(v === true)} />
                <span>批量替换焊盘 Padstack</span>
              </label>
              {enRepPad && (
                <div className="grid grid-cols-1 gap-1">
                  <SearchCombobox
                    mode="free"
                    value={repFrom}
                    onChange={setRepFrom}
                    options={padOptions}
                    placeholder="原焊盘名（忽略大小写）"
                    emptyText="无匹配的本地 .pad，可直接输入自定义名称"
                    chevronTitle={padChevronTitle}
                    maxVisible={80}
                    inputClassName="font-mono"
                  />
                  <SearchCombobox
                    mode="free"
                    value={repTo}
                    onChange={setRepTo}
                    options={padOptions}
                    placeholder="替换为新焊盘名"
                    emptyText="无匹配的本地 .pad，可直接输入自定义名称"
                    chevronTitle={padChevronTitle}
                    maxVisible={80}
                    inputClassName="font-mono"
                  />
                </div>
              )}
            </div>

            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={enHeight} onCheckedChange={(v) => setEnHeight(v === true)} />
                <span>补填 PLACE_BOUND 最大高度</span>
              </label>
              {enHeight && (
                <Input value={heightMax} onChange={(e) => setHeightMax(e.target.value)} placeholder="例如 1.20 mm" className="font-mono text-xs" />
              )}
            </div>
          </div>

          <Separator />

          <label className="flex cursor-pointer items-center justify-between">
            <span>修改前自动备份 .dra</span>
            <Switch checked={createBackup} onCheckedChange={setCreateBackup} />
          </label>
          <label className="flex cursor-pointer items-center justify-between">
            <span>修改后同步编译 .psm</span>
            <Switch checked={compilePsm} onCheckedChange={setCompilePsm} />
          </label>

          <div className="space-y-1.5">
            <Button type="button" className="w-full text-xs" disabled={busy || checkedDraItems.length === 0} onClick={() => void handleRunBatch()}>
              {busy ? "批量执行中..." : `执行批量规范 (${checkedDraItems.length})`}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full text-[11px]"
              disabled={busy || checkedDraItems.length === 0}
              onClick={() => onBatchCompile(checkedDraItems.map((i) => i.draPath as string))}
            >
              仅重编所选 .psm ({checkedDraItems.length})
            </Button>
          </div>

          {receipts.length > 0 && (
            <ScrollArea
              className={cn("border border-border bg-muted/25 p-2 font-mono text-[11px]", SHADCN_ITEM_RADIUS)}
              viewportClassName="max-h-40 [&>div]:!block"
            >
              <div className="space-y-1 pr-2">
                {receipts.map((r) => (
                  <div key={r.draPath} className="flex items-start justify-between gap-1.5">
                    <span className={cn("truncate", r.ok ? "text-foreground" : "text-destructive")} title={r.message}>
                      {r.ok ? "✓" : "✗"} {r.name}
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{r.message}</span>
                  </div>
                ))}
              </div>
            </ScrollArea>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
});
