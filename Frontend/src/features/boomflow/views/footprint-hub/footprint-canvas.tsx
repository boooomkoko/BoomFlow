import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";

import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type { FootprintEngineStatus, PinEditOp, TextEditOp } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import {
  buildPastePattern,
  DARK_PALETTE,
  fmtDim,
  LIGHT_PALETTE,
  niceGridStep,
  pointInPoly,
  type CompiledFootprint,
  type CompiledPin,
  type CompiledText,
  type FootprintDiffResult,
  type LayerGroupId,
  type LayerVisibility,
  type Point2
} from "./geometry";
import {
  buildSnapIndex,
  DEFAULT_SNAP_FILTER,
  drawSnapMarker,
  findMeasureSnap,
  getMeasureColor,
  type MeasurementRecord,
  type SnapFilter,
  type SnapResult
} from "./measure-snap";

export type WorkbenchCanvasMode = "inspect" | "overlay" | "diff";

export interface OverlayState {
  image: HTMLImageElement;
  fileName: string;
  centerX: number;
  centerY: number;
  mmPerPx: number;
  rotDeg: number;
  flipH: boolean;
  flipV: boolean;
  opacity: number;
  onTop: boolean;
}

export interface DiffDisplayOptions {
  showSame: boolean;
  showOnlyA: boolean;
  showOnlyB: boolean;
  showGraphics: boolean;
}

export type CalibrationStage = "idle" | "img1" | "img2" | "fp1" | "fp2";

export interface CalibrationState {
  stage: CalibrationStage;
  imgPts: Point2[]; // stored in Y-up pixel offset from image center
  fpPts: Point2[];
}

export interface FootprintCanvasHandle {
  fitView: () => void;
  zoomBy: (factor: number) => void;
  focusPoint: (xMm: number, yMm: number, targetSpanMm?: number) => void;
  cancelActiveMeasure: () => boolean;
}

export interface LiveTextDraft {
  /** Existing footprint.texts index when editing an existing text; null when adding a new text */
  sourceIdx: number | null;
  origLayer: string;
  origText: string;
  origXMm: number;
  origYMm: number;
  layer: string;
  text: string;
  xMm: number;
  yMm: number;
  rotation: number;
  justify: string;
  mirrored: boolean;
  textBlock: string;
}

interface FootprintCanvasProps {
  mode: WorkbenchCanvasMode;
  footprint: CompiledFootprint | null;
  compareFootprint: CompiledFootprint | null;
  diffResult: FootprintDiffResult | null;
  diffOptions: DiffDisplayOptions;
  loading: boolean;
  loadingLabel?: string;
  loadingTargetName?: string;
  loadingEngineMode?: FootprintEngineStatus["mode"];
  errorText: string | null;
  unit: "mm" | "mil";
  isDark: boolean;
  flipX: boolean;
  layerVis: LayerVisibility;
  showPinNum: boolean;
  showGrid: boolean;
  showOrigin: boolean;
  measureMode: boolean;
  onMeasureModeChange: (on: boolean) => void;
  selectedPinIdx: number | null;
  onSelectPin: (pin: CompiledPin | null) => void;
  onHoverPin: (pin: CompiledPin | null) => void;
  overlay: OverlayState | null;
  moveOverlayActive: boolean;
  onOverlayChange: (updater: (prev: OverlayState | null) => OverlayState | null) => void;
  onDropOverlayFile: (file: File) => void;
  calibration: CalibrationState;
  onCalibrationChange: (next: CalibrationState) => void;
  onCompletePinCalibration: (imgPts: [Point2, Point2], fpPts: [Point2, Point2]) => void;
  pendingPins?: PinEditOp[];
  pendingTexts?: TextEditOp[];
  selectedTextIdx?: number | null;
  liveTextDraft?: LiveTextDraft | null;
  textDragEnabled?: boolean;
  onSelectText?: (idx: number | null) => void;
  onMoveTextDraft?: (xMm: number, yMm: number, commit: boolean) => void;
}

