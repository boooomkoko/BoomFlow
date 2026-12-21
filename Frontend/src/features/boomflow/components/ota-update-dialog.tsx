import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Progress } from "@/components/ui/progress";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { OtaChangelogCard } from "@/features/boomflow/components/ota-changelog-card";
import type { ResourceUpdateStatus } from "@/features/boomflow/types";

interface OtaUpdateDialogProps {
  status: ResourceUpdateStatus | null;
  onApplyUpdate: () => void;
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
  onApplyUpdate,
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

  if (!isAvailable && !isDownloading && !isDownloaded) return null;

  const versionLabel = status.pendingVersion || status.availableVersion || "";
  const dialogKey = isPortableUpdateAvailable
    ? `portable-available:${versionLabel}`
    : isDownloaded
      ? `downloaded:${versionLabel}`
      : `progress:${versionLabel}`;
  const open = !deferred && dismissedKey !== dialogKey;
  const showProgress = isDownloading || isDownloaded;
  const progressPercent = isDownloaded ? 100 : Number(status.downloadPercent || 0);

  function handleDismiss() {
    setDismissedKey(dialogKey);
  }

  function handleApply() {
    onApplyUpdate();
  }

  async function handleOpenPortableDownload() {
    const targetUrl = String(status?.releaseUrl || "").trim();
    setDismissedKey(dialogKey);
    if (!targetUrl) return;
    try {
      await boomflowApi.openExternalUrl(targetUrl);
    } catch {
      toast.error(t("openChangelogFailed"));
    }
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
                <AlertDialogAction onClick={() => void handleOpenPortableDownload()}>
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
