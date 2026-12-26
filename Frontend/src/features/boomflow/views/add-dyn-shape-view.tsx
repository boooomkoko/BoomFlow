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
import { toFiniteNumber } from "@/features/boomflow/utils";

export function AddDynShapeView() {
  const { t } = useTranslation("add-dyn-shape");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const runToolAction = useToolAction();

  const [netName, setNetName] = useState("GND");
  const [layer, setLayer] = useState("TOP");
  const [shapeType, setShapeType] = useState("RECTANGLE");
  const [voidSpacingMils, setVoidSpacingMils] = useState("10");
  const [thermalReliefWidth, setThermalReliefWidth] = useState("10");
  const [thermalReliefGap, setThermalReliefGap] = useState("10");
  const [fillType, setFillType] = useState("SOLID");
  const [priority, setPriority] = useState("1");

  const isInteractionLocked = busy || !bridgeAvailable;

  const handleRun = useCallback(async () => {
    if (!netName.trim()) {
      toast.error(t("pleaseEnterNetName"));
      return;
    }

    const voidSpacing = toFiniteNumber(voidSpacingMils, 10);
    const thermalWidth = toFiniteNumber(thermalReliefWidth, 10);
    const thermalGap = toFiniteNumber(thermalReliefGap, 10);
    const priorityNum = toFiniteNumber(priority, 1);

    if (voidSpacing < 0) {
      toast.error(t("voidSpacingNonNegative"));
      return;
    }

    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }

    toast.info(t("addingDynamicShape"));
    const result = await runToolAction(() => boomflowApi.addDynShape({
      netName: netName.trim(),
      layer,
      shapeType,
      voidSpacingMils: voidSpacing,
      thermalReliefWidth: thermalWidth,
      thermalReliefGap: thermalGap,
      fillType,
      priority: priorityNum
    }));
    if (result.ok) {
      toast.success(t("dynamicShapeAdded"));
      return;
    }
    toast.error(t("addDynShapeFailed"), {
      description: result.error.message || t("checkAllegroAndLogs")
    });
  }, [
    bridgeAvailable,
    netName,
    layer,
    shapeType,
    voidSpacingMils,
    thermalReliefWidth,
    thermalReliefGap,
    fillType,
    priority,
    runToolAction,
    t
  ]);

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
            <IconPlaceholder lucide="Shapes" hugeicons="ShapesIcon" remixicon="RiShapesLine" />
            {t("addDynamicShape")}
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
          <CardTitle>{t("dynamicShapeConfiguration")}</CardTitle>
          <CardDescription>
            {t("dynamicShapeConfigurationDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="net-name">{t("netName")}</Label>
              <Input
                id="net-name"
                placeholder={t("netNamePlaceholder")}
                value={netName}
                onChange={(e) => setNetName(e.target.value)}
                disabled={isInteractionLocked}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="layer">{t("layer")}</Label>
              <Select
                value={layer}
                onValueChange={setLayer}
                disabled={isInteractionLocked}
              >
                <SelectTrigger id="layer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="TOP">{t("top")}</SelectItem>
                    <SelectItem value="BOTTOM">{t("bottom")}</SelectItem>
                    <SelectItem value="INNER1">{t("inner1")}</SelectItem>
                    <SelectItem value="INNER2">{t("inner2")}</SelectItem>
                    <SelectItem value="INNER3">{t("inner3")}</SelectItem>
                    <SelectItem value="INNER4">{t("inner4")}</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="shape-type">{t("shapeType")}</Label>
              <Select
                value={shapeType}
                onValueChange={setShapeType}
                disabled={isInteractionLocked}
              >
                <SelectTrigger id="shape-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="RECTANGLE">{t("rectangle")}</SelectItem>
                    <SelectItem value="POLYGON">{t("polygon")}</SelectItem>
                    <SelectItem value="CIRCLE">{t("circle")}</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="fill-type">{t("fillType")}</Label>
              <Select
                value={fillType}
                onValueChange={setFillType}
                disabled={isInteractionLocked}
              >
                <SelectTrigger id="fill-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="SOLID">{t("solid")}</SelectItem>
                    <SelectItem value="HATCHED">{t("hatched")}</SelectItem>
                    <SelectItem value="OUTLINE">{t("outlineOnly")}</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="void-spacing">{t("voidSpacingMils")}</Label>
            <Input
              id="void-spacing"
              type="number"
              step="1"
              min="0"
              value={voidSpacingMils}
              onChange={(e) => setVoidSpacingMils(e.target.value)}
              disabled={isInteractionLocked}
            />
            <p className="text-xs text-muted-foreground">
              {t("clearanceHint")}
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="thermal-width">{t("thermalReliefWidthMils")}</Label>
              <Input
                id="thermal-width"
                type="number"
                step="1"
                min="1"
                value={thermalReliefWidth}
                onChange={(e) => setThermalReliefWidth(e.target.value)}
                disabled={isInteractionLocked}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="thermal-gap">{t("thermalReliefGapMils")}</Label>
              <Input
                id="thermal-gap"
                type="number"
                step="1"
                min="1"
                value={thermalReliefGap}
                onChange={(e) => setThermalReliefGap(e.target.value)}
                disabled={isInteractionLocked}
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="priority">{t("priority")}</Label>
            <Input
              id="priority"
              type="number"
              step="1"
              min="1"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              disabled={isInteractionLocked}
            />
            <p className="text-xs text-muted-foreground">
              {t("priorityHint")}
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
