import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Item, ItemActions, ItemContent, ItemTitle } from "@/components/ui/item";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

export interface SchDiffConfig {
  dsnDirs: string[];
  includeSubdirs: boolean;
  enableNearRename: boolean;
  defaultPassword: string;
}

interface SchDiffConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: SchDiffConfig;
  onSave: (next: SchDiffConfig) => void;
  onClearCache: () => Promise<void>;
}

export function SchDiffConfigDialog({
  open,
  onOpenChange,
  config,
  onSave,
  onClearCache
}: SchDiffConfigDialogProps) {
  const [draft, setDraft] = useState<SchDiffConfig>(config);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft({
        dsnDirs: [...config.dsnDirs],
        includeSubdirs: config.includeSubdirs,
        enableNearRename: config.enableNearRename,
        defaultPassword: config.defaultPassword
      });
    }
  }, [open, config]);

  const handleAddDir = async () => {
    const picked = await boomflowApi.pickDirectory();
    if (!picked) return;
    setDraft((prev) => {
      if (prev.dsnDirs.some((d) => d.toLowerCase() === picked.toLowerCase())) {
        return prev;
      }
      return { ...prev, dsnDirs: [...prev.dsnDirs, picked] };
    });
  };

  const handleRemoveDir = (dir: string) => {
    setDraft((prev) => ({
      ...prev,
      dsnDirs: prev.dsnDirs.filter((d) => d !== dir)
    }));
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearCache();
    } finally {
      setClearing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>原理图对比配置</DialogTitle>
          <DialogDescription>
            配置本地 .DSN 原理图扫描目录、智能网络重命名算法及加密原理图默认密码。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-xs">
          {/* DSN Scan Directories */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">本地 .DSN 扫描目录</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void handleAddDir()}>
                <IconPlaceholder
                  lucide="FolderPlus"
                  hugeicons="FolderAddIcon"
                  remixicon="RiFolderAddLine"
                  className="mr-1.5 size-3.5"
                />
                添加目录
              </Button>
            </div>

            {draft.dsnDirs.length === 0 ? (
              <div
                className={cn(
                  "border border-dashed border-border bg-muted/30 p-3 text-center text-muted-foreground",
                  SHADCN_PANEL_RADIUS
                )}
              >
                暂未配置目录。添加工程文件夹后可在 A / B 槽位中快速检索各版本 .DSN。
              </div>
            ) : (
              <ScrollArea
                className={cn("border border-border bg-muted/20", SHADCN_PANEL_RADIUS)}
                viewportClassName="max-h-36 [&>div]:!block"
              >
                <div className="space-y-1 p-1.5">
                  {draft.dsnDirs.map((dir) => (
                    <Item key={dir} variant="outline" size="sm">
                      <ItemContent>
                        <ItemTitle className="truncate font-mono text-[11px]">{dir}</ItemTitle>
                      </ItemContent>
                      <ItemActions>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          title="移除目录"
                          onClick={() => handleRemoveDir(dir)}
                        >
                          <IconPlaceholder
                            lucide="Trash2"
                            hugeicons="Delete02Icon"
                            remixicon="RiDeleteBinLine"
                            className="size-3.5"
                          />
                        </Button>
                      </ItemActions>
                    </Item>
                  ))}
                </div>
              </ScrollArea>
            )}

            <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-muted-foreground">
              <Checkbox
                checked={draft.includeSubdirs}
                onCheckedChange={(v) => setDraft((p) => ({ ...p, includeSubdirs: v === true }))}
              />
              <span>递归扫描子目录（自动跳过 .git / Backup / Allegro）</span>
            </label>
          </div>

          <Separator />

          {/* Semantic Diff Options */}
          <div className="space-y-2">
            <div className="font-medium text-foreground">语义对比与加密选项</div>
            <label className="flex cursor-pointer items-start gap-2 text-muted-foreground">
              <Checkbox
                checked={draft.enableNearRename}
                onCheckedChange={(v) => setDraft((p) => ({ ...p, enableNearRename: v === true }))}
                className="mt-0.5"
              />
              <span>
                启用近似重命名检测（基于关键引脚覆盖率识别“改名且伴随少量增删引脚”的网络，自动忽略测试点干扰）
              </span>
            </label>

            <div className="space-y-1 pt-1">
              <label className="block text-[11px] text-muted-foreground">
                加密 .DSN 默认密码（可选，用于 SYENCRYPT01 密码保护设计）
              </label>
              <Input
                type="password"
                value={draft.defaultPassword}
                onChange={(e) => setDraft((p) => ({ ...p, defaultPassword: e.target.value }))}
                placeholder="留空则在打开加密文件时提示..."
              />
            </div>
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">清理内存中的 .DSN 解析缓存</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={clearing}
              onClick={() => void handleClear()}
            >
              {clearing ? "清理中..." : "清理缓存"}
            </Button>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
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
            保存配置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
