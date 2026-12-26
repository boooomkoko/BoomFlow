import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import type {
  SilkCurvePath,
  SilkParsedPreview,
  SilkUnit
} from "@/features/boomflow/types";

const PANEL_RADIUS = SHADCN_PANEL_RADIUS;

const MM_PER_MIL = 0.0254;
// 1206 SMD reference footprint (mm): body 3.2 x 1.6, pad 1.0 x 1.6, pitch 2.8
const REF_1206 = {
  bodyW: 3.2,
  bodyH: 1.6,
  padW: 1.0,
  padH: 1.6,
  pitch: 2.8
};

function buildVectorPath(preview: SilkParsedPreview): Path2D {
  const { meta, coords } = preview;
  const path = new Path2D();

  const traceCurve = (curve: SilkCurvePath) => {
    path.moveTo(curve.start[0], curve.start[1]);
    let prev = curve.start;
    for (const seg of curve.segments) {
      if (seg.center) {
        const [cx, cy] = seg.center;
        const r = Math.hypot(prev[0] - cx, prev[1] - cy);
        const startAngle = Math.atan2(prev[1] - cy, prev[0] - cx);
        const endAngle = Math.atan2(seg.end[1] - cy, seg.end[0] - cx);
        path.arc(cx, cy, r, startAngle, endAngle, seg.clockwise);
      } else {
        path.lineTo(seg.end[0], seg.end[1]);
      }
      prev = seg.end;
    }
    if (curve.closed) {
      path.closePath();
    }
  };

  if (meta.curveRegions && meta.curveRegions.length > 0) {
    for (const group of meta.curveRegions) {
      for (const ring of group) {
        traceCurve(ring);
      }
    }
    return path;
  }

  let offset = 0;
  for (let idx = 0; idx < meta.sizes.length; idx++) {
    const count = meta.sizes[idx];
    if (count > 0) {
      path.moveTo(coords[offset], coords[offset + 1]);
      for (let i = 1; i < count; i++) {
        path.lineTo(coords[offset + i * 2], coords[offset + i * 2 + 1]);
      }
      if (meta.closed?.[idx] !== false) {
        path.closePath();
      }
    }
    offset += count * 2;
  }

  if (meta.curveLines && meta.curveLines.length > 0) {
    for (const curve of meta.curveLines) {
      traceCurve(curve);
    }
  }

  return path;
}

interface VectorCanvasProps {
  preview: SilkParsedPreview;
  path2d: Path2D;
  show1206Ref: boolean;
  interactive?: boolean;
  heightClassName?: string;
}

