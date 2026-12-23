import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  CadencePathWarningBanner,
  type CadencePathIssueItem
} from "@/features/boomflow/components/cadence-path-warning-banner";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type { FootprintHubConfig } from "@/features/boomflow/types";
import {
  CADENCE_PATH_RULE_HINT_ZH,
  checkCadencePathSafety,
  formatCadencePathWarning,
  formatMiddleEllipsisPath
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

interface DirsDialogProps {
  open: boolean;
  config: FootprintHubConfig;
  cacheDir: string;
  onOpenChange: (open: boolean) => void;
  onSave: (next: FootprintHubConfig) => void;
  onClearCache: () => Promise<void>;
}

type DirListKey = "draDirs" | "psmDirs" | "padDirs";

export function DirsDialog({
  open,
  config,
  cacheDir,
  onOpenChange,
  onSave,
  onClearCache
}: DirsDialogProps) {
  const [draft, setDraft] = useState<FootprintHubConfig>(config);
  const [detecting, setDetecting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const [bodyWidth, setBodyWidth] = useState(() =>
    typeof window !== "undefined" ? Math.min(window.innerWidth - 24, 672) : 376
  );

  useEffect(() => {
    if (open) setDraft(config);
  }, [open, config]);

  useLayoutEffect(() => {
    if (!bodyEl) return;
    const sync = () => {
      const w = bodyEl.clientWidth;
      if (w > 0) setBodyWidth(w);
    };
    sync();
    const obs = new ResizeObserver(sync);
    obs.observe(bodyEl);
    return () => obs.disconnect();
  }, [bodyEl]);

  const isCompactDialog = bodyWidth < 500;
  const dirMaxChars = Math.max(28, Math.floor((bodyWidth - 84) / 7.4));
  const cacheMaxChars = Math.max(26, Math.floor((bodyWidth - 128) / 6.8));

  const handleOpenChange = (next: boolean) => {
    if (next) setDraft(config);
    onOpenChange(next);
  };

  const psmOutSafety = useMemo(
    () => checkCadencePathSafety(draft.psmOutputDir),
    [draft.psmOutputDir]
  );

  const pathIssues = useMemo<CadencePathIssueItem[]>(() => {
    const items: CadencePathIssueItem[] = [];
    const groups: Array<{ key: DirListKey; label: string }> = [
      { key: "draDirs", label: "DRA 目录" },
      { key: "psmDirs", label: "PSM 目录" },
      { key: "padDirs", label: "PAD 目录" }
    ];
    for (const g of groups) {
      for (const dir of draft[g.key]) {
        const res = checkCadencePathSafety(dir);
        if (!res.safe) {
          items.push({
            label: `${g.label} (${formatMiddleEllipsisPath(dir, 28)})`,
            result: res
          });
        }
      }
    }
    if (!psmOutSafety.safe) {
      items.push({ label: "PSM 默认编译输出目录", result: psmOutSafety });
    }
    return items;
  }, [draft, psmOutSafety]);

  const handleAddDir = async (key: DirListKey) => {
    const picked = await boomflowApi.pickDirectory();
    if (!picked) return;
    const safety = checkCadencePathSafety(picked);
    if (!safety.safe) {
      const labels: Record<DirListKey, string> = {
        draDirs: "DRA 源文件目录",
        psmDirs: "PSM 编译产物目录",
        padDirs: "PAD 焊盘目录"
      };
      toast.warning(formatCadencePathWarning(safety, labels[key]), {
        duration: 6000
      });
    }
    setDraft((prev) => {
      const exists = prev[key].some((d) => d.toLowerCase() === picked.toLowerCase());
      if (exists) return prev;
      return { ...prev, [key]: [...prev[key], picked] };
    });
  };

  const handleRemoveDir = (key: DirListKey, idx: number) => {
    setDraft((prev) => ({ ...prev, [key]: prev[key].filter((_, i) => i !== idx) }));
  };

  const handlePickPsmOut = async () => {
    const picked = await boomflowApi.pickDirectory();
    if (picked) {
      const safety = checkCadencePathSafety(picked);
      if (!safety.safe) {
        toast.warning(formatCadencePathWarning(safety, "PSM 默认编译输出目录"), {
          duration: 6000
        });
      }
      setDraft((prev) => ({ ...prev, psmOutputDir: picked }));
    }
  };

  const handleAutoDetect = async () => {
    setDetecting(true);
    try {
      const env = await boomflowApi.footprintHubDetectDirs();
      setDraft((prev) => ({
        ...prev,
        draDirs: env.draDirs,
        psmDirs: env.psmDirs,
        padDirs: env.padDirs,
        psmOutputDir: env.defaultPsmOutputDir || prev.psmOutputDir
      }));
      toast.success(
        `已识别 ${env.draDirs.length} 个 DRA 目录、${env.psmDirs.length} 个 PSM 目录、${env.padDirs.length} 个 PAD 目录`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDetecting(false);
    }
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearCache();
      toast.success("已清空几何索引缓存");
    } finally {
      setClearing(false);
    }
  };

  const renderDirSection = (key: DirListKey, title: string, hint: string) => (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <Label className="text-xs font-medium">{title}</Label>
          <p className="text-[11px] text-muted-foreground">{hint}</p>
        </div>
        <Button type="button" size="sm" variant="outline" className="shrink-0 px-2 text-xs" onClick={() => void handleAddDir(key)}>
          <IconPlaceholder lucide="FolderPlus" hugeicons="FolderAddIcon" remixicon="RiFolderAddLine" className="mr-1 size-3.5" />
          添加
        </Button>
      </div>
      {draft[key].length === 0 ? (
        <div className={cn("border border-dashed border-border px-3 py-2 text-xs text-muted-foreground", SHADCN_ITEM_RADIUS)}>
          未配置目录
        </div>
      ) : (
        <div className="min-w-0 space-y-1">
          {draft[key].map((dir, idx) => (
            <div
              key={`${key}-${dir}`}
              className={cn(
                "flex min-w-0 items-center justify-between gap-1.5 border border-border/80 bg-muted/30 px-2.5 py-1 text-xs",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="min-w-0 flex-1 truncate font-mono" title={dir}>
                {isCompactDialog || dir.length > dirMaxChars ? formatMiddleEllipsisPath(dir, dirMaxChars) : dir}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="shrink-0"
                onClick={() => handleRemoveDir(key, idx)}
                title="移除"
              >
                <IconPlaceholder lucide="X" hugeicons="Cancel01Icon" remixicon="RiCloseLine" className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[86vh] w-[calc(100vw-1.5rem)] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-10">
          <DialogTitle className="text-sm">封装库目录与引擎设置</DialogTitle>
          <DialogDescription className="text-xs">
            自动读取 pcbenv/env 中的 psmpath 与 padpath，也可手动增删目录。
          </DialogDescription>
        </DialogHeader>
        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
          <div ref={setBodyEl} className="min-w-0 space-y-4 px-4 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">一键从本机 Allegro 环境读取</span>
              <Button type="button" size="sm" variant="secondary" className="shrink-0 text-xs" disabled={detecting} onClick={() => void handleAutoDetect()}>
                <IconPlaceholder lucide="Sparkles" hugeicons="SparklesIcon" remixicon="RiSparklingLine" className="mr-1 size-3.5" />
                {detecting ? "识别中..." : "从 env 自动识别"}
              </Button>
            </div>

            {renderDirSection("draDirs", "DRA 源文件目录", "用于预览、体检、微调、批量规范及编译 .psm")}
            {renderDirSection("psmDirs", "PSM 编译产物目录", "用于配对过期检测及无 .dra 时的只读预览")}
            {renderDirSection("padDirs", "PAD / 焊盘依赖目录", "用于缺失焊盘体检与替换焊盘下拉选择")}

            <div className="min-w-0 space-y-1.5">
              <Label className="text-xs font-medium">PSM 默认编译输出目录</Label>
              <div className="flex min-w-0 items-center gap-2">
                <Input
                  value={draft.psmOutputDir}
                  onChange={(e) => setDraft((prev) => ({ ...prev, psmOutputDir: e.target.value }))}
                  placeholder="留空则输出到 .dra 同目录"
                  className={cn(
                    "min-w-0 flex-1 font-mono text-xs",
                    !psmOutSafety.safe &&
                      "border-amber-500/70 focus-visible:border-amber-500"
                  )}
                />
                <Button type="button" variant="outline" className="shrink-0 text-xs" onClick={() => void handlePickPsmOut()}>
                  浏览
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {CADENCE_PATH_RULE_HINT_ZH}
              </p>
            </div>

            <CadencePathWarningBanner issues={pathIssues} />

            <div className="min-w-0 space-y-3 border-t border-border pt-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">递归扫描子目录</div>
                  <div className="text-[11px] text-muted-foreground">自动跳过 LogFile 与 .boomflow_backup</div>
                </div>
                <Switch
                  className="shrink-0"
                  checked={draft.includeSubdirs}
                  onCheckedChange={(v) => setDraft((prev) => ({ ...prev, includeSubdirs: v }))}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">企业加密环境兼容模式</div>
                  <div className="text-[11px] text-muted-foreground">若 DLP 拦截无头进程，开启后以可见 Allegro 窗口执行</div>
                </div>
                <Switch
                  className="shrink-0"
                  checked={draft.encryptedEnvMode}
                  onCheckedChange={(v) => setDraft((prev) => ({ ...prev, encryptedEnvMode: v }))}
                />
              </div>
              <div className="flex items-center justify-between gap-3 pt-0.5">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">本地增量索引缓存</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground" title={cacheDir}>
                    {cacheDir
                      ? isCompactDialog || cacheDir.length > cacheMaxChars
                        ? formatMiddleEllipsisPath(cacheDir, cacheMaxChars)
                        : cacheDir
                      : "-"}
                  </div>
                </div>
                <Button type="button" size="sm" variant="outline" className="shrink-0 text-xs" disabled={clearing} onClick={() => void handleClear()}>
                  {clearing ? "清空中..." : "清空缓存"}
                </Button>
              </div>
            </div>
          </div>
        </ScrollArea>
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row items-center justify-end gap-2 rounded-none border-t border-border bg-muted/40 px-4 py-2.5">
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              onSave(draft);
              onOpenChange(false);
            }}
          >
            保存并扫描
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
