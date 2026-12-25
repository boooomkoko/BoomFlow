import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Progress } from "@/components/ui/progress";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { OtaChangelogCard } from "@/features/boomflow/components/ota-changelog-card";
import { isAntivirusBlockedUpdateError } from "@/features/boomflow/stores/resource-update-store";
import type { ResourceUpdateStatus } from "@/features/boomflow/types";

interface OtaUpdateDialogProps {
  status: ResourceUpdateStatus | null;
  antivirusErrorSeq?: number;
  onApplyUpdate: () => void;
  onRetryDownload?: () => void;
  deferred?: boolean;
}

function formatBytes(bytes: number | undefined): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const fixed = size >= 100 || unitIndex === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(fixed)} ${units[unitIndex]}`;
}

export function OtaUpdateDialog({
  status,
  antivirusErrorSeq = 0,
  onApplyUpdate,
  onRetryDownload,
  deferred = false,
}: OtaUpdateDialogProps) {
  const { t } = useTranslation("ota");
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  if (!status || !status.enabled) return null;

  const phase = status.phase;
  const isPortable = Boolean(status.portableMode);
  const isDownloading = !isPortable && phase === "downloading";
  const isDownloaded = !isPortable && phase === "downloaded";
  const isAvailable = phase === "available";
  const isPortableUpdateAvailable = isPortable && isAvailable;
  const isAntivirusBlocked = !isPortable && isAntivirusBlockedUpdateError(status);

  if (!isAvailable && !isDownloading && !isDownloaded && !isAntivirusBlocked) return null;

  const versionLabel = status.pendingVersion || status.availableVersion || "";
  const dialogKey = isAntivirusBlocked
    ? `antivirus-blocked:${versionLabel}:${antivirusErrorSeq}`
    : isPortableUpdateAvailable
      ? `portable-available:${versionLabel}`
      : isDownloaded
        ? `downloaded:${versionLabel}`
        : `progress:${versionLabel}`;
  const open = !deferred && dismissedKey !== dialogKey;
  const showProgress = isDownloading || isDownloaded;
  const progressPercent = isDownloaded ? 100 : Number(status.downloadPercent || 0);
  const canRetryDownload = Boolean(status.canDownload && onRetryDownload);

  function handleDismiss() {
    setDismissedKey(dialogKey);
  }

  function handleApply() {
    onApplyUpdate();
  }

  function handleRetryDownload() {
    // Do not dismiss upfront: keep the dialog visible until the backend transitions out of
    // error into checking/downloading (or surfaces an updated error if retry fails immediately).
    onRetryDownload?.();
  }

  async function handleOpenExternalDownload() {
    const targetUrl = String(status?.releaseUrl || "").trim();
    setDismissedKey(dialogKey);
    if (!targetUrl) return;
    try {
      await boomflowApi.openExternalUrl(targetUrl);
    } catch {
      toast.error(t("openChangelogFailed"));
    }
  }

  if (isAntivirusBlocked) {
    return (
      <AlertDialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) handleDismiss(); }}>
        <AlertDialogContent size="sm" className="w-[calc(100vw-2rem)] max-w-[360px]">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <IconPlaceholder
                lucide="AlertTriangle"
                hugeicons="Alert02Icon"
                remixicon="RiAlertLine"
              />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("antivirusBlockedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {versionLabel
                ? t("antivirusBlockedDesc", { version: versionLabel })
                : t("antivirusBlockedDescGeneric")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-2.5 text-left">
            <Alert>
              <IconPlaceholder
                lucide="Info"
                hugeicons="InformationCircleIcon"
                remixicon="RiInformationLine"
              />
              <AlertTitle>{t("antivirusBlockedGuideTitle")}</AlertTitle>
              <AlertDescription className="space-y-1.5">
                <ol className="list-decimal space-y-1 pl-4">
                  <li>{t("antivirusBlockedStepAllow")}</li>
                  <li>{t("antivirusBlockedStepManual")}</li>
                </ol>
                {status.lastError ? (
                  <p className="break-words font-mono text-[11px] text-muted-foreground/80">
                    {t("antivirusBlockedRawError", { detail: status.lastError })}
                  </p>
                ) : null}
              </AlertDescription>
            </Alert>

            {canRetryDownload && status.releaseUrl ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full justify-between"
                onClick={() => void handleOpenExternalDownload()}
              >
                <span className="truncate">{t("manualDownloadOnGithub")}</span>
                <IconPlaceholder
                  lucide="ExternalLink"
                  hugeicons="LinkSquare02Icon"
                  remixicon="RiExternalLinkLine"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              </Button>
            ) : null}
          </div>

          <AlertDialogFooter>
            {canRetryDownload ? (
              <>
                <AlertDialogCancel onClick={handleDismiss}>
                  {t("acknowledge")}
                </AlertDialogCancel>
                <AlertDialogAction onClick={handleRetryDownload}>
                  {t("retryDownload")}
                </AlertDialogAction>
              </>
            ) : status.releaseUrl ? (
              <>
                <AlertDialogCancel onClick={handleDismiss}>
                  {t("acknowledge")}
                </AlertDialogCancel>
                <AlertDialogAction onClick={() => void handleOpenExternalDownload()}>
                  {t("manualDownloadOnGithub")}
                </AlertDialogAction>
              </>
            ) : (
              <AlertDialogAction onClick={handleDismiss} className="col-span-2">
                {t("acknowledge")}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) handleDismiss(); }}>
      <AlertDialogContent size="sm" className="w-[calc(100vw-2rem)] max-w-[348px]">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isDownloaded
              ? t("updateReady")
              : isDownloading
                ? t("downloadingUpdate")
                : t("newVersionFound")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isPortableUpdateAvailable
              ? t("portableNewVersionDesc", { version: versionLabel })
              : isDownloaded
                ? t("updateReadyDesc", { version: versionLabel })
                : isDownloading
                  ? t("downloadingDesc", { version: versionLabel })
                  : t("newVersionDesc", { version: versionLabel })}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <OtaChangelogCard
          compact
          version={versionLabel}
          releaseNotes={status.releaseNotes}
          releaseUrl={status.releaseUrl}
          releaseDate={status.releaseDate}
        />

        {showProgress && (
          <div className="space-y-2">
            <Progress value={progressPercent} />
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{progressPercent.toFixed(1)}%</span>
              <span>
                {formatBytes(status.transferredBytes)} / {formatBytes(status.totalBytes)}
              </span>
            </div>
          </div>
        )}

        <AlertDialogFooter>
          {isPortableUpdateAvailable && (
            <>
              <AlertDialogCancel onClick={handleDismiss}>
                {t("later")}
              </AlertDialogCancel>
              {status.releaseUrl ? (
                <AlertDialogAction onClick={() => void handleOpenExternalDownload()}>
                  {t("goToDownload")}
                </AlertDialogAction>
              ) : null}
            </>
          )}
          {!isPortableUpdateAvailable && !isDownloaded && (
            <AlertDialogCancel onClick={handleDismiss} className="col-span-2">
              {t("continueInBackground")}
            </AlertDialogCancel>
          )}
          {isDownloaded && (
            <>
              <AlertDialogCancel onClick={handleDismiss}>
                {t("installLater")}
              </AlertDialogCancel>
              <AlertDialogAction onClick={handleApply}>
                {t("install")}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