function VectorCanvas({
  preview,
  path2d,
  show1206Ref,
  interactive = false,
  heightClassName = "h-44"
}: VectorCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const dragRef = useRef<{ active: boolean; x: number; y: number; tx: number; ty: number }>({
    active: false,
    x: 0,
    y: 0,
    tx: 0,
    ty: 0
  });

  const resetView = useCallback(() => {
    setView({ scale: 1, tx: 0, ty: 0 });
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(rect.width * dpr);
    const ch = Math.round(rect.height * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = rect.width;
    const H = rect.height;

    const isDark = document.documentElement.classList.contains("dark");
    const bgColor = isDark ? "#121316" : "#fafafa";
    const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)";
    const inkColor = isDark ? "#f4f4f5" : "#18181b";
    const lineCoreColor = isDark ? "#a1a1aa" : "#52525b";
    const refOutline = isDark ? "rgba(161,161,170,0.55)" : "rgba(82,82,91,0.55)";
    const refPad = isDark ? "rgba(217,119,6,0.7)" : "rgba(217,119,6,0.65)";

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, W, H);

    const bw = Math.max(preview.meta.w || 0, 1e-6);
    const bh = Math.max(preview.meta.h || 0, 1e-6);
    const padPx = interactive ? 28 : 16;
    const extraRefH = show1206Ref ? REF_1206.bodyH + 1.8 : 0;
    const totalW = Math.max(bw, show1206Ref ? REF_1206.bodyW + 1.2 : 0);
    const totalH = bh + extraRefH;
    const baseZoom = Math.min((W - padPx * 2) / totalW, (H - padPx * 2) / totalH);
    const zoom = Math.max(0.01, baseZoom * view.scale);
    const panX = (W - bw * zoom) / 2 + view.tx;
    const panY = (H - totalH * zoom) / 2 + view.ty;

    // Subtle mm grid
    let stepMm = 1;
    if (stepMm * zoom < 12) stepMm = 5;
    if (stepMm * zoom < 12) stepMm = 10;
    if (stepMm * zoom > 48) stepMm = 0.5;
    if (stepMm * zoom > 48) stepMm = 0.127;
    const stepPx = stepMm * zoom;
    if (stepPx >= 8) {
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const ox = ((panX % stepPx) + stepPx) % stepPx;
      const oy = (((panY + bh * zoom) % stepPx) + stepPx) % stepPx;
      for (let x = ox; x < W; x += stepPx) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, H);
      }
      for (let y = oy; y < H; y += stepPx) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(W, y + 0.5);
      }
      ctx.stroke();
    }

    // Draw vector geometry (Y-up PCB coordinate system -> Y-down Canvas)
    ctx.save();
    ctx.translate(panX, panY + bh * zoom);
    ctx.scale(zoom, -zoom);
    const lw = preview.meta.lineWidth || 0;
    if (lw > 0) {
      ctx.strokeStyle = inkColor;
      ctx.lineWidth = lw;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke(path2d);
      if (lw * zoom > 2.2) {
        ctx.strokeStyle = lineCoreColor;
        ctx.lineWidth = lw * 0.45;
        ctx.globalAlpha = 0.55;
        ctx.stroke(path2d);
      }
    } else {
      ctx.fillStyle = inkColor;
      ctx.fill(path2d, "evenodd");
    }

    // Optional 1206 SMD reference footprint below artwork
    if (show1206Ref) {
      const cx = bw / 2;
      const cy = -(REF_1206.bodyH / 2 + 1.0);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = refOutline;
      ctx.lineWidth = 1 / zoom;
      ctx.strokeRect(
        cx - REF_1206.bodyW / 2,
        cy - REF_1206.bodyH / 2,
        REF_1206.bodyW,
        REF_1206.bodyH
      );
      ctx.fillStyle = refPad;
      for (const sgn of [-1, 1]) {
        const px = cx + (sgn * REF_1206.pitch) / 2;
        ctx.fillRect(
          px - REF_1206.padW / 2,
          cy - REF_1206.padH / 2,
          REF_1206.padW,
          REF_1206.padH
        );
      }
    }
    ctx.restore();

    if (show1206Ref && zoom > 5) {
      ctx.fillStyle = refOutline;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = "center";
      ctx.fillText(
        "1206 (3.2 × 1.6 mm)",
        panX + (bw * zoom) / 2,
        panY + (bh + REF_1206.bodyH + 1.4) * zoom + 11
      );
    }
  }, [interactive, path2d, preview, show1206Ref, view]);

  useEffect(() => {
    draw();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => {
      if (useAppStore.getState().windowWidthPhase === "gliding") return;
      draw();
    });
    ro.observe(canvas);
    const mo = new MutationObserver(() => draw());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [draw]);

  return (
    <div className={`relative w-full min-w-0 overflow-hidden border bg-muted/20 ${PANEL_RADIUS} ${heightClassName}`}>
      <canvas
        ref={canvasRef}
        className={`absolute inset-0 block h-full w-full ${interactive ? "cursor-grab active:cursor-grabbing" : ""}`}
        onWheel={(e) => {
          if (!interactive) return;
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          setView((v) => ({
            ...v,
            scale: Math.max(0.25, Math.min(30, v.scale * factor))
          }));
        }}
        onMouseDown={(e) => {
          if (!interactive || e.button !== 0) return;
          dragRef.current = {
            active: true,
            x: e.clientX,
            y: e.clientY,
            tx: view.tx,
            ty: view.ty
          };
        }}
        onMouseMove={(e) => {
          if (!interactive || !dragRef.current.active) return;
          const dx = e.clientX - dragRef.current.x;
          const dy = e.clientY - dragRef.current.y;
          setView((v) => ({
            ...v,
            tx: dragRef.current.tx + dx,
            ty: dragRef.current.ty + dy
          }));
        }}
        onMouseUp={() => {
          dragRef.current.active = false;
        }}
        onMouseLeave={() => {
          dragRef.current.active = false;
        }}
        onDoubleClick={() => {
          if (interactive) resetView();
        }}
      />
      {interactive && view.scale !== 1 ? (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          className="absolute right-2 bottom-2"
          onClick={resetView}
        >
          100%
        </Button>
      ) : null}
    </div>
  );
}

