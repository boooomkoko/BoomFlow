import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type { CadencePathSafetyResult } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

export interface CadencePathIssueItem {
  label: string;
  result: CadencePathSafetyResult;
}

interface CadencePathWarningBannerProps {
  issues: CadencePathIssueItem[];
  locale?: "zh" | "en";
  className?: string;
}

export function CadencePathWarningBanner({
  issues,
  locale = "zh",
  className,
}: CadencePathWarningBannerProps) {
  const unsafeIssues = issues.filter((item) => !item.result.safe);
  if (unsafeIssues.length === 0) return null;

  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300",
        SHADCN_ITEM_RADIUS,
        className
      )}
    >
      <IconPlaceholder
        lucide="AlertCircle"
        hugeicons="AlertCircleIcon"
        remixicon="RiErrorWarningLine"
        className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="font-medium text-amber-700 dark:text-amber-300">
          {locale === "en"
            ? "Cadence path compatibility warning"
            : "检测到路径存在风险，建议修改"}
        </p>
        {unsafeIssues.map((item) => (
          <p key={item.label} className="break-words text-amber-800/90 dark:text-amber-200/90">
            {locale === "en"
              ? `• ${item.label}: contains ${item.result.reasons.join(", ")}`
              : `· ${item.label}：包含${item.result.reasons.join("、")}`}
          </p>
        ))}
        <p className="text-amber-700/80 dark:text-amber-300/80">
          {locale === "en"
            ? "Paths with spaces, non-ASCII characters, or special symbols may cause OrCAD Capture / Allegro errors when opening or compiling libraries."
            : "带空格、中文或特殊符号的路径容易导致 OrCAD / Allegro 打开库或编译异常，建议改用纯英文、数字、下划线(_)或连字符(-)路径。"}
        </p>
      </div>
    </div>
  );
}
