import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { FadeScrollArea } from "@/features/boomflow/components/tool-action-layout";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import {
  ALLEGRO_COMMAND_SUGGESTIONS,
  ALLEGRO_SHORTCUT_TEMPLATES,
  describeAllegroKey,
  keyboardEventToAllegroKey,
  type AllegroCommandSuggestion,
  type AllegroShortcutTemplatePack
} from "@/features/boomflow/data/allegro-shortcut-presets";
import {
  adaptEnvShortcutsAsset,
  usePluginSlotAssets,
  type PluginShortcutPackModel
} from "@/features/boomflow/hooks/use-plugin-slot-assets";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type {
  EnvRawContent,
  EnvShortcutEntry,
  EnvShortcutScope,
  EnvShortcutSnapshot,
  ShortcutKind,
  TelenvShortcutEntry
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

type ShortcutFilterTab = "all" | "funckey" | "alias" | "telenv";
type CommandCategory = AllegroCommandSuggestion["category"];

interface EditorDraft {
  lineNumber: number | null;
  kind: ShortcutKind;
  key: string;
  command: string;
  comment: string;
  enabled: boolean;
}

const EMPTY_DRAFT: EditorDraft = {
  lineNumber: null,
  kind: "funckey",
  key: "",
  command: "",
  comment: "",
  enabled: true
};

function getParentDir(filePath: string): string {
  const normalized = filePath.replace(/\//g, "\\");
  const idx = normalized.lastIndexOf("\\");
  return idx > 0 ? normalized.slice(0, idx) : normalized;
}

function canonicalKeyLocal(key: string): string {
  if (key === " ") return " ";
  if (key.startsWith("~")) return key.toLowerCase();
  const lower = key.toLowerCase();
  const stripped = lower.replace(/^[csa]+/, "");
  if (
    /^f\d+$/.test(stripped) ||
    [
      "up",
      "down",
      "left",
      "right",
      "pgup",
      "pgdown",
      "home",
      "end",
      "insert",
      "ins",
      "del",
      "delete",
      "esc",
      "escape",
      "tab",
      "backspace",
      "return",
      "enter",
      "space"
    ].includes(stripped)
  ) {
    return lower;
  }
  return key;
}

export function EnvShortcutView() {
  const { t, i18n } = useTranslation("env-shortcut");
  const isZh = i18n.language.toLowerCase().startsWith("zh");

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));
  const selectedAllegroPort = useAppStore((s) => s.bridgeStatus?.selectedPort ?? null);
  const runToolAction = useToolAction();

  const [snapshot, setSnapshot] = useState<EnvShortcutSnapshot | null>(null);
  const [customFilePath, setCustomFilePath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [scope, setScope] = useState<EnvShortcutScope>("env");
  const [activeTab, setActiveTab] = useState<ShortcutFilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyConflicts, setOnlyConflicts] = useState(false);
  const [onlyOutOfSync, setOnlyOutOfSync] = useState(false);

  // Add / Edit dialog state
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<EditorDraft>(EMPTY_DRAFT);
  const [isRecordingKey, setIsRecordingKey] = useState(false);
  const [showCommonCommands, setShowCommonCommands] = useState(false);
  const [cmdCategory, setCmdCategory] = useState<CommandCategory>("routing");

  // Raw source dialog state
  const [rawOpen, setRawOpen] = useState(false);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawMeta, setRawMeta] = useState<EnvRawContent | null>(null);
  const [rawDraft, setRawDraft] = useState("");
  const [rawSyncLive, setRawSyncLive] = useState(true);

  // Template preset dialog state
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateConflictMode, setTemplateConflictMode] = useState<"skip" | "overwrite">("skip");

  const { assets: rawShortcutAssets } = usePluginSlotAssets("envShortcuts");
  const pluginShortcutPacks = useMemo(
    () =>
      rawShortcutAssets
        .map(adaptEnvShortcutsAsset)
        .filter((item): item is PluginShortcutPackModel => item !== null),
    [rawShortcutAssets]
  );

  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const isInteractionLocked = busy || !bridgeAvailable;
  const allegroOnline = Boolean(snapshot?.allegroOnline ?? bridgeReady);

  // Fall back to `env` scope automatically if Allegro disconnects
  useEffect(() => {
    if (!allegroOnline && scope === "session") {
      setScope("env");
    }
  }, [allegroOnline, scope]);

  const loadSnapshot = useCallback(
    async (filePathOverride?: string | null, silent = false) => {
      if (!bridgeAvailable) {
        if (!silent) toast.error(t("desktopUnavailable"));
        return;
      }
      const targetPath = filePathOverride !== undefined ? filePathOverride : customFilePath;
      setLoading(true);
      try {
        const res = await boomflowApi.envShortcutLoad(
          targetPath ? { filePath: targetPath } : {}
        );
        setSnapshot(res);
        if (!silent) toast.success(t("toasts.loaded"));
      } catch (err) {
        if (!silent) {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(t("toasts.loadFailed"), { description: msg });
        }
      } finally {
        setLoading(false);
      }
    },
    [bridgeAvailable, customFilePath, t]
  );

  // Auto-load on mount and whenever Allegro bridge online state / port / target path changes
  useEffect(() => {
    if (!bridgeAvailable) return;
    void loadSnapshot(customFilePath, true);
  }, [bridgeAvailable, bridgeReady, selectedAllegroPort, customFilePath, loadSnapshot]);

  // Interactive Keyboard Recorder listener
  useEffect(() => {
    if (!isRecordingKey || !editorOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const mapped = keyboardEventToAllegroKey(event);
      if (!mapped) return;

      setDraft((prev) => ({
        ...prev,
        key: mapped.key,
        kind:
          prev.lineNumber === null && mapped.recommendedKind
            ? mapped.recommendedKind
            : prev.kind
      }));
      setIsRecordingKey(false);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isRecordingKey, editorOpen]);

  const activeFilePathParam = customFilePath ?? undefined;

  const sourceLabel = useMemo(() => {
    const src = snapshot?.source || "";
    if (!src) return "";
    return t(`sourceLabels.${src}`, { defaultValue: src });
  }, [snapshot?.source, t]);

  // Counts
  const funckeyCount = useMemo(
    () => (snapshot?.entries ?? []).filter((e) => e.kind === "funckey").length,
    [snapshot?.entries]
  );
  const aliasCount = useMemo(
    () => (snapshot?.entries ?? []).filter((e) => e.kind === "alias").length,
    [snapshot?.entries]
  );

  // Filtered entries
  const filteredEntries = useMemo<EnvShortcutEntry[]>(() => {
    const entries = snapshot?.entries ?? [];
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (activeTab === "funckey" && entry.kind !== "funckey") return false;
      if (activeTab === "alias" && entry.kind !== "alias") return false;
      if (onlyConflicts && !entry.isDuplicate && !entry.shadowedByTelenv) return false;
      if (
        onlyOutOfSync &&
        entry.liveSyncState !== "out_of_sync" &&
        entry.liveSyncState !== "unbound_live"
      ) {
        return false;
      }
      if (!q) return true;
      const keyDesc = describeAllegroKey(entry.key);
      const haystack = `${entry.key} ${keyDesc.badge} ${keyDesc.hint ?? ""} ${entry.kind} ${entry.command} ${entry.comment}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [snapshot?.entries, activeTab, onlyConflicts, onlyOutOfSync, searchQuery]);

  const filteredTelenvEntries = useMemo<TelenvShortcutEntry[]>(() => {
    const list = snapshot?.telenvEntries ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((entry) => {
      const keyDesc = describeAllegroKey(entry.key);
      const haystack = `${entry.key} ${keyDesc.badge} ${keyDesc.hint ?? ""} ${entry.kind} ${entry.command} ${entry.comment}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [snapshot?.telenvEntries, searchQuery]);

  // Detect live conflict in editor dialog
  const draftConflict = useMemo(() => {
    const trimmedKey = draft.key === " " ? " " : draft.key.trim();
    if (!trimmedKey) return null;
    const canon = canonicalKeyLocal(trimmedKey);
    return (
      (snapshot?.entries ?? []).find(
        (entry) =>
          entry.enabled &&
          entry.lineNumber !== draft.lineNumber &&
          entry.canonicalKey === canon
      ) ?? null
    );
  }, [draft.key, draft.lineNumber, snapshot?.entries]);

  const openCreateDialog = useCallback(
    (prefill?: Partial<EditorDraft>) => {
      setIsRecordingKey(false);
      setShowCommonCommands(false);
      setDraft({
        ...EMPTY_DRAFT,
        kind: activeTab === "alias" ? "alias" : "funckey",
        ...prefill
      });
      setEditorOpen(true);
    },
    [activeTab]
  );

  const openEditDialog = useCallback((entry: EnvShortcutEntry) => {
    setIsRecordingKey(false);
    setShowCommonCommands(false);
    setDraft({
      lineNumber: entry.lineNumber,
      kind: entry.kind,
      key: entry.key,
      command: entry.command,
      comment: entry.comment,
      enabled: entry.enabled
    });
    setEditorOpen(true);
  }, []);

  const handleSaveDraft = useCallback(async () => {
    const keyVal = draft.key === " " ? " " : draft.key.trim();
    if (!keyVal) {
      toast.error(t("toasts.keyRequired"));
      return;
    }
    if (scope === "session" && !allegroOnline) {
      toast.error(t("toasts.sessionRequiresOnline"));
      return;
    }

    const result = await runToolAction(() =>
      boomflowApi.envShortcutSaveEntry({
        filePath: activeFilePathParam,
        lineNumber: draft.lineNumber ?? undefined,
        kind: draft.kind,
        key: keyVal,
        command: draft.command.trim(),
        comment: draft.comment.trim(),
        enabled: draft.enabled,
        scope
      })
    );
    if (result.ok) {
      setSnapshot(result.data);
      setEditorOpen(false);
      setIsRecordingKey(false);
      if (scope === "session") {
        toast.success(t("toasts.savedSession"));
      } else if (result.data.allegroOnline) {
        toast.success(t("toasts.savedLive"));
      } else {
        toast.success(t("toasts.savedOffline"));
      }
      return;
    }
    toast.error(t("toasts.actionFailed"), {
      description: result.error.detail || result.error.message
    });
  }, [draft, scope, allegroOnline, activeFilePathParam, runToolAction, t]);

  const handleToggleEntry = useCallback(
    async (entry: EnvShortcutEntry, nextEnabled: boolean) => {
      if (scope === "session" && !allegroOnline) {
        toast.error(t("toasts.sessionRequiresOnline"));
        return;
      }
      const result = await runToolAction(() =>
        boomflowApi.envShortcutToggleEntry({
          filePath: activeFilePathParam,
          lineNumber: entry.lineNumber,
          enabled: nextEnabled,
          scope
        })
      );
      if (result.ok) {
        setSnapshot(result.data);
        const keyDisplay = describeAllegroKey(entry.key).badge;
        toast.success(
          nextEnabled
            ? t("toasts.toggledOn", { key: keyDisplay })
            : t("toasts.toggledOff", { key: keyDisplay })
        );
        return;
      }
      toast.error(t("toasts.actionFailed"), {
        description: result.error.detail || result.error.message
      });
    },
    [scope, allegroOnline, activeFilePathParam, runToolAction, t]
  );

  const handleDeleteEntry = useCallback(
    async (entry: EnvShortcutEntry) => {
      if (scope === "session" && !allegroOnline) {
        toast.error(t("toasts.sessionRequiresOnline"));
        return;
      }
      const result = await runToolAction(() =>
        boomflowApi.envShortcutDeleteEntry({
          filePath: activeFilePathParam,
          lineNumber: entry.lineNumber,
          scope
        })
      );
      if (result.ok) {
        setSnapshot(result.data);
        toast.success(
          t("toasts.deleted", { key: describeAllegroKey(entry.key).badge })
        );
        return;
      }
      toast.error(t("toasts.actionFailed"), {
        description: result.error.detail || result.error.message
      });
    },
    [scope, allegroOnline, activeFilePathParam, runToolAction, t]
  );

  const handleSyncAllLive = useCallback(async () => {
    if (!allegroOnline) {
      toast.error(t("toasts.sessionRequiresOnline"));
      return;
    }
    setSyncing(true);
    try {
      const result = await runToolAction(() =>
        boomflowApi.envShortcutSyncAllLive(
          activeFilePathParam ? { filePath: activeFilePathParam } : {}
        )
      );
      if (result.ok) {
        setSnapshot(result.data);
        const applied = result.data.liveSyncApplied ?? 0;
        const failed = result.data.liveSyncFailed ?? 0;
        if (failed > 0) {
          toast.warning(t("toasts.syncPartial", { applied, failed }), {
            description: result.data.liveSyncErrors.slice(0, 3).join("; ")
          });
        } else {
          toast.success(t("toasts.syncedAll", { count: applied }));
        }
        return;
      }
      toast.error(t("toasts.actionFailed"), {
        description: result.error.detail || result.error.message
      });
    } finally {
      setSyncing(false);
    }
  }, [allegroOnline, activeFilePathParam, runToolAction, t]);

  const handleFixTrailingSource = useCallback(async () => {
    const result = await runToolAction(() =>
      boomflowApi.envShortcutFixSourceTelenv(
        activeFilePathParam ? { filePath: activeFilePathParam } : {}
      )
    );
    if (result.ok) {
      setSnapshot(result.data);
      toast.success(t("toasts.fixedSource"));
      return;
    }
    toast.error(t("toasts.actionFailed"), {
      description: result.error.detail || result.error.message
    });
  }, [activeFilePathParam, runToolAction, t]);

  const handleUndo = useCallback(async () => {
    const result = await runToolAction(() =>
      boomflowApi.envShortcutUndo(
        activeFilePathParam ? { filePath: activeFilePathParam } : {}
      )
    );
    if (result.ok) {
      setSnapshot(result.data);
      toast.success(t("toasts.undone"));
      return;
    }
    toast.error(t("toasts.actionFailed"), {
      description: result.error.detail || result.error.message
    });
  }, [activeFilePathParam, runToolAction, t]);

  const handleOpenRawDialog = useCallback(async () => {
    setRawOpen(true);
    setRawLoading(true);
    try {
      const res = await boomflowApi.envShortcutReadRaw(
        activeFilePathParam ? { filePath: activeFilePathParam } : {}
      );
      setRawMeta(res);
      setRawDraft(res.content);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t("toasts.loadFailed"), { description: msg });
      setRawOpen(false);
    } finally {
      setRawLoading(false);
    }
  }, [activeFilePathParam, t]);

  const handleSaveRaw = useCallback(async () => {
    const result = await runToolAction(() =>
      boomflowApi.envShortcutSaveRaw({
        filePath: activeFilePathParam,
        content: rawDraft,
        syncLive: rawSyncLive && allegroOnline
      })
    );
    if (result.ok) {
      setSnapshot(result.data);
      setRawOpen(false);
      toast.success(t("toasts.rawSaved"));
      return;
    }
    toast.error(t("toasts.actionFailed"), {
      description: result.error.detail || result.error.message
    });
  }, [activeFilePathParam, rawDraft, rawSyncLive, allegroOnline, runToolAction, t]);

  const handleApplyTemplatePack = useCallback(
    async (pack: AllegroShortcutTemplatePack) => {
      if (scope === "session" && !allegroOnline) {
        toast.error(t("toasts.sessionRequiresOnline"));
        return;
      }
      const result = await runToolAction(() =>
        boomflowApi.envShortcutApplyTemplate({
          filePath: activeFilePathParam,
          items: pack.items.map(({ kind, key, command, comment }) => ({
            kind,
            key,
            command,
            comment
          })),
          conflictMode: templateConflictMode,
          scope
        })
      );
      if (result.ok) {
        setSnapshot(result.data);
        setTemplateOpen(false);
        toast.success(
          t("toasts.templateApplied", {
            name: isZh ? pack.nameZh : pack.nameEn
          })
        );
        return;
      }
      toast.error(t("toasts.actionFailed"), {
        description: result.error.detail || result.error.message
      });
    },
    [scope, allegroOnline, activeFilePathParam, templateConflictMode, runToolAction, isZh, t]
  );

  const handleBrowseCustomEnv = useCallback(async () => {
    const picked = await boomflowApi.pickEnvFile();
    if (picked) {
      setCustomFilePath(picked);
    }
  }, []);

  const handleOpenEnvFile = useCallback(() => {
    if (!snapshot?.envFile) return;
    void boomflowApi.openLocalPath({ path: snapshot.envFile.replace(/\//g, "\\") });
  }, [snapshot?.envFile]);

  const handleOpenEnvFolder = useCallback(() => {
    if (!snapshot?.envFile) return;
    void boomflowApi.openLocalPath({ path: getParentDir(snapshot.envFile) });
  }, [snapshot?.envFile]);

  const filteredCommandSuggestions = useMemo(
    () => ALLEGRO_COMMAND_SUGGESTIONS.filter((c) => c.category === cmdCategory),
    [cmdCategory]
  );

  const draftKeyPreview = useMemo(() => {
    if (!draft.key) return null;
    return describeAllegroKey(draft.key === " " ? " " : draft.key.trim());
  }, [draft.key]);

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-4">
      <Card className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        <CardHeader className="space-y-3">
          {/* Row 1: Title + Primary Actions */}
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <CardTitle className="truncate">{t("title")}</CardTitle>
            <div className="flex shrink-0 items-center gap-1.5">
              {snapshot?.hasUndo ? (
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  title={`${t("undo")} (${snapshot.undoDepth})`}
                  onClick={() => void handleUndo()}
                  disabled={isInteractionLocked}
                >
                  <IconPlaceholder
                    lucide="Undo2"
                    hugeicons="UndoIcon"
                    remixicon="RiArrowGoBackLine"
                    className="size-3.5"
                  />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                title={loading ? t("refreshing") : t("refresh")}
                onClick={() => void loadSnapshot(undefined, false)}
                disabled={isInteractionLocked || loading}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRefreshLine"
                  className={cn("size-3.5", loading && "animate-spin")}
                />
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => openCreateDialog()}
                disabled={isInteractionLocked}
                className="px-2.5"
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="Add01Icon"
                  remixicon="RiAddLine"
                  className="size-3.5"
                />
                {t("add")}
              </Button>
            </div>
          </div>

          {/* Row 2: Active ENV Info & Scope Strip */}
          <div
            className={cn(
              "space-y-2 border border-border bg-muted/30 px-2.5 py-2 text-xs",
              SHADCN_ITEM_RADIUS
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    allegroOnline ? "bg-emerald-500" : "bg-muted-foreground/45"
                  )}
                />
                <span className="truncate text-[11px] font-medium text-foreground">
                  {allegroOnline ? t("liveBadgeOnline") : t("liveBadgeOffline")}
                </span>
                {sourceLabel ? (
                  <Badge
                    variant="secondary"
                    className="h-4 max-w-[140px] truncate px-1.5 font-mono text-[9px] font-normal"
                    title={sourceLabel}
                  >
                    {sourceLabel}
                  </Badge>
                ) : null}
              </div>

              {/* Scope switcher */}
              <div
                className={cn(
                  "inline-flex shrink-0 items-center border border-input bg-muted/40 p-0.5",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <button
                  type="button"
                  title={t("scopeEnvHint")}
                  onClick={() => setScope("env")}
                  className={cn(
                    "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                    SHADCN_CONTROL_RADIUS,
                    scope === "env"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {t("scopeEnv")}
                </button>
                <button
                  type="button"
                  title={
                    allegroOnline
                      ? t("scopeSessionHint")
                      : t("toasts.sessionRequiresOnline")
                  }
                  disabled={!allegroOnline}
                  onClick={() => setScope("session")}
                  className={cn(
                    "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                    SHADCN_CONTROL_RADIUS,
                    scope === "session"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {t("scopeSession")}
                </button>
              </div>
            </div>

            {/* File path + Quick Tools Row */}
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
              <button
                type="button"
                onClick={handleOpenEnvFolder}
                disabled={!snapshot?.envFile}
                title={snapshot?.envFile || undefined}
                className="truncate text-left font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground disabled:cursor-default"
              >
                {snapshot?.envFile
                  ? snapshot.envFile
                  : bridgeAvailable
                    ? t("refreshing")
                    : t("desktopUnavailable")}
              </button>

              <div className="flex shrink-0 items-center gap-0.5">
                {allegroOnline ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title={syncing ? t("syncing") : t("syncLive")}
                    disabled={isInteractionLocked || syncing}
                    onClick={() => void handleSyncAllLive()}
                    className={cn(
                      (snapshot?.outOfSyncCount ?? 0) > 0
                        ? "bg-primary/15 text-primary hover:bg-primary/25 hover:text-primary"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <IconPlaceholder
                      lucide="Zap"
                      hugeicons="FlashIcon"
                      remixicon="RiFlashlightLine"
                      className={cn("size-3.5", syncing && "animate-pulse")}
                    />
                  </Button>
                ) : null}

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title={t("templates")}
                  disabled={isInteractionLocked}
                  onClick={() => setTemplateOpen(true)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <IconPlaceholder
                    lucide="Sparkles"
                    hugeicons="SparklesIcon"
                    remixicon="RiSparklingLine"
                    className="size-3.5"
                  />
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title={t("rawEditor")}
                  disabled={isInteractionLocked}
                  onClick={() => void handleOpenRawDialog()}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <IconPlaceholder
                    lucide="FileCode2"
                    hugeicons="FileScriptIcon"
                    remixicon="RiFileCodeLine"
                    className="size-3.5"
                  />
                </Button>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      title={t("browseEnv")}
                      disabled={isInteractionLocked}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <IconPlaceholder
                        lucide="FolderOpen"
                        hugeicons="FolderOpenIcon"
                        remixicon="RiFolderOpenLine"
                        className="size-3.5"
                      />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    <DropdownMenuLabel className="text-[11px]">
                      {t("browseEnv")}
                    </DropdownMenuLabel>
                    {(snapshot?.candidates ?? []).map((cand) => (
                      <DropdownMenuItem
                        key={cand.path}
                        onClick={() => setCustomFilePath(cand.path)}
                        className="flex flex-col items-start gap-0.5 py-1.5"
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-[11px] font-medium">
                            {t(`sourceLabels.${cand.source}`, {
                              defaultValue: cand.source
                            })}
                          </span>
                          {cand.active ? (
                            <IconPlaceholder
                              lucide="Check"
                              hugeicons="Tick02Icon"
                              remixicon="RiCheckLine"
                              className="size-3.5 text-primary"
                            />
                          ) : null}
                        </div>
                        <span className="w-full truncate font-mono text-[10px] text-muted-foreground">
                          {cand.path}
                        </span>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    {customFilePath ? (
                      <DropdownMenuItem onClick={() => setCustomFilePath(null)}>
                        <IconPlaceholder
                          lucide="RotateCcw"
                          hugeicons="RotateLeft01Icon"
                          remixicon="RiRestartLine"
                          className="size-3.5"
                        />
                        {t("resetActiveEnv")}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem onClick={() => void handleBrowseCustomEnv()}>
                      <IconPlaceholder
                        lucide="FolderOpen"
                        hugeicons="FolderOpenIcon"
                        remixicon="RiFolderOpenLine"
                        className="size-3.5"
                      />
                      {t("browseEnv")}...
                    </DropdownMenuItem>
                    {snapshot?.exists ? (
                      <DropdownMenuItem onClick={handleOpenEnvFile}>
                        <IconPlaceholder
                          lucide="ExternalLink"
                          hugeicons="LinkSquare02Icon"
                          remixicon="RiExternalLinkLine"
                          className="size-3.5"
                        />
                        {t("openFile")}
                      </DropdownMenuItem>
                    ) : null}
                    {snapshot?.envFile ? (
                      <DropdownMenuItem onClick={handleOpenEnvFolder}>
                        <IconPlaceholder
                          lucide="FolderOpen"
                          hugeicons="FolderOpenIcon"
                          remixicon="RiFolderOpenLine"
                          className="size-3.5"
                        />
                        {t("openFolder")}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </div>

          {/* Conditional Health Warnings */}
          {snapshot && !snapshot.exists ? (
            <div
              className={cn(
                "flex items-center gap-2 border border-border bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="Info"
                hugeicons="InformationCircleIcon"
                remixicon="RiInformationLine"
                className="size-3.5 shrink-0"
              />
              <span>{t("fileNotCreatedYet")}</span>
            </div>
          ) : null}

          {snapshot?.trailingSourceTelenvLine ? (
            <div
              className={cn(
                "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="AlertTriangle"
                hugeicons="Alert02Icon"
                remixicon="RiAlertLine"
                className="size-3.5 shrink-0"
              />
              <span className="leading-snug">
                {t("trailingSourceWarning", {
                  line: snapshot.trailingSourceTelenvLine
                })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleFixTrailingSource()}
                disabled={isInteractionLocked}
                className="border-amber-500/40 bg-background/80 px-2 text-[10px]"
              >
                {t("fixTrailingSource")}
              </Button>
            </div>
          ) : null}

          {allegroOnline && (snapshot?.outOfSyncCount ?? 0) > 0 ? (
            <div
              className={cn(
                "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border border-primary/30 bg-primary/8 px-2.5 py-1.5 text-[11px] text-foreground",
                SHADCN_ITEM_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="Zap"
                hugeicons="FlashIcon"
                remixicon="RiFlashlightLine"
                className="size-3.5 shrink-0 text-primary"
              />
              <span className="leading-snug">
                {t("outOfSyncBanner", { count: snapshot?.outOfSyncCount ?? 0 })}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void handleSyncAllLive()}
                disabled={isInteractionLocked || syncing}
                className="px-2 text-[10px]"
              >
                {t("syncAllNow")}
              </Button>
            </div>
          ) : null}
        </CardHeader>

        <CardContent className="flex min-h-0 flex-1 flex-col gap-3">
          {/* Search + Optional Quick Filter Pills */}
          <div className="space-y-2">
            <div className="relative">
              <IconPlaceholder
                lucide="Search"
                hugeicons="Search01Icon"
                remixicon="RiSearchLine"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("searchPlaceholder")}
                className="pr-7 pl-8 text-xs"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  <IconPlaceholder
                    lucide="X"
                    hugeicons="Cancel01Icon"
                    remixicon="RiCloseLine"
                    className="size-3.5"
                  />
                </button>
              ) : null}
            </div>

            {activeTab !== "telenv" &&
            ((snapshot?.duplicateCount ?? 0) > 0 ||
              (allegroOnline && (snapshot?.outOfSyncCount ?? 0) > 0)) ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {(snapshot?.duplicateCount ?? 0) > 0 ? (
                  <button
                    type="button"
                    onClick={() => setOnlyConflicts((v) => !v)}
                    className={cn(
                      "cursor-pointer border px-2 py-0.5 text-[10px] font-medium transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      onlyConflicts
                        ? "border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("filterConflicts", { count: snapshot?.duplicateCount ?? 0 })}
                  </button>
                ) : null}
                {allegroOnline && (snapshot?.outOfSyncCount ?? 0) > 0 ? (
                  <button
                    type="button"
                    onClick={() => setOnlyOutOfSync((v) => !v)}
                    className={cn(
                      "cursor-pointer border px-2 py-0.5 text-[10px] font-medium transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      onlyOutOfSync
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("filterOutOfSync", { count: snapshot?.outOfSyncCount ?? 0 })}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* 4-Tab Bar */}
          <Tabs
            value={activeTab}
            onValueChange={(val) => setActiveTab(val as ShortcutFilterTab)}
            className="flex min-h-0 w-full flex-1 flex-col gap-2.5"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-4">
              <TabsTrigger value="all" className="px-1 text-[11px]">
                {t("tabs.all")}
                <span className="ml-1 font-mono text-[10px] opacity-70">
                  {snapshot?.entries.length ?? 0}
                </span>
              </TabsTrigger>
              <TabsTrigger value="funckey" className="px-1 font-mono text-[11px]">
                funckey
                <span className="ml-1 text-[10px] opacity-70">{funckeyCount}</span>
              </TabsTrigger>
              <TabsTrigger value="alias" className="px-1 font-mono text-[11px]">
                alias
                <span className="ml-1 text-[10px] opacity-70">{aliasCount}</span>
              </TabsTrigger>
              <TabsTrigger value="telenv" className="px-1 text-[11px]">
                {t("tabs.telenv")}
              </TabsTrigger>
            </TabsList>

            {/* Main Scrollable List */}
            <div
              className={cn(
                "flex min-h-[240px] flex-1 flex-col overflow-hidden border border-border bg-card",
                SHADCN_PANEL_RADIUS
              )}
            >
              {activeTab === "telenv" ? (
                filteredTelenvEntries.length === 0 ? (
                  <div className="flex flex-1 items-center justify-center px-4 py-8 text-center text-xs text-muted-foreground">
                    {snapshot?.telenvFile ? t("emptyList") : t("emptyTelenv")}
                  </div>
                ) : (
                  <FadeScrollArea fadeTone="card">
                    <div className="divide-y divide-border">
                      {filteredTelenvEntries.map((item) => {
                        const keyInfo = describeAllegroKey(item.key);
                        return (
                          <div
                            key={`${item.lineNumber}-${item.key}`}
                            className="space-y-1 px-2.5 py-2 text-xs transition-colors hover:bg-accent/35"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <Kbd className="min-w-6 justify-center font-mono text-[11px]">
                                  {keyInfo.badge}
                                </Kbd>
                                {keyInfo.hint ? (
                                  <span className="text-[10px] text-muted-foreground">
                                    {keyInfo.hint}
                                  </span>
                                ) : null}
                                <Badge
                                  variant={item.kind === "funckey" ? "secondary" : "outline"}
                                  className="h-4 px-1.5 font-mono text-[9px] font-normal"
                                >
                                  {item.kind}
                                </Badge>
                                {item.overriddenByLocal ? (
                                  <Badge
                                    variant="default"
                                    className="h-4 px-1.5 text-[9px]"
                                  >
                                    {t("badges.overridden")}
                                  </Badge>
                                ) : null}
                              </div>
                              <button
                                type="button"
                                title={t("tooltips.overrideTelenv")}
                                disabled={isInteractionLocked}
                                onClick={() =>
                                  openCreateDialog({
                                    kind: item.kind,
                                    key: item.key,
                                    command: item.command,
                                    comment: item.comment,
                                    enabled: true
                                  })
                                }
                                className={cn(
                                  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                <IconPlaceholder
                                  lucide="Copy"
                                  hugeicons="Copy01Icon"
                                  remixicon="RiFileCopyLine"
                                  className="size-3.5"
                                />
                              </button>
                            </div>
                            <div className="break-all font-mono text-[11px] leading-relaxed text-foreground">
                              {item.command}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </FadeScrollArea>
                )
              ) : filteredEntries.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
                  <span>{t("emptyList")}</span>
                  {!searchQuery && (snapshot?.entries.length ?? 0) === 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setTemplateOpen(true)}
                      disabled={isInteractionLocked}
                    >
                      <IconPlaceholder
                        lucide="Sparkles"
                        hugeicons="SparklesIcon"
                        remixicon="RiSparklingLine"
                        className="size-3.5"
                      />
                      {t("templates")}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <FadeScrollArea fadeTone="card">
                  <div className="divide-y divide-border">
                    {filteredEntries.map((entry) => {
                      const keyInfo = describeAllegroKey(entry.key);
                      const isOutOfSync =
                        entry.liveSyncState === "out_of_sync" ||
                        entry.liveSyncState === "unbound_live";
                      return (
                        <div
                          key={entry.id}
                          className={cn(
                            "group space-y-1 px-2.5 py-2 text-xs transition-colors hover:bg-accent/35",
                            !entry.enabled && "bg-muted/20 opacity-65"
                          )}
                        >
                          {/* Top row: key cap + kind + status + controls */}
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 flex-wrap items-center gap-1">
                              <Kbd
                                className={cn(
                                  "min-w-6 justify-center font-mono text-[11px]",
                                  !entry.enabled && "line-through opacity-75"
                                )}
                              >
                                {keyInfo.badge}
                              </Kbd>
                              {keyInfo.hint ? (
                                <span className="text-[10px] text-muted-foreground">
                                  {keyInfo.hint}
                                </span>
                              ) : null}
                              <Badge
                                variant={entry.kind === "funckey" ? "secondary" : "outline"}
                                className="h-4 px-1.5 font-mono text-[9px] font-normal"
                              >
                                {entry.kind}
                              </Badge>

                              {entry.isDuplicate ? (
                                <Badge
                                  variant="destructive"
                                  title={t("tooltips.duplicate", {
                                    lines: entry.duplicateLines.join(", ")
                                  })}
                                  className="h-4 px-1 text-[9px]"
                                >
                                  {entry.isShadowedByLater
                                    ? t("badges.shadowed")
                                    : t("badges.duplicate")}
                                </Badge>
                              ) : null}

                              {entry.shadowedByTelenv ? (
                                <Badge
                                  variant="outline"
                                  title={t("tooltips.telenvShadow")}
                                  className="h-4 border-amber-500/50 px-1 text-[9px] text-amber-600 dark:text-amber-400"
                                >
                                  {t("badges.telenvShadow")}
                                </Badge>
                              ) : null}

                              {isOutOfSync ? (
                                <Badge
                                  variant="outline"
                                  title={
                                    entry.liveActualCommand
                                      ? t("tooltips.outOfSync", {
                                          cmd: entry.liveActualCommand
                                        })
                                      : t("tooltips.unboundLive")
                                  }
                                  className="h-4 border-primary/40 px-1 text-[9px] text-primary"
                                >
                                  {entry.liveSyncState === "unbound_live"
                                    ? t("badges.unboundLive")
                                    : t("badges.outOfSync")}
                                </Badge>
                              ) : null}

                              {entry.liveProtected ? (
                                <Badge
                                  variant="secondary"
                                  className="h-4 px-1 text-[9px]"
                                >
                                  {t("badges.protected")}
                                </Badge>
                              ) : null}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              <Switch
                                size="sm"
                                checked={entry.enabled}
                                disabled={isInteractionLocked}
                                title={t("tooltips.toggleEnable")}
                                onCheckedChange={(checked) =>
                                  void handleToggleEntry(entry, checked)
                                }
                              />
                              <button
                                type="button"
                                title={t("tooltips.edit")}
                                disabled={isInteractionLocked}
                                onClick={() => openEditDialog(entry)}
                                className={cn(
                                  "inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                <IconPlaceholder
                                  lucide="Pencil"
                                  hugeicons="Edit02Icon"
                                  remixicon="RiEditLine"
                                  className="size-3"
                                />
                              </button>
                              <button
                                type="button"
                                title={t("tooltips.delete")}
                                disabled={isInteractionLocked}
                                onClick={() => void handleDeleteEntry(entry)}
                                className={cn(
                                  "inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:pointer-events-none disabled:opacity-30",
                                  SHADCN_CONTROL_RADIUS
                                )}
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

                          {/* Command + Comment row */}
                          <div className="flex items-baseline justify-between gap-2">
                            <div
                              className={cn(
                                "min-w-0 break-all font-mono text-[11px] leading-relaxed",
                                !entry.enabled && "line-through text-muted-foreground",
                                !entry.command && "italic text-muted-foreground"
                              )}
                            >
                              {entry.command || t("unbindCommand")}
                            </div>
                            <span className="shrink-0 font-mono text-[9px] text-muted-foreground/60 tabular-nums">
                              L{entry.lineNumber}
                            </span>
                          </div>

                          {entry.comment ? (
                            <div className="truncate text-[10px] text-muted-foreground">
                              # {entry.comment}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </FadeScrollArea>
              )}
            </div>

            <p className="shrink-0 text-[11px] leading-relaxed text-muted-foreground">
              {t("footerHint")}
            </p>
          </Tabs>
        </CardContent>
      </Card>

      {/* Add / Edit Shortcut Dialog */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          setEditorOpen(open);
          if (!open) setIsRecordingKey(false);
        }}
      >
        <DialogContent className="max-w-[calc(100vw-1.5rem)] sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {draft.lineNumber !== null
                ? t("editor.editTitle")
                : t("editor.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {draft.kind === "funckey"
                ? t("editor.funckeyDesc")
                : t("editor.aliasDesc")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            {/* Kind Switcher */}
            <div className="space-y-1.5">
              <Label className="text-xs">{t("editor.kindLabel")}</Label>
              <div className="grid grid-cols-2 gap-2">
                {(["funckey", "alias"] as ShortcutKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setDraft((prev) => ({ ...prev, kind: k }))}
                    className={cn(
                      "cursor-pointer border px-2.5 py-1.5 text-left transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      draft.kind === k
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-accent/50"
                    )}
                  >
                    <div className="font-mono text-xs font-semibold">{k}</div>
                    <div className="mt-0.5 text-[10px] leading-tight text-muted-foreground">
                      {k === "funckey"
                        ? t("editor.funckeyDesc")
                        : t("editor.aliasDesc")}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Key Input + Recorder */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="bf-es-key" className="text-xs">
                  {t("editor.keyLabel")}
                </Label>
                {draftKeyPreview ? (
                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <Kbd className="h-4 min-w-5 px-1 font-mono text-[10px]">
                      {draftKeyPreview.badge}
                    </Kbd>
                    {draftKeyPreview.hint ? (
                      <span>({draftKeyPreview.hint})</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                <Input
                  id="bf-es-key"
                  ref={keyInputRef}
                  value={draft.key}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, key: e.target.value }))
                  }
                  placeholder={t("editor.keyPlaceholder")}
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant={isRecordingKey ? "default" : "outline"}
                  onClick={() => setIsRecordingKey((v) => !v)}
                  className="shrink-0"
                >
                  <IconPlaceholder
                    lucide="Keyboard"
                    hugeicons="KeyboardIcon"
                    remixicon="RiKeyboardLine"
                    className="size-3.5"
                  />
                  {isRecordingKey ? t("editor.recording") : t("editor.recordKey")}
                </Button>
              </div>
              {isRecordingKey ? (
                <p className="text-[11px] text-primary">
                  {t("editor.recordHint")}
                </p>
              ) : null}
              {draftConflict ? (
                <div
                  className={cn(
                    "flex items-start gap-1.5 border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-700 dark:text-amber-300",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <IconPlaceholder
                    lucide="AlertTriangle"
                    hugeicons="Alert02Icon"
                    remixicon="RiAlertLine"
                    className="mt-0.5 size-3.5 shrink-0"
                  />
                  <span>
                    {t("editor.conflictWarning", {
                      key: describeAllegroKey(draftConflict.key).badge,
                      line: draftConflict.lineNumber,
                      cmd: draftConflict.command || t("unbindCommand")
                    })}
                  </span>
                </div>
              ) : null}
            </div>

            {/* Command Input + Quick Command Picker */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="bf-es-cmd" className="text-xs">
                  {t("editor.commandLabel")}
                </Label>
                <button
                  type="button"
                  onClick={() => setShowCommonCommands((v) => !v)}
                  className="cursor-pointer text-[11px] font-medium text-primary hover:underline"
                >
                  {t("editor.commonCommands")}
                </button>
              </div>
              <Input
                id="bf-es-cmd"
                value={draft.command}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, command: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isRecordingKey) {
                    e.preventDefault();
                    void handleSaveDraft();
                  }
                }}
                placeholder={t("editor.commandPlaceholder")}
                className="font-mono text-xs"
              />
              <p className="text-[10px] text-muted-foreground">
                {t("editor.commandQuoteHint")}
              </p>

              {showCommonCommands ? (
                <div
                  className={cn(
                    "space-y-2 border border-border bg-muted/25 p-2",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="grid grid-cols-4 gap-1">
                    {(["routing", "view", "layer", "design"] as CommandCategory[]).map(
                      (cat) => (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => setCmdCategory(cat)}
                          className={cn(
                            "cursor-pointer px-1.5 py-1 text-[10px] font-medium transition-colors",
                            SHADCN_CONTROL_RADIUS,
                            cmdCategory === cat
                              ? "bg-primary text-primary-foreground"
                              : "bg-background text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {t(`editor.cmdCategories.${cat}`)}
                        </button>
                      )
                    )}
                  </div>
                  <ScrollArea className="h-32 [&_[data-slot=scroll-area-viewport]>div]:!block">
                    <div className="grid grid-cols-1 gap-1 pr-2">
                      {filteredCommandSuggestions.map((sug) => (
                        <button
                          key={sug.command}
                          type="button"
                          onClick={() => {
                            setDraft((prev) => ({
                              ...prev,
                              command: sug.command,
                              comment:
                                prev.comment.trim() === ""
                                  ? isZh
                                    ? sug.zh
                                    : sug.en
                                  : prev.comment
                            }));
                            setShowCommonCommands(false);
                          }}
                          className={cn(
                            "flex cursor-pointer items-center justify-between gap-2 border border-transparent px-2 py-1 text-left text-[11px] hover:border-border hover:bg-background",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          <span className="truncate font-mono text-[11px] text-foreground">
                            {sug.command}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {isZh ? sug.zh : sug.en}
                          </span>
                        </button>
                      ))}
                    </div>
                  </ScrollArea>
                </div>
              ) : null}
            </div>

            {/* Comment */}
            <div className="space-y-1.5">
              <Label htmlFor="bf-es-comment" className="text-xs">
                {t("editor.commentLabel")}
              </Label>
              <Input
                id="bf-es-comment"
                value={draft.comment}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, comment: e.target.value }))
                }
                placeholder={t("editor.commentPlaceholder")}
                className="text-xs"
              />
            </div>

            {/* Enabled toggle */}
            <div className="flex items-center justify-between pt-1">
              <Label htmlFor="bf-es-enabled" className="text-xs">
                {t("editor.enabledLabel")}
              </Label>
              <Switch
                id="bf-es-enabled"
                size="sm"
                checked={draft.enabled}
                onCheckedChange={(checked) =>
                  setDraft((prev) => ({ ...prev, enabled: checked }))
                }
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditorOpen(false)}
            >
              {t("editor.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isInteractionLocked || !(draft.key === " " || draft.key.trim())}
              onClick={() => void handleSaveDraft()}
            >
              {scope === "session"
                ? t("editor.saveSession")
                : allegroOnline
                  ? t("editor.save")
                  : t("editor.saveOffline")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Raw ENV Source Editor Dialog */}
      <Dialog open={rawOpen} onOpenChange={setRawOpen}>
        <DialogContent className="max-w-[calc(100vw-1.5rem)] sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("raw.title")}</DialogTitle>
            <DialogDescription>
              {t("raw.description", {
                encoding: rawMeta?.encoding ?? snapshot?.encoding ?? "UTF-8",
                lineEnding: rawMeta?.lineEnding ?? snapshot?.lineEnding ?? "CRLF"
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2.5">
            {rawMeta?.envFile ? (
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {rawMeta.envFile}
              </div>
            ) : null}
            <Textarea
              value={rawDraft}
              onChange={(e) => setRawDraft(e.target.value)}
              disabled={rawLoading || isInteractionLocked}
              spellCheck={false}
              className="h-[52vh] min-h-[260px] resize-none font-mono text-[11px] leading-relaxed"
            />
            {allegroOnline ? (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={rawSyncLive}
                  onCheckedChange={(checked) => setRawSyncLive(Boolean(checked))}
                />
                <span>{t("raw.syncAfterSave")}</span>
              </label>
            ) : null}
          </div>

          <DialogFooter>
            {snapshot?.exists ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleOpenEnvFile}
                className="sm:mr-auto"
              >
                <IconPlaceholder
                  lucide="ExternalLink"
                  hugeicons="LinkSquare02Icon"
                  remixicon="RiExternalLinkLine"
                  className="size-3.5"
                />
                {t("raw.openExternal")}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRawOpen(false)}
            >
              {t("editor.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={rawLoading || isInteractionLocked}
              onClick={() => void handleSaveRaw()}
            >
              {t("raw.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Preset Templates Dialog */}
      <Dialog open={templateOpen} onOpenChange={setTemplateOpen}>
        <DialogContent className="max-w-[calc(100vw-1.5rem)] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("templateDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("templateDialog.description")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t("templateDialog.conflictLabel")}
              </span>
              <div
                className={cn(
                  "inline-flex items-center border border-input bg-background p-0.5",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                {(["skip", "overwrite"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setTemplateConflictMode(mode)}
                    className={cn(
                      "cursor-pointer px-2 py-0.5 text-[11px] font-medium transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      templateConflictMode === mode
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {mode === "skip"
                      ? t("templateDialog.conflictSkip")
                      : t("templateDialog.conflictOverwrite")}
                  </button>
                ))}
              </div>
            </div>

            <ScrollArea viewportClassName="max-h-[52vh] [&>div]:!block">
              <div className="space-y-2.5 p-0.5 pr-2">
                {pluginShortcutPacks.map(({ assetKey, pack }) => (
                  <div
                    key={assetKey}
                    className={cn(
                      "space-y-2 border border-primary/35 bg-primary/5 p-3",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {isZh ? pack.nameZh : pack.nameEn}
                          </span>
                          <Badge variant="secondary" className="shrink-0">
                            {isZh ? "插件" : "Plugin"}
                          </Badge>
                        </div>
                        <p className="text-[11px] leading-snug text-muted-foreground">
                          {isZh ? pack.descZh : pack.descEn}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1">
                      {pack.items.map((item) => (
                        <span
                          key={`${assetKey}-${item.key}`}
                          title={`${item.kind} ${item.key} ${item.command}`}
                          className={cn(
                            "inline-flex items-center gap-1 border border-border/70 bg-background px-1.5 py-0.5 text-[10px]",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          <span className="font-mono font-semibold text-foreground">
                            {describeAllegroKey(item.key).badge}
                          </span>
                          <span className="text-muted-foreground">
                            {isZh ? item.descZh : item.descEn}
                          </span>
                        </span>
                      ))}
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={isInteractionLocked}
                        onClick={() => void handleApplyTemplatePack(pack)}
                      >
                        {t("templateDialog.applyPack", {
                          count: pack.items.length
                        })}
                      </Button>
                    </div>
                  </div>
                ))}

                {ALLEGRO_SHORTCUT_TEMPLATES.map((pack) => (
                  <div
                    key={pack.id}
                    className={cn(
                      "space-y-2 border border-border bg-muted/20 p-3",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-xs font-semibold text-foreground">
                          {isZh ? pack.nameZh : pack.nameEn}
                        </div>
                        <p className="text-[11px] leading-snug text-muted-foreground">
                          {isZh ? pack.descZh : pack.descEn}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1">
                      {pack.items.map((item) => (
                        <span
                          key={`${pack.id}-${item.key}`}
                          title={`${item.kind} ${item.key} ${item.command}`}
                          className={cn(
                            "inline-flex items-center gap-1 border border-border/70 bg-background px-1.5 py-0.5 text-[10px]",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          <span className="font-mono font-semibold text-foreground">
                            {describeAllegroKey(item.key).badge}
                          </span>
                          <span className="text-muted-foreground">
                            {isZh ? item.descZh : item.descEn}
                          </span>
                        </span>
                      ))}
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isInteractionLocked}
                        onClick={() => void handleApplyTemplatePack(pack)}
                      >
                        {t("templateDialog.applyPack", {
                          count: pack.items.length
                        })}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
