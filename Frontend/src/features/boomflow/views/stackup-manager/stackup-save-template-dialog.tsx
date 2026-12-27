import { memo, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import type {
  ImpedanceRuleConfig,
  SolverOptions,
  SpacingConfig,
  StackupLayer,
  StackupPreset
} from "@/features/boomflow/generated";
import { MIL_PER_MM } from "@/features/boomflow/stores/stackup-store";

interface StackupSaveTemplateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultName: string;
  layers: StackupLayer[];
  rules: ImpedanceRuleConfig[];
  solverOptions: SolverOptions;
  spacing: SpacingConfig;
  existingCustomTemplates: StackupPreset[];
  onSaved: (presets: StackupPreset[], savedName: string) => void;
}

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.message) return meta.message;
    if (meta?.detail) return meta.detail;
  }
  return err instanceof Error ? err.message : String(err);
}

export const StackupSaveTemplateDialog = memo(function StackupSaveTemplateDialog({
  open,
  onOpenChange,
  defaultName,
  layers,
  rules,
  solverOptions,
  spacing,
  existingCustomTemplates,
  onSaved
}: StackupSaveTemplateDialogProps) {
  const { t } = useTranslation("stackup-manager");

  const defaultVendor = t("saveTemplateDialog.defaultVendor");
  const vendorSuggestions = useMemo(
    () => [
      defaultVendor,
      t("saveTemplateDialog.vendorCompany"),
      "JLCPCB",
      "HQPCB",
      "High-Speed"
    ],
    [defaultVendor, t]
  );

  const [name, setName] = useState("");
  const [vendor, setVendor] = useState(defaultVendor);
  const [description, setDescription] = useState("");
  const [includeRules, setIncludeRules] = useState(true);
  const [saving, setSaving] = useState(false);

  const summary = useMemo(() => {
    let cu = 0;
    let sig = 0;
    let pln = 0;
    let totalMm = 0;
    for (const l of layers) {
      if (l.role === "signal") {
        cu += 1;
        sig += 1;
        totalMm += l.thicknessMm;
      } else if (l.role === "plane") {
        cu += 1;
        pln += 1;
        totalMm += l.thicknessMm;
      } else if (l.role !== "solder_mask") {
        totalMm += l.thicknessMm;
      }
    }
    const minTraceMil = Number((solverOptions.minTraceWidthMm * MIL_PER_MM).toFixed(2));
    const minSpaceMil = Number((solverOptions.minTraceSpaceMm * MIL_PER_MM).toFixed(2));
    const enabledRuleCount = rules.filter((r) => r.enabled).length;
    return { cu, sig, pln, totalMm, minTraceMil, minSpaceMil, enabledRuleCount };
  }, [layers, rules, solverOptions.minTraceSpaceMm, solverOptions.minTraceWidthMm]);

  useEffect(() => {
    if (!open) return;
    setName(defaultName.trim() || `${summary.cu}L ${summary.totalMm.toFixed(2)}mm`);
    setVendor(defaultVendor);
    setDescription("");
    setIncludeRules(true);
  }, [defaultName, defaultVendor, open, summary.cu, summary.totalMm]);

  const matchedExisting = useMemo(() => {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) return null;
    return (
      existingCustomTemplates.find(
        (tpl) => tpl.name.trim().toLowerCase() === trimmed
      ) ?? null
    );
  }, [existingCustomTemplates, name]);

  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const trimmedName = name.trim();
      if (!trimmedName || summary.cu < 2 || saving) return;

      setSaving(true);
      try {
        const updatedPresets = await boomflowApi.stackupSaveCustomTemplate({
          id: matchedExisting?.id ?? null,
          name: trimmedName,
          vendor: vendor.trim() || defaultVendor,
          description: description.trim(),
          layers,
          minTraceMil: summary.minTraceMil,
          minSpaceMil: summary.minSpaceMil,
          includeRules,
          rules: includeRules ? rules : null,
          solverOptions: includeRules ? solverOptions : null,
          spacing: includeRules ? spacing : null
        });
        onSaved(updatedPresets, trimmedName);
        onOpenChange(false);
      } catch (err) {
        toast.error(extractErrMessage(err));
      } finally {
        setSaving(false);
      }
    },
    [
      defaultVendor,
      description,
      includeRules,
      layers,
      matchedExisting?.id,
      name,
      onOpenChange,
      onSaved,
      rules,
      saving,
      solverOptions,
      spacing,
      summary.cu,
      summary.minSpaceMil,
      summary.minTraceMil,
      vendor
    ]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("saveTemplateDialog.title")}</DialogTitle>
          <DialogDescription>
            {t("saveTemplateDialog.description")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
          {/* Live Stackup Summary Strip */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary">
              {t("kpi.layers", { count: summary.cu })}
            </Badge>
            <Badge variant="outline">
              {t("kpi.sigPlane", { sig: summary.sig, plane: summary.pln })}
            </Badge>
            <Badge variant="outline" className="font-mono">
              {summary.totalMm.toFixed(2)} mm
            </Badge>
            <Badge variant="outline" className="font-mono">
              {summary.minTraceMil}/{summary.minSpaceMil} mil
            </Badge>
          </div>

          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="stackup-tpl-name">
                {t("saveTemplateDialog.nameLabel")}
              </FieldLabel>
              <Input
                id="stackup-tpl-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("saveTemplateDialog.namePlaceholder")}
                autoFocus
              />
              {matchedExisting ? (
                <FieldDescription className="text-amber-600 [overflow-wrap:anywhere] dark:text-amber-400">
                  {t("saveTemplateDialog.overwriteHint", {
                    name: matchedExisting.name
                  })}
                </FieldDescription>
              ) : null}
            </Field>

            <Field>
              <FieldLabel htmlFor="stackup-tpl-vendor">
                {t("saveTemplateDialog.vendorLabel")}
              </FieldLabel>
              <Input
                id="stackup-tpl-vendor"
                value={vendor}
                onChange={(e) => setVendor(e.target.value)}
                placeholder={defaultVendor}
              />
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                {vendorSuggestions.map((item) => (
                  <Button
                    key={item}
                    type="button"
                    variant={vendor.trim() === item ? "secondary" : "outline"}
                    size="xs"
                    onClick={() => setVendor(item)}
                  >
                    {item}
                  </Button>
                ))}
              </div>
            </Field>

            <Field>
              <FieldLabel htmlFor="stackup-tpl-desc">
                {t("saveTemplateDialog.descLabel")}
              </FieldLabel>
              <Textarea
                id="stackup-tpl-desc"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("saveTemplateDialog.descPlaceholder", {
                  layers: summary.cu,
                  mm: summary.totalMm.toFixed(2)
                })}
              />
            </Field>

            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={includeRules}
                onCheckedChange={(v) => setIncludeRules(Boolean(v))}
                className="mt-0.5"
              />
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  {t("saveTemplateDialog.includeRules")}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {t("saveTemplateDialog.includeRulesDesc", {
                    count: summary.enabledRuleCount
                  })}
                </span>
              </div>
            </label>
          </FieldGroup>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              {t("saveTemplateDialog.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={saving || !name.trim() || summary.cu < 2}
            >
              <IconPlaceholder
                lucide="BookmarkIcon"
                hugeicons="Bookmark01Icon"
                remixicon="RiBookmarkLine"
              />
              {matchedExisting
                ? t("saveTemplateDialog.overwriteBtn")
                : t("saveTemplateDialog.saveBtn")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});
