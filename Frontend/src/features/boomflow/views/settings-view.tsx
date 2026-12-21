import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SelectGroup,
} from "@/components/ui/select";

import {
  DEFAULT_UI_SCALE,
  FONT_OPTIONS,
  ICON_LIBRARY_OPTIONS,
  type FontName,
  type IconLibraryName,
  PRESETS,
  type PresetName,
  type StyleName,
  UI_SCALE_OPTIONS,
  type UiScale
} from "@/components/style-options";
import {
  useStyle
} from "@/components/style-context";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import type { DiagnoseCheck, InstallResult, ResourceUpdateStatus } from "@/features/boomflow/types";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CommunityDialog } from "@/features/boomflow/components/community-dialog";
import { OtaChangelogCard } from "@/features/boomflow/components/ota-changelog-card";
import { SupportAuthorDialog } from "@/features/boomflow/components/support-author-dialog";
import { useAppStore } from "@/features/boomflow/store";
import { useResourceUpdateStore } from "@/features/boomflow/stores/resource-update-store";
import { resolveError } from "@/features/boomflow/utils";

const STYLE_OPTIONS: Array<{
  value: StyleName;
  label: string;
  description: string;
}> = [
    {
      value: "nova",
      label: "Nova",
      description: "Compact layout with reduced padding."
    },
    {
      value: "vega",
      label: "Vega",
      description: "Classic look with generous spacing."
    },
    {
      value: "lyra",
      label: "Lyra",
      description: "Minimal and sharp with lighter visual weight."
    },
    {
      value: "maia",
      label: "Maia",
      description: "Rounded and warm with larger spacing."
    },
    {
      value: "mira",
      label: "Mira",
      description: "Dense and compact with small-radius controls."
    },
    {
      value: "luma",
      label: "Luma",
      description: "Rounded geometry with soft elevation and breathable layouts."
    }
  ];

function formatBytes(bytes: number | undefined): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }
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

function resolveResourceUpdatePhaseLabel(status: ResourceUpdateStatus | null, t: (key: string) => string): string {
  switch (status?.phase) {
    case "disabled": return t("disabled");
    case "idle": return t("ready");
    case "checking": return t("checking");
    case "available": return t("updateAvailable");
    case "not-available": return t("upToDate");
    case "downloading": return t("downloading");
    case "downloaded": return t("readyToApply");
    case "applying": return t("applying");
    case "error": return t("error");
    default: return t("unknown");
  }
}

function formatInstallResult(result: InstallResult, t: (key: string) => string): string {
  const parts = [`${t("installStatus")}: ${result.status ? String(result.status) : t("installStatusCompleted")}.`];
  const cadenceVersions = Array.isArray(result.cadenceVersions) ? result.cadenceVersions : [];
  const ilinitPaths = Array.isArray(result.ilinitPaths) ? result.ilinitPaths : [];
  const captureAutoloadPaths = Array.isArray(result.captureAutoloadPaths) ? result.captureAutoloadPaths : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (cadenceVersions.length) parts.push(`Cadence: ${cadenceVersions.join(", ")}.`);
  if (ilinitPaths.length) parts.push(`Allegro patched: ${ilinitPaths.length}.`);
  else if (result.ilinitPath) parts.push(`Allegro: ${result.ilinitPath}`);
  if (captureAutoloadPaths.length) parts.push(`Capture patched: ${captureAutoloadPaths.length}.`);
  else if (result.captureAutoloadPath) parts.push(`Capture: ${result.captureAutoloadPath}`);
  if (warnings.length) parts.push(`Warnings: ${warnings.length}.`);
  return parts.join(" ");
}

