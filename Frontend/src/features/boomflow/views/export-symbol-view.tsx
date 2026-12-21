import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { ScrollArea } from "@/components/ui/scroll-area";
import { toast } from "sonner";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import { cn } from "@/lib/utils";

export function ExportSymbolView() {
  const { t } = useTranslation("export-symbol");
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const pickDirectory = useAppStore((s) => s.pickDirectory);
  const runToolAction = useToolAction();

  const [symbols, setSymbols] = useState<string[]>([]);
  const [selectedSymbols, setSelectedSymbols] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);

  const mountedRef = useRef(true);
  const loadingRef = useRef(false);

  const isInteractionLocked = busy || !bridgeAvailable;

  const loadSymbols = useCallback(async () => {
    if (loadingRef.current) return;
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    loadingRef.current = true;
    setLoading(true);
    const result = await runToolAction(() => boomflowApi.getSymbolList());
    if (!mountedRef.current) return;
    if (result.ok) {
      const symbolList = Array.isArray(result.data) ? result.data : [];
      setSymbols(symbolList);
      if (symbolList.length === 0) toast.warning(t("noSymbolsFound"));
    } else {
      toast.error(t("failedToLoadSymbols"), {
        description: result.error.message
      });
    }
    loadingRef.current = false;
    setLoading(false);
  }, [bridgeAvailable, runToolAction, t]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleToggleSymbol = useCallback((symbol: string, checked: boolean) => {
    setSelectedSymbols((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(symbol);
      } else {
        next.delete(symbol);
      }
      return next;
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    setSelectedSymbols(new Set(symbols));
  }, [symbols]);

  const handleDeselectAll = useCallback(() => {
    setSelectedSymbols(new Set());
  }, []);

  const handleExport = useCallback(async () => {
    if (selectedSymbols.size === 0) {
      toast.error(t("pleaseSelectSymbol"));
      return;
    }

    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }

    const outputDir = await pickDirectory();
    if (!outputDir) {
      return;
    }

    toast.info(t("exportingSymbols", { count: selectedSymbols.size }));
    setLoading(true);
    const result = await runToolAction(() => boomflowApi.exportSymbols({
      symbols: Array.from(selectedSymbols),
      outputDir
    }));
    if (mountedRef.current) {
      if (result.ok) {
      toast.success(t("exportedSymbols", { count: selectedSymbols.size }), { description: outputDir });
      } else {
      toast.error(t("failedToExportSymbols"), {
          description: result.error.message || t("checkAllegroAndLogs")
      });
      }
      setLoading(false);
    }
  }, [bridgeAvailable, selectedSymbols, pickDirectory, runToolAction, t]);

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-4">
      <Card className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        <CardHeader className="shrink-0">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <CardTitle>{t("symbolList")}</CardTitle>
              <CardDescription>{t("symbolListDescription")}</CardDescription>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={loadSymbols}
              disabled={isInteractionLocked || loading}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", loading && "animate-spin")}
              />
              {symbols.length ? t("refresh") : t("loadSymbols")}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
          {symbols.length > 0 && (
            <div className="flex shrink-0 flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={handleSelectAll}
                disabled={isInteractionLocked}
              >
                {t("selectAll")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={handleDeselectAll}
                disabled={isInteractionLocked || selectedSymbols.size === 0}
              >
                {t("deselectAll")}
              </Button>
            </div>
          )}

          <div className={cn("flex min-h-[240px] flex-1 flex-col overflow-hidden border", SHADCN_PANEL_RADIUS)}>
            <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
              {loading ? (
                <div className="flex h-full items-center justify-center p-8 text-muted-foreground">
                  <p>{t("loadingSymbols")}</p>
                </div>
              ) : symbols.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground">
                  <IconPlaceholder lucide="Package" hugeicons="PackageIcon" remixicon="RiArchiveLine" />
                  <p>{t("clickLoadSymbols")}</p>
                  <p className="text-sm">{t("queryCurrentDesign")}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-1"
                    onClick={loadSymbols}
                    disabled={isInteractionLocked || loading}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRefreshLine"
                      className={cn("size-3.5", loading && "animate-spin")}
                    />
                    {t("loadSymbols")}
                  </Button>
                </div>
              ) : (
                <div className="space-y-1 p-4">
                  {symbols.map((symbol) => (
                    <div
                      key={symbol}
                      className={cn("flex items-center space-x-2 p-2 hover:bg-muted", SHADCN_CONTROL_RADIUS)}
                    >
                      <Checkbox
                        id={`symbol-${symbol}`}
                        checked={selectedSymbols.has(symbol)}
                        onCheckedChange={(checked) =>
                          handleToggleSymbol(symbol, checked === true)
                        }
                        disabled={isInteractionLocked}
                      />
                      <label
                        htmlFor={`symbol-${symbol}`}
                        className="flex-1 cursor-pointer text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                      >
                        {symbol}
                      </label>
                    </div>
                  ))}
                </div>
              )}
            </ScrollArea>
          </div>

          <div className={cn("flex items-center justify-between bg-muted p-3", SHADCN_ITEM_RADIUS)}>
            <span className="text-sm font-medium">
              {t("selectedCount", { selected: selectedSymbols.size, total: symbols.length })}
            </span>
            <Button
              onClick={handleExport}
              disabled={isInteractionLocked || selectedSymbols.size === 0 || loading}
            >
              <IconPlaceholder lucide="Download" hugeicons="Download01Icon" remixicon="RiDownloadLine" />
              {t("exportSelected")}
            </Button>
          </div>

          {!bridgeAvailable && (
            <p className="text-center text-sm text-muted-foreground">
              {t("bridgeNotAvailable")}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
