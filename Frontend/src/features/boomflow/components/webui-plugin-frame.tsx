import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  boomflowApi,
  type PluginLogEntryDto,
  type WebUiMountDto,
} from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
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
}

export function WebUiPluginFrame({
  pluginId,
  surfaceId,
  bridgeAvailable,
  safeMode,
}: WebUiPluginFrameProps) {
  const { t } = useTranslation(["home"]);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activeMountRef = useRef<WebUiMountDto | null>(null);

  const [mount, setMount] = useState<WebUiMountDto | null>(null);
  const [mounting, setMounting] = useState(() => bridgeAvailable && !safeMode);
  const [mountError, setMountError] = useState<string | null>(null);
  const [handshakeReady, setHandshakeReady] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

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
      },
      "*"
    );
  }, []);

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

        void boomflowApi
          .pluginWebuiRpc({
            sessionNonce: currentMount.sessionNonce,
            channelToken: currentMount.channelToken,
            mountGeneration: currentMount.mountGeneration,
            method,
            params: data.params,
          })
          .then((result) => {
            if (activeMountRef.current?.sessionNonce !== currentMount.sessionNonce) return;
            frameWin.postMessage(
              {
                type: "bf:rpc:resp",
                reqId,
                channelToken: currentMount.channelToken,
                mountGeneration: currentMount.mountGeneration,
                ok: true,
                result,
              },
              "*"
            );
            if (method === "bf.log" && logsOpen) {
              void loadLogs();
            }
          })
          .catch((err) => {
            if (activeMountRef.current?.sessionNonce !== currentMount.sessionNonce) return;
            const meta = resolveError(err, "WebUI RPC failed");
            frameWin.postMessage(
              {
                type: "bf:rpc:resp",
                reqId,
                channelToken: currentMount.channelToken,
                mountGeneration: currentMount.mountGeneration,
                ok: false,
                error: {
                  code: meta.code || "WEBUI_RPC_ERROR",
                  message: meta.message,
                  detail: meta.detail,
                },
              },
              "*"
            );
          });
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [loadLogs, logsOpen, sendInitToFrame, sendThemeToFrame]);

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

  return (
    <div className="space-y-2.5">
      {/* Compact sm-tier WebUI toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{t("pluginTool.webuiIsolatedBadge")}</Badge>
          <Badge variant={handshakeReady ? "secondary" : "outline"}>
            {handshakeReady ? t("pluginTool.webuiConnected") : t("pluginTool.webuiLoading")}
          </Badge>
          {activeMount ? (
            <Badge variant="outline" className="font-mono text-[10px]">
              gen #{activeMount.mountGeneration}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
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
      </div>

      {mountError ? (
        <Alert variant="destructive">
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
            "w-full border border-border bg-card",
            SHADCN_PANEL_RADIUS
          )}
        >
          <iframe
            ref={iframeRef}
            key={activeMount.sessionNonce}
            title={`${activeMount.pluginId} (${activeMount.surfaceId})`}
            src={activeMount.entryUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            onLoad={() => sendInitToFrame(activeMount)}
            className="block h-[540px] w-full border-0 bg-background"
          />
        </div>
      ) : (
        <div
          className={cn(
            "flex h-48 items-center justify-center border border-border bg-muted/30 text-xs text-muted-foreground",
            SHADCN_PANEL_RADIUS
          )}
        >
          {mounting ? t("pluginTool.webuiMounting") : t("pluginTool.webuiUnavailable")}
        </div>
      )}

      {/* Per-plugin isolated log drawer */}
      <Collapsible
        open={logsOpen}
        onOpenChange={(open) => {
          setLogsOpen(open);
          if (open) {
            void loadLogs();
          }
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <CollapsibleTrigger asChild>
            <Button type="button" size="sm" variant="ghost">
              <IconPlaceholder
                lucide="Terminal"
                hugeicons="ComputerTerminal01Icon"
                remixicon="RiTerminalBoxLine"
                aria-hidden="true"
              />
              <span>{t("pluginTool.webuiLogsToggle", { count: logs.length })}</span>
            </Button>
          </CollapsibleTrigger>
          {logsOpen ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadLogs()}
            >
              {t("pluginTool.webuiRefreshLogs")}
            </Button>
          ) : null}
        </div>
        <CollapsibleContent className="pt-2">
          <ScrollArea
            viewportClassName="max-h-40 [&>div]:!block"
            className={cn("border border-border bg-muted/20", SHADCN_PANEL_RADIUS)}
          >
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
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
