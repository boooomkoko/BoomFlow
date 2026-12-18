import { useEffect, useLayoutEffect, useState } from "react";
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
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type { IbomConfig } from "@/features/boomflow/types";
import { formatMiddleEllipsisPath } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

interface IbomConfigDialogProps {
  open: boolean;
  config: IbomConfig;
  cacheDir: string;
  cachedCount: number;
  onOpenChange: (open: boolean) => void;
  onSave: (next: IbomConfig) => void;
  onClearCache: () => Promise<void>;
}

export function IbomConfigDialog({
  open,
  config,
  cacheDir,
  cachedCount,
  onOpenChange,
  onSave,
  onClearCache
}: IbomConfigDialogProps) {
  const [draft, setDraft] = useState<IbomConfig>(config);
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

  const handleAddDir = async () => {
    const picked = await boomflowApi.pickDirectory();
    if (!picked) return;
    setDraft((prev) => {
      const exists = prev.pcbDirs.some((d) => d.toLowerCase() === picked.toLowerCase());
      if (exists) return prev;
      return { ...prev, pcbDirs: [...prev.pcbDirs, picked] };
    });
  };

  const handleRemoveDir = (idx: number) => {
    setDraft((prev) => ({ ...prev, pcbDirs: prev.pcbDirs.filter((_, i) => i !== idx) }));
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearCache();
      toast.success("已清空 iBOM 本地解析缓存");
    } finally {
      setClearing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[86vh] w-[calc(100vw-1.5rem)] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-10">
          <DialogTitle className="text-sm">PCB 目录与 iBOM 导出设置</DialogTitle>
          <DialogDescription className="text-xs">
            配置本地 PCB 工程扫描目录（自动识别 .brd / .mcm / .sip 与 iBOM .json），以及 SKILL 导出参数。
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
          <div ref={setBodyEl} className="min-w-0 space-y-4 px-4 py-3.5">
            {/* PCB directories */}
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <Label className="text-xs font-medium">PCB 工程扫描目录</Label>
                  <p className="text-[11px] text-muted-foreground">
                    添加项目根目录后可在工作台直接切换任意 .brd 文件导出并渲染
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="shrink-0 px-2 text-xs"
                  onClick={() => void handleAddDir()}
                >
                  <IconPlaceholder
                    lucide="FolderPlus"
                    hugeicons="FolderAddIcon"
                    remixicon="RiFolderAddLine"
                    className="mr-1 size-3.5"
                  />
                  添加目录
                </Button>
              </div>

              {draft.pcbDirs.length === 0 ? (
                <div
                  className={cn(
                    "border border-dashed border-border px-3 py-2 text-xs text-muted-foreground",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  尚未配置工程目录（仍可直接导出当前桥接工程或选择单个 .brd 文件）
                </div>
              ) : (
                <div className="min-w-0 space-y-1">
                  {draft.pcbDirs.map((dir, idx) => (
                    <div
                      key={dir}
                      className={cn(
                        "flex min-w-0 items-center justify-between gap-1.5 border border-border/80 bg-muted/30 px-2.5 py-1 text-xs",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono" title={dir}>
                        {isCompactDialog || dir.length > dirMaxChars
                          ? formatMiddleEllipsisPath(dir, dirMaxChars)
                          : dir}
                      </span>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        className="shrink-0"
                        onClick={() => handleRemoveDir(idx)}
                        title="移除"
                      >
                        <IconPlaceholder
                          lucide="X"
                          hugeicons="Cancel01Icon"
                          remixicon="RiCloseLine"
                          className="size-3.5"
                        />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium">递归扫描子目录</div>
                <div className="text-[11px] text-muted-foreground">
                  自动跳过 LogFile、.boomflow_backup 与 signoise.run
                </div>
              </div>
              <Switch
                className="shrink-0"
                checked={draft.includeSubdirs}
                onCheckedChange={(v) => setDraft((prev) => ({ ...prev, includeSubdirs: v }))}
              />
            </div>

            {/* Export Options */}
            <div className="min-w-0 space-y-3 border-t border-border pt-3">
              <div className="text-xs font-medium text-foreground">SKILL 导出选项</div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">导出表层走线、过孔与铺铜</div>
                  <div className="text-[11px] text-muted-foreground">
                    开启后支持点击走线查网络；超大板关闭可显著加速导出并减小 HTML 体积
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  checked={draft.exportOptions.includeCopper}
                  onCheckedChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      exportOptions: { ...prev.exportOptions, includeCopper: v }
                    }))
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">矢量文字路径 (axlText2Lines)</div>
                  <div className="text-[11px] text-muted-foreground">
                    1:1 还原 Allegro 丝印/装配字体笔画；关闭则使用轻量字体文本
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  checked={draft.exportOptions.textsAsSvgPaths}
                  onCheckedChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      exportOptions: { ...prev.exportOptions, textsAsSvgPaths: v }
                    }))
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">企业加密环境兼容模式</div>
                  <div className="text-[11px] text-muted-foreground">
                    若 DLP 拦截后台无头 Allegro 进程，开启后以可见窗口执行本地 .brd 导出
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  checked={draft.exportOptions.encryptedEnvMode}
                  onCheckedChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      exportOptions: { ...prev.exportOptions, encryptedEnvMode: v }
                    }))
                  }
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">默认版本号 (Revision)</Label>
                  <Input
                    value={draft.exportOptions.revision}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        exportOptions: { ...prev.exportOptions, revision: e.target.value }
                      }))
                    }
                    placeholder="如 V1.0 / Rev A"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">默认公司 / 团队名称</Label>
                  <Input
                    value={draft.exportOptions.company}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        exportOptions: { ...prev.exportOptions, company: e.target.value }
                      }))
                    }
                    placeholder="可选，写入导出 HTML 标题栏"
                    className="text-xs"
                  />
                </div>
              </div>
            </div>

            {/* Cache info */}
            <div className="min-w-0 space-y-1 border-t border-border pt-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">
                    本地解析缓存 ({cachedCount} 份)
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground" title={cacheDir}>
                    {cacheDir
                      ? isCompactDialog || cacheDir.length > cacheMaxChars
                        ? formatMiddleEllipsisPath(cacheDir, cacheMaxChars)
                        : cacheDir
                      : "-"}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="shrink-0 text-xs"
                  disabled={clearing}
                  onClick={() => void handleClear()}
                >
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
