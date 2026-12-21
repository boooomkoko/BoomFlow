import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { useAppStore } from "@/features/boomflow/store";
import type {
  AutoDetectAllegroResult,
  DiagnoseResult,
  InstallResult,
} from "@/features/boomflow/types";
import { resolveError } from "@/features/boomflow/utils";

interface StartupBridgeSetupDialogProps {
  ready: boolean;
  onActiveChange?: (active: boolean) => void;
}

type BridgeSetupNotice =
  | {
      kind: "success";
      allegroRunning: boolean;
      captureRunning: boolean;
      warningSummary?: string;
    }
  | {
      kind: "error";
      errorSummary: string;
    };

const STARTUP_BRIDGE_PROMPT_DISMISSED_KEY = "boomflow-startup-bridge-prompt-dismissed";
const STARTUP_BRIDGE_CHECKED_VERSION_KEY = "boomflow-startup-bridge-checked-version";
const APP_VERSION = import.meta.env.PACKAGE_VERSION;

function detectFound(result: AutoDetectAllegroResult | null): boolean {
  return Boolean(result?.found && result.path);
}

function isPromptDismissedForVersion(): boolean {
  return typeof window !== "undefined" &&
    window.localStorage.getItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY) === APP_VERSION;
}

function isBridgeCheckedForVersion(): boolean {
  return typeof window !== "undefined" &&
    window.localStorage.getItem(STARTUP_BRIDGE_CHECKED_VERSION_KEY) === APP_VERSION;
}

function rememberBridgeChecked() {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STARTUP_BRIDGE_CHECKED_VERSION_KEY, APP_VERSION);
  }
}

function rememberPromptDismissed() {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY, APP_VERSION);
  }
}

function forgetPromptDismissed() {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY);
  }
}

function formatInstallResult(result: InstallResult, t: (key: string) => string): string {
  const parts = [
    `${t("settings:installStatus")}: ${result.status ? String(result.status) : t("settings:installStatusCompleted")}.`,
  ];
  const cadenceVersions = Array.isArray(result.cadenceVersions) ? result.cadenceVersions : [];
  const ilinitPaths = Array.isArray(result.ilinitPaths) ? result.ilinitPaths : [];
  const captureAutoloadPaths = Array.isArray(result.captureAutoloadPaths) ? result.captureAutoloadPaths : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (cadenceVersions.length) parts.push(`Cadence: ${cadenceVersions.join(", ")}.`);
  if (ilinitPaths.length) parts.push(`Allegro patched: ${ilinitPaths.length}.`);
  if (captureAutoloadPaths.length) parts.push(`Capture patched: ${captureAutoloadPaths.length}.`);
  if (warnings.length) parts.push(`Warnings: ${warnings.length}.`);
  return parts.join(" ");
}

function formatConciseInstallError(error: unknown, t: (key: string) => string): string {
  const resolved = resolveError(error, "STARTUP_BRIDGE_SETUP_ERROR");
  switch (resolved.code) {
    case "BRIDGE_INSTALL_TARGET_NOT_FOUND":
      return t("settings:installErrTargetNotFound");
    case "SKILL_MAIN_MISSING":
      return t("settings:installErrSkillMissing");
    case "CAPTURE_BRIDGE_SCRIPT_MISSING":
      return t("settings:installErrCaptureMissing");
    case "ILINIT_WRITE_FAILED":
    case "ILINIT_READ_FAILED":
    case "CAPAUTOLOAD_WRITE_FAILED":
    case "CAPAUTOLOAD_READ_FAILED":
      return t("settings:installErrWriteFailed");
    default: {
      const firstLine = resolved.message
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (!firstLine) {
        return t("settings:installErrUnknown");
      }
      return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
    }
  }
}

function summarizeInstallWarning(warnings: string[] | undefined): string | undefined {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return undefined;
  }
  const first = warnings
    .map((item) => String(item ?? "").trim())
    .find(Boolean);
  if (!first) {
    return undefined;
  }
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

function bridgeNeedsSetup(diagnose: DiagnoseResult | null): boolean {
  if (!diagnose || !Array.isArray(diagnose.checks)) {
    return true;
  }
  const bridgeChecks = diagnose.checks.filter((check) =>
    check.key === "boomflowMainIl" || check.key === "captureBridgeTcl"
  );
  return bridgeChecks.length === 0 || bridgeChecks.some((check) => !check.ok);
}

