import { useTranslation } from "react-i18next";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import type { PluginPlanDto } from "@/features/boomflow/api/extension-runtime-api";

interface PlanPreviewDialogProps {
  plan: PluginPlanDto | null;
  applying: boolean;
  onClose: () => void;
  onConfirmApply: (plan: PluginPlanDto) => void;
  onReplan: () => void;
}

export function PlanPreviewDialog({
  plan,
  applying,
  onClose,
  onConfirmApply,
  onReplan,
}: PlanPreviewDialogProps) {
  const { t } = useTranslation(["home", "common"]);

  const isExpired = plan ? Date.now() > plan.expiresAtMs : false;

  return (
    <Dialog
      open={plan !== null}
      onOpenChange={(open) => {
        if (!open && !applying) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("pluginTool.planDialogTitle")}</DialogTitle>
          <DialogDescription>
            {plan
              ? `${plan.pluginId} · v${plan.pluginVersion} · ${plan.designIdentity}`
              : ""}
          </DialogDescription>
        </DialogHeader>

        {plan ? (
          <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
            <div className="space-y-3 p-1">
              {isExpired ? (
                <Alert variant="destructive">
                  <IconPlaceholder
                    lucide="AlertTriangle"
                    hugeicons="Alert02Icon"
                    remixicon="RiAlertLine"
                    aria-hidden="true"
                  />
                  <AlertTitle>{t("pluginTool.planExpiredTitle")}</AlertTitle>
                  <AlertDescription>{t("pluginTool.planExpiredDesc")}</AlertDescription>
                </Alert>
              ) : null}

              {plan.warnings.length > 0 ? (
                <Alert>
                  <AlertTitle>{t("pluginTool.planWarningsTitle")}</AlertTitle>
                  <AlertDescription>{plan.warnings.join(" ")}</AlertDescription>
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">Plan: {plan.planId.slice(0, 14)}</Badge>
                <Badge variant="secondary">{plan.recoveryLevel}</Badge>
                <Badge variant="outline">
                  {t("pluginTool.opCount", { count: plan.operations.length })}
                </Badge>
                <Badge variant="outline">
                  Digest: {plan.mutationDigest.slice(0, 10)}
                </Badge>
              </div>

              <Separator />

              <ItemGroup className="gap-1.5">
                {plan.previewRows.map((row, idx) => (
                  <Item key={`${row.op}-${row.target}-${idx}`} variant="outline" size="xs">
                    <ItemContent className="min-w-0">
                      <ItemTitle className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge variant={row.isWrite ? "default" : "secondary"}>{row.op}</Badge>
                        <span className="truncate font-mono">{row.target}</span>
                      </ItemTitle>
                      <ItemDescription className="text-xs">{row.summary}</ItemDescription>
                    </ItemContent>
                  </Item>
                ))}
              </ItemGroup>
            </div>
          </ScrollArea>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={applying}
            onClick={onClose}
          >
            {t("common:cancel")}
          </Button>
          {isExpired ? (
            <Button type="button" disabled={applying} onClick={onReplan}>
              {t("pluginTool.replan")}
            </Button>
          ) : plan ? (
            <Button
              type="button"
              disabled={applying || plan.operations.length === 0}
              onClick={() => onConfirmApply(plan)}
            >
              {applying ? t("pluginTool.applying") : t("pluginTool.confirmApply")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
