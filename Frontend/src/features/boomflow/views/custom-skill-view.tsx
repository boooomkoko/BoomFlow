import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type DragEvent,
  type FormEvent
} from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import { useCustomSkillStore } from "@/features/boomflow/stores/custom-skill-store";
import {
  SkillFormRenderer,
  type SkillFormDispatchEvent
} from "@/features/boomflow/components/skill-form-renderer";
import { formatResolvedError, resolveError } from "@/features/boomflow/utils";
import type {
  CustomSkillEntry,
  CustomSkillExecMode,
  CustomSkillSourceView
} from "@/features/boomflow/types";

const AUTO_ENTRY = "__auto__";
const TOP_LEVEL_ENTRY = "__top_level__";

interface LaunchOptions {
  command?: string;
  entryFunction?: string;
  password?: string;
  rememberPassword?: boolean;
  execMode?: CustomSkillExecMode;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function CustomSkillView() {
  const { t } = useTranslation("custom-skill");
  const [searchParams, setSearchParams] = useSearchParams();

  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const appendGlobalLog = useAppStore((s) => s.appendLog);

  const {
    skills,
    loaded,
    runningSkillId,
    activeForms,
    activeFormId,
    previewSchema,
    layoutMode,
    lastLaunchMode,
    lastLaunchedCommand,
    lastElapsedMs,
    lastError,
    sessionLogs,
    refreshSkills,
    selectSkill,
    applyHostResponse,
    setActiveFormId,
    setPreviewSchema,
    setLayoutMode,
    setLastError,
    clearSession,
    appendLog,
    clearLogs
  } = useCustomSkillStore();

  const [working, setWorking] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [formClosedManually, setFormClosedManually] = useState(false);
  const [lastErrorCode, setLastErrorCode] = useState<string | null>(null);
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [sourceView, setSourceView] = useState<CustomSkillSourceView | null>(null);
  const [loadingSource, setLoadingSource] = useState(false);

  // Encrypted SKILL password dialog state
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordRemember, setPasswordRemember] = useState(true);
  const [passwordPromptReason, setPasswordPromptReason] = useState<"required" | "wrong" | null>(null);
  const pendingLaunchOptsRef = useRef<LaunchOptions>({});

  const autoLaunchTrackerRef = useRef<string | null>(null);
  const launchSeqRef = useRef(0);
  const currentSkillRef = useRef<CustomSkillEntry | null>(null);
  const allegroOnline = Boolean(bridgeAvailable && bridgeStatus?.bridgeReady);
  const selectedAllegroPort = bridgeStatus?.selectedPort ?? null;
  const isSessionSelectionError =
    lastErrorCode === "SESSION_AMBIGUOUS" || lastErrorCode === "SESSION_NOT_FOUND";
  const isBridgeConnectionError =
    isSessionSelectionError ||
    lastErrorCode === "NO_ACTIVE_ALLEGRO" ||
    lastErrorCode === "SESSION_BRIDGE_OFFLINE";

  useEffect(() => {
    if (!loaded && bridgeAvailable) {
      void refreshSkills();
    }
  }, [loaded, bridgeAvailable, refreshSkills]);

  const querySkillId = searchParams.get("id")?.trim() || null;
  const isRunMode = Boolean(querySkillId);

  const currentSkill: CustomSkillEntry | null = useMemo(
    () => (querySkillId ? skills.find((s) => s.id === querySkillId) ?? null : null),
    [skills, querySkillId]
  );
  const currentSkillId = currentSkill?.id ?? null;

  useEffect(() => {
    currentSkillRef.current = currentSkill;
  }, [currentSkill]);

  const isEncryptedOrContext = Boolean(
    currentSkill && currentSkill.fileKind && currentSkill.fileKind !== "plain"
  );

  // Strictly scope session UI to the currently opened skill so switching skills
  // never shows a previous skill's form, preview, command picker, or error banner.
  const isSessionForCurrentSkill = Boolean(
    currentSkill && runningSkillId === currentSkill.id
  );
  const scopedActiveForms = useMemo(
    () => (isSessionForCurrentSkill ? activeForms : []),
    [isSessionForCurrentSkill, activeForms]
  );
  const scopedPreviewSchema = isSessionForCurrentSkill ? previewSchema : null;
  const scopedLaunchMode = isSessionForCurrentSkill ? lastLaunchMode : null;
  const scopedLaunchedCommand = isSessionForCurrentSkill ? lastLaunchedCommand : null;
  const scopedError = isSessionForCurrentSkill ? lastError : null;

  const isCurrentSessionReady = Boolean(
    isSessionForCurrentSkill &&
      (scopedActiveForms.length > 0 ||
        scopedPreviewSchema !== null ||
        scopedLaunchMode === "native_allegro" ||
        scopedLaunchMode === "choose_command" ||
        scopedLaunchMode === "password_required")
  );

  const activeForm = useMemo(
    () =>
      scopedActiveForms.find((f) => f.formId === activeFormId) ??
      scopedActiveForms[scopedActiveForms.length - 1] ??
      null,
    [scopedActiveForms, activeFormId]
  );

  const uniqueCommands = useMemo(() => {
    if (!currentSkill) return [];
    const list: Array<{ command: string; function: string; cmdType?: string }> = [];
    const seenCmd = new Set<string>();
    for (const cmd of currentSkill.detectedCommands) {
      const key = cmd.command.toLowerCase();
      if (!seenCmd.has(key)) {
        seenCmd.add(key);
        list.push(cmd);
      }
    }
    return list;
  }, [currentSkill]);

