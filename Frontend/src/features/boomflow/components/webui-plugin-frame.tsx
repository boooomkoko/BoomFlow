import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  boomflowApi,
  type PluginLogEntryDto,
  type PluginPlanDto,
  type WebUiDialogFilterDto,
  type WebUiMountDto,
} from "@/features/boomflow/api/boomflow-api";
import { PlanPreviewDialog } from "@/features/boomflow/components/plan-preview-dialog";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import { resolveError } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

const SYNCED_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--border",
  "--input",
  "--ring",
  "--radius",
] as const;

interface ThemeSnapshot {
  mode: "dark" | "light";
  styleClass: string;
  vars: Record<string, string>;
}

function captureHostThemeSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { mode: "light", styleClass: "style-nova", vars: {} };
  }
  const root = document.documentElement;
  const computed = window.getComputedStyle(root);
  const mode: "dark" | "light" = root.classList.contains("dark") ? "dark" : "light";
  const styleClass =
    Array.from(root.classList).find((cls) => cls.startsWith("style-")) ?? "style-nova";
  const vars: Record<string, string> = {};
  for (const name of SYNCED_CSS_VARS) {
    const val = computed.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  return { mode, styleClass, vars };
}

interface WebUiPluginFrameProps {
  pluginId: string;
  surfaceId?: string;
  bridgeAvailable: boolean;
  safeMode: boolean;
  /** Stretch iframe to fill remaining viewport height (defaults to true; removes fixed 540px ceiling). */
  flexFill?: boolean;
  /** Optional portal host in parent header so TabsList and WebUI controls share a single compact row. Pass `undefined` to render inline, `null` while portal ref is mounting. */
  toolbarPortalContainer?: HTMLElement | null;
  /** Whether the WebUI tab is currently active (controls portal visibility while keeping iframe mounted). */
  active?: boolean;
  /** Non-empty when plugin was mounted from a local development folder (enables 1-click hot reload). */
  devSourceDir?: string | null;
  /** Optional callback triggered after a local dev reload updates plugin metadata. */
  onDevReloaded?: () => void;
}

interface PendingWebUiApply {
  plan: PluginPlanDto;
  reqId: string;
  operationId?: string;
  mount: WebUiMountDto;
}

interface ActiveHotkeySummary {
  active: boolean;
  paused: boolean;
  boundCount: number;
  bindings: Array<{ action: string; shortcut: string; label?: string }>;
}

function parseHotkeySummary(raw: unknown): ActiveHotkeySummary | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const boundCount = typeof obj.boundCount === "number" ? obj.boundCount : 0;
  const bindings = Array.isArray(obj.bindings)
    ? obj.bindings
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
        .map((b) => ({
          action: typeof b.action === "string" ? b.action : "",
          shortcut: typeof b.shortcut === "string" ? b.shortcut : "",
          label: typeof b.label === "string" && b.label.trim() ? b.label.trim() : undefined,
        }))
        .filter((b) => Boolean(b.action && b.shortcut))
    : [];
  return {
    active: Boolean(obj.active),
    paused: Boolean(obj.paused),
    boundCount: boundCount > 0 ? boundCount : bindings.length,
    bindings,
  };
}

function sanitizeToastString(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
}

