import { Badge } from "@/components/ui/badge";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Progress } from "@/components/ui/progress";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type { LcscProgressEvent } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

export type LcscStageId =
  | "fetch"
  | "step"
  | "datasheet"
  | "olb"
  | "allegro"
  | "finalize"
  | "capture";

const STAGE_LABELS: Record<string, string> = {
  init: "准备任务",
  fetch: "下载资源",
  step: "3D STEP",
  datasheet: "数据手册",
  olb: "OrCAD .olb",
  allegro: "Allegro 封装",
  finalize: "写入清单",
  capture: "放入 Capture",
  done: "已完成",
};

const STAGE_ORDER: Record<string, number> = {
  init: 0,
  fetch: 1,
  step: 2,
  datasheet: 3,
  olb: 4,
  allegro: 5,
  finalize: 6,
  capture: 7,
  done: 8,
};

interface LcscProgressPanelProps {
  progress: LcscProgressEvent;
  stages: LcscStageId[];
  className?: string;
}

export function LcscProgressPanel({
  progress,
  stages,
  className,
}: LcscProgressPanelProps) {
  const clampedPercent = Math.max(
    0,
    Math.min(100, Math.round(Number.isFinite(progress.percent) ? progress.percent : 0))
  );
  const currentStage = progress.stage || "init";
  const stageLabel = STAGE_LABELS[currentStage] ?? currentStage;
  const isDone = currentStage === "done" || clampedPercent >= 100;
  const currentOrder = STAGE_ORDER[currentStage] ?? 0;
  const showItemCount =
    progress.total > 1 &&
    progress.current > 0 &&
    (currentStage === "fetch" ||
      currentStage === "step" ||
      currentStage === "datasheet" ||
      currentStage === "olb");

  return (
    <div
      className={cn(
        "space-y-2 border border-border/80 bg-muted/40 px-3 py-2.5",
        SHADCN_ITEM_RADIUS,
        className
      )}
    >
      {/* Top status line: Stage badge + detail message + percentage */}
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isDone ? (
            <IconPlaceholder
              lucide="CheckCircle2"
              hugeicons="CheckmarkCircle02Icon"
              remixicon="RiCheckboxCircleLine"
              className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            />
          ) : (
            <IconPlaceholder
              lucide="Loader2"
              hugeicons="Loading01Icon"
              remixicon="RiLoader4Line"
              className="size-3.5 shrink-0 animate-spin text-primary"
            />
          )}
          <Badge variant="secondary" className="shrink-0 px-1.5 text-[10px] font-medium">
            {stageLabel}
          </Badge>
          <span
            className="min-w-0 flex-1 truncate font-medium text-foreground"
            title={progress.message}
          >
            {progress.message}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
          {showItemCount && (
            <span className="text-muted-foreground">
              {progress.current}/{progress.total}
            </span>
          )}
          <span className="font-semibold text-primary">{clampedPercent}%</span>
        </div>
      </div>

      {/* Official native shadcn Progress bar */}
      <Progress value={clampedPercent} />

      {/* Step pipeline pills */}
      {stages.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-0.5 text-[11px]">
          {stages.map((stageId, idx) => {
            const stageOrder = STAGE_ORDER[stageId] ?? idx + 1;
            const completed = isDone || currentOrder > stageOrder;
            const active =
              !isDone &&
              (currentStage === stageId ||
                (currentStage === "init" && idx === 0));
            return (
              <span
                key={stageId}
                className={cn(
                  "inline-flex items-center gap-1 transition-colors",
                  completed && "text-emerald-600 dark:text-emerald-400",
                  active && "font-medium text-foreground",
                  !completed && !active && "text-muted-foreground/70"
                )}
              >
                {completed ? (
                  <IconPlaceholder
                    lucide="Check"
                    hugeicons="Tick02Icon"
                    remixicon="RiCheckLine"
                    className="size-3 shrink-0"
                  />
                ) : active ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-primary animate-pulse" />
                ) : (
                  <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/35" />
                )}
                <span>{STAGE_LABELS[stageId] ?? stageId}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
