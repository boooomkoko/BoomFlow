import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import communityQqQr from "@/assets/community-qq-qr.png";
import communityWechatQr from "@/assets/community-wechat-qr.png";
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
import { Separator } from "@/components/ui/separator";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

const QQ_GROUP_NUMBER = "105595358";

interface CommunityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommunityDialog({ open, onOpenChange }: CommunityDialogProps) {
  const { t } = useTranslation("settings");

  async function handleCopyQqGroup(): Promise<void> {
    try {
      await navigator.clipboard.writeText(QQ_GROUP_NUMBER);
      toast.success(t("communityQqCopied", { group: QQ_GROUP_NUMBER }));
    } catch {
      toast.error(t("communityQqCopyFailed"));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xs">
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

        <ScrollArea viewportClassName="max-h-[75vh] [&>div]:!block">
          <div className="flex flex-col items-center gap-4 p-1">
            {/* QQ Group */}
            <div className="flex flex-col items-center gap-2">
              <div
                className={cn(
                  "border border-border bg-white p-2 shadow-xs",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <img
                  src={communityQqQr}
                  alt={t("communityQqQrAlt")}
                  className="size-36 select-none object-contain"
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

            <Separator />

            {/* WeChat */}
            <div className="flex flex-col items-center gap-2">
              <div
                className={cn(
                  "border border-border bg-white p-2 shadow-xs",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <img
                  src={communityWechatQr}
                  alt={t("communityWechatQrAlt")}
                  className="size-36 select-none object-contain"
                  draggable={false}
                />
              </div>
              <div className="space-y-0.5 text-center">
                <p className="text-sm font-medium">{t("communityWechatHint")}</p>
                <p className="text-muted-foreground text-xs">{t("communityWechatNote")}</p>
              </div>
            </div>
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
