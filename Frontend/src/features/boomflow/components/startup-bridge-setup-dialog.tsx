import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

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
  DiagnoseResult,
  LcscCadenceEnv,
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

function buildCadenceEnvFingerprint(env: LcscCadenceEnv | null | undefined): string {
  if (!env) {
    return `${APP_VERSION}|unknown`;
  }
  const installs = Array.isArray(env.installations)
    ? env.installations
        .map((inst) => {
          const root = String(inst.root || "").trim().toLowerCase();
          return `${root}:a${inst.hasAllegro ? 1 : 0}:c${inst.hasCapture ? 1 : 0}`;
        })
        .sort()
        .join(",")
    : "";
  const active = `${String(env.root || "").trim().toLowerCase()}:a${env.hasAllegro ? 1 : 0}:c${env.hasCapture ? 1 : 0}`;
  return `${APP_VERSION}|${active}|${installs}`;
}

function isPromptDismissedForState(fingerprint: string): boolean {
  if (typeof window === "undefined") return false;
  const saved = window.localStorage.getItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY);
  return saved === fingerprint;
}

function isBridgeCheckedForState(fingerprint: string): boolean {
  if (typeof window === "undefined") return false;
  const saved = window.localStorage.getItem(STARTUP_BRIDGE_CHECKED_VERSION_KEY);
  return saved === fingerprint;
}

function rememberBridgeChecked(fingerprint: string) {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STARTUP_BRIDGE_CHECKED_VERSION_KEY, fingerprint);
  }
}

function rememberPromptDismissed(fingerprint: string) {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY, fingerprint);
  }
}

function forgetPromptDismissed() {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(STARTUP_BRIDGE_PROMPT_DISMISSED_KEY);
  }
}

