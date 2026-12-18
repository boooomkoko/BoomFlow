import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle
} from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type {
  DesignQaContext,
  DesignQaThresholds,
  DesignQaWaiverEntry
} from "@/features/boomflow/generated";

import {
  getOuterCopperMinWidthMil,
  OUTER_THICKNESS_OPTIONS,
  parseThicknessMm,
  PCB_THICKNESS_OPTIONS,
  QA_PRESET_PROFILE_IDS,
  type QaPresetProfileId,
  type QaProfileId
} from "./qa-presets";

interface QaConfigDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: string;
  context: DesignQaContext | null;
  profileId: QaProfileId;
  thresholds: DesignQaThresholds;
  waivers: DesignQaWaiverEntry[];
  onSelectProfile: (profileId: QaPresetProfileId) => void;
  onChangeThresholds: (next: DesignQaThresholds) => void;
  onResetDefaults: () => void;
  onRemoveWaiver: (issueId: string) => void;
  onClearAllWaivers: () => void;
}

const AUTO_FILM_VALUE = "__AUTO__";
const NONE_FILM_VALUE = "*None";

export function QaConfigDrawer({
  open,
  onOpenChange,
  initialTab = "params",
  context,
  profileId,
  thresholds,
  waivers,
  onSelectProfile,
  onChangeThresholds,
  onResetDefaults,
  onRemoveWaiver,
  onClearAllWaivers
}: QaConfigDrawerProps) {
  const { t } = useTranslation("design-qa");

  const patch = (partial: Partial<DesignQaThresholds>) => {
    onChangeThresholds({ ...thresholds, ...partial });
  };

  const numPatch = (
    key: keyof DesignQaThresholds,
    raw: string,
    fallback: number,
    minVal = 0.01
  ) => {
    const val = Number.parseFloat(raw);
    if (Number.isFinite(val) && val >= minVal) {
      patch({ [key]: val } as Partial<DesignQaThresholds>);
    } else if (raw.trim() === "") {
      patch({ [key]: fallback } as Partial<DesignQaThresholds>);
    }
  };

  const intPatch = (
    key: keyof DesignQaThresholds,
    raw: string,
    fallback: number,
    minVal = 1
  ) => {
    const val = Number.parseInt(raw, 10);
    if (Number.isFinite(val) && val >= minVal) {
      patch({ [key]: val } as Partial<DesignQaThresholds>);
    } else if (raw.trim() === "") {
      patch({ [key]: fallback } as Partial<DesignQaThresholds>);
    }
  };

  const outerMinMil = getOuterCopperMinWidthMil(thresholds.outerThickness || "1OZ", profileId);
  const outerMinMm = (outerMinMil * 0.0254).toFixed(3);
  const explicitBoardMm = parseThicknessMm(thresholds.pcbThickness || "1.6MM");
  const safeAr = Math.max(1, thresholds.maxAspectRatio || 8);
  const minDrillMm = explicitBoardMm !== null ? (explicitBoardMm / safeAr).toFixed(3) : null;
  const minDrillMil =
    explicitBoardMm !== null ? (explicitBoardMm / safeAr / 0.0254).toFixed(1) : null;

  const films = context?.artworkFilms ?? [];

  const artworkFields: Array<{
    key: "solderTopArtwork" | "solderBotArtwork" | "silkTopArtwork" | "silkBotArtwork";
    labelKey: string;
    recommended: string;
  }> = [
    {
      key: "solderTopArtwork",
      labelKey: "config.solderTopArtwork",
      recommended: context?.recommendedFilms.solderTop || ""
    },
    {
      key: "solderBotArtwork",
      labelKey: "config.solderBotArtwork",
      recommended: context?.recommendedFilms.solderBottom || ""
    },
    {
      key: "silkTopArtwork",
      labelKey: "config.silkTopArtwork",
      recommended: context?.recommendedFilms.silkTop || ""
    },
    {
      key: "silkBotArtwork",
      labelKey: "config.silkBotArtwork",
      recommended: context?.recommendedFilms.silkBottom || ""
    }
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-8">
            <DialogTitle>{t("config.title")}</DialogTitle>
            <Button size="sm" variant="outline" onClick={onResetDefaults}>
              <IconPlaceholder
                lucide="RotateCcw"
                hugeicons="RotateLeft01Icon"
                remixicon="RiAnticlockwiseLine"
                className="size-3.5"
              />
              {t("config.resetDefaults")}
            </Button>
          </div>
          <DialogDescription className="truncate">
            {t("config.subtitle", { design: context?.designName || "-" })}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue={initialTab} key={initialTab} className="flex min-h-0 flex-1 flex-col">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="params">{t("config.tabParams")}</TabsTrigger>
            <TabsTrigger value="artwork">{t("config.tabArtwork")}</TabsTrigger>
            <TabsTrigger value="waivers">
              {t("config.tabWaivers", { count: waivers.length })}
            </TabsTrigger>
          </TabsList>

          <ScrollArea viewportClassName="max-h-[56vh] [&>div]:!block">
            <TabsContent value="params" className="p-1 pr-3">
              <FieldGroup>
                {/* 1. Process Profile Preset (Native shadcn RadioGroup + FieldLabel Cards) */}
                <FieldSet>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLegend variant="label">{t("config.sectionProfile")}</FieldLegend>
                    {profileId === "custom" && (
                      <Badge variant="secondary">{t("profiles.custom.name")}</Badge>
                    )}
                  </div>
                  <RadioGroup
                    value={profileId === "custom" ? "" : profileId}
                    onValueChange={(v) => {
                      if (v === "prototype" || v === "production" || v === "hdi") {
                        onSelectProfile(v);
                      }
                    }}
                    className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                  >
                    {QA_PRESET_PROFILE_IDS.map((pid) => {
                      const radioId = `qa-profile-${pid}`;
                      return (
                        <FieldLabel key={pid} htmlFor={radioId} className="cursor-pointer">
                          <Field orientation="horizontal">
                            <FieldContent>
                              <FieldTitle>{t(`profiles.${pid}.name`)}</FieldTitle>
                              <FieldDescription className="line-clamp-2 text-xs">
                                {t(`profiles.${pid}.desc`)}
                              </FieldDescription>
                            </FieldContent>
                            <RadioGroupItem value={pid} id={radioId} />
                          </Field>
                        </FieldLabel>
                      );
                    })}
                  </RadioGroup>
                </FieldSet>

                <Separator />

                {/* 2. Fabrication & Process Capability */}
                <FieldSet>
                  <FieldLegend variant="label">{t("config.sectionFab")}</FieldLegend>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>{t("config.pcbThickness")}</FieldLabel>
                      <Select
                        value={thresholds.pcbThickness || "1.6MM"}
                        onValueChange={(v) => patch({ pcbThickness: v })}
                      >
                        <SelectTrigger className="w-full font-mono">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {PCB_THICKNESS_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt} className="font-mono">
                              {opt === "AUTO" ? t("config.pcbThicknessAuto") : opt}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {minDrillMm !== null && minDrillMil !== null && (
                        <FieldDescription className="text-xs">
                          {t("config.pcbThicknessHint", {
                            ratio: safeAr.toFixed(1),
                            minDrillMm,
                            minDrillMil
                          })}
                        </FieldDescription>
                      )}
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.outerThickness")}</FieldLabel>
                      <Select
                        value={thresholds.outerThickness || "1OZ"}
                        onValueChange={(v) => patch({ outerThickness: v })}
                      >
                        <SelectTrigger className="w-full font-mono">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {OUTER_THICKNESS_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt} className="font-mono">
                              {opt}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FieldDescription className="text-xs">
                        {t("config.outerThicknessHint", {
                          minMil: outerMinMil.toFixed(1),
                          minMm: outerMinMm
                        })}
                      </FieldDescription>
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.maxAspectRatio")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="1"
                        max="30"
                        className="font-mono"
                        value={thresholds.maxAspectRatio}
                        onChange={(e) => numPatch("maxAspectRatio", e.target.value, 8.0, 1.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.maxViaTypes")}</FieldLabel>
                      <Input
                        type="number"
                        step="1"
                        min="1"
                        max="50"
                        className="font-mono"
                        value={thresholds.maxViaTypes}
                        onChange={(e) => intPatch("maxViaTypes", e.target.value, 2, 1)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.outerCopperDiffPct")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.05"
                        min="0.01"
                        max="1"
                        className="font-mono"
                        value={thresholds.outerCopperDiffPct}
                        onChange={(e) => numPatch("outerCopperDiffPct", e.target.value, 0.2, 0.01)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.innerCopperDiffPct")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.05"
                        min="0.01"
                        max="2"
                        className="font-mono"
                        value={thresholds.innerCopperDiffPct}
                        onChange={(e) => numPatch("innerCopperDiffPct", e.target.value, 0.4, 0.01)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.ncRouteMinWidthMm")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.1"
                        min="0.1"
                        className="font-mono"
                        value={thresholds.ncRouteMinWidthMm}
                        onChange={(e) => numPatch("ncRouteMinWidthMm", e.target.value, 0.8, 0.1)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.ncRouteCopperClearMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="1"
                        min="1"
                        className="font-mono"
                        value={thresholds.ncRouteCopperClearMil}
                        onChange={(e) => numPatch("ncRouteCopperClearMil", e.target.value, 10.0, 1.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.minAnnularRingMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.5"
                        className="font-mono"
                        value={thresholds.minAnnularRingMil}
                        onChange={(e) => numPatch("minAnnularRingMil", e.target.value, 3.0, 0.5)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.minAntipadClearMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="1"
                        min="1"
                        className="font-mono"
                        value={thresholds.minAntipadClearMil}
                        onChange={(e) => numPatch("minAntipadClearMil", e.target.value, 10.0, 1.0)}
                      />
                    </Field>
                  </div>
                </FieldSet>

                <Separator />

                {/* 3. Routing, Via & Silkscreen Thresholds */}
                <FieldSet>
                  <FieldLegend variant="label">{t("config.sectionRouting")}</FieldLegend>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>{t("config.silkMinWidthMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.5"
                        className="font-mono"
                        value={thresholds.silkMinWidthMil}
                        onChange={(e) => numPatch("silkMinWidthMil", e.target.value, 5.0, 0.5)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.originOffsetMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.5"
                        className="font-mono"
                        value={thresholds.originOffsetMil}
                        onChange={(e) => numPatch("originOffsetMil", e.target.value, 5.0, 0.5)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.viaOverlapMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.1"
                        className="font-mono"
                        value={thresholds.viaOverlapMil}
                        onChange={(e) => numPatch("viaOverlapMil", e.target.value, 4.0, 0.1)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.lineToPinAcuteDeg")}</FieldLabel>
                      <Input
                        type="number"
                        step="5"
                        min="5"
                        max="89"
                        className="font-mono"
                        value={thresholds.lineToPinAcuteDeg}
                        onChange={(e) => numPatch("lineToPinAcuteDeg", e.target.value, 50.0, 5.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.antiEtchMarginMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.5"
                        className="font-mono"
                        value={thresholds.antiEtchMarginMil}
                        onChange={(e) => numPatch("antiEtchMarginMil", e.target.value, 6.0, 0.5)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.silkSolderClearMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0"
                        className="font-mono"
                        value={thresholds.silkSolderClearMil}
                        onChange={(e) => numPatch("silkSolderClearMil", e.target.value, 0.0, 0.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.maxItems")}</FieldLabel>
                      <Input
                        type="number"
                        step="50"
                        min="10"
                        max="5000"
                        className="font-mono"
                        value={thresholds.maxItems}
                        onChange={(e) => intPatch("maxItems", e.target.value, 500, 10)}
                      />
                    </Field>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <FieldLabel htmlFor="qa-allow-metric" className="cursor-pointer">
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>{t("config.allowMetricUnits")}</FieldTitle>
                        </FieldContent>
                        <Switch
                          id="qa-allow-metric"
                          checked={thresholds.allowMetricUnits}
                          onCheckedChange={(v) => patch({ allowMetricUnits: v })}
                        />
                      </Field>
                    </FieldLabel>

                    <FieldLabel htmlFor="qa-flag-right-angle" className="cursor-pointer">
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>{t("config.flagRightAngle")}</FieldTitle>
                        </FieldContent>
                        <Switch
                          id="qa-flag-right-angle"
                          checked={thresholds.flagRightAngle}
                          onCheckedChange={(v) => patch({ flagRightAngle: v })}
                        />
                      </Field>
                    </FieldLabel>

                    <FieldLabel htmlFor="qa-silk-soldered-only" className="cursor-pointer sm:col-span-2">
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>{t("config.silkSolderedPadsOnly")}</FieldTitle>
                        </FieldContent>
                        <Switch
                          id="qa-silk-soldered-only"
                          checked={thresholds.silkSolderedPadsOnly}
                          onCheckedChange={(v) => patch({ silkSolderedPadsOnly: v })}
                        />
                      </Field>
                    </FieldLabel>
                  </div>
                </FieldSet>

                <Separator />

                {/* 4. Signal Integrity & Assembly DFA Thresholds */}
                <FieldSet>
                  <FieldLegend variant="label">{t("config.sectionSiDfa")}</FieldLegend>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>{t("config.crossPlaneMinMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="5"
                        min="2"
                        className="font-mono"
                        value={thresholds.crossPlaneMinMil}
                        onChange={(e) => numPatch("crossPlaneMinMil", e.target.value, 15.0, 2.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.testpointStubMaxMil")}</FieldLabel>
                      <Input
                        type="number"
                        step="50"
                        min="5"
                        className="font-mono"
                        value={thresholds.testpointStubMaxMil}
                        onChange={(e) => numPatch("testpointStubMaxMil", e.target.value, 300.0, 5.0)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.dfaEdgeClearMm")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.2"
                        className="font-mono"
                        value={thresholds.dfaEdgeClearMm}
                        onChange={(e) => numPatch("dfaEdgeClearMm", e.target.value, 2.5, 0.2)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.dfaBgaClearMm")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.2"
                        className="font-mono"
                        value={thresholds.dfaBgaClearMm}
                        onChange={(e) => numPatch("dfaBgaClearMm", e.target.value, 2.5, 0.2)}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>{t("config.dfaWaveClearMm")}</FieldLabel>
                      <Input
                        type="number"
                        step="0.5"
                        min="0.2"
                        className="font-mono"
                        value={thresholds.dfaWaveClearMm}
                        onChange={(e) => numPatch("dfaWaveClearMm", e.target.value, 3.0, 0.2)}
                      />
                    </Field>
                  </div>
                </FieldSet>

                <Separator />

                {/* 4. Exemption Patterns */}
                <FieldSet>
                  <FieldLegend variant="label">{t("config.sectionPatterns")}</FieldLegend>
                  <FieldGroup>
                    <Field>
                      <FieldLabel>{t("config.powerNetPattern")}</FieldLabel>
                      <Input
                        className="font-mono"
                        value={thresholds.powerNetPattern}
                        onChange={(e) => patch({ powerNetPattern: e.target.value })}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>{t("config.ignoreCompPattern")}</FieldLabel>
                      <Input
                        className="font-mono"
                        value={thresholds.ignoreCompPattern}
                        onChange={(e) => patch({ ignoreCompPattern: e.target.value })}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>{t("config.ignoreSingleNetPattern")}</FieldLabel>
                      <Input
                        className="font-mono"
                        value={thresholds.ignoreSingleNetPattern}
                        onChange={(e) => patch({ ignoreSingleNetPattern: e.target.value })}
                      />
                    </Field>
                  </FieldGroup>
                </FieldSet>
              </FieldGroup>
            </TabsContent>

            <TabsContent value="artwork" className="p-1 pr-3">
              <FieldGroup>
                {artworkFields.map((item) => {
                  const currentVal = thresholds[item.key] || AUTO_FILM_VALUE;
                  return (
                    <Field key={item.key}>
                      <FieldLabel>{t(item.labelKey)}</FieldLabel>
                      <Select
                        value={currentVal}
                        onValueChange={(v) =>
                          patch({ [item.key]: v === AUTO_FILM_VALUE ? "" : v })
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={AUTO_FILM_VALUE}>
                            {t("config.filmAuto")}
                            {item.recommended
                              ? ` (${item.recommended})`
                              : ` (${t("config.filmNone")})`}
                          </SelectItem>
                          <SelectItem value={NONE_FILM_VALUE}>{t("config.filmNone")}</SelectItem>
                          {films.map((f) => (
                            <SelectItem key={f.name} value={f.name} className="font-mono">
                              {t("config.filmLayerCount", {
                                name: f.name,
                                count: f.layers.length
                              })}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  );
                })}

                {films.length > 0 && (
                  <>
                    <Separator />
                    <ItemGroup>
                      {films.slice(0, 12).map((f) => (
                        <Item key={f.name} variant="muted" size="xs">
                          <ItemContent className="min-w-0">
                            <ItemTitle className="font-mono text-xs">{f.name}</ItemTitle>
                            <ItemDescription className="truncate text-xs">
                              {f.layers.join(" · ") || "-"}
                            </ItemDescription>
                          </ItemContent>
                        </Item>
                      ))}
                    </ItemGroup>
                  </>
                )}
              </FieldGroup>
            </TabsContent>

            <TabsContent value="waivers" className="space-y-3 p-1 pr-3">
              {waivers.length === 0 ? (
                <Empty className="border-none py-8">
                  <EmptyHeader>
                    <EmptyDescription>{t("config.noWaivers")}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <>
                  <div className="flex justify-end">
                    <Button size="sm" variant="destructive" onClick={onClearAllWaivers}>
                      <IconPlaceholder
                        lucide="Trash2"
                        hugeicons="Delete02Icon"
                        remixicon="RiDeleteBinLine"
                        className="size-3.5"
                      />
                      {t("config.clearAllWaivers")}
                    </Button>
                  </div>
                  <ItemGroup>
                    {waivers.map((w) => (
                      <Item key={w.issueId} variant="outline" size="xs">
                        <ItemContent className="min-w-0">
                          <ItemTitle className="w-full min-w-0">
                            <Badge variant="outline">
                              {t(`rules.${w.ruleId}.name`, { defaultValue: w.ruleId })}
                            </Badge>
                            <span className="truncate font-mono text-xs text-muted-foreground">
                              {w.issueId}
                            </span>
                          </ItemTitle>
                          <ItemDescription>{w.reason}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            onClick={() => onRemoveWaiver(w.issueId)}
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                            />
                          </Button>
                        </ItemActions>
                      </Item>
                    ))}
                  </ItemGroup>
                </>
              )}
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