  const entryOptions = useMemo(() => {
    if (!currentSkill) return [];
    const items: Array<{ value: string; label: string }> = [
      { value: AUTO_ENTRY, label: t("autoEntryOption") }
    ];
    const seen = new Set<string>([AUTO_ENTRY]);
    const callableSet = new Set(
      (currentSkill.callableProcedures ?? []).map((p) => p.toLowerCase())
    );

    for (const cmd of currentSkill.detectedCommands) {
      if (cmd.function && !seen.has(cmd.function.toLowerCase())) {
        seen.add(cmd.function.toLowerCase());
        items.push({
          value: cmd.function,
          label: `${t("entryBadgeCmd")} ${cmd.command} → ${cmd.function}()`
        });
      }
    }
    for (const proc of currentSkill.callableProcedures ?? []) {
      if (!seen.has(proc.toLowerCase())) {
        seen.add(proc.toLowerCase());
        items.push({
          value: proc,
          label: `${t("entryBadgeCallable")} ${proc}()`
        });
      }
    }
    for (const proc of currentSkill.detectedProcedures) {
      if (!seen.has(proc.toLowerCase())) {
        seen.add(proc.toLowerCase());
        const tag = callableSet.has(proc.toLowerCase())
          ? t("entryBadgeCallable")
          : t("entryBadgeInternal");
        items.push({
          value: proc,
          label: `${tag} ${proc}()`
        });
      }
    }
    items.push({
      value: TOP_LEVEL_ENTRY,
      label: t("topLevelEntryOption")
    });
    return items;
  }, [currentSkill, t]);

  const launchSkill = useCallback(
    async (skill: CustomSkillEntry, opts: LaunchOptions = {}) => {
      if (!bridgeAvailable) return;
      const seq = ++launchSeqRef.current;
      setWorking(true);
      setFormClosedManually(false);
      setLastError(null, skill.id);
      setLastErrorCode(null);
      appendLog("info", t("logLaunching", { name: skill.name }));

      try {
        // Always verify live Allegro bridge status if cached store state looks offline/null
        // (avoids stale-poll or cold-start races showing offline preview when Allegro is connected).
        let currentStatus = useAppStore.getState().bridgeStatus;
        let isAllegroReady = Boolean(currentStatus?.bridgeReady);
        if (!isAllegroReady) {
          try {
            const freshStatus = await boomflowApi.getBridgeStatus();
            if (launchSeqRef.current !== seq) return;
            currentStatus = freshStatus;
            isAllegroReady = Boolean(freshStatus?.bridgeReady);
            const freshPort = freshStatus?.selectedPort ?? null;
            autoLaunchTrackerRef.current = `${skill.id}:${isAllegroReady ? "on" : "off"}:${freshPort ?? "none"}`;
            useAppStore.getState().setBridgeStatus(freshStatus);
          } catch {
            // Keep false if status probe fails
          }
        }

        if (launchSeqRef.current !== seq) return;

        if (!isAllegroReady) {
          if (skill.fileKind && skill.fileKind !== "plain") {
            clearSession();
            setLastError(t("allegroOfflineHint"), skill.id);
            return;
          }
          const schema = await boomflowApi.customSkillPreviewStaticForm({ skillId: skill.id });
          if (launchSeqRef.current !== seq) return;
          clearSession();
          if (schema) {
            setPreviewSchema(schema, skill.id);
            appendLog(
              "info",
              t("logPreviewLoaded", { title: schema.title, count: schema.fields.length })
            );
          } else {
            setLastError(t("allegroOfflineHint"), skill.id);
          }
          return;
        }

        const resp = await boomflowApi.customSkillLaunch({
          skillId: skill.id,
          command: opts.command,
          entryFunction: opts.entryFunction,
          password: opts.password,
          rememberPassword: opts.rememberPassword,
          execMode: opts.execMode
        });

        if (launchSeqRef.current !== seq) return;

        applyHostResponse(resp, skill.id);
        await refreshSkills();

        if (launchSeqRef.current !== seq) return;

        // Password required / wrong -> open clean Password Dialog instead of showing an error box!
        if (resp.passwordStatus === "required" || resp.passwordStatus === "wrong") {
          pendingLaunchOptsRef.current = {
            command: opts.command,
            entryFunction: opts.entryFunction,
            execMode: opts.execMode
          };
          setPasswordPromptReason(resp.passwordStatus);
          setPasswordInput("");
          setPasswordDialogOpen(true);
          return;
        }

        setPasswordDialogOpen(false);
        setPasswordPromptReason(null);
        setPasswordInput("");

        if (!resp.ok && resp.error) {
          appendGlobalLog(`[custom-skill] ${resp.error}`);
        } else if (resp.forms.some((f) => f.displayed && !f.closed)) {
          appendLog("ok", t("logFormCaptured", { ms: resp.elapsedMs }));
        } else if (resp.launchMode === "native_allegro") {
          appendLog(
            "ok",
            t("logNativeLaunched", {
              cmd: resp.launchedCommand || skill.name,
              ms: resp.elapsedMs
            })
          );
        } else if (resp.launchMode === "choose_command") {
          appendLog(
            "ok",
            t("logChooseCommand", {
              count: resp.registeredCommands.length,
              ms: resp.elapsedMs
            })
          );
        } else {
          appendLog("ok", t("logExecutedNoForm", { ms: resp.elapsedMs }));
        }
      } catch (error) {
        if (launchSeqRef.current !== seq) return;
        const resolved = resolveError(error, "CUSTOM_SKILL_LAUNCH_FAILED");
        const formatted = formatResolvedError(resolved);
        setLastErrorCode(resolved.code);
        setLastError(formatted, skill.id);
        appendLog("error", formatted);
        appendGlobalLog(`[custom-skill][${resolved.code}] ${resolved.message}`);
      } finally {
        if (launchSeqRef.current === seq) {
          setWorking(false);
        }
      }
    },
    [
      bridgeAvailable,
      setLastError,
      appendLog,
      clearSession,
      setPreviewSchema,
      applyHostResponse,
      refreshSkills,
      appendGlobalLog,
      t
    ]
  );

