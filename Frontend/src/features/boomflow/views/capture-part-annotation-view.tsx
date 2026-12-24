import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useCaptureBridgeEvents } from "@/features/boomflow/hooks/use-capture-bridge-events";
import { useAppStore } from "@/features/boomflow/store";
import type {
  CaptureInspectSelectedPartsResult,
  CaptureNcCustomPropClearMode,
  CaptureNcHotkeyStatus,
  CapturePartAnnotationAction,
  CapturePartAnnotationResult
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const PREFS_STORAGE_KEY = "boomflow:capture-nc:prefs:v1";

const PROTECTED_CUSTOM_PROP_NAMES = new Set([
  "part reference",
  "reference",
  "reference designator",
  "refdes",
  "ref des",
  "value",
  "pcb footprint",
  "source library",
  "source package",
  "source part",
  "primitive",
  "graphic",
  "occurrence",
  "split part",
  "implementation path",
  "implementation type",
  "id",
  "name"
]);

interface NcHotkeys {
  mark: string;
  clear: string;
  toggle: string;
}

interface NcPrefs {
  ncPrefix: string;
  greyPart: boolean;
  hotkeysEnabled: boolean;
  onlyCadenceOrBoomflow: boolean;
  hotkeys: NcHotkeys;
  customPropEnabled: boolean;
  customPropName: string;
  customPropValue: string;
  customPropClearMode: CaptureNcCustomPropClearMode;
  customPropClearValue: string;
}

const DEFAULT_HOTKEYS: NcHotkeys = {
  mark: "",
  clear: "",
  toggle: ""
};

const DEFAULT_PREFS: NcPrefs = {
  ncPrefix: "NC/",
  greyPart: true,
  hotkeysEnabled: false,
  onlyCadenceOrBoomflow: true,
  hotkeys: { ...DEFAULT_HOTKEYS },
  customPropEnabled: false,
  customPropName: "DNP",
  customPropValue: "YES",
  customPropClearMode: "delete",
  customPropClearValue: ""
};

function sanitizeShortcut(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function loadPrefs(): NcPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<NcPrefs> & { hotkeys?: Partial<NcHotkeys> };
    const customPropEnabled =
      typeof parsed.customPropEnabled === "boolean"
        ? parsed.customPropEnabled
        : DEFAULT_PREFS.customPropEnabled;
    const customPropClearMode: CaptureNcCustomPropClearMode =
      parsed.customPropClearMode === "empty" || parsed.customPropClearMode === "restore"
        ? parsed.customPropClearMode
        : DEFAULT_PREFS.customPropClearMode;
    return {
      ncPrefix:
        typeof parsed.ncPrefix === "string"
          ? parsed.ncPrefix.length > 0 || customPropEnabled
            ? parsed.ncPrefix
            : DEFAULT_PREFS.ncPrefix
          : DEFAULT_PREFS.ncPrefix,
      greyPart: typeof parsed.greyPart === "boolean" ? parsed.greyPart : DEFAULT_PREFS.greyPart,
      hotkeysEnabled:
        typeof parsed.hotkeysEnabled === "boolean"
          ? parsed.hotkeysEnabled
          : DEFAULT_PREFS.hotkeysEnabled,
      onlyCadenceOrBoomflow:
        typeof parsed.onlyCadenceOrBoomflow === "boolean"
          ? parsed.onlyCadenceOrBoomflow
          : DEFAULT_PREFS.onlyCadenceOrBoomflow,
      hotkeys: {
        mark: sanitizeShortcut(parsed.hotkeys?.mark),
        clear: sanitizeShortcut(parsed.hotkeys?.clear),
        toggle: sanitizeShortcut(parsed.hotkeys?.toggle)
      },
      customPropEnabled,
      customPropName:
        typeof parsed.customPropName === "string"
          ? parsed.customPropName
          : DEFAULT_PREFS.customPropName,
      customPropValue:
        typeof parsed.customPropValue === "string"
          ? parsed.customPropValue
          : DEFAULT_PREFS.customPropValue,
      customPropClearMode,
      customPropClearValue:
        typeof parsed.customPropClearValue === "string"
          ? parsed.customPropClearValue
          : DEFAULT_PREFS.customPropClearValue
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

type ShortcutCaptureResult =
  | { kind: "ignore" }
  | { kind: "cancel" }
  | { kind: "error"; reason: "need_modifier" | "reserved" | "unsupported" }
  | { kind: "ok"; shortcut: string };

const CODE_TO_KEY_TOKEN: Record<string, { label: string; isFunction?: boolean }> = {
  Space: { label: "Space" },
  Insert: { label: "Insert" },
  Delete: { label: "Delete" },
  Home: { label: "Home" },
  End: { label: "End" },
  PageUp: { label: "PageUp" },
  PageDown: { label: "PageDown" },
  Minus: { label: "-" },
  Equal: { label: "=" },
  BracketLeft: { label: "[" },
  BracketRight: { label: "]" },
  Semicolon: { label: ";" },
  Quote: { label: "'" },
  Comma: { label: "," },
  Period: { label: "." },
  Slash: { label: "/" },
  Backquote: { label: "`" },
  Backslash: { label: "\\" }
};

function keyboardEventToNcShortcut(event: KeyboardEvent): ShortcutCaptureResult {
  const code = event.code || "";
  if (code === "Escape") {
    return { kind: "cancel" };
  }
  if (
    code === "ControlLeft" ||
    code === "ControlRight" ||
    code === "AltLeft" ||
    code === "AltRight" ||
    code === "ShiftLeft" ||
    code === "ShiftRight" ||
    code === "MetaLeft" ||
    code === "MetaRight"
  ) {
    return { kind: "ignore" };
  }
  if (event.metaKey) {
    return { kind: "error", reason: "reserved" };
  }

  let keyLabel: string | null = null;
  let isFunction = false;

  if (/^Key[A-Z]$/.test(code)) {
    keyLabel = code.slice(3);
  } else if (/^Digit[0-9]$/.test(code)) {
    keyLabel = code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(code)) {
    keyLabel = code;
    isFunction = true;
  } else if (/^Numpad[0-9]$/.test(code)) {
    keyLabel = `Num${code.slice(6)}`;
  } else if (CODE_TO_KEY_TOKEN[code]) {
    keyLabel = CODE_TO_KEY_TOKEN[code].label;
    isFunction = Boolean(CODE_TO_KEY_TOKEN[code].isFunction);
  }

  if (!keyLabel) {
    return { kind: "error", reason: "unsupported" };
  }

  if (!isFunction && !event.ctrlKey && !event.altKey) {
    return { kind: "error", reason: "need_modifier" };
  }

  if (event.altKey && !event.ctrlKey && !event.shiftKey && keyLabel === "F4") {
    return { kind: "error", reason: "reserved" };
  }

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(keyLabel);

  return { kind: "ok", shortcut: parts.join("+") };
}

function stripPrefixCaseInsensitive(value: string, prefix: string): string {
  if (!prefix) return value;
  let current = value;
  const lowerPrefix = prefix.toLowerCase();
  let guard = 0;
  while (guard < 8 && current.toLowerCase().startsWith(lowerPrefix)) {
    current = current.slice(prefix.length);
    guard += 1;
  }
  return current;
}

interface ActionItem {
  action: CapturePartAnnotationAction;
  labelKey: string;
  lucide: string;
  hugeicons: string;
  remixicon: string;
}

const PRIMARY_ACTION: ActionItem = {
  action: "mark",
  labelKey: "markAction",
  lucide: "Ban",
  hugeicons: "UnavailableIcon",
  remixicon: "RiProhibitedLine"
};

const SECONDARY_ACTIONS: ActionItem[] = [
  {
    action: "clear",
    labelKey: "clearAction",
    lucide: "Eraser",
    hugeicons: "EraserIcon",
    remixicon: "RiEraserLine"
  },
  {
    action: "toggle",
    labelKey: "toggleAction",
    lucide: "ArrowLeftRight",
    hugeicons: "ArrowLeftRightIcon",
    remixicon: "RiArrowLeftRightLine"
  }
];

const ALL_ACTIONS: ActionItem[] = [PRIMARY_ACTION, ...SECONDARY_ACTIONS];

export function CapturePartAnnotationView() {
  const { t } = useTranslation("capture-part-annotation");
  const busy = useAppStore((s) => s.busy);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);

  const [prefs, setPrefs] = useState<NcPrefs>(loadPrefs);
  const [runningAction, setRunningAction] = useState<CapturePartAnnotationAction | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [selectionInfo, setSelectionInfo] = useState<CaptureInspectSelectedPartsResult | null>(null);
  const [lastResult, setLastResult] = useState<CapturePartAnnotationResult | null>(null);
  const [recordingAction, setRecordingAction] = useState<CapturePartAnnotationAction | null>(null);
  const [hotkeyStatus, setHotkeyStatus] = useState<CaptureNcHotkeyStatus | null>(null);
  const inspectingRef = useRef(false);
  const queuedInspectRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }, [prefs]);

  const updatePref = useCallback(<K extends keyof NcPrefs>(key: K, value: NcPrefs[K]) => {
    setPrefs((prev) => ({ ...prev, [key]: value }));
  }, []);

  const bridgeReady = Boolean(captureBridgeStatus?.bridgeReady);
  const bridgeChecked = captureBridgeStatus !== null;
  const trimmedCustomPropName = prefs.customPropName.trim();
  const customPropValidationError: "empty" | "protected" | null = !prefs.customPropEnabled
    ? null
    : !trimmedCustomPropName
      ? "empty"
      : PROTECTED_CUSTOM_PROP_NAMES.has(trimmedCustomPropName.toLowerCase())
        ? "protected"
        : null;
  const effectiveCustomPropActive = prefs.customPropEnabled && customPropValidationError === null;
  const effectiveNcPrefix = effectiveCustomPropActive ? prefs.ncPrefix : prefs.ncPrefix || "NC/";
  const disabled = busy || runningAction !== null || !bridgeReady;
  const actionDisabled = disabled || customPropValidationError !== null;
  const hasAnyHotkey = Boolean(
    prefs.hotkeys.mark || prefs.hotkeys.clear || prefs.hotkeys.toggle
  );
  const isModified =
    prefs.ncPrefix !== DEFAULT_PREFS.ncPrefix ||
    prefs.greyPart !== DEFAULT_PREFS.greyPart ||
    prefs.hotkeysEnabled !== DEFAULT_PREFS.hotkeysEnabled ||
    prefs.onlyCadenceOrBoomflow !== DEFAULT_PREFS.onlyCadenceOrBoomflow ||
    prefs.customPropEnabled !== DEFAULT_PREFS.customPropEnabled ||
    prefs.customPropName !== DEFAULT_PREFS.customPropName ||
    prefs.customPropValue !== DEFAULT_PREFS.customPropValue ||
    prefs.customPropClearMode !== DEFAULT_PREFS.customPropClearMode ||
    prefs.customPropClearValue !== DEFAULT_PREFS.customPropClearValue ||
    hasAnyHotkey;

  const inspectSelection = useCallback(
    async (silent = false) => {
      if (!bridgeReady) return;
      if (inspectingRef.current) {
        queuedInspectRef.current = true;
        return;
      }
      inspectingRef.current = true;
      setInspecting(true);
      try {
        const result = await boomflowApi.inspectCaptureSelectedParts({
          ncPrefix: effectiveNcPrefix,
          customPropEnabled: effectiveCustomPropActive,
          customPropName: trimmedCustomPropName,
          customPropValue: prefs.customPropValue
        });
        setSelectionInfo(result);
        if (!silent) {
          if (result.selectedCount === 0) {
            toast.info(t("toastInspectEmpty"));
          } else {
            toast.success(t("toastInspectSuccess", { count: result.selectedCount }));
          }
        }
      } catch (error) {
        if (!silent) {
          toast.error(t("toastInspectError"), {
            description: error instanceof Error ? error.message : undefined
          });
        }
      } finally {
        inspectingRef.current = false;
        setInspecting(false);
        if (queuedInspectRef.current) {
          queuedInspectRef.current = false;
          void inspectSelection(true);
        }
      }
    },
    [
      bridgeReady,
      effectiveCustomPropActive,
      effectiveNcPrefix,
      prefs.customPropValue,
      t,
      trimmedCustomPropName
    ]
  );

  // Auto-inspect on open, bridge connect, and window focus fallback
  useEffect(() => {
    if (!bridgeReady) return;
    void inspectSelection(true);
    const handleFocus = () => {
      if (!busy && runningAction === null) {
        void inspectSelection(true);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [bridgeReady, busy, inspectSelection, runningAction]);

  // Proactive Capture event push (zero polling): updates immediately even when BoomFlow is pinned unfocused
  useCaptureBridgeEvents({
    enabled: bridgeReady,
    events: [
      "capture.selection.changed",
      "capture.page.changed",
      "capture.design.changed",
      "capture.schematic.modified"
    ],
    coalesceMs: 60,
    onEvent: (envelope) => {
      if (busy || runningAction !== null) return;
      if (envelope.event === "capture.design.changed") {
        setLastResult(null);
      }
      void inspectSelection(true);
    }
  });

  const runAnnotation = useCallback(
    async (action: CapturePartAnnotationAction) => {
      if (customPropValidationError === "empty") {
        toast.warning(t("customPropNameRequired"));
        return;
      }
      if (customPropValidationError === "protected") {
        toast.warning(t("customPropNameProtected", { name: trimmedCustomPropName }));
        return;
      }
      setRunningAction(action);
      try {
        const result = await boomflowApi.annotateCaptureParts({
          action,
          valuePrefix: effectiveNcPrefix,
          greyPart: prefs.greyPart,
          customPropEnabled: effectiveCustomPropActive,
          customPropName: trimmedCustomPropName,
          customPropValue: prefs.customPropValue,
          customPropClearMode: prefs.customPropClearMode,
          customPropClearValue: prefs.customPropClearValue
        });
        setLastResult(result);

        if (result.failedCount > 0 && result.successCount > 0) {
          toast.warning(result.message || t("toastPartial"));
        } else if (result.failedCount > 0) {
          toast.error(result.message || t("toastFailed"));
        } else if (result.processedCount === 0) {
          toast.info(t("toastInspectEmpty"));
        } else {
          toast.success(result.message || t("toastSuccess"));
        }

        void inspectSelection(true);
      } catch (error) {
        toast.error(t("toastError"), {
          description: error instanceof Error ? error.message : undefined
        });
      } finally {
        setRunningAction(null);
      }
    },
    [
      customPropValidationError,
      effectiveCustomPropActive,
      effectiveNcPrefix,
      inspectSelection,
      prefs.customPropClearMode,
      prefs.customPropClearValue,
      prefs.customPropValue,
      prefs.greyPart,
      t,
      trimmedCustomPropName
    ]
  );

  const handleResetDefaults = useCallback(() => {
    setRecordingAction(null);
    setPrefs({
      ...DEFAULT_PREFS,
      hotkeys: { ...DEFAULT_HOTKEYS }
    });
    toast.success(t("toastDefaultsReset"));
  }, [t]);

  const clearHotkey = useCallback(
    (action: CapturePartAnnotationAction) => {
      setRecordingAction((prev) => (prev === action ? null : prev));
      setPrefs((prev) => {
        const nextHotkeys: NcHotkeys = { ...prev.hotkeys, [action]: "" };
        const stillHasAny = Boolean(
          nextHotkeys.mark || nextHotkeys.clear || nextHotkeys.toggle
        );
        return {
          ...prev,
          hotkeys: nextHotkeys,
          hotkeysEnabled: stillHasAny ? prev.hotkeysEnabled : false
        };
      });
      const item = ALL_ACTIONS.find((a) => a.action === action);
      toast.info(t("toastHotkeyCleared", { action: item ? t(item.labelKey) : action }));
    },
    [t]
  );

  // Record a new shortcut when the user clicks a binding slot
  useEffect(() => {
    if (!recordingAction) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      const parsed = keyboardEventToNcShortcut(event);
      if (parsed.kind === "ignore") return;
      if (parsed.kind === "cancel") {
        setRecordingAction(null);
        return;
      }
      if (parsed.kind === "error") {
        if (parsed.reason === "need_modifier") {
          toast.warning(t("toastHotkeyNeedModifier"));
        } else if (parsed.reason === "reserved") {
          toast.warning(t("toastHotkeyReserved"));
        } else {
          toast.warning(t("toastHotkeyUnsupportedKey"));
        }
        return;
      }

      const conflict = ALL_ACTIONS.find(
        (item) =>
          item.action !== recordingAction &&
          prefs.hotkeys[item.action].toLowerCase() === parsed.shortcut.toLowerCase()
      );
      if (conflict) {
        toast.warning(
          t("toastHotkeyDuplicate", {
            shortcut: parsed.shortcut,
            action: t(conflict.labelKey)
          })
        );
        return;
      }

      const targetItem = ALL_ACTIONS.find((item) => item.action === recordingAction);
      setPrefs((prev) => ({
        ...prev,
        hotkeysEnabled: true,
        hotkeys: {
          ...prev.hotkeys,
          [recordingAction]: parsed.shortcut
        }
      }));
      setRecordingAction(null);
      toast.success(
        t("toastHotkeyBound", {
          action: targetItem ? t(targetItem.labelKey) : recordingAction,
          shortcut: parsed.shortcut
        })
      );
    };

    const handleBlur = () => {
      setRecordingAction(null);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleBlur);
    };
  }, [prefs.hotkeys, recordingAction, t]);

  // Keep the Windows low-level keyboard hook synced while this page is open
  useEffect(() => {
    let cancelled = false;
    const bindings = ALL_ACTIONS.map((item) => ({
      action: item.action,
      shortcut: prefs.hotkeys[item.action]
    })).filter((entry) => entry.shortcut.length > 0);

    void boomflowApi
      .syncCaptureNcHotkeys({
        enabled: prefs.hotkeysEnabled && recordingAction === null && bindings.length > 0,
        onlyCadenceOrBoomflow: prefs.onlyCadenceOrBoomflow,
        bindings
      })
      .then((status) => {
        if (!cancelled) {
          setHotkeyStatus(status);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setHotkeyStatus(null);
          toast.error(t("toastHotkeySyncFailed"), {
            description: error instanceof Error ? error.message : undefined
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [prefs.hotkeys, prefs.hotkeysEnabled, prefs.onlyCadenceOrBoomflow, recordingAction, t]);

  // Uninstall the OS keyboard hook immediately when leaving this page
  useEffect(() => {
    return () => {
      void boomflowApi
        .syncCaptureNcHotkeys({
          enabled: false,
          onlyCadenceOrBoomflow: true,
          bindings: []
        })
        .catch(() => {});
    };
  }, []);

  // Subscribe to native hotkey trigger events with refs so latest state is always used
  const runAnnotationRef = useRef(runAnnotation);
  const bridgeReadyRef = useRef(bridgeReady);
  const busyRef = useRef(busy);
  const runningActionRef = useRef(runningAction);
  const recordingActionRef = useRef(recordingAction);
  useEffect(() => {
    runAnnotationRef.current = runAnnotation;
    bridgeReadyRef.current = bridgeReady;
    busyRef.current = busy;
    runningActionRef.current = runningAction;
    recordingActionRef.current = recordingAction;
  }, [bridgeReady, busy, recordingAction, runAnnotation, runningAction]);

  useEffect(() => {
    return boomflowApi.onCaptureNcHotkey((evt) => {
      if (!evt?.action || recordingActionRef.current !== null) return;
      if (!bridgeReadyRef.current) {
        toast.warning(t("toastHotkeyBridgeNotReady"));
        return;
      }
      if (busyRef.current || runningActionRef.current !== null) return;
      void runAnnotationRef.current(evt.action);
    });
  }, [t]);

  const previewSample = useMemo(() => {
    const firstVal = selectionInfo?.items.find((item) => item.value.trim().length > 0)?.value;
    const base = firstVal ? stripPrefixCaseInsensitive(firstVal, effectiveNcPrefix) : "10k";
    return {
      before: base || "10k",
      after: `${effectiveNcPrefix}${base || "10k"}`
    };
  }, [effectiveNcPrefix, selectionInfo]);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <CardTitle>{t("title")}</CardTitle>
            {isModified ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleResetDefaults}
                disabled={busy || runningAction !== null}
                className="px-2 text-xs text-muted-foreground"
              >
                <IconPlaceholder lucide="RotateCcw" hugeicons="RefreshIcon" remixicon="RiRestartLine" className="mr-1 size-3.5" />
                {t("resetDefaults")}
              </Button>
            ) : null}
          </div>
          <CardDescription>{t("description")}</CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {bridgeChecked && !bridgeReady ? (
            <Alert variant="destructive">
              <AlertDescription>{t("bridgeNotConnected")}</AlertDescription>
            </Alert>
          ) : null}

          {/* Step 1: Live Selection Strip */}
          <div className={cn("space-y-2 border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {selectionInfo && selectionInfo.selectedCount > 0
                  ? t("selectedPartsTitle", { count: selectionInfo.selectedCount })
                  : t("noSelection")}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void inspectSelection(false)}
                disabled={disabled || inspecting}
                className="shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="Refresh01Icon"
                  remixicon="RiRefreshLine"
                  className={cn("mr-1 size-3", inspecting && "animate-spin")}
                />
                {inspecting ? t("inspecting") : t("refreshSelection")}
              </Button>
            </div>

            {selectionInfo && selectionInfo.items.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {selectionInfo.items.slice(0, 16).map((item, idx) => (
                  <div
                    key={item.occId ? `occ:${item.occId}` : `${item.refdes}-${idx}`}
                    className={cn(
                      "inline-flex items-center gap-1.5 border bg-background px-2 py-0.5 text-xs",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <span className="font-mono font-medium">{item.refdes}</span>
                    <span className="max-w-28 truncate font-mono text-muted-foreground">
                      {item.value || t("emptyValuePlaceholder")}
                    </span>
                    {item.isNc ? (
                      <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                        NC
                      </Badge>
                    ) : null}
                  </div>
                ))}
                {selectionInfo.items.length > 16 ? (
                  <Badge variant="outline" className="text-xs">
                    {t("moreParts", { count: selectionInfo.items.length - 16 })}
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Step 2: Primary & Secondary Actions */}
          <div className="space-y-2">
            <Button
              type="button"
              variant="default"
              className="w-full"
              disabled={actionDisabled}
              onClick={() => void runAnnotation(PRIMARY_ACTION.action)}
            >
              <IconPlaceholder
                lucide={PRIMARY_ACTION.lucide}
                hugeicons={PRIMARY_ACTION.hugeicons}
                remixicon={PRIMARY_ACTION.remixicon}
                className="size-4"
              />
              <span>
                {runningAction === PRIMARY_ACTION.action ? t("running") : t(PRIMARY_ACTION.labelKey)}
              </span>
              {prefs.hotkeysEnabled && prefs.hotkeys[PRIMARY_ACTION.action] ? (
                <Kbd className="ml-1.5 bg-primary-foreground/15 px-1.5 py-0.5 font-mono text-[10px] text-primary-foreground">
                  {prefs.hotkeys[PRIMARY_ACTION.action]}
                </Kbd>
              ) : null}
            </Button>

            <div className="grid grid-cols-2 gap-2">
              {SECONDARY_ACTIONS.map((item) => (
                <Button
                  key={item.action}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full gap-1.5"
                  disabled={actionDisabled}
                  onClick={() => void runAnnotation(item.action)}
                >
                  <IconPlaceholder
                    lucide={item.lucide}
                    hugeicons={item.hugeicons}
                    remixicon={item.remixicon}
                    className="size-3.5"
                  />
                  <span className="truncate">{runningAction === item.action ? t("running") : t(item.labelKey)}</span>
                  {prefs.hotkeysEnabled && prefs.hotkeys[item.action] ? (
                    <Kbd className="ml-0.5 shrink-0 px-1 py-0.5 font-mono text-[10px]">
                      {prefs.hotkeys[item.action]}
                    </Kbd>
                  ) : null}
                </Button>
              ))}
            </div>
          </div>

          {/* Step 3: Compact Settings */}
          <div className={cn("divide-y border", SHADCN_ITEM_RADIUS)}>
            <div className="space-y-2 p-3">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="nc-prefix" className="text-xs">
                  {t("valuePrefix")}
                </Label>
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {effectiveNcPrefix ? (
                    <>
                      {previewSample.before} →{" "}
                      <span className="font-medium text-foreground">{previewSample.after}</span>
                    </>
                  ) : (
                    t("valuePrefixSkipped")
                  )}
                </span>
              </div>
              <Input
                id="nc-prefix"
                value={prefs.ncPrefix}
                onChange={(event) => updatePref("ncPrefix", event.target.value)}
                disabled={disabled}
                placeholder={effectiveCustomPropActive ? t("valuePrefixOptionalPlaceholder") : "NC/"}
                className="font-mono text-xs"
              />
            </div>

            <div className="flex items-center justify-between gap-3 p-3">
              <div className="space-y-0.5">
                <Label htmlFor="grey-part" className="cursor-pointer text-xs">
                  {t("greyPart")}
                </Label>
                <p className="text-xs text-muted-foreground">{t("greyPartHint")}</p>
              </div>
              <Switch
                id="grey-part"
                checked={prefs.greyPart}
                onCheckedChange={(checked) => updatePref("greyPart", checked)}
                disabled={disabled}
              />
            </div>

            {/* Custom NC Property Section */}
            <div className="space-y-2.5 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <IconPlaceholder
                      lucide="Tag"
                      hugeicons="Tag01Icon"
                      remixicon="RiPriceTag3Line"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <Label htmlFor="nc-custom-prop-enabled" className="cursor-pointer text-xs">
                      {t("customPropTitle")}
                    </Label>
                    {effectiveCustomPropActive ? (
                      <Badge variant="secondary" className="h-4 max-w-28 truncate px-1.5 font-mono text-[10px] font-normal">
                        {`${trimmedCustomPropName}=${prefs.customPropValue || t("emptyValuePlaceholder")}`}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">{t("customPropSubtitle")}</p>
                </div>
                <Switch
                  id="nc-custom-prop-enabled"
                  checked={prefs.customPropEnabled}
                  onCheckedChange={(checked) => updatePref("customPropEnabled", checked)}
                  disabled={busy || runningAction !== null}
                />
              </div>

              {prefs.customPropEnabled ? (
                <div className="space-y-2.5 pt-0.5">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="nc-custom-prop-name" className="text-xs">
                        {t("customPropName")}
                      </Label>
                      <Input
                        id="nc-custom-prop-name"
                        value={prefs.customPropName}
                        onChange={(event) => updatePref("customPropName", event.target.value)}
                        disabled={busy || runningAction !== null}
                        placeholder="DNP"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="nc-custom-prop-value" className="text-xs">
                        {t("customPropValue")}
                      </Label>
                      <Input
                        id="nc-custom-prop-value"
                        value={prefs.customPropValue}
                        onChange={(event) => updatePref("customPropValue", event.target.value)}
                        disabled={busy || runningAction !== null}
                        placeholder="YES"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  {customPropValidationError === "empty" ? (
                    <p className="text-[11px] text-destructive">{t("customPropNameRequired")}</p>
                  ) : customPropValidationError === "protected" ? (
                    <p className="text-[11px] text-destructive">
                      {t("customPropNameProtected", { name: trimmedCustomPropName })}
                    </p>
                  ) : null}

                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="nc-custom-prop-clear-mode" className="shrink-0 text-xs">
                      {t("customPropClearMode")}
                    </Label>
                    <Select
                      value={prefs.customPropClearMode}
                      onValueChange={(value) => {
                        if (value === "delete" || value === "empty" || value === "restore") {
                          updatePref("customPropClearMode", value);
                        }
                      }}
                      disabled={busy || runningAction !== null}
                    >
                      <SelectTrigger id="nc-custom-prop-clear-mode" className="w-36 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="delete">{t("customPropClearDelete")}</SelectItem>
                          <SelectItem value="empty">{t("customPropClearEmpty")}</SelectItem>
                          <SelectItem value="restore">{t("customPropClearRestore")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>

                  {prefs.customPropClearMode === "restore" ? (
                    <div className="space-y-1">
                      <Label htmlFor="nc-custom-prop-clear-value" className="text-xs">
                        {t("customPropClearValue")}
                      </Label>
                      <Input
                        id="nc-custom-prop-clear-value"
                        value={prefs.customPropClearValue}
                        onChange={(event) => updatePref("customPropClearValue", event.target.value)}
                        disabled={busy || runningAction !== null}
                        placeholder={t("customPropClearValuePlaceholder")}
                        className="font-mono text-xs"
                      />
                    </div>
                  ) : null}

                  <p className="text-[11px] text-muted-foreground">{t("customPropHint")}</p>
                </div>
              ) : null}
            </div>

            {/* Hotkey Binding Section */}
            <div className="space-y-2.5 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <IconPlaceholder
                      lucide="Keyboard"
                      hugeicons="KeyboardIcon"
                      remixicon="RiKeyboardBoxLine"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <Label htmlFor="nc-hotkeys-enabled" className="cursor-pointer text-xs">
                      {t("hotkeysTitle")}
                    </Label>
                    {hotkeyStatus?.active ? (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-normal">
                        {t("hotkeysActiveBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">{t("hotkeysSubtitle")}</p>
                </div>
                <Switch
                  id="nc-hotkeys-enabled"
                  checked={prefs.hotkeysEnabled}
                  onCheckedChange={(checked) => updatePref("hotkeysEnabled", checked)}
                  disabled={busy || runningAction !== null}
                />
              </div>

              <div className="space-y-1.5">
                {ALL_ACTIONS.map((item) => {
                  const bound = prefs.hotkeys[item.action];
                  const isRecording = recordingAction === item.action;
                  return (
                    <div
                      key={item.action}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="text-muted-foreground">{t(item.labelKey)}</span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant={isRecording ? "secondary" : "outline"}
                          size="sm"
                          onClick={() =>
                            setRecordingAction((prev) =>
                              prev === item.action ? null : item.action
                            )
                          }
                          disabled={busy || runningAction !== null}
                          className={cn(
                            "min-w-28 font-mono text-xs",
                            isRecording
                              ? "border-primary bg-primary/10 text-primary"
                              : !bound &&
                                  "border-dashed text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {isRecording
                            ? t("hotkeysRecording")
                            : bound || t("hotkeysRecordPlaceholder")}
                        </Button>
                        {bound ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => clearHotkey(item.action)}
                            disabled={busy || runningAction !== null}
                            aria-label={t("hotkeysClearAria")}
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                              className="size-3.5"
                            />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="space-y-0.5">
                  <Label htmlFor="nc-hotkeys-scope" className="cursor-pointer text-xs">
                    {t("hotkeysScopeLabel")}
                  </Label>
                  <p className="text-[11px] text-muted-foreground">{t("hotkeysScopeHint")}</p>
                </div>
                <Switch
                  id="nc-hotkeys-scope"
                  checked={prefs.onlyCadenceOrBoomflow}
                  onCheckedChange={(checked) => updatePref("onlyCadenceOrBoomflow", checked)}
                  disabled={busy || runningAction !== null}
                />
              </div>

              {hotkeyStatus && !hotkeyStatus.supported ? (
                <p className="text-[11px] text-destructive">{t("hotkeysUnsupported")}</p>
              ) : hotkeyStatus?.warning ? (
                <p className="text-[11px] text-destructive">{hotkeyStatus.warning}</p>
              ) : (
                <p className="text-[11px] text-muted-foreground">{t("hotkeysHint")}</p>
              )}
            </div>
          </div>

          <p className="text-xs text-muted-foreground">{t("ncHint")}</p>
        </CardContent>
      </Card>

      {lastResult ? (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">{t("lastResult")}</CardTitle>
            <CardDescription className="text-xs">{lastResult.message}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-4 gap-2">
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("processed")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.processedCount}</div>
              </div>
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("marked")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.markedCount}</div>
              </div>
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("cleared")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.clearedCount}</div>
              </div>
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("failed")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.failedCount}</div>
              </div>
            </div>

            {lastResult.items && lastResult.items.length > 0 ? (
              <ScrollArea
                className={cn("overflow-hidden border", SHADCN_ITEM_RADIUS)}
                viewportClassName="max-h-48 [&>div]:!block"
              >
                <div className="divide-y">
                {lastResult.items.map((item, idx) => {
                  const valueChanged = item.oldValue !== item.newValue;
                  const hasCustomProp = Boolean(item.customPropName);
                  const customPropChanged =
                    hasCustomProp && item.oldCustomPropValue !== item.newCustomPropValue;
                  const badgeText = !item.ok
                    ? t("actionBadgeFailed")
                    : item.action === "clear"
                      ? t("actionBadgeClear")
                      : t("actionBadgeMark");
                  return (
                    <div
                      key={`${item.occId || item.refdes}-${idx}`}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="font-mono font-semibold">{item.refdes}</span>
                        <Badge
                          variant={!item.ok ? "destructive" : item.action === "mark" ? "default" : "secondary"}
                          className="h-4.5 px-1.5 text-[10px]"
                        >
                          {badgeText}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-muted-foreground">
                        {!item.ok && item.error ? (
                          <span className="text-destructive">{item.error}</span>
                        ) : valueChanged ? (
                          <span>
                            {item.oldValue || t("emptyValuePlaceholder")} →{" "}
                            <span className="font-medium text-foreground">
                              {item.newValue || t("emptyValuePlaceholder")}
                            </span>
                            {hasCustomProp ? (
                              <span className="ml-1.5 text-[11px] text-muted-foreground">
                                ({item.customPropName}={item.newCustomPropValue || t("emptyValuePlaceholder")})
                              </span>
                            ) : null}
                          </span>
                        ) : customPropChanged && item.customPropName ? (
                          <span>
                            {item.customPropName}:{" "}
                            {item.oldCustomPropValue || t("emptyValuePlaceholder")} →{" "}
                            <span className="font-medium text-foreground">
                              {item.newCustomPropValue || t("emptyValuePlaceholder")}
                            </span>
                          </span>
                        ) : (
                          <span>{item.newValue || t("emptyValuePlaceholder")}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
                </div>
              </ScrollArea>
            ) : lastResult.failures && lastResult.failures.length > 0 ? (
              <div className={cn("divide-y border border-destructive/40", SHADCN_ITEM_RADIUS)}>
                {lastResult.failures.map((failure, idx) => (
                  <div key={`${failure.refdes}-${idx}`} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                    <span className="font-mono font-semibold">{failure.refdes}</span>
                    <span className="text-destructive">{failure.error}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
