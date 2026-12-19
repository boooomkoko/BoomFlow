import { useTranslation } from "react-i18next";

import wechatRewardQr from "@/assets/wechat-reward-qr.png";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

interface SupportAuthorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function SupportAuthorDialog({ open, onOpenChange }: SupportAuthorDialogProps) {
  const { t } = useTranslation("settings");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xs">
        <DialogHeader className="items-center text-center">
          <DialogTitle className="flex items-center justify-center gap-2">
            <IconPlaceholder
              lucide="Coffee"
              hugeicons="Coffee01Icon"
              remixicon="RiCupLine"
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <span>{t("supportTitle")}</span>
          </DialogTitle>
          <DialogDescription className="text-center">
            {t("supportDialogDesc")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col items-center gap-3 py-1">
          <div
            className={cn(
              "border border-border bg-white p-3 shadow-xs",
              SHADCN_PANEL_RADIUS
            )}
          >
            <img
              src={wechatRewardQr}
              alt={t("supportQrAlt")}
              className="size-48 select-none object-contain"
              draggable={false}
            />
          </div>

          <p className="text-center text-sm font-medium">{t("supportScanHint")}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
