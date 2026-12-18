import { useTranslation } from "react-i18next";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Card, CardContent } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { PASSIVE_TEMPLATES, IC_TEMPLATES } from "@/features/boomflow/data/package-templates";
import { useLibraryCreatorStore } from "@/features/boomflow/stores/library-creator-store";
import type { PackageFamily, PackageTemplate } from "@/features/boomflow/types";

export function StepPackageSelect() {
  const { t } = useTranslation("library-creator");
  const selectedFamily = useLibraryCreatorStore((s) => s.selectedFamily);
  const selectedTemplateId = useLibraryCreatorStore((s) => s.selectedTemplateId);
  const setFamily = useLibraryCreatorStore((s) => s.setFamily);
  const selectTemplate = useLibraryCreatorStore((s) => s.selectTemplate);
  const setStep = useLibraryCreatorStore((s) => s.setStep);

  const templates = selectedFamily === "passive" ? PASSIVE_TEMPLATES : IC_TEMPLATES;

  const handleSelectTemplate = (templateId: string) => {
    selectTemplate(templateId);
    setStep("dimensions");
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label className="text-sm font-medium">{t("packageFamily")}</Label>
        <RadioGroup
          value={selectedFamily}
          onValueChange={(v) => setFamily(v as PackageFamily)}
          className="flex gap-4"
        >
          <div className="flex items-center space-x-2">
            <RadioGroupItem value="passive" id="family-passive" />
            <Label htmlFor="family-passive" className="cursor-pointer font-normal">
              {t("passive")}
            </Label>
          </div>
          <div className="flex items-center space-x-2">
            <RadioGroupItem value="ic" id="family-ic" />
            <Label htmlFor="family-ic" className="cursor-pointer font-normal">
              {t("icSemiconductor")}
            </Label>
          </div>
        </RadioGroup>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {templates.map((tpl) => (
          <TemplateCard
            key={tpl.id}
            template={tpl}
            isSelected={tpl.id === selectedTemplateId}
            onSelect={handleSelectTemplate}
          />
        ))}
      </div>
    </div>
  );
}

function TemplateCard({
  template,
  isSelected,
  onSelect,
}: {
  template: PackageTemplate;
  isSelected: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation("library-creator");
  return (
    <Card
      size="sm"
      className={cn(
        "cursor-pointer transition-colors hover:ring-primary/50",
        isSelected && "ring-primary bg-primary/5"
      )}
      onClick={() => onSelect(template.id)}
    >
      <CardContent>
        <div className="flex items-start gap-2">
          <IconPlaceholder
            lucide="Cpu"
            hugeicons="Cpu"
            remixicon="RiCpuLine"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{template.name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {template.defaultPinCount} {t("pinsCount")}
              {" | "}
              {template.bodyLengthMm} x {template.bodyWidthMm} mm
            </p>
            {template.pinArrangement !== "dual" && (
              <p className="text-xs text-muted-foreground">
                {template.pinArrangement.toUpperCase()}
                {template.hasExposedPad ? " + EP" : ""}
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
