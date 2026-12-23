import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

import type { QuickExportCustomProfile } from "./quick-export-presets";

interface ProfileManagerStripProps {
  profiles: QuickExportCustomProfile[];
  activeProfileId: string | null;
  disabled: boolean;
  onApplyProfile: (profile: QuickExportCustomProfile) => void;
  onSaveNewProfile: (name: string, description: string) => void;
  onUpdateActiveProfile: () => void;
  onDeleteProfile: (id: string) => void;
  onExportProfile: (profile: QuickExportCustomProfile) => void;
  onImportProfileJson: (rawJson: string) => void;
}

export function ProfileManagerStrip({
  profiles,
  activeProfileId,
  disabled,
  onApplyProfile,
  onSaveNewProfile,
  onUpdateActiveProfile,
  onDeleteProfile,
  onExportProfile,
  onImportProfileJson
}: ProfileManagerStripProps) {
  const { t } = useTranslation("quick-export");
  const [saveOpen, setSaveOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;

  const handleOpenSave = () => {
    setNameDraft("");
    setDescDraft("");
    setSaveOpen(true);
  };

  const handleConfirmSave = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) return;
    onSaveNewProfile(trimmed, descDraft.trim());
    setSaveOpen(false);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        onImportProfileJson(reader.result);
      }
    };
    reader.readAsText(file);
  };

  return (
    <>
      <Separator className="bg-border/60" />

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <IconPlaceholder
              lucide="Save"
              hugeicons="FloppyDiskIcon"
              remixicon="RiSaveLine"
              className="size-3 text-primary"
            />
            <span>{t("profiles.title")}</span>
            {profiles.length > 0 && (
              <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                {profiles.length}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {activeProfile && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={disabled}
                onClick={onUpdateActiveProfile}
                title={t("profiles.updateActiveTip", { name: activeProfile.name })}
              >
                <IconPlaceholder
                  lucide="Check"
                  hugeicons="Tick01Icon"
                  remixicon="RiCheckLine"
                  className="size-3"
                />
                {t("profiles.updateActive")}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={handleOpenSave}
            >
              <IconPlaceholder
                lucide="Plus"
                hugeicons="Add01Icon"
                remixicon="RiAddLine"
                className="size-3"
              />
              {t("profiles.saveAs")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              <IconPlaceholder
                lucide="Upload"
                hugeicons="Upload01Icon"
                remixicon="RiUploadLine"
                className="size-3"
              />
              {t("profiles.import")}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={handleFileChange}
            />
          </div>
        </div>

        {profiles.length === 0 ? (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t("profiles.emptyHint")}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {profiles.map((profile) => {
              const isActive = profile.id === activeProfileId;
              const hasMirror =
                profile.config.pdfOptions?.mirrorBottom ||
                profile.config.pdfOptions?.sheets?.some((s) => s.enabled && s.mirror);
              return (
                <div
                  key={profile.id}
                  className={cn(
                    "flex items-center justify-between gap-1.5 border px-2.5 py-1.5 transition-colors",
                    SHADCN_ITEM_RADIUS,
                    isActive
                      ? "border-primary bg-primary/8 shadow-xs"
                      : "border-border/70 bg-muted/20 hover:border-border hover:bg-muted/40"
                  )}
                >
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onApplyProfile(profile)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">
                        {profile.name}
                      </span>
                      {hasMirror && (
                        <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
                          {t("pdfCustom.mirrorTag")}
                        </Badge>
                      )}
                    </div>
                    <p className="truncate text-[10px] text-muted-foreground">
                      {profile.description ||
                        `${profile.config.fabPreset.toUpperCase()} · ${profile.config.gerberFormat}`}
                    </p>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => onExportProfile(profile)}
                      title={t("profiles.exportTip")}
                    >
                      <IconPlaceholder
                        lucide="Download"
                        hugeicons="Download01Icon"
                        remixicon="RiDownload2Line"
                        className="size-3"
                      />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => onDeleteProfile(profile.id)}
                      title={t("common.delete")}
                    >
                      <IconPlaceholder
                        lucide="Trash2"
                        hugeicons="Delete02Icon"
                        remixicon="RiDeleteBinLine"
                        className="size-3 text-destructive"
                      />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Save New Custom Profile Dialog */}
      <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">{t("profiles.saveDialogTitle")}</DialogTitle>
            <DialogDescription className="text-xs">
              {t("profiles.saveDialogDesc")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="qe-profile-name" className="text-xs">
                {t("profiles.nameLabel")}
              </Label>
              <Input
                id="qe-profile-name"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleConfirmSave();
                  }
                }}
                placeholder={t("profiles.namePlaceholder")}
                className="text-xs"
                autoFocus
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="qe-profile-desc" className="text-xs">
                {t("profiles.descLabel")}
              </Label>
              <Input
                id="qe-profile-desc"
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                placeholder={t("profiles.descPlaceholder")}
                className="text-xs"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setSaveOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!nameDraft.trim()}
              onClick={handleConfirmSave}
            >
              <IconPlaceholder
                lucide="Save"
                hugeicons="FloppyDiskIcon"
                remixicon="RiSaveLine"
                className="size-3.5"
              />
              {t("profiles.saveBtn")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