function formatConciseInstallError(error: unknown, t: (key: string) => string): string {
  const resolved = resolveError(error, "STARTUP_BRIDGE_SETUP_ERROR");
  switch (resolved.code) {
    case "BRIDGE_INSTALL_TARGET_NOT_FOUND":
      return t("settings:installErrTargetNotFound");
    case "BRIDGE_SERVER_MISSING":
      return t("settings:installErrBridgeServerMissing");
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

function isBridgeReadyForEnv(
  diagnose: DiagnoseResult | null,
  cadenceEnv: LcscCadenceEnv | null
): boolean {
  if (!diagnose || !Array.isArray(diagnose.checks)) {
    return false;
  }
  const byKey = new Map(diagnose.checks.map((check) => [check.key, check.ok]));
  const allegroExeOk = Boolean(byKey.get("allegroExe"));
  const allegroHookOk = Boolean(byKey.get("boomflowMainIl"));
  const captureExeOk = Boolean(byKey.get("captureExe"));
  const captureHookOk = Boolean(byKey.get("captureBridgeTcl"));

  const hasAllegroInstalled = Boolean(cadenceEnv?.hasAllegro || allegroExeOk);
  const hasCaptureInstalled = Boolean(cadenceEnv?.hasCapture || captureExeOk);

  // If neither Allegro nor Capture EXE is installed/valid, bridge is NEVER considered ready
  // even if stale hook files exist on disk.
  if (!hasAllegroInstalled && !hasCaptureInstalled) {
    return false;
  }

  const allegroSatisfied = !hasAllegroInstalled || (allegroExeOk && allegroHookOk);
  const captureSatisfied = !hasCaptureInstalled || (captureExeOk && captureHookOk);
  return allegroSatisfied && captureSatisfied;
}

function hasAnyConfiguredBridge(diagnose: DiagnoseResult | null): boolean {
  if (!diagnose || !Array.isArray(diagnose.checks)) {
    return false;
  }
  const byKey = new Map(diagnose.checks.map((check) => [check.key, check.ok]));
  return (
    (Boolean(byKey.get("allegroExe")) && Boolean(byKey.get("boomflowMainIl"))) ||
    (Boolean(byKey.get("captureExe")) && Boolean(byKey.get("captureBridgeTcl")))
  );
}

function hasMissingInstalledBridge(
  diagnose: DiagnoseResult | null,
  cadenceEnv: LcscCadenceEnv | null
): boolean {
  if (!diagnose || !Array.isArray(diagnose.checks)) {
    return false;
  }
  const byKey = new Map(diagnose.checks.map((check) => [check.key, check.ok]));
  const allegroInstalled = Boolean(cadenceEnv?.hasAllegro || byKey.get("allegroExe"));
  const captureInstalled = Boolean(cadenceEnv?.hasCapture || byKey.get("captureExe"));
  const allegroMissing =
    allegroInstalled && !(Boolean(byKey.get("allegroExe")) && Boolean(byKey.get("boomflowMainIl")));
  const captureMissing =
    captureInstalled && !(Boolean(byKey.get("captureExe")) && Boolean(byKey.get("captureBridgeTcl")));
  return allegroMissing || captureMissing;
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
  const mountedRef = useRef(true);
  const checkedRef = useRef(false);
  const envFingerprintRef = useRef<string>(`${APP_VERSION}|unknown`);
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
        setupBridge: runSetupBridge,
        appendLog,
      } = useAppStore.getState();

      setChecking(true);
      appendLog("[setup] First launch bridge setup check started.");
      try {
        // Single parallel pass: diagnose + Cadence environment discovery (no redundant scans).
        const [diagnose, cadenceEnv] = await Promise.all([
          boomflowApi.diagnose(),
          boomflowApi.getCadenceEnv().catch(() => null),
        ]);

        if (!mountedRef.current) {
          return;
        }

        const fingerprint = buildCadenceEnvFingerprint(cadenceEnv);
        envFingerprintRef.current = fingerprint;

        if (isBridgeReadyForEnv(diagnose, cadenceEnv)) {
          if (diagnose.needsHookSync && !isBridgeCheckedForState(fingerprint)) {
            appendLog(
              `[setup] Active bridge ready; syncing sibling Cadence versions / pcbenv hooks (${diagnose.hookSyncReason ?? "sync"}).`
            );
            try {
              await runSetupBridge({
                cadenceRoot: cadenceEnv?.root || undefined,
                allegroExe: cadenceEnv?.allegroExe || undefined,
                captureExe: cadenceEnv?.captureExe || undefined,
                skipAutoDetect: true,
              });
              const updatedEnv = await boomflowApi.getCadenceEnv().catch(() => cadenceEnv);
              const nextFingerprint = buildCadenceEnvFingerprint(updatedEnv);
              envFingerprintRef.current = nextFingerprint;
              rememberBridgeChecked(nextFingerprint);
              forgetPromptDismissed();
              void useAppStore.getState().refreshBridgeStatus({ silent: true });
              return;
            } catch (syncError) {
              const resolvedSync = resolveError(syncError, "STARTUP_BRIDGE_SYNC_WARN");
              appendLog(`[setup] Background multi-version hook sync skipped: ${resolvedSync.message}`);
            }
          }
          appendLog("[setup] Bridge is already configured.");
          rememberBridgeChecked(fingerprint);
          forgetPromptDismissed();
          return;
        }

        if (
          isBridgeCheckedForState(fingerprint) &&
          hasAnyConfiguredBridge(diagnose) &&
          !hasMissingInstalledBridge(diagnose, cadenceEnv)
        ) {
          appendLog("[setup] Available Cadence bridge is already configured for this environment.");
          return;
        }

        if (isPromptDismissedForState(fingerprint)) {
          appendLog("[setup] First launch bridge setup prompt is dismissed for this environment.");
          return;
        }

        if (cadenceEnv?.detected && (cadenceEnv.allegroExe || cadenceEnv.captureExe)) {
          appendLog("[setup] Cadence detected on first launch; installing bridge.");
          const result = await runSetupBridge({
            cadenceRoot: cadenceEnv.root || undefined,
            allegroExe: cadenceEnv.allegroExe || undefined,
            captureExe: cadenceEnv.captureExe || undefined,
            skipAutoDetect: true,
          });
          if (mountedRef.current && result) {
            const allegroRunning = Boolean(result.allegroRunning);
            const captureRunning = Boolean(result.captureRunning);
            const updatedEnv = await boomflowApi.getCadenceEnv().catch(() => cadenceEnv);
            const nextFingerprint = buildCadenceEnvFingerprint(updatedEnv);
            envFingerprintRef.current = nextFingerprint;
            rememberBridgeChecked(nextFingerprint);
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

        appendLog("[setup] Cadence auto-detect found no installation on first launch.");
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

    try {
      const result = await setupBridge({ cadenceRoot });
      if (result) {
        const updatedEnv = await boomflowApi.getCadenceEnv().catch(() => null);
        const nextFingerprint = buildCadenceEnvFingerprint(updatedEnv);
        envFingerprintRef.current = nextFingerprint;
        rememberBridgeChecked(nextFingerprint);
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
      rememberPromptDismissed(envFingerprintRef.current);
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
              rememberPromptDismissed(envFingerprintRef.current);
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
                rememberPromptDismissed(envFingerprintRef.current);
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
