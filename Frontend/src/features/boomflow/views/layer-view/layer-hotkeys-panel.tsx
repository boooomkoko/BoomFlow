import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type {
  LayerViewConductiveLayer,
  LayerViewEnvConflict,
  LayerViewHotkeyStatus
} from "@/features/boomflow/generated";
import {
  detectLayerHotkeyPreset,
  type LayerHotkeyPresetId,
  type LayerHotkeyScope,
  type LayerViewPrefs
} from "@/features/boomflow/stores/layer-view-store";
import { cn } from "@/lib/utils";

import {
  keyboardEventToLayerShortcut,
  LAYER_HOTKEY_GROUPS,
  resolveHotkeyLayerName
} from "./layer-view-helpers";

interface LayerHotkeysPanelProps {
  prefs: LayerViewPrefs;
  hotkeyStatus: LayerViewHotkeyStatus | null;
  layers: readonly LayerViewConductiveLayer[];
  recordingAction: string | null;
  allegroReady: boolean;
  onUpdatePrefs: (patch: Partial<LayerViewPrefs>) => void;
  onApplyPreset: (presetId: LayerHotkeyPresetId) => void;
  onSetBinding: (action: string, shortcut: string) => void;
  onResetDefaults: () => void;
  onSetRecordingAction: (action: string | null) => void;
}

