import { useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type { ResolvedError } from "@/features/boomflow/types";
import { toFiniteNumber } from "@/features/boomflow/utils";

function resolveAutoViaErrorDescription(error: ResolvedError, t: (key: string, options?: Record<string, string>) => string): string {
  const detail = String(error.detail || "").trim();
  const fallback = error.message || t("checkAllegroAndLogs");
  if (!detail) return fallback;

  const netMatch = detail.match(/^Net "(.+)" does not exist in the current design\.$/i);
  if (netMatch) return t("errorNetMissing", { netName: netMatch[1] });

  const viaMatch = detail.match(/^Selected via "(.+)" has no valid bounding box\.$/i);
  if (viaMatch) return t("errorViaInvalid", { viaName: viaMatch[1] });

  const normalized = detail.toLowerCase();
  if (normalized.includes("no design is open")) return t("errorNoDesign");
  if (normalized.includes("initialization failed")) return t("errorInitFailed");
  if (normalized.includes("no via definition is available")) return t("errorNoViaDefinition");
  if (normalized.includes("no valid route keepin shape found")) return t("errorKeepinMissing");
  if (normalized.includes("invalid spacing or grid value")) return t("errorInvalidSpacing");
  if (normalized.includes("no candidate via locations were found inside route keepin")) return t("errorNoCandidates");
  if (normalized.includes("no vias were created")) return t("errorNoViasCreated");
  if (normalized.includes("execution failed in allegro")) return t("errorExecutionFailed");
  return fallback;
}

export function AutoViaView() {
  const { t } = useTranslation("auto-via");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [netName, setNetName] = useState("GND");
  const [viaType, setViaType] = useState("VIA");
  const [spacingMils, setSpacingMils] = useState("50");
  const [gridMils, setGridMils] = useState("100");
  const [layers, setLayers] = useState("1-2");

  const isInteractionLocked = busy || !bridgeAvailable;

  const handleRun = useCallback(async () => {
    if (!netName.trim()) {
      toast.error(t("pleaseEnterNetName"));
      return;
    }

    const spacing = toFiniteNumber(spacingMils, 50);
    const grid = toFiniteNumber(gridMils, 100);

    if (spacing <= 0) {
      toast.error(t("spacingMustBeGreaterThanZero"));
      return;
    }

    if (grid <= 0) {
      toast.error(t("gridMustBeGreaterThanZero"));
      return;
    }

    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }

    toast.info(t("runningAutoVia"));
    const result = await runToolAction(() => boomflowApi.autoVia({
      netName: netName.trim(),
      viaType,
      spacingMils: spacing,
      gridMils: grid,
      layers
    }));
    if (result.ok) {
      toast.success(t("autoViaCompleted"));
      return;
    }
    toast.error(t("autoViaFailed"), {
      description: resolveAutoViaErrorDescription(result.error, t)
    });
  }, [bridgeAvailable, netName, viaType, spacingMils, gridMils, layers, runToolAction, t]);

  return (
    <ToolActionLayout
      contentClassName="space-y-4"
      actions={
        <div className="space-y-1.5">
          <Button
            onClick={handleRun}
            disabled={isInteractionLocked}
            className="w-full"
          >
            <IconPlaceholder lucide="Zap" hugeicons="ZapIcon" remixicon="RiFlashlightLine" />
            {t("runAutoVia")}
          </Button>
          {!bridgeAvailable && (
            <p className="text-center text-xs text-muted-foreground">
              {t("bridgeNotAvailable")}
            </p>
          )}
        </div>
      }
    >
      <Card>
        <CardHeader>
          <CardTitle>{t("autoViaConfiguration")}</CardTitle>
          <CardDescription>
            {t("autoViaConfigurationDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="net-name">{t("netName")}</Label>
            <Input
              id="net-name"
              placeholder={t("netNamePlaceholder")}
              value={netName}
              onChange={(e) => setNetName(e.target.value)}
              disabled={isInteractionLocked}
            />
            <p className="text-xs text-muted-foreground">
              {t("netNameHint")}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="via-type">{t("viaType")}</Label>
            <Select
              value={viaType}
              onValueChange={setViaType}
              disabled={isInteractionLocked}
            >
              <SelectTrigger id="via-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="VIA">{t("standardVia")}</SelectItem>
                  <SelectItem value="MICROVIA">{t("microVia")}</SelectItem>
                  <SelectItem value="BLIND">{t("blindVia")}</SelectItem>
                  <SelectItem value="BURIED">{t("buriedVia")}</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="spacing">{t("viaSpacingMils")}</Label>
              <Input
                id="spacing"
                type="number"
                step="1"
                min="1"
                value={spacingMils}
                onChange={(e) => setSpacingMils(e.target.value)}
                disabled={isInteractionLocked}
              />
              <p className="text-xs text-muted-foreground">
                {t("minimumSpacingHint")}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="grid">{t("gridSizeMils")}</Label>
              <Input
                id="grid"
                type="number"
                step="1"
                min="1"
                value={gridMils}
                onChange={(e) => setGridMils(e.target.value)}
                disabled={isInteractionLocked}
              />
              <p className="text-xs text-muted-foreground">
                {t("viaPlacementGridHint")}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="layers">{t("layerRange")}</Label>
            <Input
              id="layers"
              placeholder={t("layerRangePlaceholder")}
              value={layers}
              onChange={(e) => setLayers(e.target.value)}
              disabled={isInteractionLocked}
            />
            <p className="text-xs text-muted-foreground">
              {t("layerRangeHint")}
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("usageTips")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <ul className="list-inside list-disc space-y-1">
            <li>{t("tip1")}</li>
            <li>{t("tip2")}</li>
            <li>{t("tip3")}</li>
            <li>{t("tip4")}</li>
            <li>{t("tip5")}</li>
          </ul>
        </CardContent>
      </Card>
    </ToolActionLayout>
  );
}
