import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  boomflowApi,
  type DeclarativeFormSpecDto,
  type FormFieldSpecDto,
  type PluginApplyResultDto,
  type PluginCommandContributionDto,
  type PluginPlanDto,
} from "@/features/boomflow/api/boomflow-api";
import {
  buildDefaultFormValues,
  DeclarativeFormRenderer,
  DeclarativeResultViews,
  resolvePluginText,
} from "@/features/boomflow/components/declarative-form-renderer";
import { PlanPreviewDialog } from "@/features/boomflow/components/plan-preview-dialog";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { WebUiPluginFrame } from "@/features/boomflow/components/webui-plugin-frame";
import { navigateApp, SETTINGS_ROUTE_PATH } from "@/features/boomflow/router";
import { settingsRouteView } from "@/features/boomflow/views/route-views";
import { useAppStore } from "@/features/boomflow/store";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import { resolveError } from "@/features/boomflow/utils";

function formatPluginError(
  err: unknown,
  fallback: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
  opts: { allegroReady: boolean; captureReady: boolean }
): string {
  const meta = resolveError(err, fallback);
  if (meta.code === "BRIDGE_V2_REQUIRED") {
    const rawHost = (meta.detail || "").trim().toLowerCase();
    const isCapture = rawHost === "capture";
    const hostLabel = isCapture ? "OrCAD Capture" : "Allegro";
    const hostRunning = isCapture ? opts.captureReady : opts.allegroReady;
    return hostRunning
      ? t("pluginTool.errLegacyBridge", { host: hostLabel })
      : t("pluginTool.errHostNotRunning", { host: hostLabel });
  }
  const cleanMsg = meta.message.replace(/[.。]+$/, "");
  return meta.detail ? `${cleanMsg} (${meta.detail})` : meta.message;
}

