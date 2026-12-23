import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { CadencePathWarningBanner } from "@/features/boomflow/components/cadence-path-warning-banner";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useLibraryCreatorStore } from "@/features/boomflow/stores/library-creator-store";
import {
  checkCadencePathSafety,
  formatCadencePathWarning,
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/features/boomflow/store";
import { FootprintPreviewSvg } from "./footprint-preview-svg";
import { SymbolPreviewSvg } from "./symbol-preview-svg";

export function StepPreviewGenerate() {
  const { t, i18n } = useTranslation("library-creator");
  const locale: "zh" | "en" = i18n.language.toLowerCase().startsWith("en") ? "en" : "zh";
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const { pickDirectory } = useAppStore.getState();

  const partName = useLibraryCreatorStore((s) => s.partName);
  const outputDir = useLibraryCreatorStore((s) => s.outputDir);
  const busy = useLibraryCreatorStore((s) => s.busy);
  const generatedFootprintPath = useLibraryCreatorStore((s) => s.generatedFootprintPath);
  const generatedScriptPath = useLibraryCreatorStore((s) => s.generatedScriptPath);
  const generatedSymbolPath = useLibraryCreatorStore((s) => s.generatedSymbolPath);
  const selectedTemplate = useLibraryCreatorStore((s) => s.selectedTemplate);
  const bodyLengthMm = useLibraryCreatorStore((s) => s.bodyLengthMm);
  const bodyWidthMm = useLibraryCreatorStore((s) => s.bodyWidthMm);
  const padLengthMm = useLibraryCreatorStore((s) => s.padLengthMm);
  const padWidthMm = useLibraryCreatorStore((s) => s.padWidthMm);
  const pitchMm = useLibraryCreatorStore((s) => s.pitchMm);
  const padSpacingMm = useLibraryCreatorStore((s) => s.padSpacingMm);
  const pinCount = useLibraryCreatorStore((s) => s.pinCount);
  const hasExposedPad = useLibraryCreatorStore((s) => s.hasExposedPad);
  const exposedPadLengthMm = useLibraryCreatorStore((s) => s.exposedPadLengthMm);
  const exposedPadWidthMm = useLibraryCreatorStore((s) => s.exposedPadWidthMm);
  const pins = useLibraryCreatorStore((s) => s.pins);
  const setPartName = useLibraryCreatorStore((s) => s.setPartName);
  const setOutputDir = useLibraryCreatorStore((s) => s.setOutputDir);
  const generateFootprint = useLibraryCreatorStore((s) => s.generateFootprint);
  const generateSymbol = useLibraryCreatorStore((s) => s.generateSymbol);

  const pinArrangement = selectedTemplate?.pinArrangement ?? "dual";
  const isInteractionLocked = busy || !bridgeAvailable;

  const partNameSafety = useMemo(
    () => checkCadencePathSafety(partName, { allowPathSeparators: false, locale }),
    [partName, locale]
  );
  const outputDirSafety = useMemo(
    () => checkCadencePathSafety(outputDir, { locale }),
    [outputDir, locale]
  );

  const handlePickDir = useCallback(async () => {
    const dir = await pickDirectory();
    if (dir) {
      setOutputDir(dir);
      const safety = checkCadencePathSafety(dir, { locale });
      if (!safety.safe) {
        toast.warning(formatCadencePathWarning(safety, t("outputDirectory"), locale), {
          duration: 6000,
        });
      }
    }
  }, [pickDirectory, setOutputDir, locale, t]);

  return (
    <div className="space-y-4">
      {/* Preview panels */}
      <div className="grid gap-4 sm:grid-cols-2">
        <Card size="sm">
          <CardContent>
            <p className="mb-2 text-xs font-medium text-muted-foreground">{t("footprintPreview")}</p>
            <div className={cn("flex aspect-square items-center justify-center border bg-muted/10", SHADCN_ITEM_RADIUS)}>
              <FootprintPreviewSvg
                bodyLengthMm={bodyLengthMm}
                bodyWidthMm={bodyWidthMm}
                padLengthMm={padLengthMm}
                padWidthMm={padWidthMm}
                pitchMm={pitchMm}
                padSpacingMm={padSpacingMm}
                pinCount={pinCount}
                pinArrangement={pinArrangement}
                hasExposedPad={hasExposedPad}
                exposedPadLengthMm={exposedPadLengthMm}
                exposedPadWidthMm={exposedPadWidthMm}
              />
            </div>
          </CardContent>
        </Card>

        <Card size="sm">
          <CardContent>
            <p className="mb-2 text-xs font-medium text-muted-foreground">{t("symbolPreview")}</p>
            <div className={cn("flex aspect-square items-center justify-center border bg-muted/10", SHADCN_ITEM_RADIUS)}>
              {pins.length > 0 ? (
                <SymbolPreviewSvg pins={pins} partName={partName || undefined} />
              ) : (
                <p className="text-xs text-muted-foreground">{t("noPinsDefined")}</p>
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Part name and output */}
      <div className="space-y-2">
        <Label htmlFor="gen-partname">{t("partName")}</Label>
        <Input
          id="gen-partname"
          placeholder="e.g. CAP_0402_100nF"
          value={partName}
          onChange={(e) => setPartName(e.target.value)}
          className={cn(
            !partNameSafety.safe &&
              "border-amber-500/70 focus-visible:border-amber-500"
          )}
          disabled={busy}
        />
      </div>

      <div className="space-y-2">
        <Label>{t("outputDirectory")}</Label>
        <div className="flex gap-2">
          <Input
            readOnly
            value={outputDir}
            placeholder={t("selectOutputDirectory")}
            className={cn(
              "flex-1",
              !outputDirSafety.safe &&
                "border-amber-500/70 focus-visible:border-amber-500"
            )}
          />
          <Button variant="outline" onClick={handlePickDir} disabled={busy}>
            <IconPlaceholder lucide="FolderOpen" hugeicons="FolderOpenIcon" remixicon="RiFolderOpenLine" />
            {t("browse")}
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">{t("pathRuleHint")}</p>
        <CadencePathWarningBanner
          locale={locale}
          issues={[
            { label: t("partName"), result: partNameSafety },
            { label: t("outputDirectory"), result: outputDirSafety },
          ]}
        />
      </div>

      {/* Status indicators */}
      <div className="flex items-center gap-3 text-sm">
        <span className="flex items-center gap-1.5">
          <span className={`inline-block size-2 rounded-full ${bridgeAvailable ? "bg-emerald-500" : "bg-red-500"}`} />
          {t("bridgeStatus")} {bridgeAvailable ? t("bridgeConnectedStatus") : t("bridgeOfflineStatus")}
        </span>
      </div>

      {!selectedTemplate && (
        <Alert>
          <AlertDescription>
            {t("selectTemplateFirst")}
          </AlertDescription>
        </Alert>
      )}

      {/* Generate buttons */}
      <div className="flex gap-2">
        <Button
          onClick={generateFootprint}
          disabled={isInteractionLocked || !selectedTemplate || !partName.trim() || !outputDir.trim()}
          className="flex-1"
        >
          <IconPlaceholder lucide="Cpu" hugeicons="Cpu" remixicon="RiCpuLine" />
          {t("generateFootprint")}
        </Button>

        <Button
          variant="outline"
          onClick={generateSymbol}
          disabled={busy || !partName.trim() || !outputDir.trim() || pins.length === 0}
          className="flex-1"
        >
          <IconPlaceholder lucide="Component" hugeicons="SchemaIcon" remixicon="RiShapeLine" />
          {t("generateSymbol")}
        </Button>
      </div>

      {/* Generated file paths */}
      {generatedFootprintPath && (
        <Alert>
          <AlertDescription className="space-y-1">
            <div>{t("footprintSaved")} <span className="font-mono text-xs">{generatedFootprintPath}</span></div>
            {generatedScriptPath && (
              <div>{t("footprintScript")} <span className="font-mono text-xs">{generatedScriptPath}</span>
                <p className="text-muted-foreground text-xs mt-1">{t("openPackageDesigner")}</p>
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}
      {generatedSymbolPath && (
        <Alert>
          <AlertDescription className="space-y-1">
            <div>{t("symbolEdif")} <span className="font-mono text-xs">{generatedSymbolPath}</span></div>
            <p className="text-muted-foreground text-xs">{t("importInCapture")}</p>
          </AlertDescription>
        </Alert>
      )}

      {!bridgeAvailable && (
        <p className="text-center text-sm text-muted-foreground">
          {t("bridgeNotAvailable")}
        </p>
      )}
    </div>
  );
}