function normalizeDialogFilters(raw: unknown): WebUiDialogFilterDto[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WebUiDialogFilterDto[] = [];
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 64) : "";
    const exts = Array.isArray(obj.extensions)
      ? obj.extensions
          .filter((e): e is string => typeof e === "string")
          .map((e) => e.trim().replace(/^\./, ""))
          .filter((e) => /^[A-Za-z0-9_-]{1,16}$/.test(e))
          .slice(0, 24)
      : [];
    if (name && exts.length > 0) {
      out.push({ name, extensions: exts });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function WebUiPluginFrame({
  pluginId,
  surfaceId,
  bridgeAvailable,
  safeMode,
  flexFill = true,
  toolbarPortalContainer,
  active = true,
  devSourceDir,
  onDevReloaded,
}: WebUiPluginFrameProps) {
  const { t, i18n } = useTranslation(["home", "common"]);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const localeRef = useRef(i18n.language);
  localeRef.current = i18n.language;

  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);
  const allegroDesignName =
    bridgeStatus?.sessions?.find((s) =>
      bridgeStatus.selectedPort ? s.port === bridgeStatus.selectedPort : true
    )?.designName ?? "";
  const edaContextRef = useRef({
    allegroReady: Boolean(bridgeStatus?.bridgeReady),
    captureReady: Boolean(captureBridgeStatus?.bridgeReady),
    allegroDesign: allegroDesignName,
    captureDesign: captureBridgeStatus?.selectedDesign ?? "",
  });
  edaContextRef.current = {
    allegroReady: Boolean(bridgeStatus?.bridgeReady),
    captureReady: Boolean(captureBridgeStatus?.bridgeReady),
    allegroDesign: allegroDesignName,
    captureDesign: captureBridgeStatus?.selectedDesign ?? "",
  };

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activeMountRef = useRef<WebUiMountDto | null>(null);

  const [mount, setMount] = useState<WebUiMountDto | null>(null);
  const [mounting, setMounting] = useState(() => bridgeAvailable && !safeMode);
  const [mountError, setMountError] = useState<string | null>(null);
  const [handshakeReady, setHandshakeReady] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [devReloading, setDevReloading] = useState(false);

  const [pendingApply, setPendingApply] = useState<PendingWebUiApply | null>(null);
  const [applyingPlan, setApplyingPlan] = useState(false);
  const [hotkeySummary, setHotkeySummary] = useState<ActiveHotkeySummary | null>(null);

  const activeMount = bridgeAvailable && !safeMode ? mount : null;

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<PluginLogEntryDto[]>([]);

  const loadLogs = useCallback(async () => {
    if (!bridgeAvailable) return;
    try {
      const entries = await boomflowApi.pluginGetLogs({ pluginId });
      setLogs(entries);
    } catch {
      // Ignore transient log poll errors
    }
  }, [bridgeAvailable, pluginId]);

  const sendThemeToFrame = useCallback((targetMount: WebUiMountDto | null) => {
    const frameWin = iframeRef.current?.contentWindow;
    if (!frameWin || !targetMount) return;
    frameWin.postMessage(
      {
        type: "bf:theme",
        channelToken: targetMount.channelToken,
        mountGeneration: targetMount.mountGeneration,
        theme: captureHostThemeSnapshot(),
      },
      "*"
    );
  }, []);

  const sendInitToFrame = useCallback((targetMount: WebUiMountDto | null) => {
    const frameWin = iframeRef.current?.contentWindow;
    if (!frameWin || !targetMount) return;
    frameWin.postMessage(
      {
        type: "bf:init",
        channelToken: targetMount.channelToken,
        mountGeneration: targetMount.mountGeneration,
        pluginId: targetMount.pluginId,
        pluginVersion: targetMount.pluginVersion,
        surfaceId: targetMount.surfaceId,
        theme: captureHostThemeSnapshot(),
        locale: localeRef.current,
        edaContext: edaContextRef.current,
      },
      "*"
    );
  }, []);

  const postRpcOk = useCallback(
    (targetMount: WebUiMountDto, reqId: string, result: unknown) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || activeMountRef.current?.sessionNonce !== targetMount.sessionNonce) return;
      frameWin.postMessage(
        {
          type: "bf:rpc:resp",
          reqId,
          channelToken: targetMount.channelToken,
          mountGeneration: targetMount.mountGeneration,
          ok: true,
          result,
        },
        "*"
      );
    },
    []
  );

  const postRpcErr = useCallback(
    (targetMount: WebUiMountDto, reqId: string, err: unknown, fallback = "WebUI RPC failed") => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || activeMountRef.current?.sessionNonce !== targetMount.sessionNonce) return;
      const meta = resolveError(err, fallback);
      frameWin.postMessage(
        {
          type: "bf:rpc:resp",
          reqId,
          channelToken: targetMount.channelToken,
          mountGeneration: targetMount.mountGeneration,
          ok: false,
          error: {
            code: meta.code || "WEBUI_RPC_ERROR",
            message: meta.message,
            detail: meta.detail,
          },
        },
        "*"
      );
    },
    []
  );

  // Mount & cleanly unmount bfplugin:// session (deferred past first paint)
  useEffect(() => {
    if (!bridgeAvailable || safeMode) {
      activeMountRef.current = null;
      return;
    }

    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      setMounting(true);
      setMountError(null);
      setHandshakeReady(false);
      setHotkeySummary(null);

      void boomflowApi
        .pluginWebuiMount({ pluginId, surfaceId })
        .then((nextMount) => {
          if (cancelled) {
            void boomflowApi.pluginWebuiUnmount({ sessionNonce: nextMount.sessionNonce });
            return;
          }
          activeMountRef.current = nextMount;
          setMount(nextMount);
        })
        .catch((err) => {
          if (!cancelled) {
            const meta = resolveError(err, tRef.current("pluginTool.webuiMountFailed"));
            setMountError(meta.detail ? `${meta.message} (${meta.detail})` : meta.message);
          }
        })
        .finally(() => {
          if (!cancelled) setMounting(false);
        });
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      const current = activeMountRef.current;
      activeMountRef.current = null;
      if (current) {
        void boomflowApi.pluginWebuiUnmount({ sessionNonce: current.sessionNonce }).catch(() => {
          // Ignore unmount cleanup failure
        });
      }
    };
  }, [bridgeAvailable, pluginId, surfaceId, safeMode, reloadNonce]);

  // Strict postMessage RPC bridge (validates event.source, channelToken, and mountGeneration)
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const currentMount = activeMountRef.current;
      const frameWin = iframeRef.current?.contentWindow;
      if (!currentMount || !frameWin || event.source !== frameWin) {
        return;
      }

      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;

      if (data.type === "bf:request-init") {
        sendInitToFrame(currentMount);
        return;
      }

      if (
        data.channelToken !== currentMount.channelToken ||
        data.mountGeneration !== currentMount.mountGeneration
      ) {
        return;
      }

      if (data.type === "bf:ready") {
        setHandshakeReady(true);
        sendThemeToFrame(currentMount);
        return;
      }

      if (data.type === "bf:rpc") {
        const reqId = typeof data.reqId === "string" ? data.reqId : "";
        const method = typeof data.method === "string" ? data.method : "";
        if (!reqId || !method) return;
        const rawParams =
          data.params && typeof data.params === "object"
            ? (data.params as Record<string, unknown>)
            : {};

        // 1. Host-rendered native toast notification (`bf.ui.toast`)
        if (method === "bf.ui.toast") {
          const level = typeof rawParams.level === "string" ? rawParams.level.toLowerCase() : "info";
          const message = sanitizeToastString(rawParams.message, 300);
          const description = sanitizeToastString(rawParams.description, 400);
          if (!message) {
            postRpcErr(currentMount, reqId, {
              code: "WEBUI_RPC_INVALID_PARAMS",
              message: "bf.ui.toast requires a non-empty 'message'.",
            });
            return;
          }
          const opts = description ? { description } : undefined;
          if (level === "success") toast.success(message, opts);
          else if (level === "warning" || level === "warn") toast.warning(message, opts);
          else if (level === "error") toast.error(message, opts);
          else toast.info(message, opts);
          postRpcOk(currentMount, reqId, { shown: true });
          return;
        }

        // 2. Host-mediated native Open File dialog (`bf.dialog.openFile`)
        if (method === "bf.dialog.openFile") {
          const title = sanitizeToastString(rawParams.title, 120) || undefined;
          const multiple = Boolean(rawParams.multiple);
          const filters = normalizeDialogFilters(rawParams.filters);
          const readContent = rawParams.readContent !== false;
          const encoding = typeof rawParams.encoding === "string" ? rawParams.encoding : "utf8";

          void boomflowApi
            .pickWebuiOpenFiles({ title, multiple, filters })
            .then(async (paths) => {
              if (!paths || paths.length === 0) {
                postRpcOk(currentMount, reqId, { canceled: true, files: [] });
                return;
              }
              const res = await boomflowApi.pluginWebuiReadPickedFiles({
                sessionNonce: currentMount.sessionNonce,
                channelToken: currentMount.channelToken,
                mountGeneration: currentMount.mountGeneration,
                paths,
                readContent,
                encoding,
              });
              postRpcOk(currentMount, reqId, res);
            })
            .catch((err) => postRpcErr(currentMount, reqId, err, "bf.dialog.openFile failed"));
          return;
        }

        // 3. Host-mediated native Save File dialog (`bf.dialog.saveFile`)
        if (method === "bf.dialog.saveFile") {
          const title = sanitizeToastString(rawParams.title, 120) || undefined;
          const defaultName = sanitizeToastString(rawParams.defaultName, 160) || undefined;
          const filters = normalizeDialogFilters(rawParams.filters);
          const content = typeof rawParams.content === "string" ? rawParams.content : null;
          const encoding = typeof rawParams.encoding === "string" ? rawParams.encoding : "utf8";
          if (content === null) {
            postRpcErr(currentMount, reqId, {
              code: "WEBUI_RPC_INVALID_PARAMS",
              message: "bf.dialog.saveFile requires a string 'content' parameter.",
            });
            return;
          }

          void boomflowApi
            .pickWebuiSaveFile({ title, defaultName, filters })
            .then(async (path) => {
              if (!path) {
                postRpcOk(currentMount, reqId, {
                  canceled: true,
                  path: null,
                  bytesWritten: 0,
                });
                return;
              }
              const res = await boomflowApi.pluginWebuiSaveDialogFile({
                sessionNonce: currentMount.sessionNonce,
                channelToken: currentMount.channelToken,
                mountGeneration: currentMount.mountGeneration,
                path,
                content,
                encoding,
              });
              postRpcOk(currentMount, reqId, res);
            })
            .catch((err) => postRpcErr(currentMount, reqId, err, "bf.dialog.saveFile failed"));
          return;
        }

        // 4. Host-mediated `Plan -> Preview -> Apply` (`bf.command.requestApply`)
        if (method === "bf.command.requestApply") {
          const planId = typeof rawParams.planId === "string" ? rawParams.planId.trim() : "";
          const operationId =
            typeof rawParams.operationId === "string" && rawParams.operationId.trim()
              ? rawParams.operationId.trim()
              : undefined;
          if (!planId) {
            postRpcErr(currentMount, reqId, {
              code: "WEBUI_RPC_INVALID_PARAMS",
              message: "bf.command.requestApply requires a non-empty 'planId'.",
            });
            return;
          }

          void boomflowApi
            .pluginWebuiRpc({
              sessionNonce: currentMount.sessionNonce,
              channelToken: currentMount.channelToken,
              mountGeneration: currentMount.mountGeneration,
              method: "bf.command.getPlan",
              params: { planId },
            })
            .then(async (planUnknown) => {
              const plan = planUnknown as PluginPlanDto;
              if (!plan.hasWrites) {
                const applied = await boomflowApi.pluginApplyPlan({
                  planId: plan.planId,
                  confirmPlanDigest: plan.mutationDigest,
                  operationId,
                });
                postRpcOk(currentMount, reqId, {
                  approved: true,
                  status: applied.status,
                  result: applied,
                });
                return;
              }
              // Write-bearing plan MUST be confirmed interactively in host PlanPreviewDialog
              setPendingApply({
                plan,
                reqId,
                operationId,
                mount: currentMount,
              });
            })
            .catch((err) =>
              postRpcErr(currentMount, reqId, err, "bf.command.requestApply failed")
            );
          return;
        }

        // 5. All other allowlisted `bf.*` RPCs route directly to Rust `handle_webui_rpc`
        void boomflowApi
          .pluginWebuiRpc({
            sessionNonce: currentMount.sessionNonce,
            channelToken: currentMount.channelToken,
            mountGeneration: currentMount.mountGeneration,
            method,
            params: data.params,
          })
          .then((result) => {
            if (method === "bf.host.info" && result && typeof result === "object") {
              postRpcOk(currentMount, reqId, {
                ...(result as Record<string, unknown>),
                locale: localeRef.current,
              });
            } else {
              postRpcOk(currentMount, reqId, result);
            }
            if (method === "bf.log" && logsOpen) {
              void loadLogs();
            }
            if (
              method === "bf.hotkey.sync" ||
              method === "bf.hotkey.clear" ||
              method === "bf.hotkey.setPaused" ||
              method === "bf.hotkey.status"
            ) {
              setHotkeySummary(parseHotkeySummary(result));
            }
          })
          .catch((err) => {
            postRpcErr(currentMount, reqId, err, "WebUI RPC failed");
          });
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [loadLogs, logsOpen, postRpcErr, postRpcOk, sendInitToFrame, sendThemeToFrame]);

  // Push live locale changes into WebUI iframe
  useEffect(() => {
    const currentMount = activeMountRef.current;
    const frameWin = iframeRef.current?.contentWindow;
    if (!currentMount || !frameWin || !handshakeReady) return;
    frameWin.postMessage(
      {
        type: "bf:locale",
        channelToken: currentMount.channelToken,
        mountGeneration: currentMount.mountGeneration,
        locale: i18n.language,
      },
      "*"
    );
  }, [handshakeReady, i18n.language]);

  // Push live EDA connection/context snapshots into WebUI iframe
  useEffect(() => {
    const currentMount = activeMountRef.current;
    const frameWin = iframeRef.current?.contentWindow;
    if (!currentMount || !frameWin || !handshakeReady) return;
    frameWin.postMessage(
      {
        type: "bf:eda:event",
        channelToken: currentMount.channelToken,
        mountGeneration: currentMount.mountGeneration,
        event: {
          host: "host",
          event: "eda.context.changed",
          ts: Date.now(),
          payload: {
            allegroReady: Boolean(bridgeStatus?.bridgeReady),
            captureReady: Boolean(captureBridgeStatus?.bridgeReady),
            allegroDesign: allegroDesignName,
            captureDesign: captureBridgeStatus?.selectedDesign ?? "",
          },
        },
      },
      "*"
    );
  }, [
    allegroDesignName,
    bridgeStatus?.bridgeReady,
    captureBridgeStatus?.bridgeReady,
    captureBridgeStatus?.selectedDesign,
    handshakeReady,
  ]);

  // Forward live Allegro / Capture bridge events & validated canvas pick events into WebUI iframe
  useEffect(() => {
    if (!bridgeAvailable || !activeMount) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const pushBridgeEvent = (host: "allegro" | "capture", raw: Record<string, unknown>) => {
      const currentMount = activeMountRef.current;
      const frameWin = iframeRef.current?.contentWindow;
      if (!currentMount || !frameWin) return;
      frameWin.postMessage(
        {
          type: "bf:eda:event",
          channelToken: currentMount.channelToken,
          mountGeneration: currentMount.mountGeneration,
          event: {
            host,
            event: typeof raw.event === "string" ? raw.event : `${host}.event`,
            ts: typeof raw.ts === "number" ? raw.ts : Date.now(),
            instanceId: typeof raw.instanceId === "string" ? raw.instanceId : "",
            payload: raw.payload ?? {},
          },
        },
        "*"
      );
    };

    void Promise.all([
      listen<Record<string, unknown>>("bridge://allegro-event", (ev) => {
        if (!disposed && ev.payload) pushBridgeEvent("allegro", ev.payload);
      }),
      listen<Record<string, unknown>>("bridge://capture-event", (ev) => {
        if (!disposed && ev.payload) pushBridgeEvent("capture", ev.payload);
      }),
      listen<Record<string, unknown>>("plugin://pick-event", (ev) => {
        if (disposed || !ev.payload) return;
        const currentMount = activeMountRef.current;
        const frameWin = iframeRef.current?.contentWindow;
        if (!currentMount || !frameWin) return;
        if (ev.payload.pluginId !== currentMount.pluginId) return;
        frameWin.postMessage(
          {
            type: "bf:pick:event",
            channelToken: currentMount.channelToken,
            mountGeneration: currentMount.mountGeneration,
            pick: ev.payload,
          },
          "*"
        );
      }),
      listen<Record<string, unknown>>("plugin://hotkey-event", (ev) => {
        if (disposed || !ev.payload) return;
        const currentMount = activeMountRef.current;
        const frameWin = iframeRef.current?.contentWindow;
        if (!currentMount || !frameWin) return;
        if (
          ev.payload.sessionNonce !== currentMount.sessionNonce ||
          ev.payload.pluginId !== currentMount.pluginId
        ) {
          return;
        }
        frameWin.postMessage(
          {
            type: "bf:hotkey:event",
            channelToken: currentMount.channelToken,
            mountGeneration: currentMount.mountGeneration,
            hotkey: {
              action: typeof ev.payload.action === "string" ? ev.payload.action : "",
              shortcut: typeof ev.payload.shortcut === "string" ? ev.payload.shortcut : "",
              source: typeof ev.payload.source === "string" ? ev.payload.source : "cadence",
              ts: typeof ev.payload.ts === "number" ? ev.payload.ts : Date.now(),
            },
          },
          "*"
        );
      }),
    ])
      .then((fns) => {
        if (disposed) {
          for (const fn of fns) fn();
        } else {
          unlisteners.push(...fns);
        }
      })
      .catch(() => {
        // Ignore listener registration errors outside Tauri runtime
      });

    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [activeMount, bridgeAvailable]);

  const handleConfirmPendingApply = useCallback(
    async (plan: PluginPlanDto) => {
      if (!pendingApply) return;
      const target = pendingApply;
      setApplyingPlan(true);
      try {
        const applied = await boomflowApi.pluginApplyPlan({
          planId: plan.planId,
          confirmPlanDigest: plan.mutationDigest,
          operationId: target.operationId,
        });
        setPendingApply(null);
        postRpcOk(target.mount, target.reqId, {
          approved: true,
          status: applied.status,
          result: applied,
        });
        if (applied.status === "committed") {
          toast.success(t("pluginTool.applySuccess", { count: applied.appliedCount }));
        } else {
          toast.warning(`${applied.status}: ${applied.detail}`);
        }
      } catch (err) {
        setPendingApply(null);
        postRpcErr(target.mount, target.reqId, err, t("pluginTool.applyFailed"));
      } finally {
        setApplyingPlan(false);
      }
    },
    [pendingApply, postRpcErr, postRpcOk, t]
  );

  const handleClosePendingApply = useCallback(async () => {
    if (!pendingApply) return;
    const target = pendingApply;
    setPendingApply(null);
    try {
      await boomflowApi.pluginDiscardPlan({ planId: target.plan.planId });
    } catch {
      // Ignore discard cleanup errors
    }
    postRpcOk(target.mount, target.reqId, {
      approved: false,
      status: "cancelled",
      result: null,
    });
  }, [pendingApply, postRpcOk]);

  const handleDevHotReload = useCallback(async () => {
    if (!devSourceDir || devReloading) return;
    setDevReloading(true);
    try {
      const res = await boomflowApi.pluginReloadDevDir({ pluginId });
      onDevReloaded?.();
      if (res.requiresConsent) {
        toast.warning(t("pluginTool.webuiDevReloadConsentNeeded"));
      } else {
        toast.success(t("pluginTool.webuiDevReloadSuccess"));
        setReloadNonce((n) => n + 1);
      }
    } catch (err) {
      const meta = resolveError(err, t("pluginTool.webuiDevReloadFailed"));
      toast.error(meta.detail ? `${meta.message} (${meta.detail})` : meta.message);
    } finally {
      setDevReloading(false);
    }
  }, [devReloading, devSourceDir, onDevReloaded, pluginId, t]);

  // Live 7-theme + dark/light CSS token observer
  useEffect(() => {
    if (!activeMount || typeof document === "undefined") return;
    const observer = new MutationObserver(() => {
      sendThemeToFrame(activeMountRef.current);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    return () => observer.disconnect();
  }, [activeMount, sendThemeToFrame]);

  const toggleLogs = useCallback(() => {
    setLogsOpen((prev) => {
      const next = !prev;
      if (next) {
        void loadLogs();
      }
      return next;
    });
  }, [loadLogs]);

  const sandboxTooltip = activeMount
    ? `${t("pluginTool.webuiIsolatedBadge")} · gen #${activeMount.mountGeneration}`
    : t("pluginTool.webuiIsolatedBadge");

  const hotkeyTooltip =
    hotkeySummary && hotkeySummary.bindings.length > 0
      ? hotkeySummary.bindings
          .map((b) => (b.label ? `${b.label}: ${b.shortcut}` : `${b.action}: ${b.shortcut}`))
          .join(" | ")
      : undefined;

  const toolbarActions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge
        variant="secondary"
        className="hidden xl:inline-flex"
        title={sandboxTooltip}
      >
        {t("pluginTool.webuiIsolatedBadge")}
      </Badge>
      {hotkeySummary && hotkeySummary.boundCount > 0 ? (
        <Badge
          variant={hotkeySummary.active ? "secondary" : "outline"}
          title={hotkeyTooltip}
          className="gap-1.5"
        >
          <IconPlaceholder
            lucide="Keyboard"
            hugeicons="KeyboardIcon"
            remixicon="RiKeyboardLine"
            aria-hidden="true"
            className="size-3 shrink-0"
          />
          <span>
            {t(
              hotkeySummary.paused
                ? "pluginTool.webuiHotkeysPaused"
                : "pluginTool.webuiHotkeysActive",
              { count: hotkeySummary.boundCount }
            )}
          </span>
        </Badge>
      ) : null}
      <Badge
        variant={handshakeReady ? "secondary" : "outline"}
        title={sandboxTooltip}
        className="gap-1.5"
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            handshakeReady ? "bg-emerald-500" : "bg-muted-foreground/50"
          )}
        />
        <span>
          {handshakeReady ? t("pluginTool.webuiConnected") : t("pluginTool.webuiLoading")}
        </span>
      </Badge>
      <Button
        type="button"
        size="sm"
        variant={logsOpen ? "secondary" : "ghost"}
        disabled={!bridgeAvailable}
        aria-expanded={logsOpen}
        onClick={toggleLogs}
        title={t("pluginTool.webuiLogsToggle", { count: logs.length })}
      >
        <IconPlaceholder
          lucide="Terminal"
          hugeicons="ComputerTerminal01Icon"
          remixicon="RiTerminalBoxLine"
          aria-hidden="true"
        />
        <span>{t("pluginTool.webuiLogsShort", { count: logs.length })}</span>
      </Button>
      {devSourceDir ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!bridgeAvailable || mounting || devReloading}
          title={devSourceDir}
          onClick={() => void handleDevHotReload()}
        >
          <IconPlaceholder
            lucide="Zap"
            hugeicons="FlashIcon"
            remixicon="RiFlashlightLine"
            aria-hidden="true"
          />
          <span>{t("pluginTool.webuiDevReload")}</span>
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!bridgeAvailable || mounting}
        onClick={() => setReloadNonce((n) => n + 1)}
      >
        <IconPlaceholder
          lucide="RefreshCw"
          hugeicons="Refresh01Icon"
          remixicon="RiRefreshLine"
          aria-hidden="true"
        />
        <span>{t("pluginTool.webuiReload")}</span>
      </Button>
    </div>
  );

  return (
    <div
      className={cn(
        "flex w-full flex-col gap-2",
        flexFill ? "min-h-0 flex-1" : "min-h-[640px]"
      )}
    >
      {/* Compact sm-tier WebUI toolbar: portaled into parent Tabs bar when shared, or standalone */}
      {toolbarPortalContainer !== undefined ? (
        active && toolbarPortalContainer
          ? createPortal(toolbarActions, toolbarPortalContainer)
          : null
      ) : (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <Badge variant="secondary" title={sandboxTooltip}>
            {t("pluginTool.webuiIsolatedBadge")}
          </Badge>
          {toolbarActions}
        </div>
      )}

      {mountError ? (
        <Alert variant="destructive" className="shrink-0">
          <IconPlaceholder
            lucide="AlertTriangle"
            hugeicons="Alert02Icon"
            remixicon="RiAlertLine"
            aria-hidden="true"
          />
          <AlertTitle>{t("pluginTool.webuiMountFailed")}</AlertTitle>
          <AlertDescription className="text-xs">{mountError}</AlertDescription>
        </Alert>
      ) : activeMount ? (
        <div
          className={cn(
            "flex w-full flex-col overflow-hidden border border-border bg-card",
            flexFill ? "min-h-0 flex-1" : "min-h-[640px] flex-1",
            SHADCN_PANEL_RADIUS
          )}
        >
          <iframe
            ref={iframeRef}
            key={activeMount.sessionNonce}
            aria-label={`${activeMount.pluginId} (${activeMount.surfaceId})`}
            src={activeMount.entryUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            onLoad={() => sendInitToFrame(activeMount)}
            className={cn(
              "block h-full w-full flex-1 border-0 bg-background",
              flexFill ? "min-h-[280px]" : "min-h-[640px]"
            )}
          />
        </div>
      ) : (
        <div
          className={cn(
            "flex min-h-[280px] flex-1 items-center justify-center border border-border bg-muted/30 text-xs text-muted-foreground",
            SHADCN_PANEL_RADIUS
          )}
        >
          {mounting ? t("pluginTool.webuiMounting") : t("pluginTool.webuiUnavailable")}
        </div>
      )}

      {/* Per-plugin isolated log drawer: takes 0px height when closed */}
      {logsOpen ? (
        <div
          className={cn(
            "flex shrink-0 flex-col border border-border bg-muted/20",
            SHADCN_PANEL_RADIUS
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("pluginTool.webuiLogsToggle", { count: logs.length })}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void loadLogs()}
              >
                {t("pluginTool.webuiRefreshLogs")}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={t("common:close")}
                onClick={() => setLogsOpen(false)}
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  aria-hidden="true"
                />
              </Button>
            </div>
          </div>
          <ScrollArea viewportClassName="max-h-40 [&>div]:!block">
            <div className="space-y-1 p-2 font-mono text-[11px]">
              {logs.length === 0 ? (
                <p className="text-muted-foreground">{t("pluginTool.webuiNoLogs")}</p>
              ) : (
                logs.map((entry, idx) => (
                  <div key={`${entry.timestampMs}-${idx}`} className="break-all">
                    <span className="text-muted-foreground">
                      [{entry.level}]
                    </span>{" "}
                    <span>{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          </ScrollArea>
        </div>
      ) : null}

      <PlanPreviewDialog
        plan={pendingApply?.plan ?? null}
        applying={applyingPlan}
        onClose={() => void handleClosePendingApply()}
        onConfirmApply={(plan) => void handleConfirmPendingApply(plan)}
        onReplan={() => void handleClosePendingApply()}
      />
    </div>
  );
}