export const PluginToolView = memo(function PluginToolView() {
  const { t, i18n } = useTranslation(["home", "common"]);
  const [searchParams] = useSearchParams();
  const pluginId = searchParams.get("id") ?? "";

  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const pluginMarketplaceEnabled = useAppStore((s) => s.form.pluginMarketplaceEnabled);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));
  const captureReady = useAppStore((s) => Boolean(s.captureBridgeStatus?.bridgeReady));
  const plugins = useInstalledPluginsStore((s) => s.plugins);
  const safeMode = useInstalledPluginsStore((s) => s.safeMode);
  const loaded = useInstalledPluginsStore((s) => s.loaded);
  const refreshPlugins = useInstalledPluginsStore((s) => s.refreshPlugins);

  useEffect(() => {
    if (bridgeAvailable && pluginMarketplaceEnabled && !loaded) {
      void refreshPlugins();
    }
  }, [bridgeAvailable, pluginMarketplaceEnabled, loaded, refreshPlugins]);

  const record = useMemo(
    () => plugins.find((p) => p.pluginId === pluginId) ?? null,
    [plugins, pluginId]
  );

  const commands = useMemo<PluginCommandContributionDto[]>(
    () => record?.manifest.contributes?.commands ?? [],
    [record]
  );

  const webuiSurface = useMemo(
    () =>
      (record?.manifest.contributes?.surfaces ?? []).find(
        (s) => s.renderer === "webui" && Boolean(s.entry)
      ) ?? null,
    [record]
  );

  const [surfaceTab, setSurfaceTab] = useState<"webui" | "command">("webui");
  useEffect(() => {
    setSurfaceTab(webuiSurface ? "webui" : "command");
  }, [webuiSurface, pluginId]);

  const [selectedCommandId, setSelectedCommandId] = useState<string>("");
  const activeCommand = useMemo(
    () =>
      commands.find((c) => c.id === selectedCommandId) ?? commands[0] ?? null,
    [commands, selectedCommandId]
  );

  useEffect(() => {
    if (commands.length > 0 && !commands.some((c) => c.id === selectedCommandId)) {
      setSelectedCommandId(commands[0].id);
    }
  }, [commands, selectedCommandId]);

  const [formSpec, setFormSpec] = useState<DeclarativeFormSpecDto | null>(null);
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [rawArgsText, setRawArgsText] = useState<string>("{}");
  const [loadingForm, setLoadingForm] = useState(false);

  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<PluginPlanDto | null>(null);
  const [lastPlan, setLastPlan] = useState<PluginPlanDto | null>(null);
  const [lastApplyResult, setLastApplyResult] = useState<PluginApplyResultDto | null>(null);
  const [nativeReport, setNativeReport] = useState<unknown>(null);

  const [activePickId, setActivePickId] = useState<string | null>(null);
  const [activePickField, setActivePickField] = useState<string | null>(null);

  useEffect(() => {
    if (!bridgeAvailable || !record || !activeCommand) {
      setFormSpec(null);
      return;
    }
    let cancelled = false;
    setLoadingForm(true);
    const matchingSurface = (record.manifest.contributes?.surfaces ?? []).find(
      (s) =>
        s.renderer === "declarative" &&
        s.form &&
        (!s.command || s.command === activeCommand.id)
    );
    void boomflowApi
      .pluginReadFormSpec({
        pluginId: record.pluginId,
        formPath: matchingSurface?.form ?? undefined,
        commandId: activeCommand.id,
      })
      .then((spec) => {
        if (cancelled) return;
        setFormSpec(spec);
        if (spec) {
          setFormValues(buildDefaultFormValues(spec));
        } else {
          setFormValues({});
          setRawArgsText("{}");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFormSpec(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingForm(false);
      });

    return () => {
      cancelled = true;
    };
  }, [bridgeAvailable, record, activeCommand]);

  const resolveArgsPayload = useCallback((): Record<string, unknown> | null => {
    if (formSpec) {
      return formValues;
    }
    try {
      const parsed = JSON.parse(rawArgsText || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      toast.error(t("pluginTool.invalidJsonArgs"));
      return null;
    } catch {
      toast.error(t("pluginTool.invalidJsonArgs"));
      return null;
    }
  }, [formSpec, formValues, rawArgsText, t]);

  const handleRunOrPlan = useCallback(async () => {
    if (!record || !activeCommand) return;
    const args = resolveArgsPayload();
    if (!args) return;

    setRunning(true);
    setLastApplyResult(null);
    setNativeReport(null);
    try {
      if (activeCommand.execution === "managed") {
        const plan = await boomflowApi.pluginPlanCommand({
          pluginId: record.pluginId,
          commandId: activeCommand.id,
          args,
        });
        setLastPlan(plan);
        if (plan.hasWrites && plan.operations.length > 0) {
          setPendingPlan(plan);
        } else {
          toast.success(t("pluginTool.planCompleted"));
        }
      } else {
        const res = await boomflowApi.pluginInvokeCommand({
          pluginId: record.pluginId,
          commandId: activeCommand.id,
          args,
        });
        setNativeReport(res.response);
        if (res.sessionBlocked) {
          toast.warning(t("pluginTool.sessionBlockedWarning"));
        } else {
          toast.success(t("pluginTool.runCompleted"));
        }
      }
    } catch (err) {
      toast.error(
        formatPluginError(err, t("pluginTool.runFailed"), t, {
          allegroReady,
          captureReady,
        })
      );
    } finally {
      setRunning(false);
    }
  }, [activeCommand, allegroReady, captureReady, record, resolveArgsPayload, t]);

  const handleConfirmApply = useCallback(
    async (plan: PluginPlanDto) => {
      setApplying(true);
      try {
        const res = await boomflowApi.pluginApplyPlan({
          planId: plan.planId,
          confirmPlanDigest: plan.mutationDigest,
        });
        setLastApplyResult(res);
        setPendingPlan(null);
        if (res.status === "committed") {
          toast.success(
            t("pluginTool.applySuccess", { count: res.appliedCount })
          );
        } else {
          toast.warning(`${res.status}: ${res.detail}`);
        }
      } catch (err) {
        toast.error(
          formatPluginError(err, t("pluginTool.applyFailed"), t, {
            allegroReady,
            captureReady,
          })
        );
      } finally {
        setApplying(false);
      }
    },
    [allegroReady, captureReady, t]
  );

  const handleDiscardPlan = useCallback(async () => {
    const plan = pendingPlan;
    setPendingPlan(null);
    if (plan) {
      try {
        await boomflowApi.pluginDiscardPlan({ planId: plan.planId });
      } catch {
        // Ignore discard cleanup failure
      }
    }
  }, [pendingPlan]);

  const handleStartPick = useCallback(
    async (field: FormFieldSpecDto) => {
      if (!record) return;
      try {
        const res = await boomflowApi.pluginStartPick({
          pluginId: record.pluginId,
          mode: field.pickMode || "symbol",
          prompt: resolvePluginText(field.label, i18n.language, field.key),
        });
        setActivePickId(res.pickId);
        setActivePickField(field.key);
        toast.info(t("pluginTool.pickingStarted"));
      } catch (err) {
        toast.error(
          formatPluginError(err, t("pluginTool.pickFailed"), t, {
            allegroReady,
            captureReady,
          })
        );
      }
    },
    [allegroReady, captureReady, i18n.language, record, t]
  );

  const handleCancelPick = useCallback(async () => {
    if (!activePickId) return;
    try {
      await boomflowApi.pluginCancelPick({ pickId: activePickId });
    } catch {
      // Ignore cancel cleanup errors
    } finally {
      setActivePickId(null);
      setActivePickField(null);
    }
  }, [activePickId]);

  const handleExportDraft = useCallback(async () => {
    if (!record || !activeCommand) return;
    try {
      const draft = await boomflowApi.pluginExportDraft({
        host: activeCommand.host,
        pluginId: record.pluginId,
      });
      await navigator.clipboard.writeText(JSON.stringify(draft, null, 2));
      toast.success(t("pluginTool.draftCopied"));
    } catch (err) {
      toast.error(
        formatPluginError(err, t("pluginTool.draftFailed"), t, {
          allegroReady,
          captureReady,
        })
      );
    }
  }, [activeCommand, allegroReady, captureReady, record, t]);

  const handleHighlightKeys = useCallback(
    async (objectKeys: string[]) => {
      if (!record || !activeCommand || objectKeys.length === 0) return;
      toast.info(t("pluginTool.highlightHint", { keys: objectKeys.join(", ") }));
    },
    [activeCommand, record, t]
  );

  if (!pluginMarketplaceEnabled) {
    return (
      <ToolActionLayout actions={null}>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlaceholder
                lucide="Package"
                hugeicons="PackageIcon"
                remixicon="RiArchiveLine"
                aria-hidden="true"
              />
            </EmptyMedia>
            <EmptyTitle>{t("pluginTool.disabledTitle")}</EmptyTitle>
            <EmptyDescription>{t("pluginTool.disabledDesc")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onMouseEnter={settingsRouteView.preload}
              onFocus={settingsRouteView.preload}
              onClick={() => navigateApp(`${SETTINGS_ROUTE_PATH}?section=plugins`)}
            >
              {t("pluginTool.goToSettings")}
            </Button>
          </EmptyContent>
        </Empty>
      </ToolActionLayout>
    );
  }

  if (!record) {
    return (
      <ToolActionLayout actions={null}>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlaceholder
                lucide="Package"
                hugeicons="PackageIcon"
                remixicon="RiArchiveLine"
                aria-hidden="true"
              />
            </EmptyMedia>
            <EmptyTitle>{t("pluginTool.notFoundTitle")}</EmptyTitle>
            <EmptyDescription>{t("pluginTool.notFoundDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </ToolActionLayout>
    );
  }

  const title = resolvePluginText(record.manifest.displayName, i18n.language, record.pluginId);
  const desc = resolvePluginText(record.manifest.description, i18n.language, "");
  const isManaged = activeCommand?.execution === "managed";

  const footerActions = (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!bridgeAvailable || running || !activeCommand}
        onClick={() => void handleExportDraft()}
      >
        <IconPlaceholder
          lucide="Download"
          hugeicons="Download01Icon"
          remixicon="RiDownloadLine"
          aria-hidden="true"
        />
        <span>{t("pluginTool.exportDraft")}</span>
      </Button>
      <div className="flex items-center gap-2">
        {lastPlan && lastPlan.hasWrites && !pendingPlan ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={applying}
            onClick={() => setPendingPlan(lastPlan)}
          >
            {t("pluginTool.reviewPlan")}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          disabled={
            !bridgeAvailable ||
            safeMode ||
            running ||
            record.status !== "enabled" ||
            !activeCommand
          }
          onClick={() => void handleRunOrPlan()}
        >
          <IconPlaceholder
            lucide="Play"
            hugeicons="PlayIcon"
            remixicon="RiPlayLine"
            aria-hidden="true"
          />
          <span>
            {running
              ? t("pluginTool.running")
              : formSpec?.submitLabel
                ? resolvePluginText(formSpec.submitLabel, i18n.language, "")
                : isManaged
                  ? t("pluginTool.planAndPreview")
                  : t("pluginTool.runNative")}
          </span>
        </Button>
      </div>
    </div>
  );

  return (
    <ToolActionLayout actions={footerActions}>
      {safeMode ? (
        <Alert variant="destructive">
          <IconPlaceholder
            lucide="AlertTriangle"
            hugeicons="Alert02Icon"
            remixicon="RiAlertLine"
            aria-hidden="true"
          />
          <AlertTitle>{t("marketplace.safeModeTitle")}</AlertTitle>
          <AlertDescription>{t("marketplace.safeModeDesc")}</AlertDescription>
        </Alert>
      ) : null}

      {activeCommand && activeCommand.execution === "native" ? (
        <Alert>
          <IconPlaceholder
            lucide="AlertTriangle"
            hugeicons="Alert02Icon"
            remixicon="RiAlertLine"
            aria-hidden="true"
          />
          <AlertTitle>{t("pluginTool.nativeNoticeTitle")}</AlertTitle>
          <AlertDescription>{t("pluginTool.nativeNoticeDesc")}</AlertDescription>
        </Alert>
      ) : null}

      {webuiSurface ? (
        <Tabs
          value={surfaceTab}
          onValueChange={(v) => setSurfaceTab(v === "command" ? "command" : "webui")}
          className="space-y-3"
        >
          <TabsList>
            <TabsTrigger value="webui">{t("pluginTool.tabWebui")}</TabsTrigger>
            {commands.length > 0 ? (
              <TabsTrigger value="command">{t("pluginTool.tabCommand")}</TabsTrigger>
            ) : null}
          </TabsList>
          <TabsContent value="webui" forceMount className="mt-0 data-[state=inactive]:hidden">
            <WebUiPluginFrame
              pluginId={record.pluginId}
              surfaceId={webuiSurface.id}
              bridgeAvailable={bridgeAvailable}
              safeMode={safeMode}
            />
          </TabsContent>
          {commands.length > 0 ? (
            <TabsContent
              value="command"
              forceMount
              className="mt-0 space-y-3 data-[state=inactive]:hidden"
            >
              <Card size="sm">
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-1.5">
                    <span>{title}</span>
                    <Badge variant="outline">v{record.version}</Badge>
                    <Badge variant="secondary">{activeCommand?.runtime ?? "plugin"}</Badge>
                    <Badge variant={isManaged ? "secondary" : "destructive"}>
                      {isManaged ? t("pluginTool.managedBadge") : t("pluginTool.nativeBadge")}
                    </Badge>
                  </CardTitle>
                  {desc ? <CardDescription>{desc}</CardDescription> : null}
                </CardHeader>
                <CardContent className="space-y-3">
                  {commands.length > 1 ? (
                    <Field>
                      <FieldLabel>{t("pluginTool.commandSelect")}</FieldLabel>
                      <Select value={activeCommand?.id ?? ""} onValueChange={setSelectedCommandId}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {commands.map((cmd) => (
                            <SelectItem key={cmd.id} value={cmd.id}>
                              {resolvePluginText(cmd.title, i18n.language, cmd.id)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  ) : null}

                  {loadingForm ? (
                    <p className="text-xs text-muted-foreground">{t("pluginTool.loadingForm")}</p>
                  ) : formSpec ? (
                    <DeclarativeFormRenderer
                      spec={formSpec}
                      values={formValues}
                      disabled={running || safeMode}
                      activePickField={activePickField}
                      onStartPick={(f) => void handleStartPick(f)}
                      onCancelPick={() => void handleCancelPick()}
                      onChange={(key, nextVal) =>
                        setFormValues((prev) => ({ ...prev, [key]: nextVal }))
                      }
                    />
                  ) : (
                    <Field>
                      <FieldLabel>{t("pluginTool.jsonArgsLabel")}</FieldLabel>
                      <Textarea
                        rows={4}
                        className="font-mono text-xs"
                        value={rawArgsText}
                        disabled={running || safeMode}
                        onChange={(e) => setRawArgsText(e.target.value)}
                      />
                    </Field>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          ) : null}
        </Tabs>
      ) : (
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-1.5">
            <span>{title}</span>
            <Badge variant="outline">v{record.version}</Badge>
            <Badge variant="secondary">{activeCommand?.runtime ?? "plugin"}</Badge>
            <Badge variant={isManaged ? "secondary" : "destructive"}>
              {isManaged ? t("pluginTool.managedBadge") : t("pluginTool.nativeBadge")}
            </Badge>
          </CardTitle>
          {desc ? <CardDescription>{desc}</CardDescription> : null}
        </CardHeader>
        <CardContent className="space-y-3">
          {commands.length > 1 ? (
            <Field>
              <FieldLabel>{t("pluginTool.commandSelect")}</FieldLabel>
              <Select value={activeCommand?.id ?? ""} onValueChange={setSelectedCommandId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {commands.map((cmd) => (
                    <SelectItem key={cmd.id} value={cmd.id}>
                      {resolvePluginText(cmd.title, i18n.language, cmd.id)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : null}

          {loadingForm ? (
            <p className="text-xs text-muted-foreground">{t("pluginTool.loadingForm")}</p>
          ) : formSpec ? (
            <DeclarativeFormRenderer
              spec={formSpec}
              values={formValues}
              disabled={running || safeMode}
              activePickField={activePickField}
              onStartPick={(f) => void handleStartPick(f)}
              onCancelPick={() => void handleCancelPick()}
              onChange={(key, nextVal) =>
                setFormValues((prev) => ({ ...prev, [key]: nextVal }))
              }
            />
          ) : (
            <Field>
              <FieldLabel>{t("pluginTool.jsonArgsLabel")}</FieldLabel>
              <Textarea
                rows={4}
                className="font-mono text-xs"
                value={rawArgsText}
                disabled={running || safeMode}
                onChange={(e) => setRawArgsText(e.target.value)}
              />
            </Field>
          )}
        </CardContent>
      </Card>
      )}

      {lastApplyResult ? (
        <Alert variant={lastApplyResult.status === "committed" ? "default" : "destructive"}>
          <AlertTitle>
            {t("pluginTool.applyResultTitle", { status: lastApplyResult.status })}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {t("pluginTool.applyResultSummary", {
              applied: lastApplyResult.appliedCount,
              failed: lastApplyResult.failedCount,
            })}
            {lastApplyResult.backupPath ? ` · Backup: ${lastApplyResult.backupPath}` : ""}
          </AlertDescription>
        </Alert>
      ) : null}

      {lastPlan ? (
        <DeclarativeResultViews
          views={formSpec?.resultViews ?? []}
          report={lastPlan.report}
          previewRows={lastPlan.previewRows}
          logs={lastPlan.logs}
          onHighlightKeys={(keys) => void handleHighlightKeys(keys)}
        />
      ) : null}

      {nativeReport ? (
        <DeclarativeResultViews
          views={formSpec?.resultViews ?? []}
          report={nativeReport}
          previewRows={[]}
          logs={[]}
        />
      ) : null}

      <PlanPreviewDialog
        plan={pendingPlan}
        applying={applying}
        onClose={() => void handleDiscardPlan()}
        onConfirmApply={(plan) => void handleConfirmApply(plan)}
        onReplan={() => {
          void handleDiscardPlan();
          void handleRunOrPlan();
        }}
      />
    </ToolActionLayout>
  );
});

PluginToolView.displayName = "PluginToolView";