export function SettingsView() {
  const form = useAppStore((s) => s.form);
  const setForm = useAppStore((s) => s.setForm);
  const busy = useAppStore((s) => s.busy);
  const bridgeSetupBusy = useAppStore((s) => s.bridgeSetupBusy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const cadenceEnv = useAppStore((s) => s.cadenceEnv);
  const cadenceEnvLoading = useAppStore((s) => s.cadenceEnvLoading);
  const resourceUpdateStatus = useResourceUpdateStore((s) => s.resourceUpdateStatus);
  const resourceUpdateBusy = useResourceUpdateStore((s) => s.resourceUpdateBusy);
  const loadResourceUpdateStatus = useResourceUpdateStore((s) => s.loadResourceUpdateStatus);
  const checkForResourceUpdates = useResourceUpdateStore((s) => s.checkForResourceUpdates);
  const downloadResourceUpdate = useResourceUpdateStore((s) => s.downloadResourceUpdate);
  const applyResourceUpdate = useResourceUpdateStore((s) => s.applyResourceUpdate);
  const [bridgeChecks, setBridgeChecks] = useState<DiagnoseCheck[]>([]);
  const [supportDialogOpen, setSupportDialogOpen] = useState(false);
  const [communityDialogOpen, setCommunityDialogOpen] = useState(false);
  const {
    setupBridge,
    pickDirectory,
    refreshCadenceEnv,
    switchCadenceVersion
  } = useAppStore.getState();
  const installations = cadenceEnv?.installations ?? [];

  const { t, i18n } = useTranslation(["settings", "common"]);

  const actionDisabled = busy || bridgeSetupBusy || !bridgeAvailable;
  const {
    style,
    setStyle,
    font,
    setFont,
    iconLibrary,
    setIconLibrary,
    uiScale,
    setUiScale,
    preset,
    applyPreset
  } = useStyle();
  const uiScaleIndex = UI_SCALE_OPTIONS.findIndex((option) => option.value === uiScale);

  // const activePresetDescription =
  //   preset === "custom"
  //     ? t("customPreset")
  //     : PRESETS.find((presetOption) => presetOption.name === preset)?.description || t("custom");

  useEffect(() => {
    if (!bridgeAvailable || resourceUpdateStatus !== null) {
      return;
    }
    void loadResourceUpdateStatus();
  }, [bridgeAvailable, resourceUpdateStatus, loadResourceUpdateStatus]);

  // 刷新桥接诊断状态
  const refreshBridgeChecks = () => {
    if (!bridgeAvailable) return;
    void boomflowApi.diagnose().then((result) => {
      setBridgeChecks(Array.isArray(result.checks) ? result.checks : []);
    }).catch(() => { });
  };
  const handleSwitchCadenceVersion = async (root: string) => {
    if (!root || root === cadenceEnv?.root) return;
    try {
      const nextEnv = await switchCadenceVersion(root);
      if (nextEnv) {
        toast.success(t("cadenceVersionSwitched", { version: nextEnv.version || nextEnv.root }));
      }
    } catch (error) {
      const resolved = resolveError(error, "SWITCH_CADENCE_VERSION_ERROR");
      toast.error(t("cadenceVersionSwitchFailed"), {
        description: resolved.message || t("checkProcessLog")
      });
    } finally {
      refreshBridgeChecks();
    }
  };
  const handleSetupBridge = async () => {
    try {
      const result = await setupBridge();
      if (result) {
        toast.success(t("installCompleted"), {
          description: formatInstallResult(result, t)
        });
      }
    } catch (error) {
      const resolved = resolveError(error, "SETUP_BRIDGE_ERROR");
      toast.error(t("installFailed"), {
        description: resolved.message || t("checkProcessLog")
      });
    } finally {
      refreshBridgeChecks();
    }
  };

  return (
    <Field>
      {/* <CardContent> */}
      {/* ── Accordion 折叠区 ── */}
      <Accordion
        key={style}
        type="multiple"
        className="[&_[data-slot=accordion-content]>div]:!h-auto style-vega:gap-2 style-nova:gap-2 style-lyra:gap-2"
        onValueChange={(value) => {
          if (value.includes("runtime")) {
            refreshBridgeChecks();
            void refreshCadenceEnv({ silent: true });
          }
        }}>

        {/* ── Cadence 连接设置 ── */}
        <AccordionItem value="runtime" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("runtimeBridge")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                {!bridgeAvailable ? (
                  <FieldDescription className="text-muted-foreground">
                    {t("bridgeUnavailablePreview")}
                  </FieldDescription>
                ) : null}

                {/* 桥接状态 */}
                <Field>
                  <FieldLabel>{t("bridgeStatus")}</FieldLabel>
                  {bridgeChecks.length > 0 ? (
                    <div className="space-y-1">
                      {bridgeChecks.map((check) => {
                        const labelKey = {
                          allegroExe: "checkAllegroExe",
                          boomflowMainIl: "checkSkillEntry",
                          captureExe: "checkCaptureExe",
                          captureBridgeTcl: "checkCaptureBridgeTcl",
                        }[check.key];
                        const statusKey = labelKey
                          ? `${labelKey}${check.ok ? "Ok" : "Fail"}`
                          : null;
                        return (
                          <div key={check.key} className="flex items-center gap-2 text-sm">
                            <span
                              className={`inline-block size-2 rounded-full ${check.ok ? "bg-green-500" : "bg-muted-foreground/40"}`}
                            />
                            <span>
                              {labelKey ? t(labelKey) : check.key}
                              {statusKey ? ` · ${t(statusKey)}` : ""}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldDescription className="text-muted-foreground">
                      {t("bridgeNotInstalled")}
                    </FieldDescription>
                  )}
                </Field>

                {/* Cadence 多版本自动识别与切换 */}
                <Field>
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <FieldLabel className="min-w-0 truncate">{t("cadenceVersion")}</FieldLabel>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="shrink-0 px-2 text-xs"
                      onClick={() => void refreshCadenceEnv()}
                      disabled={actionDisabled || cadenceEnvLoading}
                    >
                      <IconPlaceholder
                        lucide="RefreshCw"
                        hugeicons="Refresh01Icon"
                        remixicon="RiRefreshLine"
                        className={`size-3 ${cadenceEnvLoading ? "animate-spin" : ""}`}
                      />
                      {t("cadenceVersionRescan")}
                    </Button>
                  </div>
                  {installations.length > 0 ? (
                    <>
                      <Select
                        value={cadenceEnv?.root || undefined}
                        onValueChange={(value) => void handleSwitchCadenceVersion(value)}
                        disabled={actionDisabled || cadenceEnvLoading}
                      >
                        <SelectTrigger className="h-auto! w-full">
                          <SelectValue placeholder={t("cadenceVersionPlaceholder")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {installations.map((inst) => {
                              const caps = [
                                inst.hasAllegro ? "Allegro" : null,
                                inst.hasCapture ? "Capture" : null,
                                inst.hasOlbTcl ? "OLB" : null,
                              ]
                                .filter(Boolean)
                                .join(" · ");
                              const descText = `${inst.root}${caps ? ` (${caps})` : ""}`;
                              return (
                                <SelectItem key={inst.root} value={inst.root}>
                                  <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                                    <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                      <ItemTitle className="flex max-w-full min-w-0 items-center gap-1.5 font-sans">
                                        <span className="truncate">{inst.version}</span>
                                        {inst.isSystemDefault ? (
                                          <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px] font-normal">
                                            {t("cadenceVersionSystemDefault")}
                                          </Badge>
                                        ) : null}
                                      </ItemTitle>
                                      <ItemDescription
                                        title={descText}
                                        className="block w-full line-clamp-none truncate font-mono text-[11px] font-normal tracking-normal"
                                      >
                                        {descText}
                                      </ItemDescription>
                                    </ItemContent>
                                  </Item>
                                </SelectItem>
                              );
                            })}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      {installations.length > 1 ? (
                        <FieldDescription className="text-xs">
                          {t("cadenceVersionMultiHint", { count: installations.length })}
                        </FieldDescription>
                      ) : null}
                    </>
                  ) : (
                    <FieldDescription className="text-muted-foreground">
                      {t("cadenceVersionNone")}
                    </FieldDescription>
                  )}
                </Field>

                {/* Cadence 安装路径 */}
                <Field>
                  <FieldLabel htmlFor="cadenceRoot">{t("cadenceRoot")}</FieldLabel>
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      id="cadenceRoot"
                      className="flex-1 min-w-0"
                      value={form.cadenceRoot}
                      onChange={(event) =>
                        setForm((previous) => ({ ...previous, cadenceRoot: event.target.value }))
                      }
                      placeholder={t("cadenceRootPlaceholder")}
                      disabled={actionDisabled}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="shrink-0"
                      onClick={async () => {
                        const dir = await pickDirectory();
                        if (dir) setForm((prev) => ({ ...prev, cadenceRoot: dir }));
                      }}
                      disabled={actionDisabled}
                    >
                      <IconPlaceholder lucide="FolderOpen" hugeicons="FolderOpenIcon" remixicon="RiFolderOpenLine" />
                      {t("common:browse")}
                    </Button>
                  </div>
                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => void handleSetupBridge()}
                    disabled={actionDisabled}
                  >
                    <IconPlaceholder lucide="Wrench" hugeicons="Wrench01Icon" remixicon="RiToolsLine" />
                    {t("fixBridge")}
                  </Button>
                </Field>
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 界面设置 ── */}
        <AccordionItem value="theme" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("theme")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <Field>
                <FieldLabel>{t("language")}</FieldLabel>
                <Select
                  value={i18n.language}
                  onValueChange={(value) => void i18n.changeLanguage(value)}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="en">English</SelectItem>
                      <SelectItem value="zh">简体中文</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel>{t("uiScale")}</FieldLabel>
                  {uiScale !== DEFAULT_UI_SCALE ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="px-2 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => setUiScale(DEFAULT_UI_SCALE)}
                    >
                      {t("uiScaleReset")}
                    </Button>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    disabled={uiScaleIndex <= 0}
                    onClick={() => {
                      if (uiScaleIndex > 0) {
                        setUiScale(UI_SCALE_OPTIONS[uiScaleIndex - 1].value);
                      }
                    }}
                    title={t("uiScaleZoomOut")}
                    aria-label={t("uiScaleZoomOut")}
                  >
                    <IconPlaceholder
                      lucide="Minus"
                      hugeicons="MinusSignIcon"
                      remixicon="RiSubtractLine"
                    />
                  </Button>
                  <Select
                    value={String(uiScale)}
                    onValueChange={(value) => {
                      const matched = UI_SCALE_OPTIONS.find(
                        (option) => String(option.value) === value
                      );
                      if (matched) {
                        setUiScale(matched.value as UiScale);
                      }
                    }}
                  >
                    <SelectTrigger className="min-w-0 flex-1">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {UI_SCALE_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={String(option.value)}>
                            {option.value === DEFAULT_UI_SCALE
                              ? `${option.label} (${t("uiScaleDefault")})`
                              : option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    disabled={uiScaleIndex < 0 || uiScaleIndex >= UI_SCALE_OPTIONS.length - 1}
                    onClick={() => {
                      if (uiScaleIndex >= 0 && uiScaleIndex < UI_SCALE_OPTIONS.length - 1) {
                        setUiScale(UI_SCALE_OPTIONS[uiScaleIndex + 1].value);
                      }
                    }}
                    title={t("uiScaleZoomIn")}
                    aria-label={t("uiScaleZoomIn")}
                  >
                    <IconPlaceholder
                      lucide="Plus"
                      hugeicons="PlusSignIcon"
                      remixicon="RiAddLine"
                    />
                  </Button>
                </div>
              </Field>
              <div className="space-y-6">
                <Field>
                  <FieldLabel>{t("preset")}</FieldLabel>
                  <Select
                    value={preset === "custom" ? undefined : preset}
                    onValueChange={(value) => {
                      if (PRESETS.some((presetOption) => presetOption.name === value)) {
                        applyPreset(value as PresetName);
                      }
                    }}
                  >
                    <SelectTrigger className="h-auto! w-full">
                      <SelectValue placeholder={t("customPreset")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {PRESETS.map((presetOption) => (
                          <SelectItem key={presetOption.name} value={presetOption.name}>
                            <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                              <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                <ItemTitle className="block w-full line-clamp-none truncate font-sans">{presetOption.title}</ItemTitle>
                                <ItemDescription className="block w-full line-clamp-none truncate text-xs font-normal tracking-normal">
                                  {presetOption.description}
                                </ItemDescription>
                              </ItemContent>
                            </Item>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel>{t("style")}</FieldLabel>
                  <Select
                    value={style}
                    onValueChange={(value) => {
                      if (STYLE_OPTIONS.some((option) => option.value === value)) {
                        setStyle(value as StyleName);
                      }
                    }}
                  >
                    <SelectTrigger className="h-auto! w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {STYLE_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                              <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                <ItemTitle className="block w-full line-clamp-none truncate font-sans">{option.label}</ItemTitle>
                                <ItemDescription className="block w-full line-clamp-none truncate text-xs font-normal tracking-normal">
                                  {option.description}
                                </ItemDescription>
                              </ItemContent>
                            </Item>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel>{t("font")}</FieldLabel>
                  <Select
                    value={font}
                    onValueChange={(value) => {
                      if (FONT_OPTIONS.some((option) => option.value === value)) {
                        setFont(value as FontName);
                      }
                    }}
                  >
                    <SelectTrigger className="h-auto! w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {FONT_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                              <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                <ItemTitle className="block w-full line-clamp-none truncate font-sans" style={{ fontFamily: option.family }}>
                                  {option.label}
                                </ItemTitle>
                                <ItemDescription className="block w-full line-clamp-none truncate text-xs font-normal tracking-normal">
                                  {option.family}
                                </ItemDescription>
                              </ItemContent>
                            </Item>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel>{t("iconLibrary")}</FieldLabel>
                  <Select
                    value={iconLibrary}
                    onValueChange={(value) => {
                      if (ICON_LIBRARY_OPTIONS.some((option) => option.value === value)) {
                        setIconLibrary(value as IconLibraryName);
                      }
                    }}
                  >
                    <SelectTrigger className="h-auto! w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {ICON_LIBRARY_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                              <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                <ItemTitle className="block w-full line-clamp-none truncate font-sans">{option.label}</ItemTitle>
                                <ItemDescription className="block w-full line-clamp-none truncate text-xs font-normal tracking-normal">
                                  {option.description}
                                </ItemDescription>
                              </ItemContent>
                            </Item>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 应用更新 ── */}
        <AccordionItem value="update" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("appUpdate")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                <Field>
                  <FieldDescription>
                    {resolveResourceUpdatePhaseLabel(resourceUpdateStatus, t)}
                    {resourceUpdateStatus?.devMode ? ` · ${t("devBuild")}` : ""}
                    {resourceUpdateStatus?.portableMode ? ` · ${t("portableBuild")}` : ""}
                    {resourceUpdateStatus?.message ? ` · ${resourceUpdateStatus.message}` : ""}
                  </FieldDescription>
                  {resourceUpdateStatus?.portableMode ? (
                    <FieldDescription className="text-xs">
                      {t("portableUpdateHint")}
                    </FieldDescription>
                  ) : null}
                  {resourceUpdateStatus?.lastError ? (
                    <FieldDescription className="text-xs text-destructive">
                      {resourceUpdateStatus.lastError}
                    </FieldDescription>
                  ) : null}
                </Field>

                <div className="flex items-baseline gap-6 text-sm">
                  <span>
                    <span className="text-muted-foreground">{t("currentApp")}:</span>{" "}
                    {resourceUpdateStatus?.currentVersion || "-"}
                  </span>
                  {(resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion) ? (
                    <span>
                      <span className="text-muted-foreground">{t("pendingLatest")}:</span>{" "}
                      {resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion}
                    </span>
                  ) : null}
                </div>

                {resourceUpdateStatus?.phase === "downloading" || resourceUpdateStatus?.pendingVersion ? (
                  <FieldDescription className="text-xs">
                    {t("downloadProgress")}: {Number(resourceUpdateStatus?.downloadPercent || 0).toFixed(1)}%
                    {resourceUpdateStatus?.totalBytes
                      ? ` · ${formatBytes(resourceUpdateStatus?.transferredBytes)} / ${formatBytes(resourceUpdateStatus?.totalBytes)}`
                      : ""}
                  </FieldDescription>
                ) : null}

                {(resourceUpdateStatus?.pendingVersion ||
                  resourceUpdateStatus?.availableVersion ||
                  resourceUpdateStatus?.releaseNotes) ? (
                  <OtaChangelogCard
                    version={resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion}
                    releaseNotes={resourceUpdateStatus?.releaseNotes}
                    releaseUrl={resourceUpdateStatus?.releaseUrl}
                    releaseDate={resourceUpdateStatus?.releaseDate}
                  />
                ) : (resourceUpdateStatus?.currentReleaseNotes ||
                  resourceUpdateStatus?.currentReleaseUrl ||
                  resourceUpdateStatus?.releaseUrl) ? (
                  <OtaChangelogCard
                    title={t("currentVersionChangelog")}
                    emptyText={t("noCurrentVersionChangelog")}
                    version={resourceUpdateStatus?.currentVersion}
                    releaseNotes={resourceUpdateStatus?.currentReleaseNotes}
                    releaseUrl={resourceUpdateStatus?.currentReleaseUrl || resourceUpdateStatus?.releaseUrl}
                    releaseDate={resourceUpdateStatus?.currentReleaseDate}
                  />
                ) : null}

                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant={
                      resourceUpdateStatus?.canApply ||
                      resourceUpdateStatus?.canDownload ||
                      (resourceUpdateStatus?.portableMode &&
                        Boolean(resourceUpdateStatus.availableVersion && resourceUpdateStatus.releaseUrl))
                        ? "outline"
                        : "default"
                    }
                    className="flex-1"
                    onClick={() => void checkForResourceUpdates()}
                    disabled={resourceUpdateBusy || !bridgeAvailable || !resourceUpdateStatus?.canCheck}
                  >
                    {t("checkForUpdates")}
                  </Button>
                  {resourceUpdateStatus?.portableMode ? (
                    resourceUpdateStatus.availableVersion && resourceUpdateStatus.releaseUrl ? (
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => {
                          const url = resourceUpdateStatus.releaseUrl;
                          if (!url) return;
                          void boomflowApi.openExternalUrl(url).catch(() => {
                            toast.error(t("openChangelogFailed"));
                          });
                        }}
                      >
                        {t("downloadPortablePackage")}
                      </Button>
                    ) : null
                  ) : resourceUpdateStatus?.canApply ? (
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => void applyResourceUpdate()}
                      disabled={resourceUpdateBusy || !bridgeAvailable}
                    >
                      {t("applyRestart")}
                    </Button>
                  ) : resourceUpdateStatus?.canDownload ? (
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => void downloadResourceUpdate()}
                      disabled={resourceUpdateBusy || !bridgeAvailable}
                    >
                      {t("downloadUpdate")}
                    </Button>
                  ) : null}
                </div>
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 关于 ── */}
        <AccordionItem value="about" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("about")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                {/* App Info */}
                <div className="flex items-center gap-4">
                  <img
                    src="/boomflow.svg"
                    alt="BoomFlow"
                    className="size-16"
                  />
                  <div>
                    <div className="text-lg font-semibold">BoomFlow</div>
                    <div className="flex items-center gap-1.5 text-muted-foreground text-sm">
                      <span>{t("version")} {resourceUpdateStatus?.currentVersion || "-"}</span>
                      {resourceUpdateStatus?.portableMode ? (
                        <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-normal">
                          {t("portableBuild")}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Links */}
                <div className="space-y-1 text-sm">
                  <div className="flex items-center justify-between py-2">
                    <span className="text-muted-foreground">{t("developer")}</span>
                    <span>{t("developerName")}</span>
                  </div>
                  <a
                    href="https://flow.boooom.cn"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("website")}</span>
                    <span>flow.boooom.cn</span>
                  </a>
                  <a
                    href="https://flow.boooom.cn/privacy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("privacyPolicy")}</span>
                    <span>›</span>
                  </a>
                  <a
                    href="https://flow.boooom.cn/terms"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("termsOfService")}</span>
                    <span>›</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setCommunityDialogOpen(true)}
                    className="flex w-full cursor-pointer items-center justify-between py-2 text-left hover:underline"
                  >
                    <span className="text-muted-foreground">{t("contactUs")}</span>
                    <span>{t("communityAction")} ›</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSupportDialogOpen(true)}
                    className="flex w-full cursor-pointer items-center justify-between py-2 text-left hover:underline"
                  >
                    <span className="text-muted-foreground">{t("supportTitle")}</span>
                    <span>{t("supportAction")} ›</span>
                  </button>
                </div>

                {/* Copyright */}
                <div className="text-muted-foreground pt-2 text-center text-xs">
                  © {new Date().getFullYear()} 小佬头. {t("copyright")}.
                </div>
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

      </Accordion>

      <ItemGroup className="gap-2">
        <Item variant="outline" size="sm" className="flex-nowrap">
          <ItemMedia variant="icon">
            <IconPlaceholder
              lucide="Users"
              hugeicons="UserGroupIcon"
              remixicon="RiGroupLine"
              aria-hidden="true"
            />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="truncate">{t("communityTitle")}</ItemTitle>
            <ItemDescription className="truncate text-xs">
              {t("communityInlineDesc")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCommunityDialogOpen(true)}
            >
              {t("communityAction")}
            </Button>
          </ItemActions>
        </Item>

        <Item variant="outline" size="sm" className="flex-nowrap">
          <ItemMedia variant="icon">
            <IconPlaceholder
              lucide="Coffee"
              hugeicons="Coffee01Icon"
              remixicon="RiCupLine"
              aria-hidden="true"
            />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="truncate">{t("supportTitle")}</ItemTitle>
            <ItemDescription className="truncate text-xs">
              {t("supportInlineDesc")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSupportDialogOpen(true)}
            >
              {t("supportAction")}
            </Button>
          </ItemActions>
        </Item>
      </ItemGroup>

      <SupportAuthorDialog
        open={supportDialogOpen}
        onOpenChange={setSupportDialogOpen}
      />
      <CommunityDialog
        open={communityDialogOpen}
        onOpenChange={setCommunityDialogOpen}
      />
      {/* </CardContent> */}
    </Field>
  );
}