export function LayerHotkeysPanel({
  prefs,
  hotkeyStatus,
  layers,
  recordingAction,
  allegroReady,
  onUpdatePrefs,
  onApplyPreset,
  onSetBinding,
  onResetDefaults,
  onSetRecordingAction
}: LayerHotkeysPanelProps) {
  const { t } = useTranslation("layer-view");
  const lastRecordedRef = useRef<{ action: string; shortcut: string } | null>(null);

  const envConflictByAction = useMemo(() => {
    const map = new Map<string, LayerViewEnvConflict>();
    for (const item of hotkeyStatus?.envConflicts ?? []) {
      map.set(item.action, item);
    }
    return map;
  }, [hotkeyStatus?.envConflicts]);

  // Soft warning toast when a freshly recorded shortcut overlaps an immediate Allegro env binding
  useEffect(() => {
    const recent = lastRecordedRef.current;
    if (!recent) return;
    const hit = envConflictByAction.get(recent.action);
    if (hit && hit.shortcut.toLowerCase() === recent.shortcut.toLowerCase()) {
      lastRecordedRef.current = null;
      const detail = hit.allegroCmd
        ? `${hit.allegroKey} -> ${hit.allegroCmd}`
        : `${hit.allegroKind} ${hit.allegroKey}`;
      toast.warning(
        t("hotkeys.envConflictToast", {
          shortcut: hit.shortcut,
          detail
        })
      );
    }
  }, [envConflictByAction, t]);

  // Capture key press while recording a shortcut (Windows hook is auto-paused via store)
  useEffect(() => {
    if (!recordingAction) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      const parsed = keyboardEventToLayerShortcut(event);
      if (parsed.kind === "ignore") return;
      if (parsed.kind === "cancel") {
        onSetRecordingAction(null);
        return;
      }
      if (parsed.kind === "clear") {
        lastRecordedRef.current = null;
        onSetBinding(recordingAction, "");
        onSetRecordingAction(null);
        return;
      }
      if (parsed.kind === "error") {
        toast.warning(
          t(`hotkeys.recordError.${parsed.reason}`, {
            shortcut: parsed.shortcut ?? ""
          })
        );
        return;
      }
      lastRecordedRef.current = { action: recordingAction, shortcut: parsed.shortcut };
      onSetBinding(recordingAction, parsed.shortcut);
      onSetRecordingAction(null);
    };

    const handleWindowBlur = () => {
      onSetRecordingAction(null);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [recordingAction, onSetBinding, onSetRecordingAction, t]);

  const bindingMap = new Map<string, string>();
  for (const b of prefs.bindings) {
    bindingMap.set(b.action, b.shortcut);
  }
  const activePreset = detectLayerHotkeyPreset(prefs.bindings);

  const presetBadgeText =
    activePreset === "alt_safe"
      ? t("hotkeys.presetBadge.altSafe")
      : activePreset === "numpad_only"
        ? t("hotkeys.presetBadge.numpadOnly")
        : activePreset === "custom"
          ? t("hotkeys.presetBadge.custom")
          : t("hotkeys.presetBadge.smart");

  const presetDescText =
    activePreset === "alt_safe"
      ? t("hotkeys.presetDesc.altSafe")
      : activePreset === "numpad_only"
        ? t("hotkeys.presetDesc.numpadOnly")
        : activePreset === "custom"
          ? t("hotkeys.presetDesc.custom")
          : t("hotkeys.presetDesc.smart");

  const plusTenHintText =
    activePreset === "alt_safe"
      ? t("hotkeys.plusTenHintAltSafe")
      : activePreset === "numpad_only"
        ? t("hotkeys.plusTenHintNumpad")
        : t("hotkeys.plusTenHint");

  const statusText = !prefs.hotkeyEnabled
    ? t("hotkeys.status.disabled")
    : !allegroReady
      ? t("hotkeys.status.waitAllegro")
      : hotkeyStatus?.active
        ? t("hotkeys.status.active", { count: hotkeyStatus.boundCount })
        : t("hotkeys.status.inactive");

  const statusVariant =
    prefs.hotkeyEnabled && allegroReady && hotkeyStatus?.active ? "default" : "secondary";

  const actionLabelKey = (action: string) => {
    if (action === "layer:bot") return "hotkeys.actions.layerBot";
    if (action.startsWith("layer:")) return "hotkeys.actions.layerN";
    switch (action) {
      case "step:prev":
        return "hotkeys.actions.stepPrev";
      case "step:next":
        return "hotkeys.actions.stepNext";
      case "preset:swap":
        return "hotkeys.actions.swap";
      case "history:undo":
        return "hotkeys.actions.undo";
      case "preset:all_etch":
        return "hotkeys.actions.allEtch";
      case "preset:global_on":
        return "hotkeys.actions.globalOn";
      case "overlay:silk":
        return "hotkeys.actions.silk";
      case "film:prev":
        return "hotkeys.actions.filmPrev";
      case "film:next":
        return "hotkeys.actions.filmNext";
      default:
        return action;
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Engine Controls */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-xs font-medium">
            <IconPlaceholder
              lucide="Keyboard"
              hugeicons="KeyboardIcon"
              remixicon="RiKeyboardBoxLine"
              className="size-3.5 text-muted-foreground"
            />
            <span>{t("hotkeys.settingsTitle")}</span>
          </CardTitle>
          <CardAction>
            <Badge variant={statusVariant} className="text-[10px]">
              {statusText}
            </Badge>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-3">
          {/* Master Enable */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="lv-hk-enable" className="text-xs font-medium">
                {t("hotkeys.enableLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">
                {t("hotkeys.enableDesc")}
              </p>
            </div>
            <Switch
              id="lv-hk-enable"
              checked={prefs.hotkeyEnabled}
              onCheckedChange={(checked) => onUpdatePrefs({ hotkeyEnabled: checked })}
            />
          </div>

          {/* Scope: Persistent Global vs Tool-Only */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <span className="text-xs font-medium">{t("hotkeys.scopeLabel")}</span>
              <p className="text-[11px] text-muted-foreground">
                {prefs.hotkeyScope === "global"
                  ? t("hotkeys.scopeGlobalDesc")
                  : t("hotkeys.scopeToolOnlyDesc")}
              </p>
            </div>
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={prefs.hotkeyScope}
              disabled={!prefs.hotkeyEnabled}
              onValueChange={(val) => {
                if (val === "global" || val === "tool_only") {
                  onUpdatePrefs({ hotkeyScope: val as LayerHotkeyScope });
                }
              }}
            >
              <ToggleGroupItem value="global">{t("hotkeys.scopeGlobal")}</ToggleGroupItem>
              <ToggleGroupItem value="tool_only">{t("hotkeys.scopeToolOnly")}</ToggleGroupItem>
            </ToggleGroup>
          </div>

          {/* Keymap Preset Mode: Smart 1-9 vs Zero-Conflict Alternatives */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium">{t("hotkeys.presetLabel")}</span>
              <Badge
                variant={
                  activePreset === "alt_safe" || activePreset === "numpad_only"
                    ? "secondary"
                    : "outline"
                }
                className="text-[10px]"
              >
                {presetBadgeText}
              </Badge>
            </div>
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={activePreset === "custom" ? "" : activePreset}
              disabled={!prefs.hotkeyEnabled}
              className="grid w-full grid-cols-3"
              onValueChange={(val) => {
                if (val === "smart" || val === "alt_safe" || val === "numpad_only") {
                  onSetRecordingAction(null);
                  onApplyPreset(val);
                  const toastKey =
                    val === "alt_safe"
                      ? "hotkeys.presetApplied.altSafe"
                      : val === "numpad_only"
                        ? "hotkeys.presetApplied.numpadOnly"
                        : "hotkeys.presetApplied.smart";
                  toast.success(t(toastKey));
                }
              }}
            >
              <ToggleGroupItem value="smart">{t("hotkeys.presets.smart")}</ToggleGroupItem>
              <ToggleGroupItem value="alt_safe">{t("hotkeys.presets.altSafe")}</ToggleGroupItem>
              <ToggleGroupItem value="numpad_only">
                {t("hotkeys.presets.numpadOnly")}
              </ToggleGroupItem>
            </ToggleGroup>
            <p className="text-[11px] text-muted-foreground">{presetDescText}</p>
          </div>

          <Separator />

          {/* Smart Allegro env Compatibility Guard (Default ON) */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="lv-hk-respect-env" className="text-xs font-medium">
                {t("hotkeys.respectEnvLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">
                {t("hotkeys.respectEnvDesc")}
              </p>
            </div>
            <Switch
              id="lv-hk-respect-env"
              checked={prefs.respectAllegroEnv}
              disabled={!prefs.hotkeyEnabled}
              onCheckedChange={(checked) => onUpdatePrefs({ respectAllegroEnv: checked })}
            />
          </div>

          {/* >9 Layers / Signal-Only Mapping */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="lv-hk-signal-only" className="text-xs font-medium">
                {t("hotkeys.signalOnlyLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">
                {t("hotkeys.signalOnlyDesc")}
              </p>
            </div>
            <Switch
              id="lv-hk-signal-only"
              checked={prefs.signalOnly}
              onCheckedChange={(checked) => onUpdatePrefs({ signalOnly: checked })}
            />
          </div>

          {/* Active Working Layer Sync (Default OFF) */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="lv-hk-sync-active" className="text-xs font-medium">
                {t("hotkeys.syncActiveLabel")}
              </Label>
              <p className="text-[11px] text-muted-foreground">
                {t("hotkeys.syncActiveDesc")}
              </p>
            </div>
            <Switch
              id="lv-hk-sync-active"
              checked={prefs.syncActiveLayer}
              onCheckedChange={(checked) => onUpdatePrefs({ syncActiveLayer: checked })}
            />
          </div>

          {hotkeyStatus?.warning && (
            <Alert>
              <IconPlaceholder
                lucide="Info"
                hugeicons="InformationCircleIcon"
                remixicon="RiInformationLine"
                className="size-3.5"
              />
              <AlertDescription className="text-[11px]">
                {hotkeyStatus.warning}
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Keymap Bindings */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="text-xs font-medium">{t("hotkeys.bindingsTitle")}</CardTitle>
          <CardAction>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                onSetRecordingAction(null);
                onResetDefaults();
                toast.success(t("hotkeys.resetToast"));
              }}
            >
              <IconPlaceholder
                lucide="RotateCcw"
                hugeicons="RotateLeft01Icon"
                remixicon="RiRestartLine"
                className="size-3"
              />
              <span>{t("hotkeys.resetDefaults")}</span>
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-3">
          {recordingAction && (
            <Alert>
              <IconPlaceholder
                lucide="Keyboard"
                hugeicons="KeyboardIcon"
                remixicon="RiKeyboardBoxLine"
                className="size-3.5"
              />
              <AlertDescription className="text-[11px]">
                {t("hotkeys.recordingPrompt")}
              </AlertDescription>
            </Alert>
          )}

          {LAYER_HOTKEY_GROUPS.map((group, groupIdx) => (
            <div key={group.id} className="space-y-1.5">
              {groupIdx > 0 && <Separator />}
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(group.titleKey)}
                </span>
                {group.id === "layers" && !prefs.signalOnly && (
                  <span className="text-[10px] text-muted-foreground">
                    {plusTenHintText}
                  </span>
                )}
              </div>

              <div className="space-y-1">
                {group.actions.map((action) => {
                  const shortcut = bindingMap.get(action) ?? "";
                  const isRecording = recordingAction === action;
                  const resolvedLayer = resolveHotkeyLayerName(
                    action,
                    layers,
                    prefs.signalOnly
                  );
                  const idxNum = action.startsWith("layer:")
                    ? Number.parseInt(action.slice(6), 10) + 1
                    : 0;
                  const label = t(actionLabelKey(action), { n: idxNum });
                  const envConflict = envConflictByAction.get(action);
                  const envConflictDetail = envConflict
                    ? envConflict.allegroCmd
                      ? `${envConflict.allegroKey} -> ${envConflict.allegroCmd}`
                      : `${envConflict.allegroKind} ${envConflict.allegroKey}`
                    : "";

                  return (
                    <div
                      key={action}
                      className="flex items-center justify-between gap-2 py-0.5"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-xs text-foreground">{label}</span>
                        {resolvedLayer && (
                          <span className="truncate font-mono text-[10px] text-muted-foreground">
                            {resolvedLayer}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {envConflict && !isRecording && (
                          <span
                            className="inline-flex items-center text-amber-500"
                            title={t("hotkeys.envConflictTooltip", {
                              detail: envConflictDetail
                            })}
                          >
                            <IconPlaceholder
                              lucide="AlertTriangle"
                              hugeicons="Alert02Icon"
                              remixicon="RiAlertLine"
                              className="size-3.5"
                            />
                          </span>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant={isRecording ? "default" : "outline"}
                          onClick={() =>
                            onSetRecordingAction(isRecording ? null : action)
                          }
                          className={cn(
                            "min-w-16 font-mono",
                            !shortcut && !isRecording && "text-muted-foreground",
                            envConflict && !isRecording && "border-amber-500/50"
                          )}
                        >
                          {isRecording
                            ? t("hotkeys.pressKey")
                            : shortcut || t("hotkeys.unbound")}
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          disabled={!shortcut}
                          onClick={() => {
                            if (isRecording) onSetRecordingAction(null);
                            onSetBinding(action, "");
                          }}
                          title={t("hotkeys.clearKey")}
                        >
                          <IconPlaceholder
                            lucide="X"
                            hugeicons="Cancel01Icon"
                            remixicon="RiCloseLine"
                            className="size-3"
                          />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
