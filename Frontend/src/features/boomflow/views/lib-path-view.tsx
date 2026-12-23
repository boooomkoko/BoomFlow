import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CadencePathWarningBanner } from "@/features/boomflow/components/cadence-path-warning-banner";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type {
  LibPathEntry,
  LibPathSnapshot,
  LibPathVarName
} from "@/features/boomflow/types";
import {
  checkCadencePathSafety,
  formatCadencePathWarning,
  formatMiddleEllipsisPath
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

const LIB_VARS: { id: LibPathVarName; short: string }[] = [
  { id: "psmpath", short: "psm" },
  { id: "padpath", short: "pad" },
  { id: "steppath", short: "step" },
  { id: "devpath", short: "dev" }
];

export function LibPathView() {
  const { t, i18n } = useTranslation("lib-path");
  const locale: "zh" | "en" = i18n.language.toLowerCase().startsWith("en") ? "en" : "zh";
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [snapshot, setSnapshot] = useState<LibPathSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeVar, setActiveVar] = useState<LibPathVarName>("psmpath");
  const [persistEnv, setPersistEnv] = useState(true);
  const [inputPath, setInputPath] = useState("");
  const [targetVars, setTargetVars] = useState<LibPathVarName[]>([
    "psmpath",
    "padpath"
  ]);

  const isInteractionLocked = busy || !bridgeAvailable;

  const handleLoad = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        if (!silent) toast.error(t("bridgeNotAvailable"));
        return;
      }
      setLoading(true);
      try {
        const res = await boomflowApi.libPathGetAll();
        setSnapshot(res);
        if (!silent) toast.success(t("loadedToast"));
      } catch (err) {
        if (!silent) {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(t("loadFailedToast"), { description: msg });
        }
      } finally {
        setLoading(false);
      }
    },
    [bridgeAvailable, t]
  );

  useEffect(() => {
    if (bridgeAvailable && !snapshot) {
      void handleLoad(true);
    }
  }, [bridgeAvailable, snapshot, handleLoad]);

  const inputPathSafety = useMemo(
    () => checkCadencePathSafety(inputPath, { locale }),
    [inputPath, locale]
  );

  const handleBrowse = useCallback(async () => {
    const picked = await boomflowApi.pickDirectory();
    if (picked) {
      const normalized = picked.replace(/\\/g, "/");
      setInputPath(normalized);
      const safety = checkCadencePathSafety(normalized, { locale });
      if (!safety.safe) {
        toast.warning(formatCadencePathWarning(safety, t("inputPathLabel"), locale), {
          duration: 6000
        });
      }
    }
  }, [locale, t]);

  const toggleTargetVar = useCallback((v: LibPathVarName) => {
    setTargetVars((prev) =>
      prev.includes(v) ? prev.filter((item) => item !== v) : [...prev, v]
    );
  }, []);

  const handleAdd = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const dir = inputPath.trim();
    if (!dir) {
      toast.error(t("emptyPathError"));
      return;
    }
    if (targetVars.length === 0) {
      toast.error(t("emptyTargetError"));
      return;
    }

    const safety = checkCadencePathSafety(dir, { locale });
    if (!safety.safe) {
      toast.warning(formatCadencePathWarning(safety, t("inputPathLabel"), locale), {
        duration: 6000
      });
    }

    const result = await runToolAction(() =>
      boomflowApi.libPathAddToVars({
        dirPath: dir,
        vars: targetVars,
        persistEnv,
        position: "prepend"
      })
    );
    if (result.ok) {
      setSnapshot(result.data);
      setInputPath("");
      toast.success(
        t("addedToast", {
          vars: targetVars.join(", ")
        })
      );
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [bridgeAvailable, inputPath, targetVars, persistEnv, runToolAction, locale, t]);

  const commitVarList = useCallback(
    async (varName: LibPathVarName, nextPaths: string[], customToast?: string) => {
      if (!bridgeAvailable) {
        toast.error(t("bridgeNotAvailable"));
        return;
      }
      const result = await runToolAction(() =>
        boomflowApi.libPathSetVar({
          varName,
          paths: nextPaths,
          persistEnv
        })
      );
      if (result.ok) {
        setSnapshot(result.data);
        toast.success(customToast || t("updatedToast", { varName }));
        return;
      }
      toast.error(t("actionFailedToast"), {
        description: result.error.detail || result.error.message
      });
    },
    [bridgeAvailable, persistEnv, runToolAction, t]
  );

  const handleMove = useCallback(
    (varName: LibPathVarName, index: number, targetIndex: number) => {
      const list = snapshot?.paths?.[varName] ?? [];
      if (
        index < 0 ||
        index >= list.length ||
        targetIndex < 0 ||
        targetIndex >= list.length ||
        index === targetIndex
      ) {
        return;
      }
      const next = list.map((e) => e.path);
      const [item] = next.splice(index, 1);
      next.splice(targetIndex, 0, item);
      void commitVarList(varName, next);
    },
    [snapshot, commitVarList]
  );

  const handleRemove = useCallback(
    (varName: LibPathVarName, index: number) => {
      const list = snapshot?.paths?.[varName] ?? [];
      if (index < 0 || index >= list.length) return;
      const next = list.filter((_, i) => i !== index).map((e) => e.path);
      void commitVarList(varName, next);
    },
    [snapshot, commitVarList]
  );

  const handleCleanMissing = useCallback(
    (varName: LibPathVarName) => {
      const list = snapshot?.paths?.[varName] ?? [];
      const kept = list.filter((e) => e.exists || e.isRelative);
      const removedCount = list.length - kept.length;
      if (removedCount <= 0) return;
      void commitVarList(
        varName,
        kept.map((e) => e.path),
        t("cleanedToast", { count: removedCount })
      );
    },
    [snapshot, commitVarList, t]
  );

  const handleRestore = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const result = await runToolAction(() =>
      boomflowApi.libPathRestoreBackup({ persistEnv })
    );
    if (result.ok) {
      setSnapshot(result.data);
      toast.success(t("restoredToast"));
      return;
    }
    toast.error(t("actionFailedToast"), {
      description: result.error.detail || result.error.message
    });
  }, [bridgeAvailable, persistEnv, runToolAction, t]);

  const handleOpenFolder = useCallback((pathStr: string) => {
    void boomflowApi.openLocalPath({ path: pathStr.replace(/\//g, "\\") });
  }, []);

  const currentEntries = useMemo<LibPathEntry[]>(
    () => snapshot?.paths?.[activeVar] ?? [],
    [snapshot, activeVar]
  );

  const missingCount = useMemo(
    () => currentEntries.filter((e) => !e.exists && !e.isRelative).length,
    [currentEntries]
  );

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-4">
      <Card className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        <CardHeader className="space-y-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <CardTitle className="truncate">{t("title")}</CardTitle>
            <div className="flex shrink-0 items-center gap-1.5">
              {snapshot?.hasBackup ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleRestore()}
                  disabled={isInteractionLocked}
                >
                  <IconPlaceholder
                    lucide="Undo2"
                    hugeicons="UndoIcon"
                    remixicon="RiArrowGoBackLine"
                    className="size-3.5"
                  />
                  {t("undo")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleLoad(false)}
                disabled={isInteractionLocked || loading}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRefreshLine"
                  className={cn("size-3.5", loading && "animate-spin")}
                />
                {loading ? t("refreshing") : t("refresh")}
              </Button>
            </div>
          </div>

          {/* Scope selector & env file strip */}
          <div
            className={cn(
              "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border border-border bg-muted/30 px-2.5 py-1.5 text-xs",
              SHADCN_ITEM_RADIUS
            )}
          >
            <span
              className="truncate font-mono text-[11px] text-muted-foreground"
              title={snapshot?.envFile || undefined}
            >
              {snapshot?.envFile
                ? formatMiddleEllipsisPath(snapshot.envFile, 30)
                : bridgeAvailable
                  ? t("envNotLoaded")
                  : t("bridgeNotAvailable")}
            </span>
            <div
              className={cn(
                "inline-flex shrink-0 items-center border border-input bg-muted/40 p-0.5",
                SHADCN_CONTROL_RADIUS
              )}
            >
              <button
                type="button"
                title={t("scopeEnvHint")}
                onClick={() => setPersistEnv(true)}
                className={cn(
                  "cursor-pointer px-2 py-0.5 text-[11px] font-medium transition-colors",
                  SHADCN_CONTROL_RADIUS,
                  persistEnv
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("scopeEnv")}
              </button>
              <button
                type="button"
                title={t("scopeSessionHint")}
                onClick={() => setPersistEnv(false)}
                className={cn(
                  "cursor-pointer px-2 py-0.5 text-[11px] font-medium transition-colors",
                  SHADCN_CONTROL_RADIUS,
                  !persistEnv
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("scopeSession")}
              </button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
          {/* Add directory panel */}
          <div
            className={cn(
              "space-y-2.5 border border-border bg-muted/20 p-3",
              SHADCN_PANEL_RADIUS
            )}
          >
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
              <Input
                placeholder={t("addPlaceholder")}
                value={inputPath}
                onChange={(e) => setInputPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && inputPath.trim()) {
                    void handleAdd();
                  }
                }}
                disabled={isInteractionLocked}
                className={cn(
                  "min-w-0 font-mono text-xs",
                  !inputPathSafety.safe &&
                    "border-amber-500/70 focus-visible:border-amber-500"
                )}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleBrowse()}
                disabled={isInteractionLocked}
              >
                <IconPlaceholder
                  lucide="FolderOpen"
                  hugeicons="FolderOpenIcon"
                  remixicon="RiFolderOpenLine"
                  className="size-3.5"
                />
                {t("browse")}
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t("pathRuleHint")}
            </p>
            <CadencePathWarningBanner
              locale={locale}
              issues={[{ label: t("inputPathLabel"), result: inputPathSafety }]}
            />

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1">
                <Label className="mr-1 text-xs text-muted-foreground">
                  {t("targetLabel")}
                </Label>
                {LIB_VARS.map((v) => {
                  const checked = targetVars.includes(v.id);
                  return (
                    <button
                      key={v.id}
                      type="button"
                      disabled={isInteractionLocked}
                      onClick={() => toggleTargetVar(v.id)}
                      className={cn(
                        "cursor-pointer border px-2 py-0.5 font-mono text-[11px] font-medium transition-colors",
                        SHADCN_CONTROL_RADIUS,
                        checked
                          ? "border-primary bg-primary/12 text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
                        isInteractionLocked && "pointer-events-none opacity-50"
                      )}
                    >
                      {v.short}
                    </button>
                  );
                })}
              </div>
              <Button
                type="button"
                size="sm"
                className="w-full"
                onClick={() => void handleAdd()}
                disabled={
                  isInteractionLocked ||
                  !inputPath.trim() ||
                  targetVars.length === 0
                }
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="Add01Icon"
                  remixicon="RiAddLine"
                  className="size-3.5"
                />
                {t("addToSelected")}
              </Button>
            </div>
          </div>

          {/* 4-variable path tabs */}
          <Tabs
            value={activeVar}
            onValueChange={(val) => setActiveVar(val as LibPathVarName)}
            className="flex min-h-0 w-full flex-1 flex-col"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-4">
              {LIB_VARS.map((v) => (
                <TabsTrigger key={v.id} value={v.id} className="font-mono text-xs">
                  {v.short}
                </TabsTrigger>
              ))}
            </TabsList>

            {LIB_VARS.map((v) => (
              <TabsContent
                key={v.id}
                value={v.id}
                className="mt-3 flex min-h-0 flex-1 flex-col gap-2.5 data-[state=inactive]:hidden"
              >
                <div className="flex shrink-0 items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-foreground">
                      {t(`vars.${v.id}`)}
                    </span>
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      {currentEntries.length}
                    </Badge>
                    {missingCount > 0 ? (
                      <Badge variant="destructive" className="text-[10px]">
                        {t("missingCount", { count: missingCount })}
                      </Badge>
                    ) : null}
                  </div>
                  {missingCount > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="px-2 text-xs text-destructive hover:text-destructive"
                      onClick={() => handleCleanMissing(v.id)}
                      disabled={isInteractionLocked}
                    >
                      {t("cleanMissing")}
                    </Button>
                  ) : null}
                </div>

                <div
                  className={cn(
                    "flex min-h-[220px] flex-1 flex-col overflow-hidden border border-border bg-card",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  {currentEntries.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center px-4 py-8 text-center text-xs text-muted-foreground">
                      {t("emptyList")}
                    </div>
                  ) : (
                    <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
                      <div className="divide-y divide-border">
                        {currentEntries.map((entry, idx) => {
                          const isMissing = !entry.exists && !entry.isRelative;
                          return (
                            <div
                              key={`${entry.path}-${idx}`}
                              className="group grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-2.5 py-2 text-xs transition-colors hover:bg-accent/40"
                            >
                              <span className="mt-0.5 w-4 text-right font-mono text-[10px] text-muted-foreground/70 tabular-nums">
                                {idx + 1}
                              </span>
                              <div className="min-w-0 space-y-1">
                                <div
                                  className={cn(
                                    "break-all font-mono text-[11px] leading-relaxed",
                                    isMissing
                                      ? "text-destructive line-through decoration-destructive/60"
                                      : "text-foreground"
                                  )}
                                >
                                  {entry.path}
                                </div>
                                {isMissing ? (
                                  <Badge
                                    variant="destructive"
                                    className="h-4 px-1.5 text-[9px]"
                                  >
                                    {t("missingBadge")}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  title={t("moveUp")}
                                  disabled={isInteractionLocked || idx === 0}
                                  onClick={() => handleMove(v.id, idx, idx - 1)}
                                  className={cn("inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30", SHADCN_CONTROL_RADIUS)}
                                >
                                  <IconPlaceholder
                                    lucide="ArrowUp"
                                    hugeicons="ArrowUp01Icon"
                                    remixicon="RiArrowUpSLine"
                                    className="size-3.5"
                                  />
                                </button>
                                <button
                                  type="button"
                                  title={t("moveDown")}
                                  disabled={
                                    isInteractionLocked ||
                                    idx === currentEntries.length - 1
                                  }
                                  onClick={() => handleMove(v.id, idx, idx + 1)}
                                  className={cn("inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30", SHADCN_CONTROL_RADIUS)}
                                >
                                  <IconPlaceholder
                                    lucide="ArrowDown"
                                    hugeicons="ArrowDown01Icon"
                                    remixicon="RiArrowDownSLine"
                                    className="size-3.5"
                                  />
                                </button>
                                {entry.exists && !entry.isRelative ? (
                                  <button
                                    type="button"
                                    title={t("openFolder")}
                                    onClick={() => handleOpenFolder(entry.path)}
                                    className={cn("inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground", SHADCN_CONTROL_RADIUS)}
                                  >
                                    <IconPlaceholder
                                      lucide="ExternalLink"
                                      hugeicons="LinkSquare02Icon"
                                      remixicon="RiExternalLinkLine"
                                      className="size-3"
                                    />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  title={t("remove")}
                                  disabled={isInteractionLocked}
                                  onClick={() => handleRemove(v.id, idx)}
                                  className={cn("inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:pointer-events-none disabled:opacity-30", SHADCN_CONTROL_RADIUS)}
                                >
                                  <IconPlaceholder
                                    lucide="Trash2"
                                    hugeicons="Delete02Icon"
                                    remixicon="RiDeleteBinLine"
                                    className="size-3"
                                  />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </ScrollArea>
                  )}
                </div>

                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("priorityNote")}
                </p>
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
