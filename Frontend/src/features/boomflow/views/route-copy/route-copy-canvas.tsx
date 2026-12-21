import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState
} from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SHADCN_CONTROL_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  RouteCopyPreviewPad,
  RouteCopyPreviewResult
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

export interface RouteCopyCanvasHandle {
  fitPreview: () => void;
  fitBoard: () => void;
  zoomBy: (factor: number) => void;
}

interface RouteCopyCanvasProps {
  preview: RouteCopyPreviewResult | null;
  isDark: boolean;
  unit: "mm" | "mil";
  selectedNet: string | null;
  canExtract: boolean;
  extracting: boolean;
  extractLabel: string;
  onExtract: () => void;
  onSelectNet?: (net: string | null) => void;
  onDragDeltaMm: (dxMm: number, dyMm: number) => void;
  onUnitChange: (unit: "mm" | "mil") => void;
}

interface CameraState {
  cx: number;
  cy: number;
  scale: number; // px per mm
}

function fmtDim(mm: number, unit: "mm" | "mil"): string {
  if (unit === "mil") {
    return `${(mm / 0.0254).toFixed(1)} mil`;
  }
  return `${mm.toFixed(3)} mm`;
}

export const RouteCopyCanvas = memo(
  forwardRef<RouteCopyCanvasHandle, RouteCopyCanvasProps>(function RouteCopyCanvas(
    {
      preview,
      isDark,
      unit,
      selectedNet,
      canExtract,
      extracting,
      extractLabel,
      onExtract,
      onSelectNet,
      onDragDeltaMm,
      onUnitChange
    },
    ref
  ) {
    const { t } = useTranslation("route-copy");
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const cameraRef = useRef<CameraState>({ cx: 0, cy: 0, scale: 8 });
    const hasAutoFittedRef = useRef(false);

    const [interactMode, setInteractMode] = useState<"drag" | "pan">("drag");
    const [showRefTracks, setShowRefTracks] = useState(true);
    const [showPads, setShowPads] = useState(true);
    const [showComps, setShowComps] = useState(true);
    const [hoveredPad, setHoveredPad] = useState<RouteCopyPreviewPad | null>(null);
    const [liveDragMm, setLiveDragMm] = useState<[number, number] | null>(null);

    const liveDragRef = useRef<[number, number] | null>(null);
    const dragGestureRef = useRef<{
      kind: "pan" | "route";
      startClientX: number;
      startClientY: number;
      startCamCx: number;
      startCamCy: number;
      moved: boolean;
    } | null>(null);

    const fitBbox = useCallback((bb: [number, number, number, number]) => {
      const el = containerRef.current;
      if (!el) return;
      const w = Math.max(120, el.clientWidth);
      const h = Math.max(120, el.clientHeight);
      const bw = Math.max(1.0, bb[2] - bb[0]);
      const bh = Math.max(1.0, bb[3] - bb[1]);
      const pad = 0.78;
      const scale = Math.min((w * pad) / bw, (h * pad) / bh);
      cameraRef.current = {
        cx: 0.5 * (bb[0] + bb[2]),
        cy: 0.5 * (bb[1] + bb[3]),
        scale: Math.max(0.5, Math.min(400, scale))
      };
    }, []);

    const drawRef = useRef<() => void>(() => {});

    const draw = useCallback(() => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const dpr = window.devicePixelRatio || 1;
      const cssW = Math.max(1, Math.floor(container.clientWidth));
      const cssH = Math.max(1, Math.floor(container.clientHeight));
      const pxW = Math.floor(cssW * dpr);
      const pxH = Math.floor(cssH * dpr);
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = isDark ? "#0b0f17" : "#f8fafc";
      ctx.fillRect(0, 0, cssW, cssH);

      const cam = cameraRef.current;
      const toSx = (wx: number) => cssW * 0.5 + (wx - cam.cx) * cam.scale;
      const toSy = (wy: number) => cssH * 0.5 - (wy - cam.cy) * cam.scale;

      // Subtle adaptive engineering grid
      const gridStepMm =
        cam.scale > 60 ? 0.5 : cam.scale > 20 ? 1.0 : cam.scale > 6 ? 5.0 : 10.0;
      const leftW = cam.cx - (cssW * 0.5) / cam.scale;
      const rightW = cam.cx + (cssW * 0.5) / cam.scale;
      const bottomW = cam.cy - (cssH * 0.5) / cam.scale;
      const topW = cam.cy + (cssH * 0.5) / cam.scale;

      ctx.strokeStyle = isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      const gx0 = Math.floor(leftW / gridStepMm) * gridStepMm;
      for (let gx = gx0; gx <= rightW; gx += gridStepMm) {
        const sx = Math.round(toSx(gx)) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, cssH);
      }
      const gy0 = Math.floor(bottomW / gridStepMm) * gridStepMm;
      for (let gy = gy0; gy <= topW; gy += gridStepMm) {
        const sy = Math.round(toSy(gy)) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(cssW, sy);
      }
      ctx.stroke();

      if (!preview) {
        ctx.restore();
        return;
      }

      // 1. Target board outline
      const bb = preview.targetBoardBboxMm;
      const bx1 = toSx(bb[0]);
      const by1 = toSy(bb[3]);
      const bx2 = toSx(bb[2]);
      const by2 = toSy(bb[1]);
      ctx.strokeStyle = isDark ? "rgba(148,163,184,0.45)" : "rgba(71,85,105,0.45)";
      ctx.lineWidth = 1.25;
      ctx.strokeRect(bx1, by1, bx2 - bx1, by2 - by1);

      // 2. Target existing reference copper (dimmed)
      if (showRefTracks && preview.targetRefTracks.length > 0) {
        ctx.strokeStyle = isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.18)";
        ctx.lineCap = "round";
        ctx.beginPath();
        for (let i = 0; i < preview.targetRefTracks.length; i++) {
          const tr = preview.targetRefTracks[i];
          if (
            Math.max(tr.x1, tr.x2) < leftW ||
            Math.min(tr.x1, tr.x2) > rightW ||
            Math.max(tr.y1, tr.y2) < bottomW ||
            Math.min(tr.y1, tr.y2) > topW
          ) {
            continue;
          }
          ctx.moveTo(toSx(tr.x1), toSy(tr.y1));
          ctx.lineTo(toSx(tr.x2), toSy(tr.y2));
        }
        ctx.lineWidth = Math.max(0.75, 0.12 * cam.scale);
        ctx.stroke();
      }

      // 3. Target component outlines & labels
      if (showComps && preview.targetComponents.length > 0) {
        ctx.lineWidth = 1;
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (let i = 0; i < preview.targetComponents.length; i++) {
          const c = preview.targetComponents[i];
          const cb = c.bboxMm;
          if (cb[2] < leftW || cb[0] > rightW || cb[3] < bottomW || cb[1] > topW) continue;
          const x1 = toSx(cb[0]);
          const y1 = toSy(cb[3]);
          const w = toSx(cb[2]) - x1;
          const h = toSy(cb[1]) - y1;
          if (w < 2 && h < 2) continue;
          ctx.fillStyle = c.isMirrored
            ? isDark
              ? "rgba(56,189,248,0.04)"
              : "rgba(14,165,233,0.05)"
            : isDark
              ? "rgba(226,232,240,0.04)"
              : "rgba(15,23,42,0.03)";
          ctx.fillRect(x1, y1, w, h);
          ctx.strokeStyle = c.isMirrored
            ? isDark
              ? "rgba(56,189,248,0.28)"
              : "rgba(2,132,199,0.28)"
            : isDark
              ? "rgba(203,213,225,0.24)"
              : "rgba(71,85,105,0.25)";
          ctx.strokeRect(x1, y1, w, h);
          if (w > 26 && h > 14) {
            ctx.fillStyle = isDark ? "rgba(203,213,225,0.55)" : "rgba(51,65,85,0.6)";
            ctx.fillText(c.refdes, x1 + w * 0.5, y1 + h * 0.5);
          }
        }
      }

      // 4. Target board pads
      if (showPads && preview.targetPads.length > 0) {
        for (let i = 0; i < preview.targetPads.length; i++) {
          const p = preview.targetPads[i];
          if (p.xMm < leftW - 1 || p.xMm > rightW + 1 || p.yMm < bottomW - 1 || p.yMm > topW + 1) {
            continue;
          }
          const sx = toSx(p.xMm);
          const sy = toSy(p.yMm);
          const r = Math.max(1.2, p.sizeMm * 0.45 * cam.scale);
          const highlightNet = Boolean(selectedNet && p.net === selectedNet);
          ctx.fillStyle = highlightNet
            ? "#22c55e"
            : p.isThrough
              ? isDark
                ? "rgba(250,204,21,0.55)"
                : "rgba(202,138,4,0.55)"
              : p.isMirrored
                ? isDark
                  ? "rgba(56,189,248,0.42)"
                  : "rgba(2,132,199,0.42)"
                : isDark
                  ? "rgba(248,113,113,0.42)"
                  : "rgba(220,38,38,0.38)";
          ctx.beginPath();
          ctx.arc(sx, sy, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 5. Transformed Source Route Overlay (+ live drag delta)
      const [dragDx, dragDy] = liveDragRef.current ?? [0, 0];
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Draw routes
      for (let i = 0; i < preview.previewSegments.length; i++) {
        const seg = preview.previewSegments[i];
        const x1 = seg.x1 + dragDx;
        const y1 = seg.y1 + dragDy;
        const x2 = seg.x2 + dragDx;
        const y2 = seg.y2 + dragDy;
        const isSelected = Boolean(
          selectedNet && (seg.sourceNet === selectedNet || seg.targetNet === selectedNet)
        );
        const dimmed = Boolean(selectedNet && !isSelected);
        const lw = Math.max(isSelected ? 2.6 : 1.5, seg.widthMm * cam.scale);

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.22 : 0.94;
        if (seg.netStatus === "dummy") {
          ctx.strokeStyle = "#f59e0b";
          ctx.setLineDash([5, 3]);
        } else {
          ctx.strokeStyle = isSelected ? "#22c55e" : seg.colorHex || "#38bdf8";
        }
        ctx.lineWidth = lw;

        ctx.beginPath();
        if (seg.kind === "arc" && seg.radiusMm > 0) {
          const cx = seg.cx + dragDx;
          const cy = seg.cy + dragDy;
          const scx = toSx(cx);
          const scy = toSy(cy);
          const sx1 = toSx(x1);
          const sy1 = toSy(y1);
          const sx2 = toSx(x2);
          const sy2 = toSy(y2);
          const startAng = Math.atan2(sy1 - scy, sx1 - scx);
          const endAng = Math.atan2(sy2 - scy, sx2 - scx);
          const rPx = Math.max(0.5, seg.radiusMm * cam.scale);
          // Y-up clockwise maps to Canvas Y-down counter-clockwise=false
          ctx.arc(scx, scy, rPx, startAng, endAng, !seg.isClockwise);
        } else {
          ctx.moveTo(toSx(x1), toSy(y1));
          ctx.lineTo(toSx(x2), toSy(y2));
        }
        ctx.stroke();

        // Snapped endpoint indicators
        if (!dimmed && dragDx === 0 && dragDy === 0) {
          if (seg.snappedStart) {
            ctx.fillStyle = "#10b981";
            ctx.beginPath();
            ctx.arc(toSx(x1), toSy(y1), 3.2, 0, Math.PI * 2);
            ctx.fill();
          }
          if (seg.snappedEnd) {
            ctx.fillStyle = "#10b981";
            ctx.beginPath();
            ctx.arc(toSx(x2), toSy(y2), 3.2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // 6. Transformed Vias
      for (let i = 0; i < preview.previewVias.length; i++) {
        const v = preview.previewVias[i];
        const vx = toSx(v.xMm + dragDx);
        const vy = toSy(v.yMm + dragDy);
        const rOuter = Math.max(2.6, v.padMm * 0.5 * cam.scale);
        const rInner = Math.max(1.1, v.drillMm * 0.5 * cam.scale);
        const isSelected = Boolean(
          selectedNet && (v.sourceNet === selectedNet || v.targetNet === selectedNet)
        );
        const dimmed = Boolean(selectedNet && !isSelected);

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.25 : 0.96;
        ctx.fillStyle = v.hasWarning
          ? "#f43f5e"
          : v.isAutoGnd
            ? "#06b6d4"
            : v.netStatus === "dummy"
              ? "#f59e0b"
              : isSelected
                ? "#22c55e"
                : "#e2e8f0";
        ctx.beginPath();
        ctx.arc(vx, vy, rOuter, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = isDark ? "#0b0f17" : "#f8fafc";
        ctx.beginPath();
        ctx.arc(vx, vy, rInner, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Live drag bounding frame feedback
      if (dragDx !== 0 || dragDy !== 0) {
        const pb = preview.previewBboxMm;
        const px1 = toSx(pb[0] + dragDx);
        const py1 = toSy(pb[3] + dragDy);
        const px2 = toSx(pb[2] + dragDx);
        const py2 = toSy(pb[1] + dragDy);
        ctx.save();
        ctx.strokeStyle = "#38bdf8";
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1.25;
        ctx.strokeRect(px1, py1, px2 - px1, py2 - py1);
        ctx.restore();
      }

      ctx.restore();
    }, [isDark, preview, selectedNet, showComps, showPads, showRefTracks]);

    drawRef.current = draw;

    useEffect(() => {
      if (preview && !hasAutoFittedRef.current) {
        hasAutoFittedRef.current = true;
        fitBbox(preview.previewBboxMm);
      }
      if (!preview) {
        hasAutoFittedRef.current = false;
      }
      draw();
    }, [preview, draw, fitBbox]);

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      const obs = new ResizeObserver(() => drawRef.current());
      obs.observe(container);
      return () => obs.disconnect();
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        fitPreview: () => {
          if (preview) {
            fitBbox(preview.previewBboxMm);
            drawRef.current();
          }
        },
        fitBoard: () => {
          if (preview) {
            fitBbox(preview.targetBoardBboxMm);
            drawRef.current();
          }
        },
        zoomBy: (factor: number) => {
          cameraRef.current.scale = Math.max(
            0.5,
            Math.min(400, cameraRef.current.scale * factor)
          );
          drawRef.current();
        }
      }),
      [fitBbox, preview]
    );

    const screenToWorld = useCallback((clientX: number, clientY: number): [number, number] => {
      const canvas = canvasRef.current;
      if (!canvas) return [0, 0];
      const rect = canvas.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const cam = cameraRef.current;
      return [
        cam.cx + (sx - rect.width * 0.5) / cam.scale,
        cam.cy - (sy - rect.height * 0.5) / cam.scale
      ];
    }, []);

    const handleWheel = useCallback(
      (e: React.WheelEvent<HTMLCanvasElement>) => {
        e.preventDefault();
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const cam = cameraRef.current;
        const wx = cam.cx + (sx - rect.width * 0.5) / cam.scale;
        const wy = cam.cy - (sy - rect.height * 0.5) / cam.scale;
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        const nextScale = Math.max(0.5, Math.min(400, cam.scale * factor));
        cameraRef.current = {
          cx: wx - (sx - rect.width * 0.5) / nextScale,
          cy: wy + (sy - rect.height * 0.5) / nextScale,
          scale: nextScale
        };
        drawRef.current();
      },
      []
    );

    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!preview) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const isPanButton = e.button === 1 || e.button === 2 || interactMode === "pan" || e.shiftKey;
        dragGestureRef.current = {
          kind: isPanButton ? "pan" : "route",
          startClientX: e.clientX,
          startClientY: e.clientY,
          startCamCx: cameraRef.current.cx,
          startCamCy: cameraRef.current.cy,
          moved: false
        };
      },
      [interactMode, preview]
    );

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        const g = dragGestureRef.current;
        if (g) {
          const dxPx = e.clientX - g.startClientX;
          const dyPx = e.clientY - g.startClientY;
          if (Math.abs(dxPx) > 2 || Math.abs(dyPx) > 2) {
            g.moved = true;
          }
          const scale = cameraRef.current.scale;
          if (g.kind === "pan") {
            cameraRef.current.cx = g.startCamCx - dxPx / scale;
            cameraRef.current.cy = g.startCamCy + dyPx / scale;
            drawRef.current();
          } else {
            const dxMm = dxPx / scale;
            const dyMm = -dyPx / scale;
            liveDragRef.current = [dxMm, dyMm];
            setLiveDragMm([dxMm, dyMm]);
            drawRef.current();
          }
          return;
        }

        // Hover target pad inspection
        if (!preview || !showPads) {
          if (hoveredPad) setHoveredPad(null);
          return;
        }
        const [wx, wy] = screenToWorld(e.clientX, e.clientY);
        const tol = Math.max(0.25, 8 / cameraRef.current.scale);
        const tolSq = tol * tol;
        let hit: RouteCopyPreviewPad | null = null;
        let bestSq = tolSq;
        for (let i = 0; i < preview.targetPads.length; i++) {
          const p = preview.targetPads[i];
          const d2 = (p.xMm - wx) * (p.xMm - wx) + (p.yMm - wy) * (p.yMm - wy);
          if (d2 < bestSq) {
            bestSq = d2;
            hit = p;
          }
        }
        if (hit !== hoveredPad) {
          setHoveredPad(hit);
        }
      },
      [hoveredPad, preview, screenToWorld, showPads]
    );

    const handlePointerUp = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        const g = dragGestureRef.current;
        dragGestureRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        if (!g) return;

        if (g.kind === "route" && g.moved && liveDragRef.current) {
          const [dxMm, dyMm] = liveDragRef.current;
          liveDragRef.current = null;
          setLiveDragMm(null);
          onDragDeltaMm(dxMm, dyMm);
          return;
        }

        liveDragRef.current = null;
        setLiveDragMm(null);

        // Simple click: pick net under cursor
        if (!g.moved && preview && onSelectNet) {
          const [wx, wy] = screenToWorld(e.clientX, e.clientY);
          const tol = Math.max(0.25, 8 / cameraRef.current.scale);
          let bestNet: string | null = null;
          let bestD = tol;
          for (const seg of preview.previewSegments) {
            const mx = 0.5 * (seg.x1 + seg.x2);
            const my = 0.5 * (seg.y1 + seg.y2);
            const d = Math.min(
              Math.hypot(seg.x1 - wx, seg.y1 - wy),
              Math.hypot(seg.x2 - wx, seg.y2 - wy),
              Math.hypot(mx - wx, my - wy)
            );
            if (d < bestD) {
              bestD = d;
              bestNet = seg.sourceNet || null;
            }
          }
          onSelectNet(bestNet === selectedNet ? null : bestNet);
        }
      },
      [onDragDeltaMm, onSelectNet, preview, screenToWorld, selectedNet]
    );

    const stats = preview?.stats;
    const totalNets = stats ? stats.mappedNets + stats.dummyNets + stats.skippedNets : 0;

    return (
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col border border-border bg-card",
          SHADCN_PANEL_RADIUS
        )}
      >
        {/* Top Canvas Toolbar (sm tier, no inputs) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={interactMode}
              onValueChange={(v) => {
                if (v === "drag" || v === "pan") setInteractMode(v);
              }}
            >
              <ToggleGroupItem value="drag" aria-label={t("canvas.dragRouteMode")}>
                <IconPlaceholder
                  lucide="MousePointerClick"
                  hugeicons="Cursor02Icon"
                  remixicon="RiCursorLine"
                  className="size-3.5"
                />
                <span>{t("canvas.dragRouteMode")}</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="pan" aria-label={t("canvas.panMode")}>
                <IconPlaceholder
                  lucide="Crosshair"
                  hugeicons="Target01Icon"
                  remixicon="RiCrosshair2Line"
                  className="size-3.5"
                />
                <span>{t("canvas.panMode")}</span>
              </ToggleGroupItem>
            </ToggleGroup>

            <Button
              size="sm"
              variant={showRefTracks ? "secondary" : "ghost"}
              onClick={() => setShowRefTracks((v) => !v)}
            >
              {t("canvas.showRefTracks")}
            </Button>
            <Button
              size="sm"
              variant={showPads ? "secondary" : "ghost"}
              onClick={() => setShowPads((v) => !v)}
            >
              {t("canvas.showPads")}
            </Button>
            <Button
              size="sm"
              variant={showComps ? "secondary" : "ghost"}
              onClick={() => setShowComps((v) => !v)}
            >
              {t("canvas.showComps")}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={unit}
              onValueChange={(v) => {
                if (v === "mm" || v === "mil") onUnitChange(v);
              }}
            >
              <ToggleGroupItem value="mm">mm</ToggleGroupItem>
              <ToggleGroupItem value="mil">mil</ToggleGroupItem>
            </ToggleGroup>
            <Button
              size="sm"
              variant="outline"
              disabled={!preview}
              onClick={() => {
                if (preview) {
                  fitBbox(preview.previewBboxMm);
                  drawRef.current();
                }
              }}
            >
              {t("actions.fitPreview")}
            </Button>
          </div>
        </div>

        {/* Viewport */}
        <div ref={containerRef} className="relative min-h-[280px] flex-1 select-none">
          {!preview ? (
            <div className="flex h-full items-center justify-center p-4">
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t("canvas.emptyTitle")}</EmptyTitle>
                  <EmptyDescription>{t("canvas.emptyDesc")}</EmptyDescription>
                </EmptyHeader>
                <Button size="sm" disabled={!canExtract || extracting} onClick={onExtract}>
                  <IconPlaceholder
                    lucide={extracting ? "Loader2" : "MousePointerClick"}
                    hugeicons={extracting ? "Loading03Icon" : "Cursor02Icon"}
                    remixicon={extracting ? "RiLoader4Line" : "RiCursorLine"}
                    className={cn("size-3.5", extracting && "animate-spin")}
                  />
                  <span>{extractLabel}</span>
                </Button>
              </Empty>
            </div>
          ) : (
            <>
              <canvas
                ref={canvasRef}
                className={cn(
                  "block h-full w-full",
                  interactMode === "drag" ? "cursor-move" : "cursor-grab"
                )}
                onWheel={handleWheel}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onContextMenu={(e) => e.preventDefault()}
                onDoubleClick={() => {
                  fitBbox(preview.previewBboxMm);
                  drawRef.current();
                }}
              />

              {/* Top-left floating HUD: live drag / pad hover */}
              <div className="pointer-events-none absolute top-2 left-2 flex flex-col gap-1">
                <div
                  className={cn(
                    "border border-border/70 bg-background/85 px-2 py-1 text-xs text-muted-foreground backdrop-blur-xs",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {t("canvas.dragModeHint")}
                </div>
                {liveDragMm && (
                  <div
                    className={cn(
                      "border border-primary/50 bg-background/90 px-2 py-1 font-mono text-xs text-foreground backdrop-blur-xs",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    ΔX {fmtDim(liveDragMm[0], unit)} · ΔY {fmtDim(liveDragMm[1], unit)}
                  </div>
                )}
                {hoveredPad && (
                  <div
                    className={cn(
                      "border border-border bg-background/92 px-2 py-1 font-mono text-xs text-foreground backdrop-blur-xs",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    {hoveredPad.refdes}.{hoveredPad.pinNumber}{" "}
                    <span className="text-primary">{hoveredPad.net || "(No Net)"}</span>
                  </div>
                )}
              </div>

              {/* Legend */}
              <div
                className={cn(
                  "pointer-events-none absolute right-2 bottom-2 flex flex-wrap items-center gap-2 border border-border/70 bg-background/85 px-2 py-1 text-[11px] text-muted-foreground backdrop-blur-xs",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full bg-sky-400" />
                  {t("canvas.legendMapped")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full bg-amber-500" />
                  {t("canvas.legendDummy")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full bg-emerald-500" />
                  {t("canvas.legendSnap")}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full bg-cyan-500" />
                  {t("canvas.legendAutoGnd")}
                </span>
              </div>
            </>
          )}
        </div>

        {/* Bottom Status Bar */}
        {stats && preview && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-2.5 py-1.5 text-xs text-muted-foreground">
            <span className="font-mono">
              {t("canvas.statsLine", {
                clines: stats.totalClines,
                segs: stats.totalSegs,
                vias: stats.totalVias,
                gnd: stats.autoGndVias,
                mapped: stats.mappedNets,
                total: totalNets,
                snapped: stats.snappedEndpoints
              })}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="font-mono">
                {preview.effectiveTransform.angleDeg.toFixed(0)}°
                {preview.effectiveTransform.flippedSide ? " · TOP↔BOT" : ""}
              </Badge>
              {preview.warnings.length > 0 && (
                <Badge variant="destructive">{preview.warnings.length} warn</Badge>
              )}
            </div>
          </div>
        )}
      </div>
    );
  })
);