function imageLocalToWorld(ov: OverlayState, local: Point2): Point2 {
  const mx = ov.flipH ? -local[0] : local[0];
  const my = ov.flipV ? -local[1] : local[1];
  const rad = (ov.rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [
    ov.centerX + ov.mmPerPx * (mx * c - my * s),
    ov.centerY + ov.mmPerPx * (mx * s + my * c)
  ];
}

function worldToImageLocal(ov: OverlayState, wx: number, wy: number): Point2 {
  const dx = (wx - ov.centerX) / Math.max(ov.mmPerPx, 1e-6);
  const dy = (wy - ov.centerY) / Math.max(ov.mmPerPx, 1e-6);
  const rad = (ov.rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const mx = dx * c + dy * s;
  const my = -dx * s + dy * c;
  return [ov.flipH ? -mx : mx, ov.flipV ? -my : my];
}

export const FootprintCanvas = forwardRef<FootprintCanvasHandle, FootprintCanvasProps>(
  function FootprintCanvas(props, ref) {
    const {
      mode,
      footprint,
      compareFootprint,
      diffResult,
      diffOptions,
      loading,
      loadingLabel,
      loadingTargetName,
      loadingEngineMode,
      errorText,
      unit,
      isDark,
      flipX,
      layerVis,
      showPinNum,
      showGrid,
      showOrigin,
      measureMode,
      onMeasureModeChange,
      selectedPinIdx,
      onSelectPin,
      onHoverPin,
      overlay,
      moveOverlayActive,
      onOverlayChange,
      onDropOverlayFile,
      calibration,
      onCalibrationChange,
      onCompletePinCalibration,
      pendingPins,
      pendingTexts,
      selectedTextIdx,
      liveTextDraft,
      textDragEnabled,
      onSelectText,
      onMoveTextDraft
    } = props;

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef({ cx: 240, cy: 200, scale: 32 });
    const pastePatternRef = useRef<CanvasPattern | null>(null);
    const lastFitKeyRef = useRef<string>("");
    const hoverWorldRef = useRef<{ x: number; y: number; inside: boolean }>({ x: 0, y: 0, inside: false });
    const hoverPinRef = useRef<CompiledPin | null>(null);
    const snapPinRef = useRef<CompiledPin | null>(null);
    const activeStartRef = useRef<{ pt: Point2; label: string } | null>(null);
    const measureSnapRef = useRef<SnapResult | null>(null);
    const shiftHeldRef = useRef(false);
    const lastCursorScreenRef = useRef<{ sx: number; sy: number; inside: boolean }>({ sx: 0, sy: 0, inside: false });
    const nextMeasureIdRef = useRef(1);
    const prevMeasureCountRef = useRef(0);
    const recordsScrollEndRef = useRef<HTMLDivElement | null>(null);
    const copyTimerRef = useRef<number | null>(null);
    const dragRef = useRef<{
      active: boolean;
      moved: boolean;
      kind: "pan" | "overlay" | "text";
      startX: number;
      startY: number;
      origCx: number;
      origCy: number;
      curX: number;
      curY: number;
    }>({ active: false, moved: false, kind: "pan", startX: 0, startY: 0, origCx: 0, origCy: 0, curX: 0, curY: 0 });
    const [hoveringDraggableText, setHoveringDraggableText] = useState(false);
    const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const pinchRef = useRef({ dist0: 0, scale0: 1 });

    const [coordText, setCoordText] = useState("X: 0.000  Y: 0.000 mm");
    const [scaleInfo, setScaleInfo] = useState({ px: 64, label: "1 mm", zoomPct: 100 });
    const [measurements, setMeasurements] = useState<MeasurementRecord[]>([]);
    const [showMeasures, setShowMeasures] = useState(true);
    const [hoveredMeasureId, setHoveredMeasureId] = useState<number | null>(null);
    const [recordsCollapsed, setRecordsCollapsed] = useState(false);
    const [copiedMeasureId, setCopiedMeasureId] = useState<number | null>(null);
    const [snapFilter, setSnapFilter] = useState<SnapFilter>(DEFAULT_SNAP_FILTER);
    const [activeStartLabel, setActiveStartLabel] = useState<string | null>(null);
    const [liveMeasureEnd, setLiveMeasureEnd] = useState<{ p1: Point2; p2: Point2 } | null>(null);
    const [hoverBadge, setHoverBadge] = useState<CompiledPin | null>(null);
    const [isDragOver, setIsDragOver] = useState(false);
    const [loadingProgress, setLoadingProgress] = useState(0);
    const [loadingElapsedMs, setLoadingElapsedMs] = useState(0);
    const loadingEngineModeRef = useRef(loadingEngineMode);
    loadingEngineModeRef.current = loadingEngineMode;

    const snapIndex = useMemo(() => buildSnapIndex(footprint, layerVis, flipX), [footprint, layerVis, flipX]);
    const snapIndexRef = useRef(snapIndex);
    snapIndexRef.current = snapIndex;
    const snapFilterRef = useRef(snapFilter);
    snapFilterRef.current = snapFilter;

    useEffect(() => {
      if (!loading) {
        setLoadingProgress(0);
        setLoadingElapsedMs(0);
        return;
      }
      const started = performance.now();
      setLoadingProgress(8);
      setLoadingElapsedMs(0);
      const timer = window.setInterval(() => {
        const elapsed = performance.now() - started;
        setLoadingElapsedMs(elapsed);
        const modeNow = loadingEngineModeRef.current;
        const tau = modeNow === "gui_bridge" || modeNow === "warm_worker" ? 420 : 1500;
        const pct = Math.min(92, Math.round(8 + 84 * (1 - Math.exp(-elapsed / tau))));
        setLoadingProgress(pct);
      }, 60);
      return () => window.clearInterval(timer);
    }, [loading, loadingTargetName]);

    const drawRef = useRef<() => void>(() => {});
    const fitViewRef = useRef<() => void>(() => {});
    const lastSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const userInteractedRef = useRef(false);
    const resizeRafRef = useRef<number | null>(null);

    const toScreen = useCallback(
      (wx: number, wy: number): Point2 => {
        const v = viewRef.current;
        return [v.cx + (flipX ? -wx : wx) * v.scale, v.cy - wy * v.scale];
      },
      [flipX]
    );

    const toWorld = useCallback(
      (sx: number, sy: number): Point2 => {
        const v = viewRef.current;
        return [((flipX ? -1 : 1) * (sx - v.cx)) / v.scale, (v.cy - sy) / v.scale];
      },
      [flipX]
    );

    const fitView = useCallback(() => {
      const wrap = wrapRef.current;
      if (!wrap || !footprint) return;
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(rect.width, 80);
      const h = Math.max(rect.height, 80);
      let [x0, y0, x1, y1] = footprint.bb;
      if (mode === "diff" && compareFootprint && diffResult) {
        const [ox, oy] = diffResult.offsetB;
        x0 = Math.min(x0, compareFootprint.bb[0] + ox);
        y0 = Math.min(y0, compareFootprint.bb[1] + oy);
        x1 = Math.max(x1, compareFootprint.bb[2] + ox);
        y1 = Math.max(y1, compareFootprint.bb[3] + oy);
      }
      const bw = Math.max(x1 - x0, 0.5);
      const bh = Math.max(y1 - y0, 0.5);
      const pad = Math.min(w, h) * 0.14;
      const sc = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh);
      const mcx = (x0 + x1) / 2;
      const mcy = (y0 + y1) / 2;
      viewRef.current = {
        scale: Math.max(1, Math.min(2000, sc)),
        cx: w / 2 - (flipX ? -mcx : mcx) * sc,
        cy: h / 2 + mcy * sc
      };
      userInteractedRef.current = false;
      lastSizeRef.current = { w, h };
      drawRef.current();
    }, [footprint, compareFootprint, diffResult, mode, flipX]);

    const zoomBy = useCallback((factor: number) => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const mx = rect.width / 2;
      const my = rect.height / 2;
      const v = viewRef.current;
      const next = Math.max(1.5, Math.min(2400, v.scale * factor));
      const ratio = next / v.scale;
      viewRef.current = {
        scale: next,
        cx: mx - (mx - v.cx) * ratio,
        cy: my - (my - v.cy) * ratio
      };
      userInteractedRef.current = true;
      drawRef.current();
    }, []);

    const focusPoint = useCallback(
      (xMm: number, yMm: number, targetSpanMm = 2.8) => {
        const wrap = wrapRef.current;
        if (!wrap) return;
        const rect = wrap.getBoundingClientRect();
        const sc = Math.max(viewRef.current.scale, Math.min(rect.width, rect.height) / Math.max(targetSpanMm, 0.4));
        const clamped = Math.max(10, Math.min(1800, sc));
        viewRef.current = {
          scale: clamped,
          cx: rect.width / 2 - (flipX ? -xMm : xMm) * clamped,
          cy: rect.height / 2 + yMm * clamped
        };
        userInteractedRef.current = true;
        drawRef.current();
      },
      [flipX]
    );

    const cancelActiveMeasure = useCallback((): boolean => {
      if (!activeStartRef.current) return false;
      activeStartRef.current = null;
      setActiveStartLabel(null);
      setLiveMeasureEnd(null);
      drawRef.current();
      return true;
    }, []);

    useImperativeHandle(ref, () => ({ fitView, zoomBy, focusPoint, cancelActiveMeasure }), [
      fitView,
      zoomBy,
      focusPoint,
      cancelActiveMeasure
    ]);

    const draw = useCallback(() => {
      const canvas = canvasRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !wrap) return;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;

      const rect = wrap.getBoundingClientRect();
      const w = Math.max(1, rect.width);
      const h = Math.max(1, rect.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }

      const pal = isDark ? DARK_PALETTE : LIGHT_PALETTE;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, w, h);

      const v = viewRef.current;
      if (!pastePatternRef.current) {
        pastePatternRef.current = buildPastePattern(ctx, pal);
      }

      const tracePoly = (pts: Point2[], ox = 0, oy = 0) => {
        if (pts.length < 2) return;
        const [sx0, sy0] = toScreen(pts[0][0] + ox, pts[0][1] + oy);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < pts.length; i++) {
          const [sx, sy] = toScreen(pts[i][0] + ox, pts[i][1] + oy);
          ctx.lineTo(sx, sy);
        }
        ctx.closePath();
      };

      // Grid
      if (showGrid) {
        const uf = unit === "mil" ? 0.0254 : 1;
        const stepUnits = niceGridStep(18 / (v.scale * uf));
        const stepMm = stepUnits * uf;
        const [wx1, wy1] = toWorld(0, h);
        const [wx2, wy2] = toWorld(w, 0);
        const ix0 = Math.floor(Math.min(wx1, wx2) / stepMm);
        const ix1 = Math.ceil(Math.max(wx1, wx2) / stepMm);
        const iy0 = Math.floor(Math.min(wy1, wy2) / stepMm);
        const iy1 = Math.ceil(Math.max(wy1, wy2) / stepMm);
        if (ix1 - ix0 <= 360 && iy1 - iy0 <= 360) {
          ctx.lineWidth = 1;
          for (const major of [false, true]) {
            ctx.beginPath();
            ctx.strokeStyle = major ? pal.gridMajor : pal.gridMinor;
            for (let i = ix0; i <= ix1; i++) {
              if ((i % 5 === 0) !== major) continue;
              const sx = Math.round(toScreen(i * stepMm, 0)[0]) + 0.5;
              ctx.moveTo(sx, 0);
              ctx.lineTo(sx, h);
            }
            for (let j = iy0; j <= iy1; j++) {
              if ((j % 5 === 0) !== major) continue;
              const sy = Math.round(toScreen(0, j * stepMm)[1]) + 0.5;
              ctx.moveTo(0, sy);
              ctx.lineTo(w, sy);
            }
            ctx.stroke();
          }
        }
      }

      const drawOverlayImage = () => {
        if (mode !== "overlay" || !overlay) return;
        const [scx, scy] = toScreen(overlay.centerX, overlay.centerY);
        ctx.save();
        ctx.translate(scx, scy);
        if (flipX) ctx.scale(-1, 1);
        ctx.rotate((-overlay.rotDeg * Math.PI) / 180);
        ctx.scale(
          (overlay.flipH ? -1 : 1) * overlay.mmPerPx * v.scale,
          (overlay.flipV ? -1 : 1) * overlay.mmPerPx * v.scale
        );
        ctx.globalAlpha = overlay.opacity;
        ctx.drawImage(overlay.image, -overlay.image.width / 2, -overlay.image.height / 2);
        ctx.restore();
      };

      if (mode === "overlay" && overlay && !overlay.onTop) {
        drawOverlayImage();
      }

      if (showOrigin) {
        const [ox, oy] = toScreen(0, 0);
        ctx.strokeStyle = pal.origin;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ox - 13, oy);
        ctx.lineTo(ox + 13, oy);
        ctx.moveTo(ox, oy - 13);
        ctx.lineTo(ox, oy + 13);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(ox, oy, 4.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (footprint && mode === "diff" && compareFootprint && diffResult) {
        const [obx, oby] = diffResult.offsetB;
        const drawFpOutline = (fp: CompiledFootprint, ox: number, oy: number, color: string) => {
          ctx.strokeStyle = color;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          for (const pa of fp.paths) {
            if (pa.group !== "silk" && pa.group !== "assembly" && pa.group !== "etchTop") continue;
            for (const sg of pa.segs) {
              const lw = Math.max(1, sg.w * v.scale);
              if (sg.type === "C" && sg.cx !== undefined && sg.cy !== undefined && sg.r !== undefined) {
                const [cx, cy] = toScreen(sg.cx + ox, sg.cy + oy);
                ctx.beginPath();
                ctx.arc(cx, cy, Math.max(1, sg.r * v.scale), 0, Math.PI * 2);
                ctx.lineWidth = lw;
                ctx.stroke();
              } else if (sg.pts && sg.pts.length >= 2) {
                ctx.beginPath();
                const [x0, y0] = toScreen(sg.pts[0][0] + ox, sg.pts[0][1] + oy);
                ctx.moveTo(x0, y0);
                for (let i = 1; i < sg.pts.length; i++) {
                  const [x1, y1] = toScreen(sg.pts[i][0] + ox, sg.pts[i][1] + oy);
                  ctx.lineTo(x1, y1);
                }
                ctx.lineWidth = lw;
                ctx.stroke();
              }
            }
          }
          for (const sh of fp.shapes) {
            if (sh.group !== "placeBound" && sh.group !== "etchTop" && sh.group !== "silk") continue;
            if (sh.outer.length < 3) continue;
            ctx.beginPath();
            tracePoly(sh.outer, ox, oy);
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        };

        if (diffOptions.showGraphics) {
          if (diffOptions.showOnlyA) drawFpOutline(footprint, 0, 0, "rgba(248, 113, 113, 0.55)");
          if (diffOptions.showOnlyB) drawFpOutline(compareFootprint, obx, oby, "rgba(34, 211, 238, 0.55)");
        }

        const drawDiffPins = (
          fp: CompiledFootprint,
          ox: number,
          oy: number,
          sameSet: Set<number>,
          changedSet: Set<number>,
          onlySet: Set<number>,
          onlyColor: string,
          showSide: boolean
        ) => {
          for (const pin of fp.pins) {
            const isSame = sameSet.has(pin.idx);
            const isChanged = changedSet.has(pin.idx);
            const isOnly = onlySet.has(pin.idx);
            if (isSame && !diffOptions.showSame) continue;
            if ((isChanged || isOnly) && !showSide) continue;
            const gid = pin.et || pin.eb || pin.smt || pin.smb;
            if (!gid) continue;
            const geom = fp.geoms[gid];
            if (!geom) continue;
            ctx.beginPath();
            for (const poly of geom.polys) tracePoly(poly, pin.x + ox, pin.y + oy);
            ctx.fillStyle = isSame ? pal.diffSame : onlyColor;
            ctx.fill("evenodd");
            if (isChanged) {
              ctx.strokeStyle = pal.diffChanged;
              ctx.lineWidth = 1.6;
              ctx.stroke();
            }
          }
        };

        drawDiffPins(
          footprint,
          0,
          0,
          diffResult.samePinIdxA,
          diffResult.changedPinIdxA,
          diffResult.onlyPinIdxA,
          pal.diffOnlyA,
          diffOptions.showOnlyA
        );
        drawDiffPins(
          compareFootprint,
          obx,
          oby,
          new Set(),
          diffResult.changedPinIdxB,
          diffResult.onlyPinIdxB,
          pal.diffOnlyB,
          diffOptions.showOnlyB
        );

        // Diff labels for pins that changed/added/removed when zoomed in enough
        if (showPinNum) {
          ctx.font = "700 10px ui-monospace, SFMono-Regular, Consolas, monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          for (const e of diffResult.entries) {
            if (e.kind === "removed" && !diffOptions.showOnlyA) continue;
            if (e.kind === "added" && !diffOptions.showOnlyB) continue;
            const [sx, sy] = toScreen(e.xMm, e.yMm);
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = pal.bg;
            ctx.strokeText(e.pinNum, sx, sy);
            ctx.fillStyle =
              e.kind === "removed" ? pal.diffOnlyA : e.kind === "added" ? pal.diffOnlyB : pal.diffChanged;
            ctx.fillText(e.pinNum, sx, sy);
          }
        }
      } else if (footprint) {
        const drawShapes = (group: LayerGroupId, fill: string | CanvasPattern | null, stroke: string | null, lw = 1.1) => {
          if (!layerVis[group]) return;
          for (const sh of footprint.shapes) {
            if (sh.group !== group || sh.outer.length < 3) continue;
            ctx.beginPath();
            tracePoly(sh.outer);
            for (const voidPoly of sh.voids) {
              if (voidPoly.length >= 3) tracePoly(voidPoly);
            }
            if (fill) {
              ctx.fillStyle = fill;
              ctx.fill("evenodd");
            }
            if (stroke) {
              ctx.strokeStyle = stroke;
              ctx.lineWidth = lw;
              ctx.stroke();
            }
          }
        };

        const drawPaths = (group: LayerGroupId, color: string) => {
          if (!layerVis[group]) return;
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          for (const pa of footprint.paths) {
            if (pa.group !== group) continue;
            for (const sg of pa.segs) {
              const lw = Math.max(1.15, sg.w * v.scale);
              if (sg.type === "C" && sg.cx !== undefined && sg.cy !== undefined && sg.r !== undefined) {
                const [cx, cy] = toScreen(sg.cx, sg.cy);
                ctx.beginPath();
                if (sg.w >= sg.r * 1.9) {
                  ctx.arc(cx, cy, Math.max(1.5, (sg.r + sg.w / 2) * v.scale), 0, Math.PI * 2);
                  ctx.fill();
                } else {
                  ctx.arc(cx, cy, Math.max(1, sg.r * v.scale), 0, Math.PI * 2);
                  ctx.lineWidth = lw;
                  ctx.stroke();
                }
              } else if (sg.pts && sg.pts.length >= 2) {
                ctx.beginPath();
                const [x0, y0] = toScreen(sg.pts[0][0], sg.pts[0][1]);
                ctx.moveTo(x0, y0);
                for (let i = 1; i < sg.pts.length; i++) {
                  const [x1, y1] = toScreen(sg.pts[i][0], sg.pts[i][1]);
                  ctx.lineTo(x1, y1);
                }
                ctx.lineWidth = lw;
                ctx.stroke();
              }
            }
          }
        };

        const drawPads = (
          field: "et" | "eb" | "smt" | "smb" | "pmt" | "pmb",
          fill: string | CanvasPattern | ((p: CompiledPin) => string) | null,
          stroke: string | null,
          lw = 1
        ) => {
          for (const pin of footprint.pins) {
            const gid = pin[field];
            if (!gid) continue;
            const geom = footprint.geoms[gid];
            if (!geom) continue;
            ctx.beginPath();
            for (const poly of geom.polys) {
              if (poly.length >= 3) tracePoly(poly, pin.x, pin.y);
            }
            if (fill) {
              ctx.fillStyle = typeof fill === "function" ? fill(pin) : fill;
              ctx.fill("evenodd");
            }
            if (stroke) {
              ctx.strokeStyle = stroke;
              ctx.lineWidth = lw;
              ctx.stroke();
            }
          }
        };

        drawShapes("dfaBound", pal.dfaBoundFill, pal.dfaBoundStroke, 1);
        drawShapes("placeBound", pal.placeBoundFill, pal.placeBoundStroke, 1.2);
        drawShapes("keepout", pal.keepoutFill, pal.keepoutStroke, 1.2);
        drawShapes("assembly", pal.assemblyFill, pal.assemblyStroke, 1.05);
        drawShapes("other", null, pal.other, 1);

        if (layerVis.solderMask) {
          drawPads(flipX ? "smb" : "smt", pal.solderMaskFill, pal.solderMaskStroke, 1);
          drawShapes("solderMask", pal.solderMaskFill, pal.solderMaskStroke, 1);
        }

        const drawBot = () => {
          if (!layerVis.etchBot) return;
          drawShapes("etchBot", pal.etchBot, null);
          drawPaths("etchBot", pal.etchBot);
          drawPads("eb", pal.etchBot, null);
        };
        const drawTop = () => {
          if (!layerVis.etchTop) return;
          drawShapes("etchTop", pal.etchTop, null);
          drawPaths("etchTop", pal.etchTop);
          drawPads("et", (p) => (p.th ? pal.etchTopTh : pal.etchTop), null);
        };
        if (!flipX) {
          drawBot();
          drawTop();
        } else {
          drawTop();
          drawBot();
        }

        if (layerVis.pasteMask) {
          drawPads(flipX ? "pmb" : "pmt", pastePatternRef.current, pal.pasteMaskStroke, 0.85);
          drawShapes("pasteMask", pastePatternRef.current, pal.pasteMaskStroke, 1);
        }

        drawPaths("dfaBound", pal.dfaBoundStroke);
        drawPaths("placeBound", pal.placeBoundStroke);
        drawPaths("keepout", pal.keepoutStroke);
        drawPaths("other", pal.other);
        drawPaths("assembly", pal.assemblyStroke);
        drawShapes("silk", pal.silk, null);
        drawPaths("silk", pal.silk);

        if (layerVis.drill) {
          for (const pin of footprint.pins) {
            if (!pin.holePts || !pin.hole) continue;
            ctx.beginPath();
            tracePoly(pin.holePts);
            ctx.fillStyle = pal.drillFill;
            ctx.fill();
            ctx.strokeStyle = pal.drillStroke;
            ctx.lineWidth = 1.35;
            ctx.stroke();
            const dPx = Math.min(pin.hole.w, pin.hole.h) * v.scale;
            if (dPx >= 18) {
              const rad = ((pin.r || 0) * Math.PI) / 180;
              const hcx = pin.x + (pin.hole.ox || 0) * Math.cos(rad) - (pin.hole.oy || 0) * Math.sin(rad);
              const hcy = pin.y + (pin.hole.ox || 0) * Math.sin(rad) + (pin.hole.oy || 0) * Math.cos(rad);
              const [sx, sy] = toScreen(hcx, hcy);
              const arm = Math.min(6, dPx * 0.22);
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(sx - arm, sy);
              ctx.lineTo(sx + arm, sy);
              ctx.moveTo(sx, sy - arm);
              ctx.lineTo(sx, sy + arm);
              ctx.stroke();
            }
          }
        }

        // Authentic Allegro vector strokes via axlText2Lines when present, else monospace fallback
        const resolveTextHeightMm = (tbId: string, fallbackH = 1.0): number => {
          const found = footprint.textBlocks.find((b) => b.id === tbId);
          return found && found.h > 0.05 ? found.h : fallbackH;
        };

        const computeTextScreenRect = (
          xMm: number,
          yMm: number,
          text: string,
          hMm: number,
          rotDeg: number,
          justify: string,
          mirrored: boolean,
          strokes?: Point2[][]
        ): { x0: number; y0: number; x1: number; y1: number } => {
          let sx0 = Infinity;
          let sy0 = Infinity;
          let sx1 = -Infinity;
          let sy1 = -Infinity;
          const addPt = (wx: number, wy: number) => {
            const [px, py] = toScreen(wx, wy);
            if (px < sx0) sx0 = px;
            if (py < sy0) sy0 = py;
            if (px > sx1) sx1 = px;
            if (py > sy1) sy1 = py;
          };
          if (strokes && strokes.length > 0) {
            for (const line of strokes) {
              for (const pt of line) addPt(pt[0], pt[1]);
            }
          } else {
            const safeH = Math.max(0.25, hMm || 1.0);
            const wMm = Math.max(safeH * 0.9, (text.length || 1) * safeH * 0.68);
            const ju = (justify || "LEFT").toUpperCase();
            const lx0 = ju.startsWith("C") ? -wMm / 2 : ju.startsWith("R") ? -wMm : 0;
            const lx1 = lx0 + wMm;
            const rad = ((rotDeg || 0) * Math.PI) / 180;
            const cr = Math.cos(rad);
            const sr = Math.sin(rad);
            const corners: Point2[] = [
              [lx0, 0],
              [lx1, 0],
              [lx1, safeH],
              [lx0, safeH]
            ];
            for (const [cx0, cy0] of corners) {
              const mx = mirrored ? -cx0 : cx0;
              addPt(xMm + mx * cr - cy0 * sr, yMm + mx * sr + cy0 * cr);
            }
          }
          if (!Number.isFinite(sx0)) {
            const [px, py] = toScreen(xMm, yMm);
            return { x0: px - 14, y0: py - 10, x1: px + 14, y1: py + 10 };
          }
          return { x0: sx0, y0: sy0, x1: sx1, y1: sy1 };
        };

        if (layerVis.text) {
          const dimmedTextIdxSet = new Set<number>();
          if (liveTextDraft && liveTextDraft.sourceIdx !== null) {
            dimmedTextIdxSet.add(liveTextDraft.sourceIdx);
          }
          for (const te of pendingTexts || []) {
            if (te.op === "add") continue;
            const match = footprint.texts.find(
              (t) =>
                t.text === te.origText &&
                t.lyName.toUpperCase() === (te.origLayer || te.layer).toUpperCase() &&
                Math.hypot(t.x - te.origXMm, t.y - te.origYMm) < 0.08
            );
            if (match) dimmedTextIdxSet.add(match.idx);
          }
          const drawText = (tx: CompiledText) => {
            const color = tx.isSilk ? pal.textSilk : pal.textAssy;
            const dimmed = dimmedTextIdxSet.has(tx.idx);
            ctx.save();
            if (dimmed) ctx.globalAlpha = 0.28;
            if (tx.strokes.length > 0) {
              ctx.strokeStyle = color;
              ctx.lineWidth = Math.max(0.9, tx.pw * v.scale);
              ctx.lineCap = "round";
              ctx.lineJoin = "round";
              ctx.beginPath();
              for (const line of tx.strokes) {
                if (line.length < 2) continue;
                const [x0, y0] = toScreen(line[0][0], line[0][1]);
                ctx.moveTo(x0, y0);
                for (let i = 1; i < line.length; i++) {
                  const [x1, y1] = toScreen(line[i][0], line[i][1]);
                  ctx.lineTo(x1, y1);
                }
              }
              ctx.stroke();
              ctx.restore();
              return;
            }
            const pxH = tx.h * v.scale;
            if (pxH < 7) {
              ctx.restore();
              return;
            }
            const [sx, sy] = toScreen(tx.x, tx.y);
            ctx.translate(sx, sy);
            if (flipX) ctx.scale(-1, 1);
            ctx.rotate((-tx.r * Math.PI) / 180);
            if (tx.m) ctx.scale(-1, 1);
            ctx.font = `600 ${Math.min(48, pxH)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
            ctx.textAlign = tx.j.startsWith("C") ? "center" : tx.j.startsWith("R") ? "right" : "left";
            ctx.textBaseline = "bottom";
            ctx.fillStyle = color;
            ctx.fillText(tx.text, 0, 0);
            ctx.restore();
          };
          for (const tx of footprint.texts) drawText(tx);
        }

        if (showPinNum) {
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          for (const pin of footprint.pins) {
            if (!pin.num) continue;
            const bw = (pin.bb[2] - pin.bb[0]) * v.scale;
            const bh = (pin.bb[3] - pin.bb[1]) * v.scale;
            const minD = Math.min(bw, bh);
            const maxD = Math.max(bw, bh);
            if (minD < 11 || maxD < 14) continue;
            const fs = Math.max(9, Math.min(13, minD * 0.66, (maxD * 0.85) / Math.max(1, pin.num.length * 0.62)));
            const [sx, sy] = toScreen(pin.x, pin.y);
            ctx.font = `700 ${fs.toFixed(1)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = pal.pinLabelHalo;
            ctx.strokeText(pin.num, sx, sy);
            ctx.fillStyle = pal.pinLabel;
            ctx.fillText(pin.num, sx, sy);
          }
        }

        const highlightPin = (pin: CompiledPin | null, dashed: boolean) => {
          if (!pin) return;
          const gid = pin.et || pin.eb || pin.smt || pin.smb;
          if (!gid) return;
          const geom = footprint.geoms[gid];
          if (!geom) return;
          ctx.save();
          ctx.beginPath();
          for (const poly of geom.polys) tracePoly(poly, pin.x, pin.y);
          ctx.fillStyle = pal.hoverFill;
          ctx.fill("evenodd");
          ctx.strokeStyle = pal.hoverStroke;
          ctx.lineWidth = 2;
          if (dashed) ctx.setLineDash([4, 3]);
          ctx.stroke();
          ctx.restore();
        };
        const lockedPin = selectedPinIdx !== null ? footprint.pins[selectedPinIdx] || null : null;
        highlightPin(lockedPin, false);
        if (hoverPinRef.current && hoverPinRef.current !== lockedPin) {
          highlightPin(hoverPinRef.current, true);
        }

        // Live ghost preview for staged single-item edits (modify / delete pins & texts) + active text draft
        if ((pendingPins && pendingPins.length > 0) || (pendingTexts && pendingTexts.length > 0) || liveTextDraft) {
          const drawArrow = (from: Point2, to: Point2, color: string) => {
            const [x1, y1] = toScreen(from[0], from[1]);
            const [x2, y2] = toScreen(to[0], to[1]);
            const len = Math.hypot(x2 - x1, y2 - y1);
            if (len < 3) return;
            ctx.save();
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.lineWidth = 1.6;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
            ctx.setLineDash([]);
            const ang = Math.atan2(y2 - y1, x2 - x1);
            const ah = 7;
            ctx.beginPath();
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - ah * Math.cos(ang - 0.42), y2 - ah * Math.sin(ang - 0.42));
            ctx.lineTo(x2 - ah * Math.cos(ang + 0.42), y2 - ah * Math.sin(ang + 0.42));
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          };

          const drawGhostPill = (wx: number, wy: number, text: string, color: string) => {
            const [sx, sy] = toScreen(wx, wy);
            ctx.save();
            ctx.font = "600 10px ui-monospace, SFMono-Regular, Consolas, monospace";
            const tw = ctx.measureText(text).width;
            const bw = tw + 10;
            const bh = 16;
            const bx = Math.max(6, Math.min(w - bw - 6, sx - bw / 2));
            const by = Math.max(6, Math.min(h - bh - 6, sy - bh - 10));
            ctx.fillStyle = pal.measureBg;
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(bx, by, bw, bh, 3);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = color;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(text, bx + bw / 2, by + bh / 2);
            ctx.restore();
          };

          const delColor = isDark ? "#f87171" : "#dc2626";
          const updColor = isDark ? "#34d399" : "#059669";
          const txtColor = isDark ? "#38bdf8" : "#0284c7";

          for (const op of pendingPins || []) {
            const origPin = footprint.pins.find(
              (p) =>
                p.num === op.origNumber &&
                Math.hypot(p.x - op.origXMm, p.y - op.origYMm) < 0.05
            );
            const gid = origPin ? origPin.et || origPin.eb || origPin.smt || origPin.smb : undefined;
            const geom = gid ? footprint.geoms[gid] : undefined;

            if (op.op === "delete") {
              ctx.save();
              if (origPin && geom) {
                ctx.beginPath();
                for (const poly of geom.polys) tracePoly(poly, origPin.x, origPin.y);
                ctx.fillStyle = "rgba(239, 68, 68, 0.28)";
                ctx.fill("evenodd");
                ctx.strokeStyle = delColor;
                ctx.lineWidth = 1.8;
                ctx.setLineDash([4, 3]);
                ctx.stroke();
                ctx.setLineDash([]);
              }
              const [sx, sy] = toScreen(op.origXMm, op.origYMm);
              const arm = origPin
                ? Math.max(6, Math.min(18, Math.min(origPin.bb[2] - origPin.bb[0], origPin.bb[3] - origPin.bb[1]) * v.scale * 0.4))
                : 8;
              ctx.strokeStyle = delColor;
              ctx.lineWidth = 2.2;
              ctx.beginPath();
              ctx.moveTo(sx - arm, sy - arm);
              ctx.lineTo(sx + arm, sy + arm);
              ctx.moveTo(sx + arm, sy - arm);
              ctx.lineTo(sx - arm, sy + arm);
              ctx.stroke();
              ctx.restore();
            } else if (op.op === "update") {
              const moved = Math.hypot(op.xMm - op.origXMm, op.yMm - op.origYMm) > 0.005;
              if (moved) {
                drawArrow([op.origXMm, op.origYMm], [op.xMm, op.yMm], updColor);
              }
              ctx.save();
              if (origPin && geom) {
                const dRotRad = ((op.rotation - origPin.r) * Math.PI) / 180;
                const cr = Math.cos(dRotRad);
                const sr = Math.sin(dRotRad);
                ctx.beginPath();
                for (const poly of geom.polys) {
                  if (poly.length < 3) continue;
                  const rotPoly: Point2[] =
                    Math.abs(dRotRad) > 1e-4
                      ? poly.map(([lx, ly]) => [lx * cr - ly * sr, lx * sr + ly * cr])
                      : poly;
                  tracePoly(rotPoly, op.xMm, op.yMm);
                }
                ctx.fillStyle = "rgba(16, 185, 129, 0.22)";
                ctx.fill("evenodd");
                ctx.strokeStyle = updColor;
                ctx.lineWidth = 2;
                ctx.setLineDash([5, 3]);
                ctx.stroke();
                ctx.setLineDash([]);
              } else {
                const [sx, sy] = toScreen(op.xMm, op.yMm);
                ctx.strokeStyle = updColor;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(sx, sy, 6, 0, Math.PI * 2);
                ctx.stroke();
              }
              ctx.restore();
              const psChanged = origPin && op.padstack && op.padstack.toLowerCase() !== origPin.ps.toLowerCase();
              const tag = psChanged
                ? `Pin ${op.number || "MECH"} → ${op.padstack}`
                : op.number !== op.origNumber
                  ? `Pin ${op.origNumber}→${op.number}`
                  : `Pin ${op.number || "MECH"}`;
              drawGhostPill(op.xMm, op.yMm, tag, updColor);
            }
          }

          const drawGhostTextVisual = (
            spec: {
              op: "update" | "add" | "delete";
              origLayer?: string;
              layer: string;
              origText: string;
              origXMm: number;
              origYMm: number;
              text: string;
              xMm: number;
              yMm: number;
              rotation: number;
              justify: string;
              mirrored: boolean;
              textBlock: string;
            },
            isActiveDraft: boolean
          ) => {
            const origTx =
              spec.op !== "add"
                ? footprint.texts.find(
                    (t) =>
                      t.text === spec.origText &&
                      t.lyName.toUpperCase() === (spec.origLayer || spec.layer).toUpperCase() &&
                      Math.hypot(t.x - spec.origXMm, t.y - spec.origYMm) < 0.08
                  )
                : undefined;
            const hMm = resolveTextHeightMm(spec.textBlock, origTx?.h || 1.0);

            if (spec.op === "delete") {
              const box = computeTextScreenRect(
                spec.origXMm,
                spec.origYMm,
                spec.origText,
                origTx?.h || hMm,
                origTx?.r || 0,
                origTx?.j || "LEFT",
                origTx?.m || false,
                origTx?.strokes
              );
              const padPx = 4;
              ctx.save();
              ctx.fillStyle = "rgba(239, 68, 68, 0.18)";
              ctx.strokeStyle = delColor;
              ctx.lineWidth = 1.6;
              ctx.setLineDash([4, 3]);
              ctx.fillRect(box.x0 - padPx, box.y0 - padPx, box.x1 - box.x0 + padPx * 2, box.y1 - box.y0 + padPx * 2);
              ctx.strokeRect(box.x0 - padPx, box.y0 - padPx, box.x1 - box.x0 + padPx * 2, box.y1 - box.y0 + padPx * 2);
              ctx.setLineDash([]);
              ctx.beginPath();
              ctx.moveTo(box.x0 - padPx, box.y0 - padPx);
              ctx.lineTo(box.x1 + padPx, box.y1 + padPx);
              ctx.moveTo(box.x1 + padPx, box.y0 - padPx);
              ctx.lineTo(box.x0 - padPx, box.y1 + padPx);
              ctx.stroke();
              ctx.restore();
              return;
            }

            const moved = spec.op === "update" && Math.hypot(spec.xMm - spec.origXMm, spec.yMm - spec.origYMm) > 0.005;
            if (moved) {
              drawArrow([spec.origXMm, spec.origYMm], [spec.xMm, spec.origYMm + (spec.yMm - spec.origYMm)], txtColor);
            }

            const targetIsSilk = (spec.layer || "").toUpperCase().includes("SILKSCREEN");
            const accent = isActiveDraft ? txtColor : targetIsSilk ? txtColor : isDark ? "#2dd4bf" : "#0d9488";
            const [sx, sy] = toScreen(spec.xMm, spec.yMm);

            // Render live text preview with target rotation, justify, mirror & TextBlock height
            const pxH = Math.max(8, Math.min(72, hMm * v.scale));
            ctx.save();
            ctx.translate(sx, sy);
            if (flipX) ctx.scale(-1, 1);
            ctx.rotate((-(spec.rotation || 0) * Math.PI) / 180);
            if (spec.mirrored) ctx.scale(-1, 1);
            ctx.font = `700 ${pxH.toFixed(1)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
            const ju = (spec.justify || "LEFT").toUpperCase();
            ctx.textAlign = ju.startsWith("C") ? "center" : ju.startsWith("R") ? "right" : "left";
            ctx.textBaseline = "bottom";
            ctx.fillStyle = accent;
            ctx.globalAlpha = isActiveDraft ? 0.94 : 0.78;
            ctx.fillText(spec.text || "(空)", 0, 0);
            ctx.restore();

            // Draw dashed selection / drag box around preview text
            const canReuseStrokes =
              origTx &&
              origTx.strokes.length > 0 &&
              spec.text === origTx.text &&
              spec.textBlock === origTx.tb &&
              Math.abs(spec.rotation - origTx.r) < 0.1 &&
              spec.mirrored === origTx.m &&
              (spec.justify || "LEFT").toUpperCase() === (origTx.j || "LEFT").toUpperCase();
            const shiftedStrokes = canReuseStrokes
              ? origTx.strokes.map((ln) =>
                  ln.map(([px, py]): Point2 => [px + (spec.xMm - origTx.x), py + (spec.yMm - origTx.y)])
                )
              : undefined;
            const box = computeTextScreenRect(
              spec.xMm,
              spec.yMm,
              spec.text || "T",
              hMm,
              spec.rotation,
              spec.justify,
              spec.mirrored,
              shiftedStrokes
            );
            const padPx = isActiveDraft ? 6 : 4;
            const bx = box.x0 - padPx;
            const by = box.y0 - padPx;
            const bw = Math.max(18, box.x1 - box.x0 + padPx * 2);
            const bh = Math.max(14, box.y1 - box.y0 + padPx * 2);

            ctx.save();
            ctx.fillStyle = isActiveDraft ? "rgba(56, 189, 248, 0.11)" : "rgba(56, 189, 248, 0.06)";
            ctx.strokeStyle = accent;
            ctx.lineWidth = isActiveDraft ? 1.75 : 1.25;
            ctx.setLineDash([4, 3]);
            ctx.fillRect(bx, by, bw, bh);
            ctx.strokeRect(bx, by, bw, bh);
            ctx.setLineDash([]);

            // Text origin anchor crosshair (+)
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(sx - 5, sy);
            ctx.lineTo(sx + 5, sy);
            ctx.moveTo(sx, sy - 5);
            ctx.lineTo(sx, sy + 5);
            ctx.stroke();

            if (isActiveDraft && textDragEnabled) {
              // Subtle corner handles signaling draggable box
              const hs = 4;
              ctx.fillStyle = accent;
              ctx.fillRect(bx - hs / 2, by - hs / 2, hs, hs);
              ctx.fillRect(bx + bw - hs / 2, by - hs / 2, hs, hs);
              ctx.fillRect(bx - hs / 2, by + bh - hs / 2, hs, hs);
              ctx.fillRect(bx + bw - hs / 2, by + bh - hs / 2, hs, hs);
            }
            ctx.restore();

            const subLayer = (spec.layer || "").split("/").pop() || "";
            const layerChanged =
              spec.op === "update" &&
              Boolean(spec.origLayer) &&
              spec.origLayer!.toUpperCase() !== spec.layer.toUpperCase();
            const pillLabel = isActiveDraft
              ? dragRef.current.active && dragRef.current.kind === "text"
                ? `${spec.text || "文字"} (${fmtDim(spec.xMm, unit, 2)}, ${fmtDim(spec.yMm, unit, 2)} ${unit})`
                : textDragEnabled
                  ? `${spec.op === "add" ? "+ " : ""}${spec.text || "文字"} · 拖拽移动${layerChanged ? ` → ${subLayer}` : ""}`
                  : `${spec.text || "文字"} (${subLayer})`
              : `${spec.op === "add" ? "+ 字: " : "字: "}${spec.text}${layerChanged ? ` → ${subLayer}` : ""}`;
            const [pillWx, pillWy] = toWorld(bx + bw / 2, by + 2);
            drawGhostPill(pillWx, pillWy, pillLabel, accent);
          };

          for (const te of pendingTexts || []) {
            if (
              liveTextDraft &&
              liveTextDraft.sourceIdx !== null &&
              te.op !== "add" &&
              te.origText === liveTextDraft.origText &&
              (te.origLayer || te.layer).toUpperCase() === liveTextDraft.origLayer.toUpperCase() &&
              Math.hypot(te.origXMm - liveTextDraft.origXMm, te.origYMm - liveTextDraft.origYMm) < 0.08
            ) {
              continue;
            }
            drawGhostTextVisual(te, false);
          }

          if (liveTextDraft) {
            drawGhostTextVisual(
              {
                op: liveTextDraft.sourceIdx === null ? "add" : "update",
                origLayer: liveTextDraft.origLayer,
                layer: liveTextDraft.layer,
                origText: liveTextDraft.origText,
                origXMm: liveTextDraft.origXMm,
                origYMm: liveTextDraft.origYMm,
                text: liveTextDraft.text,
                xMm: liveTextDraft.xMm,
                yMm: liveTextDraft.yMm,
                rotation: liveTextDraft.rotation,
                justify: liveTextDraft.justify,
                mirrored: liveTextDraft.mirrored,
                textBlock: liveTextDraft.textBlock
              },
              true
            );
          }
        }
      }

      if (mode === "overlay" && overlay && overlay.onTop) {
        drawOverlayImage();
      }

      // Calibration markers (Overlay 2-point align)
      if (mode === "overlay" && overlay && calibration.stage !== "idle") {
        const drawMarker = (wx: number, wy: number, label: string, color: string) => {
          const [sx, sy] = toScreen(wx, wy);
          ctx.save();
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(sx, sy, 6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(sx - 10, sy);
          ctx.lineTo(sx + 10, sy);
          ctx.moveTo(sx, sy - 10);
          ctx.lineTo(sx, sy + 10);
          ctx.stroke();
          ctx.font = "700 11px ui-monospace, Consolas, monospace";
          ctx.fillText(label, sx + 9, sy - 8);
          ctx.restore();
        };
        calibration.imgPts.forEach((pt, idx) => {
          const [wx, wy] = imageLocalToWorld(overlay, pt);
          drawMarker(wx, wy, `图${idx + 1}`, "#f43f5e");
        });
        if (calibration.imgPts.length === 2) {
          const a = toScreen(...imageLocalToWorld(overlay, calibration.imgPts[0]));
          const b = toScreen(...imageLocalToWorld(overlay, calibration.imgPts[1]));
          ctx.save();
          ctx.strokeStyle = "#f43f5e";
          ctx.lineWidth = 1.5;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
          ctx.restore();
        }
        calibration.fpPts.forEach((pt, idx) => {
          drawMarker(pt[0], pt[1], `盘${idx + 1}`, "#22d3ee");
        });
        if ((calibration.stage === "fp1" || calibration.stage === "fp2") && snapPinRef.current) {
          const [sx, sy] = toScreen(snapPinRef.current.x, snapPinRef.current.y);
          ctx.save();
          ctx.strokeStyle = "#22d3ee";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(sx, sy - 8);
          ctx.lineTo(sx + 8, sy);
          ctx.lineTo(sx, sy + 8);
          ctx.lineTo(sx - 8, sy);
          ctx.closePath();
          ctx.stroke();
          ctx.restore();
        }
      }

      // Multi-record persistent measurements + live CAD multi-target snap ruler
      const drawDimension = (
        p1: Point2,
        p2: Point2,
        color: string,
        opts: { index?: number; highlighted?: boolean; isLive?: boolean }
      ) => {
        const [x1, y1] = toScreen(p1[0], p1[1]);
        const [x2, y2] = toScreen(p2[0], p2[1]);
        const dx = Math.abs(p2[0] - p1[0]);
        const dy = Math.abs(p2[1] - p1[1]);
        const dist = Math.hypot(dx, dy);

        ctx.save();
        // Dashed right-triangle ΔX / ΔY guides
        if (dx > 1e-4 && dy > 1e-4) {
          ctx.strokeStyle = color;
          ctx.globalAlpha = opts.highlighted || opts.isLive ? 0.8 : 0.42;
          ctx.lineWidth = opts.highlighted ? 1.4 : 1.05;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }

        // Highlight soft halo
        if (opts.highlighted) {
          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.25;
          ctx.lineWidth = 6;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }

        // Main dimension line
        ctx.strokeStyle = color;
        ctx.lineWidth = opts.highlighted ? 2.4 : opts.isLive ? 2 : 1.75;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        // Crisp endpoint markers
        const rDot = opts.highlighted ? 4.2 : 3.3;
        for (const [px, py] of [
          [x1, y1],
          [x2, y2]
        ]) {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(px, py, rDot, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = pal.bg;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }

        // Pill label
        const prefix = opts.index !== undefined ? `#${opts.index} ` : "";
        const lbl =
          opts.isLive || opts.highlighted
            ? `${prefix}${fmtDim(dist, unit)} ${unit} (ΔX ${fmtDim(dx, unit)}, ΔY ${fmtDim(dy, unit)})`
            : `${prefix}${fmtDim(dist, unit)} ${unit}`;
        ctx.font = "600 11px ui-monospace, SFMono-Regular, Consolas, monospace";
        const tw = ctx.measureText(lbl).width;
        const bw = tw + 12;
        const bh = 18;
        const segDx = x2 - x1;
        const segDy = y2 - y1;
        const segLen = Math.hypot(segDx, segDy);
        let mx = (x1 + x2) / 2;
        let my = (y1 + y2) / 2 - 15;
        if (segLen > 1 && Math.abs(segDy) > Math.abs(segDx) * 1.4) {
          // Nearly vertical line: offset label to the right so it doesn't obscure the line
          mx = (x1 + x2) / 2 + bw / 2 + 10;
          my = (y1 + y2) / 2;
        }
        const bx = Math.max(6, Math.min(w - bw - 6, mx - bw / 2));
        const by = Math.max(6, Math.min(h - bh - 6, my - bh / 2));

        ctx.fillStyle = pal.measureBg;
        ctx.strokeStyle = color;
        ctx.lineWidth = opts.highlighted ? 1.6 : 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, bx + bw / 2, by + bh / 2);
        ctx.restore();
      };

      if (showMeasures && measurements.length > 0) {
        for (const m of measurements) {
          if (m.id === hoveredMeasureId) continue;
          drawDimension(m.p1, m.p2, getMeasureColor(m.colorIdx, isDark), { index: m.id });
        }
        if (hoveredMeasureId !== null) {
          const hm = measurements.find((m) => m.id === hoveredMeasureId);
          if (hm) {
            drawDimension(hm.p1, hm.p2, getMeasureColor(hm.colorIdx, isDark), {
              index: hm.id,
              highlighted: true
            });
          }
        }
      }

      if (measureMode) {
        const activeColor = getMeasureColor(nextMeasureIdRef.current - 1, isDark);
        const start = activeStartRef.current;
        const snap = measureSnapRef.current;
        if (start) {
          const [sx1, sy1] = toScreen(start.pt[0], start.pt[1]);
          ctx.save();
          ctx.strokeStyle = activeColor;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(sx1, sy1, 5.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = activeColor;
          ctx.beginPath();
          ctx.arc(sx1, sy1, 2.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          const p2: Point2 | null = snap
            ? [snap.x, snap.y]
            : hoverWorldRef.current.inside
              ? [hoverWorldRef.current.x, hoverWorldRef.current.y]
              : null;
          if (p2 && Math.hypot(p2[0] - start.pt[0], p2[1] - start.pt[1]) > 1e-4) {
            drawDimension(start.pt, p2, activeColor, { index: nextMeasureIdRef.current, isLive: true });
          }
        }
        if (snap) {
          drawSnapMarker(ctx, snap, toScreen, activeColor, pal.measureBg, w, h);
        }
      }

      // Scale bar state update
      const uf = unit === "mil" ? 0.0254 : 1;
      const stepUnits = niceGridStep(78 / (v.scale * uf));
      const barPx = Math.max(18, Math.min(150, Math.round(stepUnits * uf * v.scale)));
      const numLabel =
        stepUnits >= 1 ? String(Math.round(stepUnits * 100) / 100) : stepUnits.toFixed(2).replace(/0+$/, "");
      const zoomPct = Math.round((v.scale / 3.78) * 100);
      setScaleInfo((prev) =>
        prev.px === barPx && prev.label === `${numLabel} ${unit}` && prev.zoomPct === zoomPct
          ? prev
          : { px: barPx, label: `${numLabel} ${unit}`, zoomPct }
      );
    }, [
      isDark,
      showGrid,
      showOrigin,
      unit,
      toScreen,
      toWorld,
      mode,
      overlay,
      flipX,
      footprint,
      compareFootprint,
      diffResult,
      diffOptions,
      layerVis,
      showPinNum,
      selectedPinIdx,
      calibration,
      measureMode,
      measurements,
      showMeasures,
      hoveredMeasureId,
      pendingPins,
      pendingTexts,
      liveTextDraft,
      textDragEnabled
    ]);

    drawRef.current = draw;
    fitViewRef.current = fitView;

    useLayoutEffect(() => {
      pastePatternRef.current = null;
      draw();
    }, [isDark, draw]);

    useEffect(() => {
      const key = footprint ? `${footprint.name}:${footprint.sourceKind}:${mode === "diff" ? compareFootprint?.name || "" : ""}` : "";
      if (key && key !== lastFitKeyRef.current) {
        lastFitKeyRef.current = key;
        fitView();
      } else {
        draw();
      }
    }, [footprint, compareFootprint, mode, fitView, draw]);

    useEffect(() => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      let pendingW = 0;
      let pendingH = 0;
      const obs = new ResizeObserver((entries) => {
        const cr = entries[0]?.contentRect;
        pendingW = cr ? cr.width : wrap.clientWidth;
        pendingH = cr ? cr.height : wrap.clientHeight;
        if (pendingW < 20 || pendingH < 20) return;
        if (resizeRafRef.current !== null) {
          window.cancelAnimationFrame(resizeRafRef.current);
        }
        resizeRafRef.current = window.requestAnimationFrame(() => {
          resizeRafRef.current = null;
          const w = pendingW;
          const h = pendingH;
          if (w < 20 || h < 20) return;
          const prev = lastSizeRef.current;
          if (prev.w > 0 && prev.h > 0) {
            const dw = w - prev.w;
            const dh = h - prev.h;
            if (!userInteractedRef.current && (Math.abs(dw) > 2 || Math.abs(dh) > 2)) {
              fitViewRef.current();
              return;
            }
            if (Math.abs(dw) > 0.5 || Math.abs(dh) > 0.5) {
              viewRef.current = {
                ...viewRef.current,
                cx: viewRef.current.cx + dw / 2,
                cy: viewRef.current.cy + dh / 2
              };
            }
          }
          lastSizeRef.current = { w, h };
          drawRef.current();
        });
      });
      obs.observe(wrap);
      return () => {
        obs.disconnect();
        if (resizeRafRef.current !== null) {
          window.cancelAnimationFrame(resizeRafRef.current);
          resizeRafRef.current = null;
        }
      };
    }, []);

    // Clear persistent measurements only when switching to a different footprint
    const fpIdentity = footprint ? `${footprint.name}\0${footprint.sourceKind}` : "";
    useEffect(() => {
      activeStartRef.current = null;
      measureSnapRef.current = null;
      nextMeasureIdRef.current = 1;
      prevMeasureCountRef.current = 0;
      setMeasurements([]);
      setShowMeasures(true);
      setHoveredMeasureId(null);
      setActiveStartLabel(null);
      setLiveMeasureEnd(null);
    }, [fpIdentity]);

    // Exiting measureMode only drops in-progress start/cursor snap, preserving recorded measurements
    useEffect(() => {
      if (!measureMode) {
        activeStartRef.current = null;
        measureSnapRef.current = null;
        shiftHeldRef.current = false;
        setActiveStartLabel(null);
        setLiveMeasureEnd(null);
        if (calibration.stage !== "fp1" && calibration.stage !== "fp2") {
          snapPinRef.current = null;
        }
        drawRef.current();
      }
    }, [measureMode, calibration.stage]);

    // Recompute snap live when Shift is pressed/released during measureMode
    useEffect(() => {
      if (!measureMode) return;
      const syncShift = (e: KeyboardEvent) => {
        if (e.shiftKey === shiftHeldRef.current) return;
        shiftHeldRef.current = e.shiftKey;
        const cur = lastCursorScreenRef.current;
        if (!cur.inside) return;
        const [wx, wy] = toWorld(cur.sx, cur.sy);
        const snap = findMeasureSnap(
          snapIndexRef.current,
          snapFilterRef.current,
          cur.sx,
          cur.sy,
          wx,
          wy,
          viewRef.current.scale,
          toScreen,
          activeStartRef.current?.pt ?? null,
          shiftHeldRef.current
        );
        measureSnapRef.current = snap;
        if (activeStartRef.current) {
          setLiveMeasureEnd({ p1: activeStartRef.current.pt, p2: snap ? [snap.x, snap.y] : [wx, wy] });
        }
        drawRef.current();
      };
      window.addEventListener("keydown", syncShift);
      window.addEventListener("keyup", syncShift);
      return () => {
        window.removeEventListener("keydown", syncShift);
        window.removeEventListener("keyup", syncShift);
      };
    }, [measureMode, toScreen, toWorld]);

    // Auto-scroll records list to newest entry when a measurement is added
    useEffect(() => {
      if (measurements.length > prevMeasureCountRef.current && !recordsCollapsed) {
        recordsScrollEndRef.current?.scrollIntoView({ block: "nearest" });
      }
      prevMeasureCountRef.current = measurements.length;
    }, [measurements.length, recordsCollapsed]);

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      };
    }, []);

    const findPinAt = (wx: number, wy: number): CompiledPin | null => {
      if (!footprint) return null;
      const tol = 3 / viewRef.current.scale;
      for (const pin of footprint.hitOrder) {
        const lx = wx - pin.x;
        const ly = wy - pin.y;
        if (lx < pin.bb[0] - tol || lx > pin.bb[2] + tol || ly < pin.bb[1] - tol || ly > pin.bb[3] + tol) continue;
        const gid = pin.et || pin.eb || pin.smt || pin.smb;
        if (!gid) continue;
        const geom = footprint.geoms[gid];
        if (!geom) continue;
        for (const poly of geom.polys) {
          if (pointInPoly(lx, ly, poly)) return pin;
        }
      }
      return null;
    };

    const findSnapPin = (sx: number, sy: number): CompiledPin | null => {
      if (!footprint) return null;
      let best: CompiledPin | null = null;
      let bestD = 15;
      for (const pin of footprint.pins) {
        const [px, py] = toScreen(pin.x, pin.y);
        const d = Math.hypot(px - sx, py - sy);
        if (d < bestD) {
          bestD = d;
          best = pin;
        }
      }
      return best;
    };

    const getTextScreenRect = (
      xMm: number,
      yMm: number,
      text: string,
      hMm: number,
      rotDeg: number,
      justify: string,
      mirrored: boolean,
      strokes?: Point2[][]
    ): { x0: number; y0: number; x1: number; y1: number } => {
      let sx0 = Infinity;
      let sy0 = Infinity;
      let sx1 = -Infinity;
      let sy1 = -Infinity;
      const addPt = (wx: number, wy: number) => {
        const [px, py] = toScreen(wx, wy);
        if (px < sx0) sx0 = px;
        if (py < sy0) sy0 = py;
        if (px > sx1) sx1 = px;
        if (py > sy1) sy1 = py;
      };
      if (strokes && strokes.length > 0) {
        for (const line of strokes) {
          for (const pt of line) addPt(pt[0], pt[1]);
        }
      } else {
        const safeH = Math.max(0.25, hMm || 1.0);
        const wMm = Math.max(safeH * 0.9, (text.length || 1) * safeH * 0.68);
        const ju = (justify || "LEFT").toUpperCase();
        const lx0 = ju.startsWith("C") ? -wMm / 2 : ju.startsWith("R") ? -wMm : 0;
        const lx1 = lx0 + wMm;
        const rad = ((rotDeg || 0) * Math.PI) / 180;
        const cr = Math.cos(rad);
        const sr = Math.sin(rad);
        for (const [cx0, cy0] of [
          [lx0, 0],
          [lx1, 0],
          [lx1, safeH],
          [lx0, safeH]
        ] as Point2[]) {
          const mx = mirrored ? -cx0 : cx0;
          addPt(xMm + mx * cr - cy0 * sr, yMm + mx * sr + cy0 * cr);
        }
      }
      if (!Number.isFinite(sx0)) {
        const [px, py] = toScreen(xMm, yMm);
        return { x0: px - 14, y0: py - 10, x1: px + 14, y1: py + 10 };
      }
      return { x0: sx0, y0: sy0, x1: sx1, y1: sy1 };
    };

    const isPointInDraftTextBox = (sx: number, sy: number): boolean => {
      if (!liveTextDraft || !footprint) return false;
      const tb = footprint.textBlocks.find((b) => b.id === liveTextDraft.textBlock);
      const origTx =
        liveTextDraft.sourceIdx !== null ? footprint.texts[liveTextDraft.sourceIdx] : undefined;
      const hMm = tb && tb.h > 0.05 ? tb.h : origTx?.h || 1.0;
      const canReuse =
        origTx &&
        origTx.strokes.length > 0 &&
        liveTextDraft.text === origTx.text &&
        liveTextDraft.textBlock === origTx.tb &&
        Math.abs(liveTextDraft.rotation - origTx.r) < 0.1 &&
        liveTextDraft.mirrored === origTx.m &&
        (liveTextDraft.justify || "LEFT").toUpperCase() === (origTx.j || "LEFT").toUpperCase();
      const strokes = canReuse
        ? origTx.strokes.map((ln) =>
            ln.map(([px, py]): Point2 => [px + (liveTextDraft.xMm - origTx.x), py + (liveTextDraft.yMm - origTx.y)])
          )
        : undefined;
      const box = getTextScreenRect(
        liveTextDraft.xMm,
        liveTextDraft.yMm,
        liveTextDraft.text || "T",
        hMm,
        liveTextDraft.rotation,
        liveTextDraft.justify,
        liveTextDraft.mirrored,
        strokes
      );
      const pad = 10;
      return sx >= box.x0 - pad && sx <= box.x1 + pad && sy >= box.y0 - pad && sy <= box.y1 + pad;
    };

    const findTextAt = (sx: number, sy: number): CompiledText | null => {
      if (!footprint || !layerVis.text) return null;
      let best: CompiledText | null = null;
      let bestArea = Infinity;
      const pad = 7;
      for (const tx of footprint.texts) {
        const pending = (pendingTexts || []).find(
          (te) =>
            te.op === "update" &&
            te.origText === tx.text &&
            (te.origLayer || te.layer).toUpperCase() === tx.lyName.toUpperCase() &&
            Math.hypot(te.origXMm - tx.x, te.origYMm - tx.y) < 0.08
        );
        const box = pending
          ? (() => {
              const tb = footprint.textBlocks.find((b) => b.id === pending.textBlock);
              const hMm = tb && tb.h > 0.05 ? tb.h : tx.h || 1.0;
              return getTextScreenRect(
                pending.xMm,
                pending.yMm,
                pending.text || "T",
                hMm,
                pending.rotation,
                pending.justify,
                pending.mirrored
              );
            })()
          : getTextScreenRect(tx.x, tx.y, tx.text, tx.h, tx.r, tx.j, tx.m, tx.strokes);
        if (sx >= box.x0 - pad && sx <= box.x1 + pad && sy >= box.y0 - pad && sy <= box.y1 + pad) {
          const area = Math.max(1, (box.x1 - box.x0) * (box.y1 - box.y0));
          if (area < bestArea) {
            bestArea = area;
            best = tx;
          }
        }
      }
      return best;
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.setPointerCapture(e.pointerId);
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointersRef.current.size === 2) {
        dragRef.current.active = false;
        const [a, b] = [...pointersRef.current.values()];
        pinchRef.current = { dist0: Math.hypot(b.x - a.x, b.y - a.y), scale0: viewRef.current.scale };
        return;
      }
      if (e.button === 2 && measureMode) {
        if (activeStartRef.current) {
          activeStartRef.current = null;
          setActiveStartLabel(null);
          setLiveMeasureEnd(null);
          draw();
        } else {
          setMeasurements((prev) => {
            if (prev.length === 0) return prev;
            const next = prev.slice(0, -1);
            if (next.length === 0) nextMeasureIdRef.current = 1;
            return next;
          });
        }
        return;
      }
      if (e.button === 0 || e.button === 1) {
        const rect = e.currentTarget.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const canDragText =
          e.button === 0 &&
          mode !== "diff" &&
          !measureMode &&
          calibration.stage === "idle" &&
          Boolean(textDragEnabled) &&
          Boolean(liveTextDraft) &&
          isPointInDraftTextBox(sx, sy);

        if (canDragText && liveTextDraft) {
          dragRef.current = {
            active: true,
            moved: false,
            kind: "text",
            startX: e.clientX,
            startY: e.clientY,
            origCx: liveTextDraft.xMm,
            origCy: liveTextDraft.yMm,
            curX: liveTextDraft.xMm,
            curY: liveTextDraft.yMm
          };
          return;
        }

        const moveOv =
          mode === "overlay" &&
          overlay &&
          calibration.stage === "idle" &&
          !measureMode &&
          e.button === 0 &&
          (moveOverlayActive || e.shiftKey);
        dragRef.current = {
          active: true,
          moved: false,
          kind: moveOv ? "overlay" : "pan",
          startX: e.clientX,
          startY: e.clientY,
          origCx: moveOv && overlay ? overlay.centerX : viewRef.current.cx,
          origCy: moveOv && overlay ? overlay.centerY : viewRef.current.cy,
          curX: 0,
          curY: 0
        };
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (pointersRef.current.has(e.pointerId)) {
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (pointersRef.current.size === 2 && pinchRef.current.dist0 > 0) {
        const [a, b] = [...pointersRef.current.values()];
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        const mx = (a.x + b.x) / 2 - rect.left;
        const my = (a.y + b.y) / 2 - rect.top;
        const v = viewRef.current;
        const next = Math.max(1.5, Math.min(2400, pinchRef.current.scale0 * (d / pinchRef.current.dist0)));
        const ratio = next / v.scale;
        viewRef.current = { scale: next, cx: mx - (mx - v.cx) * ratio, cy: my - (my - v.cy) * ratio };
        userInteractedRef.current = true;
        draw();
        return;
      }

      const [wx, wy] = toWorld(sx, sy);
      hoverWorldRef.current = { x: wx, y: wy, inside: true };
      lastCursorScreenRef.current = { sx, sy, inside: true };
      shiftHeldRef.current = e.shiftKey;
      setCoordText(`X: ${fmtDim(wx, unit)}  Y: ${fmtDim(wy, unit)} ${unit}`);

      if (dragRef.current.active) {
        const dx = e.clientX - dragRef.current.startX;
        const dy = e.clientY - dragRef.current.startY;
        if (Math.hypot(dx, dy) > 3) dragRef.current.moved = true;
        if (dragRef.current.moved) {
          if (dragRef.current.kind === "text") {
            const sc = viewRef.current.scale;
            let dWx = ((flipX ? -1 : 1) * dx) / sc;
            let dWy = -dy / sc;
            if (e.shiftKey) {
              if (Math.abs(dWx) >= Math.abs(dWy)) dWy = 0;
              else dWx = 0;
            }
            const stepMm = unit === "mil" ? 0.5 * 0.0254 : 0.01;
            const nx = Math.round((dragRef.current.origCx + dWx) / stepMm) * stepMm;
            const ny = Math.round((dragRef.current.origCy + dWy) / stepMm) * stepMm;
            dragRef.current.curX = nx;
            dragRef.current.curY = ny;
            onMoveTextDraft?.(nx, ny, false);
          } else if (dragRef.current.kind === "overlay") {
            const sc = viewRef.current.scale;
            const dWx = ((flipX ? -1 : 1) * dx) / sc;
            const dWy = -dy / sc;
            const nextCx = dragRef.current.origCx + dWx;
            const nextCy = dragRef.current.origCy + dWy;
            onOverlayChange((prev) => (prev ? { ...prev, centerX: nextCx, centerY: nextCy } : null));
          } else {
            viewRef.current.cx = dragRef.current.origCx + dx;
            viewRef.current.cy = dragRef.current.origCy + dy;
            userInteractedRef.current = true;
            draw();
          }
          return;
        }
      }

      if (measureMode) {
        const snap = findMeasureSnap(
          snapIndex,
          snapFilter,
          sx,
          sy,
          wx,
          wy,
          viewRef.current.scale,
          toScreen,
          activeStartRef.current?.pt ?? null,
          e.shiftKey
        );
        measureSnapRef.current = snap;
        if (activeStartRef.current) {
          const p2: Point2 = snap ? [snap.x, snap.y] : [wx, wy];
          setLiveMeasureEnd({ p1: activeStartRef.current.pt, p2 });
        }
        draw();
      } else if (mode === "overlay" && (calibration.stage === "fp1" || calibration.stage === "fp2")) {
        snapPinRef.current = findSnapPin(sx, sy);
        draw();
      } else if (mode !== "diff") {
        const overDraft = Boolean(textDragEnabled && liveTextDraft && isPointInDraftTextBox(sx, sy));
        if (overDraft !== hoveringDraggableText) {
          setHoveringDraggableText(overDraft);
        }
        const hit = overDraft ? null : findPinAt(wx, wy);
        if (hit !== hoverPinRef.current) {
          hoverPinRef.current = hit;
          setHoverBadge(hit);
          onHoverPin(hit);
          draw();
        }
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      pointersRef.current.delete(e.pointerId);
      const wasTextDrag = dragRef.current.active && dragRef.current.moved && dragRef.current.kind === "text";
      const textFinalX = dragRef.current.curX;
      const textFinalY = dragRef.current.curY;
      const wasClick = dragRef.current.active && !dragRef.current.moved && e.button === 0;
      dragRef.current.active = false;
      if (wasTextDrag) {
        onMoveTextDraft?.(textFinalX, textFinalY, true);
        return;
      }
      if (!wasClick) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const [wx, wy] = toWorld(sx, sy);

      if (mode === "overlay" && overlay && calibration.stage !== "idle") {
        if (calibration.stage === "img1") {
          onCalibrationChange({ stage: "img2", imgPts: [worldToImageLocal(overlay, wx, wy)], fpPts: [] });
          return;
        }
        if (calibration.stage === "img2" && calibration.imgPts.length === 1) {
          onCalibrationChange({
            stage: "fp1",
            imgPts: [calibration.imgPts[0], worldToImageLocal(overlay, wx, wy)],
            fpPts: []
          });
          return;
        }
        const sp = findSnapPin(sx, sy);
        const pt: Point2 = sp ? [sp.x, sp.y] : [wx, wy];
        if (calibration.stage === "fp1" && calibration.imgPts.length === 2) {
          onCalibrationChange({ stage: "fp2", imgPts: calibration.imgPts, fpPts: [pt] });
          return;
        }
        if (calibration.stage === "fp2" && calibration.imgPts.length === 2 && calibration.fpPts.length === 1) {
          onCompletePinCalibration(
            [calibration.imgPts[0], calibration.imgPts[1]],
            [calibration.fpPts[0], pt]
          );
          return;
        }
      }

      if (measureMode) {
        const snap = findMeasureSnap(
          snapIndex,
          snapFilter,
          sx,
          sy,
          wx,
          wy,
          viewRef.current.scale,
          toScreen,
          activeStartRef.current?.pt ?? null,
          e.shiftKey
        );
        const pt: Point2 = snap ? [snap.x, snap.y] : [wx, wy];
        const snapLabel = snap ? snap.label : "自由点";
        if (!activeStartRef.current) {
          activeStartRef.current = { pt, label: snapLabel };
          setActiveStartLabel(snapLabel);
          setLiveMeasureEnd(null);
          measureSnapRef.current = snap;
          draw();
        } else {
          const start = activeStartRef.current;
          const dx = Math.abs(pt[0] - start.pt[0]);
          const dy = Math.abs(pt[1] - start.pt[1]);
          const dist = Math.hypot(dx, dy);
          if (dist >= 1e-4) {
            const id = nextMeasureIdRef.current++;
            const rec: MeasurementRecord = {
              id,
              p1: start.pt,
              p2: pt,
              snap1Label: start.label,
              snap2Label: snapLabel,
              dx,
              dy,
              dist,
              colorIdx: id - 1
            };
            setMeasurements((prev) => [...prev, rec]);
            setShowMeasures(true);
          }
          activeStartRef.current = null;
          setActiveStartLabel(null);
          setLiveMeasureEnd(null);
          measureSnapRef.current = findMeasureSnap(
            snapIndex,
            snapFilter,
            sx,
            sy,
            wx,
            wy,
            viewRef.current.scale,
            toScreen,
            null,
            e.shiftKey
          );
          draw();
        }
        return;
      }

      if (mode !== "diff") {
        if (liveTextDraft && isPointInDraftTextBox(sx, sy)) {
          return;
        }
        const hitPin = findPinAt(wx, wy);
        const hitText = findTextAt(sx, sy);
        if (hitText && (!hitPin || selectedTextIdx !== null)) {
          onSelectText?.(hitText.idx);
          onSelectPin(null);
          return;
        }
        if (hitPin) {
          onSelectPin(hitPin);
          if (liveTextDraft?.sourceIdx !== null) {
            onSelectText?.(null);
          }
          return;
        }
        onSelectPin(null);
        if (liveTextDraft?.sourceIdx !== null) {
          onSelectText?.(null);
        }
      }
    };

    const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const v = viewRef.current;
      const next = Math.max(1.5, Math.min(2400, v.scale * factor));
      const ratio = next / v.scale;
      viewRef.current = { scale: next, cx: mx - (mx - v.cx) * ratio, cy: my - (my - v.cy) * ratio };
      userInteractedRef.current = true;
      draw();
    };

    const calibPrompt =
      calibration.stage === "img1"
        ? "校准 1/4：点击规格书截图上的第 1 个参考点"
        : calibration.stage === "img2"
          ? "校准 2/4：点击规格书截图上的第 2 个参考点"
          : calibration.stage === "fp1"
            ? "校准 3/4：点击封装上对应的第 1 个焊盘中心（或在右侧直接输入距离标定）"
            : calibration.stage === "fp2"
              ? "校准 4/4：点击封装上对应的第 2 个焊盘中心完成对齐"
              : "";

    const cursorClass =
      calibration.stage !== "idle" || measureMode
        ? "cursor-crosshair"
        : hoveringDraggableText || (mode === "overlay" && overlay && moveOverlayActive)
          ? "cursor-move"
          : "cursor-grab active:cursor-grabbing";

    return (
      <div
        ref={wrapRef}
        className={cn(
          "relative h-full w-full min-h-[260px] overflow-hidden",
          isDragOver && "ring-2 ring-primary ring-inset"
        )}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            setIsDragOver(true);
          }
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOver(false);
          const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/"));
          if (file) onDropOverlayFile(file);
        }}
      >
        <canvas
          ref={canvasRef}
          className={cn("block h-full w-full touch-none", cursorClass)}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            hoverWorldRef.current.inside = false;
            lastCursorScreenRef.current.inside = false;
            let dirty = false;
            if (hoverPinRef.current) {
              hoverPinRef.current = null;
              setHoverBadge(null);
              onHoverPin(null);
              dirty = true;
            }
            if (measureSnapRef.current) {
              measureSnapRef.current = null;
              dirty = true;
            }
            if (activeStartRef.current) {
              setLiveMeasureEnd(null);
              dirty = true;
            }
            if (dirty) draw();
          }}
          onWheel={handleWheel}
          onContextMenu={(e) => {
            if (measureMode) e.preventDefault();
          }}
        />

        {/* Loading overlay */}
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center bg-background/80 p-4">
            <div
              className={cn(
                "w-[min(276px,100%)] space-y-2 border border-border bg-card px-3.5 py-3 text-xs shadow-sm",
                SHADCN_PANEL_RADIUS
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <IconPlaceholder
                    lucide="Loader2"
                    hugeicons="Loading03Icon"
                    remixicon="RiLoader4Line"
                    className="size-3.5 shrink-0 animate-spin text-primary"
                  />
                  <span className="truncate font-mono font-medium text-foreground">
                    {loadingTargetName || "正在解析封装"}
                  </span>
                </div>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {(loadingElapsedMs / 1000).toFixed(1)}s
                </span>
              </div>
              <Progress value={loadingProgress} className="h-1.5 w-full" />
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate">
                  {loadingEngineMode === "warming"
                    ? "正在等待后台无头引擎启动..."
                    : loadingElapsedMs < 450
                      ? loadingLabel || "正在通过 Allegro 解析封装..."
                      : loadingElapsedMs < 1500
                        ? "正在提取焊盘、丝印与图形几何..."
                        : "正在生成 2D 几何并写入本地缓存..."}
                </span>
                <span className="shrink-0 font-mono tabular-nums">{loadingProgress}%</span>
              </div>
            </div>
          </div>
        )}

        {/* Empty / Error state */}
        {!loading && !footprint && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
            <IconPlaceholder
              lucide={errorText ? "AlertTriangle" : "CircuitBoard"}
              hugeicons={errorText ? "Alert02Icon" : "ChipIcon"}
              remixicon={errorText ? "RiAlertLine" : "RiCpuLine"}
              className={cn("size-8", errorText ? "text-destructive" : "opacity-40")}
            />
            <div className="max-w-sm break-words">
              {errorText || "从封装库选择任意封装查看 2D 几何（支持滚轮缩放、拖拽平移、测距、Datasheet 叠图与 Visual Diff）"}
            </div>
          </div>
        )}

        {/* Calibration HUD */}
        {calibPrompt && (
          <div
            className={cn(
              "absolute top-2.5 left-1/2 z-10 flex max-w-[92%] -translate-x-1/2 items-center gap-2 border border-primary/50 bg-card/95 px-3 py-1.5 text-xs shadow-sm",
              SHADCN_PANEL_RADIUS
            )}
          >
            <span className="truncate font-medium text-foreground">{calibPrompt}</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="px-1.5 text-[11px]"
              onClick={() => onCalibrationChange({ stage: "idle", imgPts: [], fpPts: [] })}
            >
              取消
            </Button>
          </div>
        )}

        {/* Measure HUD */}
        {!calibPrompt && measureMode && (
          <div
            className={cn(
              "absolute top-2.5 left-1/2 z-10 flex max-w-[calc(100%-20px)] -translate-x-1/2 flex-col gap-1 border border-border bg-card/95 px-2.5 py-1.5 text-xs shadow-sm",
              SHADCN_PANEL_RADIUS
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-[11px] tabular-nums text-foreground">
                {liveMeasureEnd
                  ? (() => {
                      const dx = Math.abs(liveMeasureEnd.p2[0] - liveMeasureEnd.p1[0]);
                      const dy = Math.abs(liveMeasureEnd.p2[1] - liveMeasureEnd.p1[1]);
                      const d = Math.hypot(dx, dy);
                      return `D=${fmtDim(d, unit)} ${unit} (ΔX ${fmtDim(dx, unit)}, ΔY ${fmtDim(dy, unit)})`;
                    })()
                  : activeStartLabel
                    ? `起点: ${activeStartLabel} · 点击终点 (Shift 正交)`
                    : "点击起点测距 · 支持多点吸附 · 右键撤销"}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                {activeStartLabel ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="px-1.5 font-sans text-[11px]"
                    title="取消当前起点 (右键 / Esc)"
                    onClick={() => {
                      activeStartRef.current = null;
                      setActiveStartLabel(null);
                      setLiveMeasureEnd(null);
                      draw();
                    }}
                  >
                    取消起点
                  </Button>
                ) : (
                  measurements.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="gap-1 px-1.5 font-sans text-[11px]"
                      title="撤销上一条测量记录 (右键)"
                      onClick={() => {
                        setMeasurements((prev) => {
                          if (prev.length === 0) return prev;
                          const next = prev.slice(0, -1);
                          if (next.length === 0) nextMeasureIdRef.current = 1;
                          return next;
                        });
                      }}
                    >
                      <IconPlaceholder
                        lucide="Undo2"
                        hugeicons="Undo02Icon"
                        remixicon="RiArrowGoBackLine"
                        className="size-3"
                      />
                      撤销
                    </Button>
                  )
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="px-1.5 font-sans text-[11px]"
                  title="退出测距模式，保留画布上的测量记录 (Esc)"
                  onClick={() => onMeasureModeChange(false)}
                >
                  退出
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-1">
              <span className="text-[10px] text-muted-foreground">吸附</span>
              {(
                [
                  ["center", "中心", "吸附焊盘中心、偏移孔心与原点 (0,0)"],
                  ["padEdge", "边角", "吸附焊盘角点、边中点、焊盘边缘垂足与钻孔/槽孔边缘"],
                  ["geom", "图形", "吸附可见层丝印/装配/占位等端点、中点、圆心与边缘"]
                ] as const
              ).map(([key, label, tip]) => {
                const on = snapFilter[key];
                return (
                  <button
                    key={key}
                    type="button"
                    title={tip}
                    onClick={() => setSnapFilter((prev) => ({ ...prev, [key]: !prev[key] }))}
                    className={cn(
                      "inline-flex h-4.5 cursor-pointer items-center border px-1.5 text-[10px] font-medium transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      on
                        ? "border-primary/40 bg-primary/12 text-primary"
                        : "border-border/70 bg-transparent text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {label}
                  </button>
                );
              })}
              <span className="ml-auto hidden pl-1 text-[10px] text-muted-foreground sm:inline">
                Shift 正交
              </span>
            </div>
          </div>
        )}

        {/* Persistent Measurement Records Floating Card (above bottom-left scale bar) */}
        {measurements.length > 0 && (
          <div
            className={cn(
              "absolute bottom-10 left-2.5 z-10 overflow-hidden border border-border bg-card/95 shadow-sm",
              recordsCollapsed ? "w-auto" : "w-[min(288px,calc(100%-20px))]",
              SHADCN_PANEL_RADIUS
            )}
          >
            <div
              className={cn(
                "flex items-center justify-between gap-1.5 px-2 py-1",
                !recordsCollapsed && "border-b border-border/70"
              )}
            >
              <button
                type="button"
                className="flex min-w-0 cursor-pointer items-center gap-1.5 text-[11px] font-medium text-foreground"
                title={recordsCollapsed ? "展开测量记录" : "收起测量记录"}
                onClick={() => setRecordsCollapsed((v) => !v)}
              >
                <IconPlaceholder
                  lucide="Ruler"
                  hugeicons="RulerIcon"
                  remixicon="RiRulerLine"
                  className="size-3 shrink-0 text-primary"
                />
                <span className="truncate">测量记录</span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                  ({measurements.length})
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  title={showMeasures ? "隐藏画布测量标注" : "显示画布测量标注"}
                  onClick={() => setShowMeasures((v) => !v)}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center transition-colors hover:bg-muted",
                    SHADCN_CONTROL_RADIUS,
                    showMeasures ? "text-foreground" : "text-muted-foreground"
                  )}
                >
                  <IconPlaceholder
                    lucide={showMeasures ? "Eye" : "EyeOff"}
                    hugeicons={showMeasures ? "ViewIcon" : "ViewOffIcon"}
                    remixicon={showMeasures ? "RiEyeLine" : "RiEyeOffLine"}
                    className="size-3"
                  />
                </button>
                <button
                  type="button"
                  title="清空全部测量记录"
                  onClick={() => {
                    setMeasurements([]);
                    setHoveredMeasureId(null);
                    nextMeasureIdRef.current = 1;
                  }}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-destructive",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <IconPlaceholder
                    lucide="Trash2"
                    hugeicons="Delete02Icon"
                    remixicon="RiDeleteBinLine"
                    className="size-3"
                  />
                </button>
                <button
                  type="button"
                  title={recordsCollapsed ? "展开记录列表" : "收起记录列表"}
                  onClick={() => setRecordsCollapsed((v) => !v)}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <IconPlaceholder
                    lucide={recordsCollapsed ? "ChevronUp" : "ChevronDown"}
                    hugeicons={recordsCollapsed ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                    remixicon={recordsCollapsed ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                    className="size-3"
                  />
                </button>
              </div>
            </div>
            {!recordsCollapsed && (
              <ScrollArea viewportClassName="max-h-36 [&>div]:!block [&>div]:!w-full [&>div]:!min-w-0">
                <div className="space-y-0.5 p-1">
                  {measurements.map((m) => {
                    const color = getMeasureColor(m.colorIdx, isDark);
                    const isHovered = hoveredMeasureId === m.id;
                    const isCopied = copiedMeasureId === m.id;
                    const copyPayload = `#${m.id} D=${fmtDim(m.dist, unit)} ${unit} (ΔX=${fmtDim(m.dx, unit)}, ΔY=${fmtDim(m.dy, unit)}) [${m.snap1Label} → ${m.snap2Label}]`;
                    return (
                      <div
                        key={m.id}
                        onMouseEnter={() => setHoveredMeasureId(m.id)}
                        onMouseLeave={() => setHoveredMeasureId((prev) => (prev === m.id ? null : prev))}
                        onClick={() =>
                          focusPoint(
                            (m.p1[0] + m.p2[0]) / 2,
                            (m.p1[1] + m.p2[1]) / 2,
                            Math.max(m.dist * 2.4, 1.8)
                          )
                        }
                        title={`点击居中定位 · ${copyPayload}`}
                        className={cn(
                          "group flex cursor-pointer items-center gap-1.5 px-1.5 py-1 transition-colors",
                          SHADCN_ITEM_RADIUS,
                          isHovered ? "bg-muted/90" : "hover:bg-muted/60"
                        )}
                      >
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: color }}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-1.5 font-mono text-[11px] tabular-nums">
                            <span className="shrink-0 text-[10px] text-muted-foreground">#{m.id}</span>
                            <span className="font-semibold text-foreground">
                              {fmtDim(m.dist, unit)} {unit}
                            </span>
                            <span className="truncate text-[10px] text-muted-foreground">
                              ΔX {fmtDim(m.dx, unit)} · ΔY {fmtDim(m.dy, unit)}
                            </span>
                          </div>
                          <div className="truncate text-[10px] text-muted-foreground">
                            {m.snap1Label} → {m.snap2Label}
                          </div>
                        </div>
                        <div
                          className="flex shrink-0 items-center gap-0.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            title="复制此条测量结果"
                            onClick={() => {
                              void navigator.clipboard?.writeText(copyPayload);
                              setCopiedMeasureId(m.id);
                              if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                              copyTimerRef.current = window.setTimeout(() => {
                                setCopiedMeasureId((cur) => (cur === m.id ? null : cur));
                              }, 1200);
                            }}
                            className={cn(
                              "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
                              SHADCN_CONTROL_RADIUS,
                              isCopied && "text-emerald-600 dark:text-emerald-400"
                            )}
                          >
                            <IconPlaceholder
                              lucide={isCopied ? "Check" : "Copy"}
                              hugeicons={isCopied ? "Tick02Icon" : "Copy01Icon"}
                              remixicon={isCopied ? "RiCheckLine" : "RiFileCopyLine"}
                              className="size-3"
                            />
                          </button>
                          <button
                            type="button"
                            title="删除此条记录"
                            onClick={() => {
                              setHoveredMeasureId((prev) => (prev === m.id ? null : prev));
                              setMeasurements((prev) => {
                                const next = prev.filter((item) => item.id !== m.id);
                                if (next.length === 0) nextMeasureIdRef.current = 1;
                                return next;
                              });
                            }}
                            className={cn(
                              "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-background hover:text-destructive",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                              className="size-3"
                            />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  <div ref={recordsScrollEndRef} />
                </div>
              </ScrollArea>
            )}
          </div>
        )}

        {/* Hover Pin Tooltip */}
        {hoverBadge && !measureMode && calibration.stage === "idle" && mode !== "diff" && (
          <div
            className={cn(
              "pointer-events-none absolute top-2.5 left-2.5 border border-border bg-card/92 px-2.5 py-1.5 font-mono text-[11px] tabular-nums shadow-sm",
              SHADCN_PANEL_RADIUS
            )}
          >
            <div className="font-semibold text-foreground">
              Pin {hoverBadge.num || "MECH"}{" "}
              <span className="font-normal text-muted-foreground">
                {hoverBadge.th ? "PTH" : "SMD"}
                {hoverBadge.hole
                  ? ` · 孔 ${fmtDim(hoverBadge.hole.w, unit, 2)}×${fmtDim(hoverBadge.hole.h, unit, 2)}`
                  : ""}
              </span>
            </div>
            <div className="text-muted-foreground">{hoverBadge.ps}</div>
          </div>
        )}

        {/* Diff legend */}
        {mode === "diff" && footprint && compareFootprint && (
          <div
            className={cn(
              "pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-2.5 border border-border bg-card/92 px-2.5 py-1 text-[11px] shadow-sm",
              SHADCN_PANEL_RADIUS
            )}
          >
            <span className="flex items-center gap-1 font-mono">
              <span className="size-2.5 rounded-xs bg-red-400" />A: {footprint.name}
            </span>
            <span className="flex items-center gap-1 font-mono">
              <span className="size-2.5 rounded-xs bg-cyan-400" />B: {compareFootprint.name}
            </span>
            <span className="flex items-center gap-1">
              <span className="size-2.5 rounded-xs border border-amber-400 bg-transparent" />位移/变更
            </span>
          </div>
        )}

        {/* Bottom-left Scale Bar */}
        <div
          className={cn(
            "pointer-events-none absolute bottom-2.5 left-2.5 flex items-center gap-2 border border-border/80 bg-card/90 px-2 py-0.5 font-mono text-[11px] tabular-nums",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <span
            className="inline-block h-1.5 border-x-2 border-b-2 border-foreground"
            style={{ width: `${scaleInfo.px}px` }}
          />
          <span>{scaleInfo.label}</span>
        </div>

        {/* Bottom-right Coordinate Readout */}
        <div
          className={cn(
            "pointer-events-none absolute right-2.5 bottom-2.5 flex items-center gap-2.5 border border-border/80 bg-card/90 px-2 py-0.5 font-mono text-[11px] tabular-nums",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <span>{coordText}</span>
          <span className="hidden sm:inline text-muted-foreground">{scaleInfo.zoomPct}%</span>
        </div>
      </div>
    );
  }
);