interface SilkVectorPreviewProps {
  preview: SilkParsedPreview | null;
  loading: boolean;
  error: string;
  unit: SilkUnit;
  onToggleUnit: () => void;
  show1206Ref: boolean;
  onToggle1206Ref: () => void;
}

export function SilkVectorPreview({
  preview,
  loading,
  error,
  unit,
  onToggleUnit,
  show1206Ref,
  onToggle1206Ref
}: SilkVectorPreviewProps) {
  const { t } = useTranslation("silk-tool");
  const [expanded, setExpanded] = useState(false);

  const path2d = useMemo(() => {
    if (!preview) return null;
    return buildVectorPath(preview);
  }, [preview]);

  const formatDim = (mm: number) => {
    if (unit === "mil") {
      return `${(mm / MM_PER_MIL).toFixed(1)} mil`;
    }
    return `${mm.toFixed(2)} mm`;
  };

  const nativeArcs = preview?.meta.nativeArcs ?? 0;
  const vertexPoints = preview?.meta.points ?? 0;

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="shrink-0 font-medium text-foreground">{t("preview")}</span>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onToggleUnit}
            title={t("unit")}
          >
            {unit}
          </Button>
          <Button
            type="button"
            variant={show1206Ref ? "secondary" : "ghost"}
            size="xs"
            onClick={onToggle1206Ref}
            title={t("ref1206Tooltip")}
          >
            1206
          </Button>
          {preview && path2d ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setExpanded(true)}
            >
              <IconPlaceholder
                lucide="Maximize2"
                hugeicons="Maximize01Icon"
                remixicon="RiFullscreenLine"
              />
              {t("zoomPreview")}
            </Button>
          ) : null}
        </div>
      </div>

      {preview && path2d ? (
        <div className="relative min-w-0">
          <VectorCanvas
            preview={preview}
            path2d={path2d}
            show1206Ref={show1206Ref}
            heightClassName="h-36"
          />
          {loading ? (
            <div className="pointer-events-none absolute top-2 right-2">
              <Badge variant="secondary">{t("updating")}</Badge>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className={`flex h-32 flex-col items-center justify-center border border-dashed bg-muted/20 px-4 text-center text-muted-foreground ${PANEL_RADIUS}`}
        >
          {loading ? t("generatingPreview") : t("emptyPreviewHint")}
        </div>
      )}

      {preview ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" className="font-mono">
            {formatDim(preview.meta.w)} × {formatDim(preview.meta.h)}
          </Badge>
          <Badge variant="outline">
            {preview.meta.lineWidth > 0 ? "Line" : "Shape"}
          </Badge>
          {nativeArcs > 0 ? (
            <Badge variant="outline">
              {t("nativeArcsCount", { count: nativeArcs })}
            </Badge>
          ) : null}
          {vertexPoints > 0 ? (
            <Badge variant="outline">
              {t("verticesCount", { count: vertexPoints })}
            </Badge>
          ) : null}
          {preview.meta.bottomMirrored ? (
            <Badge variant="secondary">{t("bottomAutoMirrored")}</Badge>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p className="break-words text-destructive">{error}</p>
      ) : null}

      {preview?.meta.qualityWarnings && preview.meta.qualityWarnings.length > 0 ? (
        <p className="break-words text-amber-600 dark:text-amber-400">
          {preview.meta.qualityWarnings.join(" · ")}
        </p>
      ) : null}

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="max-w-[92vw] sm:max-w-[760px]">
          <DialogHeader>
            <DialogTitle className="flex items-center justify-between pr-6">
              <span>{t("vectorPreviewTitle")}</span>
              {preview ? (
                <span className="font-mono text-xs font-normal text-muted-foreground">
                  {formatDim(preview.meta.w)} × {formatDim(preview.meta.h)}
                  {nativeArcs > 0 ? ` · ${t("nativeArcsCount", { count: nativeArcs })}` : ""}
                  {vertexPoints > 0 ? ` · ${t("verticesCount", { count: vertexPoints })}` : ""}
                </span>
              ) : null}
            </DialogTitle>
          </DialogHeader>
          {preview && path2d ? (
            <div className="space-y-2">
              <VectorCanvas
                key={preview.meta.sourceId}
                preview={preview}
                path2d={path2d}
                show1206Ref={show1206Ref}
                interactive
                heightClassName="h-[62vh]"
              />
              <p className="text-xs text-muted-foreground">
                {t("zoomDialogHint")}
              </p>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