function hasAnyConfiguredBridge(diagnose: DiagnoseResult | null): boolean {
  if (!diagnose || !Array.isArray(diagnose.checks)) {
    return false;
  }
  return diagnose.checks.some(
    (check) =>
      (check.key === "boomflowMainIl" || check.key === "captureBridgeTcl") && check.ok
  );
}

export function StartupBridgeSetupDialog({
  ready,
  onActiveChange,
}: StartupBridgeSetupDialogProps) {
  const { t } = useTranslation(["settings", "common"]);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeSetupBusy = useAppStore((s) => s.bridgeSetupBusy);
  const setupBridge = useAppStore((s) => s.setupBridge);
  const pickDirectory = useAppStore((s) => s.pickDirectory);
  const setForm = useAppStore((s) => s.setForm);
  const mountedRef = useRef(true);
  const checkedRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<BridgeSetupNotice | null>(null);
  const [manualPath, setManualPath] = useState("");
  const [checking, setChecking] = useState(false);
  const [checkCompleted, setCheckCompleted] = useState(false);
  const [pendingNotice, setPendingNotice] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const activeReleaseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      if (activeReleaseTimerRef.current !== null) {
        window.clearTimeout(activeReleaseTimerRef.current);
        activeReleaseTimerRef.current = null;
      }
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  const isStartupActive =
    bridgeAvailable &&
    (!ready || !checkCompleted || checking || open || pendingNotice || Boolean(notice));

  useEffect(() => {
    if (activeReleaseTimerRef.current !== null) {
      window.clearTimeout(activeReleaseTimerRef.current);
      activeReleaseTimerRef.current = null;
    }
    if (isStartupActive) {
      onActiveChange?.(true);
      return;
    }
    // Let any closing Radix modal finish its exit animation before releasing the modal slot.
    activeReleaseTimerRef.current = window.setTimeout(() => {
      activeReleaseTimerRef.current = null;
      if (mountedRef.current) {
        onActiveChange?.(false);
      }
    }, 150);
  }, [isStartupActive, onActiveChange]);

  useEffect(() => {
    if (!ready || !bridgeAvailable || checkedRef.current) {
      return;
    }
    checkedRef.current = true;

    async function runStartupSetup() {
      const {
        autoDetectAllegro,
        autoDetectCapture,
        setupBridge: runSetupBridge,
        appendLog,
      } = useAppStore.getState();

      setChecking(true);
      appendLog("[setup] First launch bridge setup check started.");
      try {
        const diagnose = await boomflowApi.diagnose();

        if (!mountedRef.current) {
          return;
        }

        if (!bridgeNeedsSetup(diagnose)) {
          if (isBridgeCheckedForVersion()) {
            appendLog("[setup] Bridge is already configured.");
            forgetPromptDismissed();
            return;
          }

          appendLog("[setup] Bridge is configured; refreshing bridge entries for this app version.");
          const result = await runSetupBridge();
          if (mountedRef.current && result) {
            rememberBridgeChecked();
            forgetPromptDismissed();
            void useAppStore.getState().refreshBridgeStatus({ silent: true });
            toast.success(tRef.current("settings:installCompleted"), {
              description: formatInstallResult(result, tRef.current),
            });
          }
          return;
        }

        if (isBridgeCheckedForVersion() && hasAnyConfiguredBridge(diagnose)) {
          appendLog("[setup] Available Cadence bridge is already configured for this version.");
          return;
        }

        if (isPromptDismissedForVersion()) {
          appendLog("[setup] First launch bridge setup prompt is dismissed for this version.");
          return;
        }

        const [allegroResult, captureResult] = await Promise.all([
          autoDetectAllegro({ silent: true, persist: false }),
          autoDetectCapture({ silent: true, persist: false }),
        ]);

        if (!mountedRef.current) {
          return;
        }

        if (detectFound(allegroResult) || detectFound(captureResult)) {
          appendLog("[setup] Cadence detected on first launch; installing bridge.");
          const result = await runSetupBridge({
            allegroExe: allegroResult?.path,
            captureExe: captureResult?.path,
            skipAutoDetect: true,
          });
          if (mountedRef.current && result) {
            const allegroRunning = Boolean(result.allegroRunning);
            const captureRunning = Boolean(result.captureRunning);
            rememberBridgeChecked();
            forgetPromptDismissed();
            void useAppStore.getState().refreshBridgeStatus({ silent: true });
            appendLog(
              `[setup] First launch bridge installed (allegroRunning=${allegroRunning}, captureRunning=${captureRunning}).`
            );
            setNotice({
              kind: "success",
              allegroRunning,
              captureRunning,
              warningSummary: summarizeInstallWarning(result.warnings),
            });
          }
          return;
        }

        appendLog("[setup] Cadence auto-detect failed on first launch.");
        setManualPath(useAppStore.getState().form.cadenceRoot.trim());
        setOpen(true);
      } catch (error) {
        if (!mountedRef.current) {
          return;
        }
        const resolved = resolveError(error, "STARTUP_BRIDGE_SETUP_ERROR");
        appendLog(`[setup] First launch bridge setup failed: ${resolved.message}`);
        setNotice({
          kind: "error",
          errorSummary: formatConciseInstallError(error, tRef.current),
        });
      } finally {
        if (mountedRef.current) {
          setChecking(false);
          setCheckCompleted(true);
        }
      }
    }

    void runStartupSetup();
  }, [bridgeAvailable, ready]);

  async function handleBrowse() {
    const selected = await pickDirectory();
    if (selected) {
      setManualPath(selected);
      setErrorMessage("");
    }
  }

  async function handleInstall() {
    const cadenceRoot = manualPath.trim();
    if (!cadenceRoot) {
      setErrorMessage(t("settings:firstLaunchBridgePathRequired"));
      return;
    }

    setInstalling(true);
    setErrorMessage("");
    setForm((previous) => ({
      ...previous,
      cadenceRoot,
    }));

    try {
      const result = await setupBridge({ cadenceRoot });
      if (result) {
        rememberBridgeChecked();
        forgetPromptDismissed();
        void useAppStore.getState().refreshBridgeStatus({ silent: true });
        setPendingNotice(true);
        setOpen(false);
        const nextNotice: BridgeSetupNotice = {
          kind: "success",
          allegroRunning: Boolean(result.allegroRunning),
          captureRunning: Boolean(result.captureRunning),
          warningSummary: summarizeInstallWarning(result.warnings),
        };
        // Wait for the manual setup Dialog close transition to finish before opening AlertDialog
        // so two Radix modals never contend on body pointer-events / scroll-lock state.
        if (noticeTimerRef.current !== null) {
          window.clearTimeout(noticeTimerRef.current);
        }
        noticeTimerRef.current = window.setTimeout(() => {
          noticeTimerRef.current = null;
          if (mountedRef.current) {
            setPendingNotice(false);
            setNotice(nextNotice);
          }
        }, 150);
        return;
      }
      forgetPromptDismissed();
      setOpen(false);
    } catch (error) {
      const conciseError = formatConciseInstallError(error, t);
      setErrorMessage(conciseError);
    } finally {
      setInstalling(false);
    }
  }

  function handleAcknowledgeNotice() {
    if (notice?.kind === "error") {
      rememberPromptDismissed();
    }
    setNotice(null);
  }

  const needsRestart =
    notice?.kind === "success" && (notice.allegroRunning || notice.captureRunning);
  const restartTitle =
    notice?.kind === "success"
      ? notice.captureRunning && notice.allegroRunning
        ? t("settings:firstLaunchBridgeRestartBothTitle")
        : notice.captureRunning
          ? t("settings:firstLaunchBridgeRestartCaptureTitle")
          : t("settings:firstLaunchBridgeRestartAllegroTitle")
      : "";
  const restartDescription =
    notice?.kind === "success"
      ? notice.captureRunning && notice.allegroRunning
        ? t("settings:firstLaunchBridgeRestartBothDesc")
        : notice.captureRunning
          ? t("settings:firstLaunchBridgeRestartCaptureDesc")
          : t("settings:firstLaunchBridgeRestartAllegroDesc")
      : "";

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!installing) {
            if (!nextOpen) {
              rememberPromptDismissed();
            }
            setOpen(nextOpen);
          }
        }}
      >
        <DialogContent className="max-w-lg" showCloseButton={!installing}>
          <DialogHeader>
            <DialogTitle>{t("settings:firstLaunchBridgeTitle")}</DialogTitle>
            <DialogDescription>
              {checking
                ? t("settings:firstLaunchBridgeChecking")
                : t("settings:firstLaunchBridgeDesc")}
            </DialogDescription>
          </DialogHeader>

          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="startup-cadence-root">
                {t("settings:cadenceRoot")}
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="startup-cadence-root"
                  className="flex-1"
                  value={manualPath}
                  onChange={(event) => {
                    setManualPath(event.target.value);
                    setErrorMessage("");
                  }}
                  placeholder={t("settings:cadenceRootPlaceholder")}
                  disabled={installing}
                />
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0"
                  onClick={() => void handleBrowse()}
                  disabled={installing}
                >
                  <IconPlaceholder lucide="FolderOpen" hugeicons="FolderOpenIcon" remixicon="RiFolderOpenLine" />
                  {t("common:browse")}
                </Button>
              </div>
              <FieldDescription>
                {t("settings:firstLaunchBridgePathHelp")}
              </FieldDescription>
              {errorMessage ? <FieldError>{errorMessage}</FieldError> : null}
            </Field>
          </FieldGroup>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                rememberPromptDismissed();
                setOpen(false);
              }}
              disabled={installing}
            >
              {t("settings:firstLaunchBridgeLater")}
            </Button>
            <Button
              type="button"
              onClick={() => void handleInstall()}
              disabled={bridgeSetupBusy || installing}
            >
              <IconPlaceholder lucide="Wrench" hugeicons="Wrench01Icon" remixicon="RiToolsLine" />
              {installing ? t("common:applying") : t("settings:fixBridge")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(notice)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            handleAcknowledgeNotice();
          }
        }}
      >
        <AlertDialogContent size="sm" className="w-[calc(100vw-2rem)] max-w-[348px]">
          <AlertDialogHeader>
            <AlertDialogMedia
              className={
                notice?.kind === "error"
                  ? "bg-destructive/10 text-destructive"
                  : "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400"
              }
            >
              {notice?.kind === "error" ? (
                <IconPlaceholder
                  lucide="AlertCircle"
                  hugeicons="AlertCircleIcon"
                  remixicon="RiAlertLine"
                />
              ) : (
                <IconPlaceholder
                  lucide="CheckCircle2"
                  hugeicons="CheckmarkCircle01Icon"
                  remixicon="RiCheckboxCircleLine"
                />
              )}
            </AlertDialogMedia>
            <AlertDialogTitle>
              {notice?.kind === "error"
                ? t("settings:firstLaunchBridgeErrorTitle")
                : t("settings:firstLaunchBridgeSuccessTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {notice?.kind === "error"
                ? t("settings:firstLaunchBridgeErrorDesc")
                : needsRestart
                  ? t("settings:firstLaunchBridgeSuccessRestartDesc")
                  : t("settings:firstLaunchBridgeSuccessDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {needsRestart ? (
            <Alert className="border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-300">
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
              />
              <AlertTitle>{restartTitle}</AlertTitle>
              <AlertDescription className="text-amber-700/90 dark:text-amber-300/90">
                {restartDescription}
              </AlertDescription>
            </Alert>
          ) : null}

          {notice?.kind === "success" && notice.warningSummary ? (
            <Alert>
              <IconPlaceholder
                lucide="AlertCircle"
                hugeicons="AlertCircleIcon"
                remixicon="RiAlertLine"
              />
              <AlertTitle>{t("settings:firstLaunchBridgePartialWarningTitle")}</AlertTitle>
              <AlertDescription className="line-clamp-3 break-words">
                {notice.warningSummary}
              </AlertDescription>
            </Alert>
          ) : null}

          {notice?.kind === "error" ? (
            <Alert variant="destructive">
              <IconPlaceholder
                lucide="AlertCircle"
                hugeicons="AlertCircleIcon"
                remixicon="RiAlertLine"
              />
              <AlertTitle>{t("settings:firstLaunchBridgeErrorReason")}</AlertTitle>
              <AlertDescription className="line-clamp-3 break-words">
                {notice.errorSummary}
              </AlertDescription>
            </Alert>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogAction className="col-span-2" onClick={handleAcknowledgeNotice}>
              {t("settings:firstLaunchBridgeAcknowledge")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
