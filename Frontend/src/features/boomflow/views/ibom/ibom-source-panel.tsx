import { useMemo, useState, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle
} from "@/components/ui/item";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  AllegroBridgeSession,
  IbomContextResult,
  IbomPcbFileItem
} from "@/features/boomflow/types";
import { formatMiddleEllipsisPath } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { formatFileSize, formatMtime, type IbomExportMeta } from "./ibom-types";

// =============================================================================
// Unified Board Source Switcher Popover (Single Source of Truth when switching)
// =============================================================================

interface IbomSourcePopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  context: IbomContextResult | null;
  sessions: AllegroBridgeSession[];
  pcbFiles: IbomPcbFileItem[];
  dirCount: number;
  exportMeta: IbomExportMeta | null;
  exporting: boolean;
  scanning: boolean;
  onLoadBridged: (port?: number | null) => void;
  onLoadFile: (path: string, force?: boolean) => void;
  onPickSingleFile: () => void;
  onRefreshContext: () => void;
  onRescanDirs: () => void;
  onOpenConfig: () => void;
}

export function IbomSourcePopover({
  open,
  onOpenChange,
  trigger,
  context,
  sessions,
  pcbFiles,
  dirCount,
  exportMeta,
  exporting,
  scanning,
  onLoadBridged,
  onLoadFile,
  onPickSingleFile,
  onRefreshContext,
  onRescanDirs,
  onOpenConfig
}: IbomSourcePopoverProps) {
  const [search, setSearch] = useState("");

  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return pcbFiles;
    return pcbFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [pcbFiles, search]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-2.5 p-3 text-xs">
        {/* Section 1: Online Allegro Bridge Sessions */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <span
                className={cn(
                  "size-2 rounded-full",
                  context?.bridgeReady
                    ? "bg-emerald-500"
                    : context?.allegroRunning
                      ? "bg-amber-500"
                      : "bg-muted-foreground/40"
                )}
              />
              在线 Allegro 工程
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onRefreshContext}
              title="刷新 Allegro 桥接状态"
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className="size-3"
              />
              <span>刷新</span>
            </Button>
          </div>

          {sessions.length > 0 ? (
            <div className="space-y-1">
              {sessions.map((sess) => {
                const isActiveBridged =
                  exportMeta?.sourceKind === "bridged" &&
                  (exportMeta.bridgePort === sess.port ||
                    (exportMeta.bridgePort == null && sessions.length === 1));
                return (
                  <button
                    key={sess.port}
                    type="button"
                    disabled={exporting}
                    onClick={() => onLoadBridged(sess.port)}
                    className={cn(
                      "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 border px-2.5 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-50",
                      SHADCN_ITEM_RADIUS,
                      isActiveBridged
                        ? "border-primary bg-primary/10"
                        : "border-border/80 bg-muted/25 hover:border-primary/50 hover:bg-muted/50"
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div
                        className="truncate font-mono text-[11px] font-medium"
                        title={sess.designName || `Allegro :${sess.port}`}
                      >
                        {sess.designName || `Allegro :${sess.port}`}
                      </div>
                      <div className="font-mono text-[10px] text-muted-foreground">
                        127.0.0.1:{sess.port}
                      </div>
                    </div>
                    <Badge
                      variant={isActiveBridged ? "default" : "secondary"}
                      className="shrink-0 text-[10px]"
                    >
                      {isActiveBridged ? "重新同步" : "载入"}
                    </Badge>
                  </button>
                );
              })}
            </div>
          ) : (
            <div
              className={cn(
                "border border-dashed border-border px-2.5 py-2 text-[11px] text-muted-foreground",
                SHADCN_ITEM_RADIUS
              )}
            >
              {context?.allegroRunning
                ? "检测到 Allegro 正在运行，但未连接 BoomFlow 桥接"
                : "未检测到在线 Allegro 桥接，可打开本地 .brd / .json 文件"}
            </div>
          )}
        </div>

        <Separator />

        {/* Section 2: Local File & Configured Directories */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">本地文件与工程目录</span>
            {pcbFiles.length > 0 && (
              <span className="font-mono text-[10px] text-muted-foreground">
                {filteredFiles.length}/{pcbFiles.length}
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={exporting}
              onClick={onPickSingleFile}
            >
              <IconPlaceholder
                lucide="FolderOpen"
                hugeicons="FolderOpenIcon"
                remixicon="RiFolderOpenLine"
                className="size-3.5"
              />
              <span>打开文件...</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onOpenChange(false);
                onOpenConfig();
              }}
            >
              <IconPlaceholder
                lucide="SettingsIcon"
                hugeicons="SettingsIcon"
                remixicon="RiSettingsLine"
                className="size-3.5"
              />
              <span>{dirCount > 0 ? `目录 (${dirCount})` : "配置目录"}</span>
            </Button>
          </div>

          {pcbFiles.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1">
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索 .brd / .json..."
                  className="min-w-0 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  disabled={scanning}
                  onClick={onRescanDirs}
                  title="重新扫描已配置的 PCB 目录"
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="RefreshIcon"
                    remixicon="RiRefreshLine"
                    className={cn("size-3.5", scanning && "animate-spin")}
                  />
                </Button>
              </div>

              <ScrollArea viewportClassName="max-h-52 [&>div]:!block [&>div]:!w-full [&>div]:!min-w-0">
                <div className="space-y-1 p-0.5">
                  {filteredFiles.length === 0 ? (
                    <div className="py-4 text-center text-[11px] text-muted-foreground">
                      无匹配文件
                    </div>
                  ) : (
                    filteredFiles.slice(0, 80).map((f) => {
                      const isCurrent =
                        exportMeta?.sourcePath &&
                        exportMeta.sourcePath.toLowerCase() === f.path.toLowerCase();
                      return (
                        <button
                          key={f.id}
                          type="button"
                          disabled={exporting}
                          onClick={() => onLoadFile(f.path, false)}
                          title={f.path}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-50",
                            SHADCN_CONTROL_RADIUS,
                            isCurrent
                              ? "bg-primary/12 text-foreground"
                              : "hover:bg-muted/70"
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-mono text-[11px] font-medium">
                              {f.name}
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {formatMiddleEllipsisPath(f.dir, 30)}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {f.cached && (
                              <Badge
                                variant="outline"
                                className="border-emerald-500/40 px-1 text-[9px] text-emerald-600 dark:text-emerald-400"
                              >
                                缓存
                              </Badge>
                            )}
                            <Badge variant="secondary" className="px-1 font-mono text-[9px] uppercase">
                              {f.ext}
                            </Badge>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </ScrollArea>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// =============================================================================
// Clean First-Run / Unloaded Launchpad (Replaces empty 3-pane clutter)
// =============================================================================

interface IbomLaunchpadProps {
  context: IbomContextResult | null;
  sessions: AllegroBridgeSession[];
  pcbFiles: IbomPcbFileItem[];
  dirCount: number;
  exporting: boolean;
  exportLabel: string;
  scanning: boolean;
  errorText: string | null;
  onClearError: () => void;
  onLoadBridged: (port?: number | null) => void;
  onLoadFile: (path: string, force?: boolean) => void;
  onPickSingleFile: () => void;
  onRefreshContext: () => void;
  onRescanDirs: () => void;
  onOpenConfig: () => void;
}

export function IbomLaunchpad({
  context,
  sessions,
  pcbFiles,
  dirCount,
  exporting,
  exportLabel,
  scanning,
  errorText,
  onClearError,
  onLoadBridged,
  onLoadFile,
  onPickSingleFile,
  onRefreshContext,
  onRescanDirs,
  onOpenConfig
}: IbomLaunchpadProps) {
  const [query, setQuery] = useState("");

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return pcbFiles;
    return pcbFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [pcbFiles, query]);

  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 flex-col border border-border bg-card",
        SHADCN_PANEL_RADIUS
      )}
    >
      <ScrollArea
        className="min-h-0 flex-1"
        viewportClassName="[&>div]:!block [&>div]:!w-full [&>div]:!min-w-0"
      >
        <div className="mx-auto w-full min-w-0 max-w-2xl space-y-3 p-3.5">
          {errorText && (
            <Alert variant="destructive">
              <AlertTitle className="text-xs font-medium">载入 PCB 失败</AlertTitle>
              <AlertDescription className="space-y-2 text-xs">
                <p className="whitespace-pre-wrap break-words">{errorText}</p>
                <Button type="button" size="xs" variant="outline" onClick={onClearError}>
                  知道了
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {/* Step 1 Hero: Live Allegro Bridge */}
          <Card size="sm" className="min-w-0">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    context?.bridgeReady
                      ? "bg-emerald-500"
                      : context?.allegroRunning
                        ? "bg-amber-500"
                        : "bg-muted-foreground/40"
                  )}
                />
                <span>当前 Allegro 桥接工程</span>
              </CardTitle>
              <CardDescription className="text-xs">
                直接读取 Allegro 中已打开的 PCB 几何、走线、网络与 BOM，支持双向定位与一键导出离线 HTML。
              </CardDescription>
              <CardAction>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={exporting}
                  onClick={onRefreshContext}
                  title="刷新桥接检测"
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="RefreshIcon"
                    remixicon="RiRefreshLine"
                    className="size-3.5"
                  />
                </Button>
              </CardAction>
            </CardHeader>

            <CardContent className="min-w-0">
              {sessions.length > 0 ? (
                <ItemGroup className="min-w-0 gap-2">
                  {sessions.map((sess) => {
                    const displayName = sess.designName || `Allegro :${sess.port}`;
                    return (
                      <Item
                        key={sess.port}
                        variant="outline"
                        size="sm"
                        className="min-w-0 flex-nowrap items-center gap-2.5"
                      >
                        <ItemContent className="min-w-0 flex-1">
                          <ItemTitle
                            className="block w-full truncate font-mono text-xs"
                            title={displayName}
                          >
                            {displayName}
                          </ItemTitle>
                          <ItemDescription className="truncate font-mono text-[11px]">
                            127.0.0.1:{sess.port} · 在线就绪
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions className="shrink-0">
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            disabled={exporting}
                            onClick={() => onLoadBridged(sess.port)}
                          >
                            <IconPlaceholder
                              lucide="Zap"
                              hugeicons="ZapIcon"
                              remixicon="RiFlashlightLine"
                              className="size-3.5"
                            />
                            <span>载入位号图</span>
                          </Button>
                        </ItemActions>
                      </Item>
                    );
                  })}
                </ItemGroup>
              ) : (
                <Item variant="muted" size="sm">
                  <ItemContent>
                    <ItemTitle className="text-xs">
                      {context?.allegroRunning
                        ? "Allegro 已运行，但尚未建立桥接"
                        : "未检测到在线 Allegro 工程"}
                    </ItemTitle>
                    <ItemDescription className="text-[11px]">
                      在 Allegro 中打开 .brd 并连接桥接即可一键载入，或在下方直接打开本地 .brd / iBOM .json。
                    </ItemDescription>
                  </ItemContent>
                </Item>
              )}
            </CardContent>
          </Card>

          {/* Step 2: Local Files & Configured Directories */}
          <Card size="sm" className="min-w-0">
            <CardHeader>
              <CardTitle className="text-sm">本地 PCB 文件与工程目录</CardTitle>
              <CardDescription className="text-xs">
                支持 .brd / .mcm / .sip（首次解析自动写入缓存，二次秒开）及 iBOM Spec v1 .json。
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={exporting}
                  onClick={onPickSingleFile}
                >
                  <IconPlaceholder
                    lucide="FolderOpen"
                    hugeicons="FolderOpenIcon"
                    remixicon="RiFolderOpenLine"
                    className="size-3.5"
                  />
                  <span>打开 .brd / .json</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onOpenConfig}
                >
                  <IconPlaceholder
                    lucide="SettingsIcon"
                    hugeicons="SettingsIcon"
                    remixicon="RiSettingsLine"
                    className="size-3.5"
                  />
                  <span>{dirCount > 0 ? `扫描目录 (${dirCount})` : "配置扫描目录"}</span>
                </Button>
              </div>
              {pcbFiles.length > 0 ? (
                <>
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="按文件名或目录路径筛选..."
                      className="min-w-0 flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      disabled={scanning}
                      onClick={onRescanDirs}
                      title="重新扫描 PCB 目录"
                    >
                      <IconPlaceholder
                        lucide="RefreshCw"
                        hugeicons="RefreshIcon"
                        remixicon="RiRefreshLine"
                        className={cn("size-3.5", scanning && "animate-spin")}
                      />
                    </Button>
                  </div>

                  {filteredFiles.length === 0 ? (
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      没有匹配的 PCB 文件
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {filteredFiles.slice(0, 60).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          disabled={exporting}
                          onClick={() => onLoadFile(item.path, false)}
                          className={cn(
                            "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 border border-border/80 bg-background/60 px-2.5 py-2 text-left transition-colors hover:border-primary/50 hover:bg-muted/50 disabled:pointer-events-none disabled:opacity-50",
                            SHADCN_ITEM_RADIUS
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="min-w-0 flex-1 truncate font-mono text-xs font-medium"
                              title={item.path}
                            >
                              {item.name}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {item.cached && (
                                <Badge
                                  variant="outline"
                                  className="border-emerald-500/40 px-1.5 text-[10px] text-emerald-600 dark:text-emerald-400"
                                >
                                  已缓存
                                </Badge>
                              )}
                              <Badge variant="secondary" className="px-1.5 font-mono text-[10px] uppercase">
                                {item.ext}
                              </Badge>
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                            <span className="min-w-0 flex-1 truncate" title={item.dir}>
                              {formatMiddleEllipsisPath(item.dir, 46)}
                            </span>
                            <span className="shrink-0">
                              {formatFileSize(item.size)} · {formatMtime(item.mtimeMs)}
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <div
                  className={cn(
                    "flex flex-col items-center justify-center gap-2 border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span>
                    {scanning
                      ? "正在扫描已配置的 PCB 目录..."
                      : dirCount === 0
                        ? "尚未配置常驻 PCB 工程目录；你可直接打开单个 .brd / .json 文件，或添加常用项目文件夹。"
                        : "已配置的目录中暂未发现 .brd / .mcm / .sip / iBOM .json 文件。"}
                  </span>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </ScrollArea>

      {/* Loading overlay while first board is being parsed */}
      {exporting && (
        <div
          className={cn(
            "absolute inset-0 z-30 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs",
            SHADCN_PANEL_RADIUS
          )}
        >
          <div
            className={cn(
              "flex max-w-xs flex-col items-center gap-2.5 border border-border bg-card px-5 py-4 text-center shadow-lg",
              SHADCN_PANEL_RADIUS
            )}
          >
            <IconPlaceholder
              lucide="RefreshCw"
              hugeicons="RefreshIcon"
              remixicon="RiRefreshLine"
              className="size-5 animate-spin text-primary"
            />
            <div className="text-xs font-medium">
              {exportLabel || "正在从 Allegro 读取 PCB 几何与 BOM 数据..."}
            </div>
            <div className="text-[11px] text-muted-foreground">
              复杂单板首次解析可能需要数秒，完成后将自动写入本地缓存
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
