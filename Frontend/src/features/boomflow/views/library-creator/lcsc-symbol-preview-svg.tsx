import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import type { LcscSymbolIr, LcscSymbolUnitIr } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";
import { useSvgPanZoom } from "./use-svg-pan-zoom";

interface LcscSymbolPreviewSvgProps {
  symbol: LcscSymbolIr;
  partName?: string;
  className?: string;
  /** Compact mode for narrow quadrant cards (non-overlapping Prev / Select / Next bar). */
  compact?: boolean;
  /** Optional controlled active Part index (shared between card and expanded dialog). */
  unitIndex?: number;
  onUnitIndexChange?: (index: number) => void;
}

export function LcscSymbolPreviewSvg({
  symbol,
  partName,
  className,
  compact = false,
  unitIndex,
  onUnitIndexChange,
}: LcscSymbolPreviewSvgProps) {
  const [internalUnitIndex, setInternalUnitIndex] = useState(0);
  const pillRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (unitIndex === undefined) {
      setInternalUnitIndex(0);
    }
  }, [symbol, unitIndex]);

  const unitCount = symbol.units.length;
  const rawIdx = unitIndex !== undefined ? unitIndex : internalUnitIndex;
  const safeIdx = Math.max(0, Math.min(rawIdx, Math.max(0, unitCount - 1)));
  const unit: LcscSymbolUnitIr | undefined = symbol.units[safeIdx];

  const selectUnit = useCallback(
    (nextIdx: number) => {
      const clamped = Math.max(0, Math.min(nextIdx, Math.max(0, unitCount - 1)));
      if (onUnitIndexChange) {
        onUnitIndexChange(clamped);
      } else {
        setInternalUnitIndex(clamped);
      }
    },
    [onUnitIndexChange, unitCount]
  );

  useEffect(() => {
    if (!compact && unitCount > 1) {
      pillRefs.current[safeIdx]?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "nearest",
      });
    }
  }, [compact, safeIdx, unitCount]);

  const { baseBox, fontSize, partLabelY } = useMemo(() => {
    if (!unit) {
      return { baseBox: { x: 0, y: 0, w: 100, h: 100 }, fontSize: 5, partLabelY: -4 };
    }
    let minX = unit.bboxMil10[0];
    let minY = unit.bboxMil10[1];
    let maxX = unit.bboxMil10[2];
    let maxY = unit.bboxMil10[3];
    let hasTopPins = false;
    let minPinY = unit.bboxMil10[1];

    for (const pin of unit.pins) {
      minX = Math.min(minX, pin.hotX, pin.startX);
      minY = Math.min(minY, pin.hotY, pin.startY);
      maxX = Math.max(maxX, pin.hotX, pin.startX);
      maxY = Math.max(maxY, pin.hotY, pin.startY);
      if (pin.side === "top") {
        hasTopPins = true;
      }
      minPinY = Math.min(minPinY, pin.hotY, pin.startY);
    }
    for (const g of unit.graphics) {
      if (g.kind === "rect" || g.kind === "line" || g.kind === "ellipse") {
        minX = Math.min(minX, g.x1, g.x2);
        minY = Math.min(minY, g.y1, g.y2);
        maxX = Math.max(maxX, g.x1, g.x2);
        maxY = Math.max(maxY, g.y1, g.y2);
      } else if (g.kind === "arc") {
        minX = Math.min(minX, g.startX, g.endX);
        minY = Math.min(minY, g.startY, g.endY);
        maxX = Math.max(maxX, g.startX, g.endX);
        maxY = Math.max(maxY, g.startY, g.endY);
      } else if (g.kind === "polyline" || g.kind === "polygon") {
        for (const [px, py] of g.points) {
          minX = Math.min(minX, px);
          minY = Math.min(minY, py);
          maxX = Math.max(maxX, px);
          maxY = Math.max(maxY, py);
        }
      }
    }

    const spanX = Math.max(40, maxX - minX);
    const spanY = Math.max(40, maxY - minY);
    const margin = Math.max(spanX, spanY) * 0.14 + 14;
    const vbX = minX - margin;
    const vbY = minY - margin;
    const vbW = spanX + margin * 2;
    const vbH = spanY + margin * 2;
    const fs = Math.max(3.6, Math.min(6.2, Math.max(vbW, vbH) * 0.032));
    const labelY = hasTopPins
      ? Math.min(unit.bboxMil10[1], minPinY) - 6
      : unit.bboxMil10[1] - 4;
    return { baseBox: { x: vbX, y: vbY, w: vbW, h: vbH }, fontSize: fs, partLabelY: labelY };
  }, [unit]);

  const { bindSvg, viewBox, isTransformed, reset, handlers } = useSvgPanZoom(
    baseBox,
    `${partName ?? ""}:${safeIdx}:${unit?.unitLabel ?? ""}`
  );

  if (!unit) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        暂无原理图符号
      </div>
    );
  }

  return (
    <div className={cn("flex h-full w-full flex-col select-none", className)}>
      {unitCount > 1 &&
        (compact ? (
          <div className="flex shrink-0 items-center gap-0.5 border-b bg-muted/30 p-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={safeIdx <= 0}
              onClick={() => selectUnit(safeIdx - 1)}
              title="上一个 Part"
              aria-label="上一个 Part"
              className="shrink-0"
            >
              <IconPlaceholder
                lucide="ChevronLeftIcon"
                hugeicons="ArrowLeft01Icon"
                remixicon="RiArrowLeftSLine"
                className="size-3.5"
              />
            </Button>
            <Select
              value={String(safeIdx)}
              onValueChange={(v) => selectUnit(Number(v))}
            >
              <SelectTrigger
                size="sm"
                aria-label="选择原理图 Part"
                className="min-w-0 flex-1 gap-1 border-transparent bg-background/80 px-1.5 text-[10px] font-medium shadow-none hover:bg-background"
              >
                <span
                  data-slot="select-value"
                  className="flex min-w-0 flex-1 items-center justify-between gap-1 truncate"
                >
                  <span className="truncate">Part {unit.unitLabel}</span>
                  <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                    {safeIdx + 1}/{unitCount}
                  </span>
                </span>
              </SelectTrigger>
              <SelectContent position="popper" className="max-h-60 min-w-[140px]">
                {symbol.units.map((u, i) => (
                  <SelectItem key={u.unitIndex} value={String(i)} className="text-xs">
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="font-medium">Part {u.unitLabel}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {u.pins.length}P
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={safeIdx >= unitCount - 1}
              onClick={() => selectUnit(safeIdx + 1)}
              title="下一个 Part"
              aria-label="下一个 Part"
              className="shrink-0"
            >
              <IconPlaceholder
                lucide="ChevronRightIcon"
                hugeicons="ArrowRight01Icon"
                remixicon="RiArrowRightSLine"
                className="size-3.5"
              />
            </Button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1.5 border-b bg-muted/30 px-2 py-1.5">
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                disabled={safeIdx <= 0}
                onClick={() => selectUnit(safeIdx - 1)}
                title="上一个 Part"
                aria-label="上一个 Part"
              >
                <IconPlaceholder
                  lucide="ChevronLeftIcon"
                  hugeicons="ArrowLeft01Icon"
                  remixicon="RiArrowLeftSLine"
                  className="size-3.5"
                />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                disabled={safeIdx >= unitCount - 1}
                onClick={() => selectUnit(safeIdx + 1)}
                title="下一个 Part"
                aria-label="下一个 Part"
              >
                <IconPlaceholder
                  lucide="ChevronRightIcon"
                  hugeicons="ArrowRight01Icon"
                  remixicon="RiArrowRightSLine"
                  className="size-3.5"
                />
              </Button>
            </div>

            <ScrollArea
              orientation="horizontal"
              className="min-w-0 flex-1"
              viewportClassName="[&>div]:!block"
            >
              <div className="flex w-max items-center gap-1 py-0.5">
                {symbol.units.map((u, i) => (
                  <Button
                    key={u.unitIndex}
                    ref={(el) => {
                      pillRefs.current[i] = el;
                    }}
                    type="button"
                    size="sm"
                    variant={i === safeIdx ? "default" : "secondary"}
                    onClick={() => selectUnit(i)}
                    title={`Part ${u.unitLabel} (${u.pins.length} Pin)`}
                    className="shrink-0 px-2 text-[11px]"
                  >
                    Part {u.unitLabel}
                  </Button>
                ))}
              </div>
            </ScrollArea>

            {unitCount > 6 ? (
              <Select
                value={String(safeIdx)}
                onValueChange={(v) => selectUnit(Number(v))}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="快速跳转 Part"
                  className="w-auto shrink-0 gap-1 px-2 font-mono text-[11px]"
                >
                  <span data-slot="select-value">
                    {safeIdx + 1}/{unitCount} · {unit.pins.length}P
                  </span>
                </SelectTrigger>
                <SelectContent
                  position="popper"
                  align="end"
                  className="max-h-64 min-w-[150px]"
                >
                  {symbol.units.map((u, i) => (
                    <SelectItem key={u.unitIndex} value={String(i)} className="text-xs">
                      <span className="flex w-full items-center justify-between gap-3">
                        <span className="font-medium">Part {u.unitLabel}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {u.pins.length}P
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {safeIdx + 1}/{unitCount} · {unit.pins.length}P
              </span>
            )}
          </div>
        ))}

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {isTransformed && (
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={reset}
            title="重置视图"
            className="absolute bottom-1.5 right-1.5 z-10 bg-background/85 text-muted-foreground backdrop-blur hover:bg-background hover:text-foreground"
          >
            <IconPlaceholder
              lucide="RotateCcw"
              hugeicons="ArrowReloadHorizontalIcon"
              remixicon="RiRefreshLine"
              className="size-3.5"
            />
          </Button>
        )}

        <svg
          ref={bindSvg}
          viewBox={viewBox}
          className="h-full w-full cursor-grab bg-white active:cursor-grabbing dark:bg-zinc-950"
          xmlns="http://www.w3.org/2000/svg"
          {...handlers}
        >
        {/* Graphics */}
        {unit.graphics.map((g, idx) => {
          if (g.kind === "rect") {
            return (
              <rect
                key={idx}
                x={Math.min(g.x1, g.x2)}
                y={Math.min(g.y1, g.y2)}
                width={Math.abs(g.x2 - g.x1)}
                height={Math.abs(g.y2 - g.y1)}
                fill={g.filled ? "rgba(37, 99, 235, 0.08)" : "rgba(254, 249, 195, 0.25)"}
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "line") {
            return (
              <line
                key={idx}
                x1={g.x1}
                y1={g.y1}
                x2={g.x2}
                y2={g.y2}
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "polyline") {
            return (
              <polyline
                key={idx}
                points={g.points.map(([x, y]) => `${x},${y}`).join(" ")}
                fill="none"
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "polygon") {
            return (
              <polygon
                key={idx}
                points={g.points.map(([x, y]) => `${x},${y}`).join(" ")}
                fill={g.filled ? "rgba(37, 99, 235, 0.18)" : "none"}
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "ellipse") {
            const cx = (g.x1 + g.x2) / 2;
            const cy = (g.y1 + g.y2) / 2;
            const rx = Math.abs(g.x2 - g.x1) / 2;
            const ry = Math.abs(g.y2 - g.y1) / 2;
            return (
              <ellipse
                key={idx}
                cx={cx}
                cy={cy}
                rx={rx}
                ry={ry}
                fill={g.filled ? "rgba(37, 99, 235, 0.14)" : "none"}
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "arc") {
            const cx = (g.x1 + g.x2) / 2;
            const cy = (g.y1 + g.y2) / 2;
            const rx = Math.abs(g.x2 - g.x1) / 2;
            const ry = Math.abs(g.y2 - g.y1) / 2;
            if (rx <= 0 || ry <= 0) {
              return (
                <line
                  key={idx}
                  x1={g.startX}
                  y1={g.startY}
                  x2={g.endX}
                  y2={g.endY}
                  stroke="#2563eb"
                  strokeWidth={1.1}
                />
              );
            }
            const aStart = Math.atan2((g.startY - cy) / ry, (g.startX - cx) / rx);
            const aEnd = Math.atan2((g.endY - cy) / ry, (g.endX - cx) / rx);
            const ccwSweep = ((aStart - aEnd) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
            const largeArc = ccwSweep > Math.PI ? 1 : 0;
            return (
              <path
                key={idx}
                d={`M ${g.startX} ${g.startY} A ${rx} ${ry} 0 ${largeArc} 0 ${g.endX} ${g.endY}`}
                fill="none"
                stroke="#2563eb"
                strokeWidth={1.1}
              />
            );
          }
          if (g.kind === "text") {
            return (
              <text
                key={idx}
                x={g.x}
                y={g.y}
                fill="#1e40af"
                fontSize={fontSize}
                className="pointer-events-none"
              >
                {g.text}
              </text>
            );
          }
          return null;
        })}

        {/* Pins */}
        {unit.pins.map((pin, idx) => {
          const isHoriz = pin.side === "left" || pin.side === "right";
          const nameOffset = 3.2;
          const numMidX = (pin.hotX + pin.startX) / 2;
          const numMidY = (pin.hotY + pin.startY) / 2;

          let nameX = pin.startX;
          let nameY = pin.startY;
          let nameAnchor: "start" | "end" | "middle" = "start";
          let nameRotate: number | undefined;

          if (pin.side === "left") {
            nameX = pin.startX + nameOffset;
            nameAnchor = "start";
          } else if (pin.side === "right") {
            nameX = pin.startX - nameOffset;
            nameAnchor = "end";
          } else if (pin.side === "top") {
            nameY = pin.startY + nameOffset;
            nameAnchor = "end";
            nameRotate = -90;
          } else {
            nameY = pin.startY - nameOffset;
            nameAnchor = "start";
            nameRotate = -90;
          }

          return (
            <g key={`${pin.number}-${idx}`}>
              <line
                x1={pin.hotX}
                y1={pin.hotY}
                x2={pin.startX}
                y2={pin.startY}
                stroke="#dc2626"
                strokeWidth={1}
              />
              <circle cx={pin.hotX} cy={pin.hotY} r={1.3} fill="#dc2626" />
              {pin.nameVisible && (
                <text
                  x={nameX}
                  y={nameY}
                  textAnchor={nameAnchor}
                  dominantBaseline="central"
                  fill="#1d4ed8"
                  fontSize={fontSize}
                  fontWeight={500}
                  className="pointer-events-none"
                  transform={
                    nameRotate ? `rotate(${nameRotate} ${nameX} ${nameY})` : undefined
                  }
                >
                  {pin.name}
                </text>
              )}
              {pin.numberVisible && (
                <text
                  x={isHoriz ? numMidX : numMidX - 2.6}
                  y={isHoriz ? numMidY - 2.2 : numMidY}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#64748b"
                  fontSize={fontSize * 0.85}
                  className="pointer-events-none"
                >
                  {pin.number}
                </text>
              )}
            </g>
          );
        })}

        {/* Part name label */}
        {partName && (
          <text
            x={unit.bboxMil10[0]}
            y={partLabelY}
            fill="#0f172a"
            className="pointer-events-none dark:fill-zinc-200"
            fontSize={fontSize * 1.1}
            fontWeight={600}
          >
            {unitCount > 1 ? `${partName} · Part ${unit.unitLabel}` : partName}
          </text>
        )}
      </svg>
      </div>
    </div>
  );
}
