import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import communityQqQr from "@/assets/community-qq-qr.png";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  clearWeChatGroupQrCache,
  formatWeChatGroupExpiryDate,
  syncWeChatGroupQr,
  type WeChatGroupQrState
} from "@/features/boomflow/community-qr";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

const QQ_GROUP_NUMBER = "105595358";

interface CommunityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommunityDialog({ open, onOpenChange }: CommunityDialogProps) {
  const { t } = useTranslation("settings");
  const [wechatQr, setWechatQr] = useState<WeChatGroupQrState>({ status: "loading" });
  const [loadedImageUrl, setLoadedImageUrl] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const forceNextCheckRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const force = forceNextCheckRef.current;
    forceNextCheckRef.current = false;

    void syncWeChatGroupQr({
      force,
      signal: controller.signal,
      onState: setWechatQr
    });

    return () => {
      controller.abort();
    };
  }, [open, reloadNonce]);

  const handleReloadWechatQr = useCallback(() => {
    forceNextCheckRef.current = true;
    setReloadNonce((n) => n + 1);
  }, []);

  const handleImageError = useCallback(() => {
    void clearWeChatGroupQrCache();
    setWechatQr({ status: "error" });
  }, []);

  async function handleCopyQqGroup(): Promise<void> {
    try {
      await navigator.clipboard.writeText(QQ_GROUP_NUMBER);
      toast.success(t("communityQqCopied", { group: QQ_GROUP_NUMBER }));
    } catch {
      toast.error(t("communityQqCopyFailed"));
    }
  }

  const expiryDateText =
    wechatQr.status === "ready" || wechatQr.status === "expired"
      ? formatWeChatGroupExpiryDate(wechatQr.expiresAt)
      : "";

  const wechatSecondaryNote = (() => {
    if (wechatQr.status === "loading") return t("communityWechatLoading");
    if (wechatQr.status === "ready") {
      if (wechatQr.note) return wechatQr.note;
      if (expiryDateText) {
        return t("communityWechatValidUntil", { date: expiryDateText });
      }
      return t("communityWechatNote");
    }
    if (wechatQr.status === "expired") return t("communityWechatExpiredDesc");
    if (wechatQr.status === "unconfigured") return t("communityWechatUnconfiguredDesc");
    return t("communityWechatLoadFailedDesc");
  })();

  const imgReady =
    wechatQr.status === "ready" && loadedImageUrl === wechatQr.imageUrl;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader className="items-center text-center">
          <DialogTitle className="flex items-center justify-center gap-2">
            <IconPlaceholder
              lucide="Users"
              hugeicons="UserGroupIcon"
              remixicon="RiGroupLine"
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <span>{t("communityTitle")}</span>
          </DialogTitle>
          <DialogDescription className="text-center">
            {t("communityDialogDesc")}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="wechat" className="w-full">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="wechat">{t("communityWechatTab")}</TabsTrigger>
            <TabsTrigger value="qq">{t("communityQqTab")}</TabsTrigger>
          </TabsList>

          <ScrollArea viewportClassName="max-h-[72vh] [&>div]:!block">
            <TabsContent value="wechat" className="mt-3 p-1">
              {/* WeChat Group (OTA-style version check + local SHA-256 IndexedDB cache) */}
              <div className="flex flex-col items-center gap-3">
                {wechatQr.status === "ready" ? (
                  <div
                    className={cn(
                      "relative inline-flex max-w-[296px] items-center justify-center overflow-hidden border border-border bg-white p-1.5 shadow-xs",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    {!imgReady ? (
                      <div className="flex h-72 w-60 items-center justify-center bg-white">
                        <Spinner className="size-5 text-muted-foreground" />
                      </div>
                    ) : null}
                    <img
                      src={wechatQr.imageUrl}
                      alt={t("communityWechatQrAlt")}
                      className={cn(
                        "max-h-[420px] min-h-[220px] max-w-full w-auto select-none object-contain transition-opacity",
                        imgReady ? "opacity-100" : "absolute inset-0 opacity-0"
                      )}
                      draggable={false}
                      onLoad={() => setLoadedImageUrl(wechatQr.imageUrl)}
                      onError={handleImageError}
                    />
                  </div>
                ) : wechatQr.status === "loading" ? (
                  <div
                    className={cn(
                      "flex h-64 w-full max-w-[296px] items-center justify-center border border-border bg-muted/30 p-3",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <Spinner className="size-5 text-muted-foreground" />
                  </div>
                ) : (
                  <div
                    className={cn(
                      "flex h-64 w-full max-w-[296px] flex-col items-center justify-center gap-2 border border-dashed border-border bg-muted/30 p-4 text-center",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <IconPlaceholder
                      lucide="AlertCircle"
                      hugeicons="AlertCircleIcon"
                      remixicon="RiErrorWarningLine"
                      className="size-6 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="text-muted-foreground text-sm font-medium">
                      {wechatQr.status === "expired"
                        ? t("communityWechatExpiredTitle")
                        : wechatQr.status === "unconfigured"
                          ? t("communityWechatUnconfiguredTitle")
                          : t("communityWechatLoadFailed")}
                    </span>
                  </div>
                )}

                <div className="space-y-0.5 text-center">
                  <p className="text-sm font-medium">{t("communityWechatHint")}</p>
                  <p className="text-muted-foreground text-xs">{wechatSecondaryNote}</p>
                </div>

                {wechatQr.status === "expired" ||
                wechatQr.status === "unconfigured" ||
                wechatQr.status === "error" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleReloadWechatQr}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRefreshLine"
                      className="size-3.5"
                      aria-hidden="true"
                    />
                    <span>{t("communityWechatRefresh")}</span>
                  </Button>
                ) : null}
              </div>
            </TabsContent>

            <TabsContent value="qq" className="mt-3 p-1">
              {/* QQ Group */}
              <div className="flex flex-col items-center gap-3">
                <div
                  className={cn(
                    "border border-border bg-white p-3 shadow-xs",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <img
                    src={communityQqQr}
                    alt={t("communityQqQrAlt")}
                    className="size-56 select-none object-contain"
                    draggable={false}
                  />
                </div>
                <p className="text-center text-sm font-medium">{t("communityQqHint")}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleCopyQqGroup()}
                >
                  <IconPlaceholder
                    lucide="Copy"
                    hugeicons="Copy01Icon"
                    remixicon="RiFileCopyLine"
                    className="size-3.5"
                    aria-hidden="true"
                  />
                  <span className="font-mono">
                    {t("communityQqNumber", { group: QQ_GROUP_NUMBER })}
                  </span>
                </Button>
              </div>
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