  // Lifecycle cleanup: whenever leaving a hosted SKILL (back to home, switching to another SKILL,
  // entering manager view, or closing the window), clear local state AND close/purge Allegro state.
  useEffect(() => {
    if (!querySkillId) {
      return;
    }

    const storeState = useCustomSkillStore.getState();
    if (storeState.runningSkillId && storeState.runningSkillId !== querySkillId) {
      launchSeqRef.current += 1;
      autoLaunchTrackerRef.current = null;
      storeState.clearSession();
    }

    const handleBeforeUnload = () => {
      if (bridgeAvailable) {
        void boomflowApi.customSkillCleanupSession({ skillId: querySkillId }).catch(() => {});
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      launchSeqRef.current += 1;
      autoLaunchTrackerRef.current = null;
      useCustomSkillStore.getState().clearSession();
      if (bridgeAvailable) {
        void boomflowApi.customSkillCleanupSession({ skillId: querySkillId }).catch(() => {});
      }
    };
  }, [querySkillId, bridgeAvailable]);

  // Auto-launch when opening a skill directly (/tools/custom-skill?id=...) or when Allegro comes online.
  // NOTE: autoLaunchTrackerRef is stamped *inside* the timer right before launching so React StrictMode's
  // mount->cleanup->remount cycle can never cancel the timer while leaving the tracker poisoned.
  useEffect(() => {
    if (!currentSkillId || !bridgeAvailable) return;
    selectSkill(currentSkillId);

    const launchKey = `${currentSkillId}:${allegroOnline ? "on" : "off"}:${selectedAllegroPort ?? "none"}`;
    if (
      isCurrentSessionReady &&
      (allegroOnline
        ? scopedActiveForms.length > 0 ||
          scopedLaunchMode === "native_allegro" ||
          scopedLaunchMode === "choose_command" ||
          scopedLaunchMode === "password_required"
        : true)
    ) {
      autoLaunchTrackerRef.current = launchKey;
      return;
    }
    if (autoLaunchTrackerRef.current === launchKey) {
      return;
    }
    const timer = window.setTimeout(() => {
      const skillToRun = currentSkillRef.current;
      if (!skillToRun || skillToRun.id !== currentSkillId) return;
      autoLaunchTrackerRef.current = launchKey;
      setShowAdvanced(false);
      setPasswordDialogOpen(false);
      setPasswordPromptReason(null);
      setPasswordInput("");
      void launchSkill(skillToRun);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    currentSkillId,
    bridgeAvailable,
    allegroOnline,
    selectedAllegroPort,
    isCurrentSessionReady,
    scopedActiveForms.length,
    scopedLaunchMode,
    selectSkill,
    launchSkill
  ]);

  const openSkillRunMode = useCallback(
    (skillId: string) => {
      autoLaunchTrackerRef.current = null;
      setShowAdvanced(false);
      setFormClosedManually(false);
      setPasswordDialogOpen(false);
      setPasswordPromptReason(null);
      setPasswordInput("");
      clearSession();
      selectSkill(skillId);
      setSearchParams({ id: skillId });
    },
    [clearSession, selectSkill, setSearchParams]
  );

  const openManagerMode = useCallback(() => {
    setShowAdvanced(false);
    setPasswordDialogOpen(false);
    setSearchParams({});
  }, [setSearchParams]);

  const handleUploadFromPicker = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("desktopRequired"));
      return;
    }
    const pickedPath = await boomflowApi.pickSkillFile();
    if (!pickedPath) return;

    setWorking(true);
    try {
      const entry = await boomflowApi.customSkillImport({ filePath: pickedPath });
      await refreshSkills();
      appendLog("ok", t("logImported", { name: entry.name }));
      toast.success(t("importSuccess", { name: entry.name }));
      openSkillRunMode(entry.id);
    } catch (error) {
      const resolved = resolveError(error, "CUSTOM_SKILL_IMPORT_FAILED");
      appendLog("error", `${resolved.message}${resolved.detail ? ` — ${resolved.detail}` : ""}`);
      toast.error(t("importFailed"), { description: formatResolvedError(resolved) });
    } finally {
      setWorking(false);
    }
  }, [bridgeAvailable, refreshSkills, appendLog, openSkillRunMode, t]);

  const handleImportDemo = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("desktopRequired"));
      return;
    }
    setWorking(true);
    try {
      const entry = await boomflowApi.customSkillImportDemo();
      await refreshSkills();
      appendLog("ok", t("logDemoImported", { name: entry.name }));
      toast.success(t("demoImportSuccess"));
      openSkillRunMode(entry.id);
    } catch (error) {
      const resolved = resolveError(error, "CUSTOM_SKILL_DEMO_FAILED");
      toast.error(t("importFailed"), { description: formatResolvedError(resolved) });
    } finally {
      setWorking(false);
    }
  }, [bridgeAvailable, refreshSkills, appendLog, openSkillRunMode, t]);

  const handleDropFile = useCallback(
    async (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setDragOver(false);
      if (!bridgeAvailable) {
        toast.error(t("desktopRequired"));
        return;
      }
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;

      setWorking(true);
      try {
        // Read raw bytes as base64 so encrypted .il/.ile/.cxt AND GBK plain .il files stay bit-for-bit intact
        const buf = await file.arrayBuffer();
        const contentBase64 = arrayBufferToBase64(buf);
        const entry = await boomflowApi.customSkillImport({
          fileName: file.name,
          contentBase64
        });
        await refreshSkills();
        appendLog("ok", t("logImported", { name: entry.name }));
        toast.success(t("importSuccess", { name: entry.name }));
        openSkillRunMode(entry.id);
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_DROP_IMPORT_FAILED");
        toast.error(t("importFailed"), { description: formatResolvedError(resolved) });
      } finally {
        setWorking(false);
      }
    },
    [bridgeAvailable, refreshSkills, appendLog, openSkillRunMode, t]
  );

  const handleDeleteSkill = useCallback(
    async (skill: CustomSkillEntry) => {
      setWorking(true);
      try {
        await boomflowApi.customSkillDelete({ skillId: skill.id });
        await refreshSkills();
        if (runningSkillId === skill.id) {
          clearSession();
        }
        if (querySkillId === skill.id) {
          setSearchParams({}, { replace: true });
        }
        toast.success(t("deleteSuccess", { name: skill.name }));
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_DELETE_FAILED");
        toast.error(t("deleteFailed"), { description: formatResolvedError(resolved) });
      } finally {
        setWorking(false);
      }
    },
    [refreshSkills, runningSkillId, clearSession, querySkillId, setSearchParams, t]
  );

  const handleEntryOverrideChange = useCallback(
    async (nextEntry: string) => {
      if (!currentSkill) return;
      try {
        const updated = await boomflowApi.customSkillUpdateMeta({
          skillId: currentSkill.id,
          entryFunction: nextEntry
        });
        await refreshSkills();
        void launchSkill(updated, nextEntry === AUTO_ENTRY ? {} : { entryFunction: nextEntry });
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_UPDATE_FAILED");
        toast.error(resolved.message);
      }
    },
    [currentSkill, refreshSkills, launchSkill]
  );

  const handleExecModeChange = useCallback(
    async (mode: CustomSkillExecMode) => {
      if (!currentSkill) return;
      try {
        const updated = await boomflowApi.customSkillUpdateMeta({
          skillId: currentSkill.id,
          preferredExecMode: mode
        });
        await refreshSkills();
        void launchSkill(updated, { execMode: mode });
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_UPDATE_FAILED");
        toast.error(resolved.message);
      }
    },
    [currentSkill, refreshSkills, launchSkill]
  );

  const handleClearSavedPassword = useCallback(async () => {
    if (!currentSkill) return;
    try {
      await boomflowApi.customSkillUpdateMeta({
        skillId: currentSkill.id,
        clearSavedPassword: true
      });
      await refreshSkills();
      toast.success(t("passwordClearedToast"));
    } catch (error) {
      const resolved = resolveError(error, "CUSTOM_SKILL_UPDATE_FAILED");
      toast.error(resolved.message);
    }
  }, [currentSkill, refreshSkills, t]);

  const handlePasswordSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (!currentSkill || !passwordInput) return;
      void launchSkill(currentSkill, {
        ...pendingLaunchOptsRef.current,
        password: passwordInput,
        rememberPassword: passwordRemember
      });
    },
    [currentSkill, passwordInput, passwordRemember, launchSkill]
  );

  const handleDispatchEvent = useCallback(
    async (evt: SkillFormDispatchEvent) => {
      if (!activeForm) return;
      setWorking(true);
      try {
        const resp = await boomflowApi.customSkillDispatchEvent({
          formId: activeForm.formId,
          curField: evt.curField,
          curValue: evt.curValue,
          curValueInt: evt.curValueInt ?? null,
          doneState: evt.doneState ?? 0,
          allFields: evt.allFields,
          listSelections: evt.listSelections
        });
        applyHostResponse(resp);
        if (!resp.forms.some((f) => f.displayed && !f.closed)) {
          setFormClosedManually(true);
        }
        if (!resp.ok && resp.error) {
          toast.error(t("callbackError"), { description: resp.error });
        }
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_DISPATCH_FAILED");
        appendLog("error", `${resolved.message}${resolved.detail ? ` — ${resolved.detail}` : ""}`);
        toast.error(t("dispatchFailed"), { description: formatResolvedError(resolved) });
      } finally {
        setWorking(false);
      }
    },
    [activeForm, applyHostResponse, appendLog, t]
  );

  const handleCloseForm = useCallback(
    async (allFields: Record<string, unknown>, listSelections: Record<string, string[]>) => {
      if (!activeForm) return;
      setWorking(true);
      try {
        const resp = await boomflowApi.customSkillCloseForm({
          formId: activeForm.formId,
          allFields,
          listSelections
        });
        applyHostResponse(resp);
        setFormClosedManually(true);
        appendLog("info", t("logFormClosed", { formId: activeForm.formId }));
      } catch (error) {
        const resolved = resolveError(error, "CUSTOM_SKILL_CLOSE_FAILED");
        toast.error(resolved.message, { description: resolved.detail });
      } finally {
        setWorking(false);
      }
    },
    [activeForm, applyHostResponse, appendLog, t]
  );

  const handleInspectSource = useCallback(async (skill: CustomSkillEntry) => {
    setSourceModalOpen(true);
    setLoadingSource(true);
    setSourceView(null);
    try {
      const res = await boomflowApi.customSkillReadSource({ skillId: skill.id });
      setSourceView(res);
    } catch (error) {
      const resolved = resolveError(error, "CUSTOM_SKILL_SOURCE_FAILED");
      toast.error(resolved.message, { description: resolved.detail });
    } finally {
      setLoadingSource(false);
    }
  }, []);

  // =========================================================================
  // Mode A: Virtual Allegro Auto-Launch Run Mode (?id=<skillId>)
  // =========================================================================
  if (isRunMode) {
    const skillNotFound = loaded && !currentSkill;
    const showingForm = Boolean(activeForm || scopedPreviewSchema);
    const awaitingPassword =
      !working &&
      !showingForm &&
      (scopedLaunchMode === "password_required" || passwordPromptReason !== null);
    const awaitingInitialLaunch = Boolean(
      currentSkill &&
        !isSessionForCurrentSkill &&
        !formClosedManually &&
        !scopedError &&
        !awaitingPassword
    );

    return (
      <div className="min-w-0 w-full space-y-3">
        {/* Compact native-style top bar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <IconPlaceholder
              lucide={isEncryptedOrContext ? "Lock" : "Terminal"}
              hugeicons={isEncryptedOrContext ? "LockIcon" : "ComputerTerminal01Icon"}
              remixicon={isEncryptedOrContext ? "RiLockLine" : "RiTerminalBoxLine"}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <h2 className="truncate text-base font-semibold">
              {currentSkill?.name ?? t("title")}
            </h2>
            {currentSkill?.fileKind === "encrypted" ? (
              <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-[10px]">
                {t("badgeEncrypted")}
              </Badge>
            ) : currentSkill?.fileKind === "context" ? (
              <Badge variant="outline" className="h-5 shrink-0 px-1.5 font-mono text-[10px]">
                {t("badgeContext")}
              </Badge>
            ) : currentSkill?.preferredExecMode === "native" ? (
              <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-[10px]">
                {t("badgeNativeMode")}
              </Badge>
            ) : null}
            {working ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
          </div>

          <div className="flex items-center gap-1.5">
            {currentSkill ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={working}
                className="px-2.5 text-xs"
                onClick={() => void launchSkill(currentSkill)}
                title={t("relaunchSkill")}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="Refresh01Icon"
                  remixicon="RiRefreshLine"
                  className="size-3.5"
                />
                {t("relaunchSkill")}
              </Button>
            ) : null}

            {showingForm ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="px-2.5 text-xs"
                onClick={() => setLayoutMode(layoutMode === "classic" ? "flow" : "classic")}
                title={t("switchLayoutTitle")}
              >
                <IconPlaceholder
                  lucide="Grid3x3"
                  hugeicons="GridIcon"
                  remixicon="RiGridLine"
                  className="size-3.5"
                />
                {layoutMode === "classic" ? t("layoutClassic") : t("layoutFlow")}
              </Button>
            ) : null}

            <Button
              type="button"
              size="sm"
              variant={showAdvanced ? "secondary" : "ghost"}
              className="px-2.5 text-xs"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <IconPlaceholder
                lucide="SlidersHorizontal"
                hugeicons="FilterHorizontalIcon"
                remixicon="RiEqualizerLine"
                className="size-3.5"
              />
              {t("advancedOptions")}
            </Button>
          </div>
        </div>

        {/* Multi-command quick switcher pills (shown above an open form when script exposes 2+ commands) */}
        {currentSkill && showingForm && uniqueCommands.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">{t("subCommandsLabel")}</span>
            {uniqueCommands.map((cmd) => {
              const isCurrent =
                (scopedLaunchedCommand || "").toLowerCase() === cmd.command.toLowerCase();
              return (
                <Button
                  key={cmd.command}
                  type="button"
                  size="sm"
                  variant={isCurrent ? "secondary" : "outline"}
                  disabled={working}
                  className="px-2.5 font-mono text-xs"
                  onClick={() => void launchSkill(currentSkill, { command: cmd.command })}
                >
                  {cmd.command}
                </Button>
              );
            })}
          </div>
        ) : null}

        {/* Collapsible Options Drawer (hidden by default for zero-config UX) */}
        {showAdvanced && currentSkill ? (
          <Card>
            <CardContent className="space-y-3 pt-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {!isEncryptedOrContext ? (
                  <div className="min-w-0 space-y-1.5">
                    <Label className="text-xs text-muted-foreground">{t("execModeLabel")}</Label>
                    <Select
                      value={currentSkill.preferredExecMode || "auto"}
                      disabled={working}
                      onValueChange={(val) =>
                        void handleExecModeChange(val as CustomSkillExecMode)
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto" className="text-xs">
                          {t("execModeAuto")}
                        </SelectItem>
                        <SelectItem value="native" className="text-xs">
                          {t("execModeNative")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}

                {!isEncryptedOrContext ? (
                  <div className="min-w-0 space-y-1.5">
                    <Label className="text-xs text-muted-foreground">{t("entryPointLabel")}</Label>
                    <Select
                      value={
                        currentSkill.entryUserSelected
                          ? currentSkill.entryFunction || AUTO_ENTRY
                          : AUTO_ENTRY
                      }
                      disabled={working}
                      onValueChange={(val) => void handleEntryOverrideChange(val)}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full min-w-0 text-left font-mono text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {entryOptions.map((opt) => (
                          <SelectItem
                            key={opt.value}
                            value={opt.value}
                            className="font-mono text-xs"
                          >
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!isEncryptedOrContext ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={working}
                    onClick={() => void handleInspectSource(currentSkill)}
                  >
                    {t("viewRewrittenCode")}
                  </Button>
                ) : null}
                {currentSkill.hasSavedPassword ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={working}
                    onClick={() => void handleClearSavedPassword()}
                  >
                    <IconPlaceholder
                      lucide="Lock"
                      hugeicons="LockIcon"
                      remixicon="RiLockLine"
                      className="size-3.5"
                    />
                    {t("clearSavedPassword")}
                  </Button>
                ) : null}
                <Button type="button" size="sm" variant="outline" onClick={openManagerMode}>
                  {t("manageAllSkills")}
                </Button>
              </div>

              {currentSkill.riskWarnings.length > 0 ? (
                <div
                  className={cn(
                    "border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <span className="font-medium">{t("riskWarningTitle")}：</span>
                  {currentSkill.riskWarnings.join(" ")}
                </div>
              ) : null}

              {sessionLogs.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("sessionLogsTitle")}
                      {lastElapsedMs !== null ? ` (${lastElapsedMs} ms)` : ""}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="px-2 text-xs"
                      onClick={clearLogs}
                    >
                      {t("clearLogs")}
                    </Button>
                  </div>
                  <ScrollArea
                    className={cn("overflow-hidden border bg-muted/20", SHADCN_CONTROL_RADIUS)}
                    viewportClassName="max-h-32 [&>div]:!block"
                  >
                    <div className="space-y-1 p-2 font-mono text-[11px]">
                      {sessionLogs.map((log) => (
                        <div
                          key={log.id}
                          className={cn(
                            "flex items-start gap-2",
                            log.level === "error" && "text-destructive",
                            log.level === "warn" && "text-amber-600 dark:text-amber-400",
                            log.level === "ok" && "text-emerald-600 dark:text-emerald-400"
                          )}
                        >
                          <span className="shrink-0 opacity-60">[{log.time}]</span>
                          <span className="break-all">{log.message}</span>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : null}

        {/* Compact inline error banner (never shown for password prompts; offers native Allegro fallback for plain scripts) */}
        {scopedError && currentSkill && !awaitingPassword ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 border px-3.5 py-2.5 text-xs",
              SHADCN_PANEL_RADIUS,
              isSessionSelectionError
                ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                : "border-destructive/40 bg-destructive/5 text-destructive"
            )}
          >
            <div className="min-w-0 flex-1 break-words">
              {isSessionSelectionError ? (
                <span>{scopedError}</span>
              ) : (
                <>
                  <span className="font-medium">{t("launchFailed")}：</span>
                  {scopedError}
                </>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!isEncryptedOrContext &&
              !isBridgeConnectionError &&
              currentSkill.preferredExecMode !== "native" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="px-2 text-xs"
                  disabled={working}
                  onClick={() => void handleExecModeChange("native")}
                >
                  <IconPlaceholder
                    lucide="ExternalLink"
                    hugeicons="LinkSquare02Icon"
                    remixicon="RiExternalLinkLine"
                    className="size-3"
                  />
                  {t("runNativeFallback")}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="px-2 text-xs"
                disabled={working}
                onClick={() => void launchSkill(currentSkill)}
              >
                {t("retryButton")}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Offline notice bar if showing static preview */}
        {!allegroOnline && scopedPreviewSchema ? (
          <div
            className={cn(
              "flex items-center justify-between gap-2 border bg-muted/40 px-3.5 py-2 text-xs text-muted-foreground",
              SHADCN_PANEL_RADIUS
            )}
          >
            <span>{t("offlinePreviewBanner")}</span>
          </div>
        ) : null}

        {/* Multi-form tab switcher when script opens multiple dialogs */}
        {scopedActiveForms.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2">
            {scopedActiveForms.map((f) => (
              <Button
                key={f.formId}
                type="button"
                size="sm"
                variant={f.formId === activeForm?.formId ? "secondary" : "outline"}
                className="text-xs"
                onClick={() => setActiveFormId(f.formId)}
              >
                {f.title}
              </Button>
            ))}
          </div>
        ) : null}

        {/* Main Content Surface */}
        {skillNotFound ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-12 text-center">
              <p className="text-sm font-medium">{t("skillNotFound")}</p>
              <Button type="button" size="sm" className="mt-3" onClick={openManagerMode}>
                {t("manageAllSkills")}
              </Button>
            </CardContent>
          </Card>
        ) : showingForm ? (
          <SkillFormRenderer
            form={activeForm}
            previewSchema={scopedPreviewSchema}
            layoutMode={layoutMode}
            busy={working}
            onDispatch={(evt) => void handleDispatchEvent(evt)}
            onClose={(allFields, listSel) => void handleCloseForm(allFields, listSel)}
          />
        ) : working || awaitingInitialLaunch ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2 py-14 text-center text-muted-foreground">
              <Spinner className="size-6" />
              <p className="text-xs">{t("autoLaunching", { name: currentSkill?.name ?? "" })}</p>
            </CardContent>
          </Card>
        ) : awaitingPassword && currentSkill ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
              <IconPlaceholder
                lucide="Lock"
                hugeicons="LockIcon"
                remixicon="RiLockLine"
                className="size-8 text-muted-foreground/75"
              />
              <p className="text-sm font-medium">
                {t("passwordRequiredPromptCardTitle", { name: currentSkill.name })}
              </p>
              <p className="max-w-md text-xs text-muted-foreground">
                {t("passwordRequiredPromptCardDesc")}
              </p>
              <Button
                type="button"
                size="sm"
                className="mt-1"
                onClick={() => {
                  setPasswordPromptReason("required");
                  setPasswordDialogOpen(true);
                }}
              >
                {t("enterPasswordButton")}
              </Button>
            </CardContent>
          </Card>
        ) : scopedLaunchMode === "choose_command" && currentSkill ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <IconPlaceholder
                lucide="Terminal"
                hugeicons="ComputerTerminal01Icon"
                remixicon="RiTerminalBoxLine"
                className="size-7 text-primary"
              />
              <div className="space-y-1">
                <p className="text-sm font-medium">
                  {t("chooseCommandTitle", { name: currentSkill.name })}
                </p>
                <p className="max-w-md text-xs text-muted-foreground">
                  {t("chooseCommandDesc")}
                </p>
              </div>
              <div className="mt-1 flex max-w-lg flex-wrap items-center justify-center gap-2">
                {uniqueCommands.map((cmd) => (
                  <Button
                    key={cmd.command}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={working}
                    className="gap-1.5 font-mono text-xs"
                    onClick={() => void launchSkill(currentSkill, { command: cmd.command })}
                  >
                    <span>{cmd.command}</span>
                    {cmd.cmdType === "interactive" ? (
                      <Badge variant="secondary" className="h-4 px-1 font-sans text-[9px]">
                        {t("badgeInteractive")}
                      </Badge>
                    ) : null}
                  </Button>
                ))}
              </div>
            </CardContent>
          </Card>
        ) : scopedLaunchMode === "native_allegro" && currentSkill ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2.5 py-10 text-center">
              <IconPlaceholder
                lucide="CheckCircle2"
                hugeicons="CheckmarkCircle02Icon"
                remixicon="RiCheckboxCircleLine"
                className="size-8 text-emerald-600 dark:text-emerald-400"
              />
              <p className="text-sm font-medium">
                {scopedLaunchedCommand
                  ? t("nativeLaunchedCmdTitle", { cmd: scopedLaunchedCommand })
                  : t("nativeLaunchedTitle")}
              </p>
              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                {isEncryptedOrContext
                  ? t("nativeLaunchedEncryptedDesc")
                  : t("nativeLaunchedInteractiveDesc")}
              </p>

              {uniqueCommands.length > 1 ? (
                <div className="mt-1 flex max-w-lg flex-wrap items-center justify-center gap-1.5">
                  {uniqueCommands.map((cmd) => {
                    const isCurrent =
                      (scopedLaunchedCommand || "").toLowerCase() === cmd.command.toLowerCase();
                    return (
                      <Button
                        key={cmd.command}
                        type="button"
                        size="sm"
                        variant={isCurrent ? "default" : "outline"}
                        disabled={working}
                        className="font-mono text-xs"
                        onClick={() => void launchSkill(currentSkill, { command: cmd.command })}
                      >
                        {cmd.command}
                      </Button>
                    );
                  })}
                </div>
              ) : (
                <div className="mt-1 flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={working}
                    onClick={() =>
                      void launchSkill(
                        currentSkill,
                        scopedLaunchedCommand ? { command: scopedLaunchedCommand } : {}
                      )
                    }
                  >
                    {t("runAgain")}
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
        ) : formClosedManually && currentSkill ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <p className="text-sm font-medium">{t("formClosedState")}</p>
              <Button type="button" size="sm" onClick={() => void launchSkill(currentSkill)}>
                {t("reopenForm")}
              </Button>
            </CardContent>
          </Card>
        ) : currentSkill && !scopedError ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <IconPlaceholder
                lucide="CheckCircle2"
                hugeicons="CheckmarkCircle02Icon"
                remixicon="RiCheckboxCircleLine"
                className="size-7 text-emerald-600 dark:text-emerald-400"
              />
              <p className="text-sm font-medium">{t("executedWithoutFormTitle")}</p>
              <p className="max-w-md text-xs text-muted-foreground">
                {t("executedWithoutFormDesc")}
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                <Button type="button" size="sm" onClick={() => void launchSkill(currentSkill)}>
                  {t("runAgain")}
                </Button>
                {!isEncryptedOrContext && currentSkill.preferredExecMode !== "native" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleExecModeChange("native")}
                  >
                    {t("runNativeFallback")}
                  </Button>
                ) : null}
              </div>
            </CardContent>
          </Card>
        ) : null}

        {/* Encrypted SKILL Password Dialog */}
        <Dialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-sm">
                <IconPlaceholder
                  lucide="Lock"
                  hugeicons="LockIcon"
                  remixicon="RiLockLine"
                  className="size-4 text-primary"
                />
                {t("passwordDialogTitle")}
              </DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {t("passwordDialogDesc", { name: currentSkill?.name ?? "" })}
              </DialogDescription>
            </DialogHeader>

            <form onSubmit={handlePasswordSubmit} className="space-y-3">
              <div className="space-y-1.5">
                <Input
                  type="password"
                  autoFocus
                  value={passwordInput}
                  disabled={working}
                  placeholder={t("passwordPlaceholder")}
                  onChange={(e) => setPasswordInput(e.target.value)}
                />
                {passwordPromptReason === "wrong" ? (
                  <p className="text-xs text-destructive">{t("passwordWrongHint")}</p>
                ) : null}
              </div>

              <label className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground select-none">
                <Checkbox
                  checked={passwordRemember}
                  onCheckedChange={(v) => setPasswordRemember(v === true)}
                  className="mt-0.5"
                />
                <span className="leading-snug">{t("passwordRememberLabel")}</span>
              </label>

              <DialogFooter className="gap-2 sm:gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={working}
                  onClick={() => setPasswordDialogOpen(false)}
                >
                  {t("passwordCancel")}
                </Button>
                <Button type="submit" size="sm" disabled={working || !passwordInput}>
                  {working ? <Spinner className="size-3.5" /> : null}
                  {t("passwordSubmit")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* Source Inspection Dialog */}
        <Dialog open={sourceModalOpen} onOpenChange={setSourceModalOpen}>
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>{t("sourceDialogTitle")}</DialogTitle>
              <DialogDescription>
                {sourceView
                  ? t("sourceDialogDesc", { count: sourceView.rewrittenCallCount })
                  : currentSkill?.originalFileName}
              </DialogDescription>
            </DialogHeader>
            {loadingSource ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t("loadingSource")}
              </div>
            ) : sourceView ? (
              <Tabs defaultValue="rewritten">
                <TabsList>
                  <TabsTrigger value="rewritten" className="text-xs">
                    {t("tabRewrittenSource")}
                  </TabsTrigger>
                  <TabsTrigger value="original" className="text-xs">
                    {t("tabOriginalSource")}
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="rewritten" className="mt-2">
                  <ScrollArea
                    orientation="both"
                    className={cn("overflow-hidden border bg-muted/30", SHADCN_PANEL_RADIUS)}
                    viewportClassName="max-h-[clamp(320px,58vh,800px)]"
                  >
                    <pre className="p-3 font-mono text-[11px] leading-relaxed">
                      {sourceView.rewrittenSource}
                    </pre>
                  </ScrollArea>
                </TabsContent>
                <TabsContent value="original" className="mt-2">
                  <ScrollArea
                    orientation="both"
                    className={cn("overflow-hidden border bg-muted/30", SHADCN_PANEL_RADIUS)}
                    viewportClassName="max-h-[clamp(320px,58vh,800px)]"
                  >
                    <pre className="p-3 font-mono text-[11px] leading-relaxed">
                      {sourceView.originalSource}
                    </pre>
                  </ScrollArea>
                </TabsContent>
              </Tabs>
            ) : null}
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  // =========================================================================
  // Mode B: Clean Personal SKILL Library Manager (no ?id)
  // =========================================================================
  return (
    <div
      className="space-y-4"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => void handleDropFile(e)}
    >
      <Card className={cn(dragOver && "ring-2 ring-primary")}>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <CardTitle>{t("title")}</CardTitle>
                <Badge variant={allegroOnline ? "default" : "outline"} className="text-[10px]">
                  {allegroOnline ? t("allegroConnected") : t("allegroOffline")}
                </Badge>
              </div>
              <CardDescription>{t("description")}</CardDescription>
            </div>
            {skills.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={working}
                  onClick={() => void handleImportDemo()}
                >
                  <IconPlaceholder
                    lucide="Zap"
                    hugeicons="ZapIcon"
                    remixicon="RiFlashlightLine"
                    className="size-4"
                  />
                  {t("importDemoButton")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={working}
                  onClick={() => void handleUploadFromPicker()}
                >
                  <IconPlaceholder
                    lucide="FolderOpen"
                    hugeicons="FolderOpenIcon"
                    remixicon="RiFolderOpenLine"
                    className="size-4"
                  />
                  {t("uploadSkillButton")}
                </Button>
              </div>
            ) : null}
          </div>
        </CardHeader>

        <CardContent>
          {skills.length === 0 ? (
            <div
              className={cn(
                "flex flex-col items-center justify-center border border-dashed bg-muted/20 px-6 py-10 text-center",
                SHADCN_PANEL_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="Terminal"
                hugeicons="ComputerTerminal01Icon"
                remixicon="RiTerminalBoxLine"
                className="mb-2 size-8 text-muted-foreground"
              />
              <p className="text-sm font-medium">{t("emptyTitle")}</p>
              <p className="mt-1 max-w-lg text-xs text-muted-foreground">
                {t("emptyDescription")}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={working}
                  onClick={() => void handleUploadFromPicker()}
                >
                  {t("uploadSkillButton")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={working}
                  onClick={() => void handleImportDemo()}
                >
                  {t("importDemoButton")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <Separator />
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {skills.map((skill) => {
                  const encrypted = skill.fileKind === "encrypted";
                  const context = skill.fileKind === "context";
                  const cmdCount = skill.detectedCommands.length;
                  const kindLabel = encrypted
                    ? skill.hasSavedPassword
                      ? t("badgeSavedPassword")
                      : t("badgeEncrypted")
                    : context
                      ? t("badgeContext")
                      : skill.hasFormCalls && skill.preferredExecMode !== "native"
                        ? t("badgeVirtualForm")
                        : skill.isInteractive
                          ? t("badgeInteractive")
                          : cmdCount > 1
                            ? t("commandsCountLabel", { count: cmdCount })
                            : t("badgeNativeMode");

                  return (
                    <div
                      key={skill.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => openSkillRunMode(skill.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openSkillRunMode(skill.id);
                        }
                      }}
                      className={cn(
                        "group flex cursor-pointer flex-col justify-between border p-3.5 text-left transition-colors hover:border-primary/60 hover:bg-muted/30",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            {encrypted || context ? (
                              <IconPlaceholder
                                lucide="Lock"
                                hugeicons="LockIcon"
                                remixicon="RiLockLine"
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                            ) : null}
                            <span className="truncate text-sm font-medium">{skill.name}</span>
                            {skill.isDemo ? (
                              <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                                Demo
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {skill.originalFileName}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {!encrypted && !context ? (
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={working}
                              title={t("viewRewrittenCode")}
                              className="opacity-60 hover:opacity-100"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleInspectSource(skill);
                              }}
                            >
                              <IconPlaceholder
                                lucide="CodeIcon"
                                hugeicons="CodeIcon"
                                remixicon="RiFileTextLine"
                                className="size-3.5"
                              />
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={working}
                            title={t("deleteSkill")}
                            className="opacity-60 hover:text-destructive hover:opacity-100"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteSkill(skill);
                            }}
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                              className="size-3.5"
                            />
                          </Button>
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal">
                          {kindLabel}
                        </Badge>
                        <span className="shrink-0 font-medium text-primary">
                          {t("clickToRun")} →
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Source Inspection Dialog */}
      <Dialog open={sourceModalOpen} onOpenChange={setSourceModalOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t("sourceDialogTitle")}</DialogTitle>
            <DialogDescription>
              {sourceView ? t("sourceDialogDesc", { count: sourceView.rewrittenCallCount }) : ""}
            </DialogDescription>
          </DialogHeader>
          {loadingSource ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {t("loadingSource")}
            </div>
          ) : sourceView ? (
            <Tabs defaultValue="rewritten">
              <TabsList>
                <TabsTrigger value="rewritten" className="text-xs">
                  {t("tabRewrittenSource")}
                </TabsTrigger>
                <TabsTrigger value="original" className="text-xs">
                  {t("tabOriginalSource")}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="rewritten" className="mt-2">
                <ScrollArea
                  orientation="both"
                  className={cn("overflow-hidden border bg-muted/30", SHADCN_PANEL_RADIUS)}
                  viewportClassName="max-h-[clamp(320px,58vh,800px)]"
                >
                  <pre className="p-3 font-mono text-[11px] leading-relaxed">
                    {sourceView.rewrittenSource}
                  </pre>
                </ScrollArea>
              </TabsContent>
              <TabsContent value="original" className="mt-2">
                <ScrollArea
                  orientation="both"
                  className={cn("overflow-hidden border bg-muted/30", SHADCN_PANEL_RADIUS)}
                  viewportClassName="max-h-[clamp(320px,58vh,800px)]"
                >
                  <pre className="p-3 font-mono text-[11px] leading-relaxed">
                    {sourceView.originalSource}
                  </pre>
                </ScrollArea>
              </TabsContent>
            </Tabs>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
