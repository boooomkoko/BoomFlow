import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTheme } from "next-themes";
import { useTranslation } from "react-i18next";

import {
  BASE_COLORS,
  getThemesForBaseColor,
  isBaseColorName,
  type BaseColorName,
  type ChartColorName,
  type ThemeName,
} from "@/components/design-system/themes";
import {
  isInvertedMenuColor,
  isRadiusLockedForStyle,
  isTranslucentMenuColor,
  MENU_ACCENTS,
  RADII,
  resolveEffectiveRadius,
  type LockableParam,
  type MenuAccentName,
  type MenuColorName,
  type RadiusName,
} from "@/components/design-system/theme-builder";
import { useStyle } from "@/components/style-context";
import {
  FONT_OPTIONS,
  ICON_LIBRARY_OPTIONS,
  PRESETS,
  type FontHeadingName,
  type FontName,
  type IconLibraryName,
  type PresetName,
  type StyleName,
} from "@/components/style-options";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Separator } from "@/components/ui/separator";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

type MenuColorChoice = "default" | "inverted";
type MenuSurfaceChoice = "solid" | "translucent";

const STYLE_METAS: Array<{
  name: StyleName;
  title: string;
  descKey: string;
  icon: ReactElement<{ className?: string }>;
}> = [
  {
    name: "vega",
    title: "Vega",
    descKey: "styleDescVega",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M2.5 12C2.5 7.52166 2.5 5.28249 3.89124 3.89124C5.28249 2.5 7.52166 2.5 12 2.5C16.4783 2.5 18.7175 2.5 20.1088 3.89124C21.5 5.28249 21.5 7.52166 21.5 12C21.5 16.4783 21.5 18.7175 20.1088 20.1088C18.7175 21.5 16.4783 21.5 12 21.5C7.52166 21.5 5.28249 21.5 3.89124 20.1088C2.5 18.7175 2.5 16.4783 2.5 12Z"
          stroke="currentColor"
          strokeWidth="2"
        />
      </svg>
    ),
  },
  {
    name: "nova",
    title: "Nova",
    descKey: "styleDescNova",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M2 12C2 9.19974 2 7.79961 2.54497 6.73005C3.02433 5.78924 3.78924 5.02433 4.73005 4.54497C5.79961 4 7.19974 4 10 4H14C16.8003 4 18.2004 4 19.27 4.54497C20.2108 5.02433 20.9757 5.78924 21.455 6.73005C22 7.79961 22 9.19974 22 12C22 14.8003 22 16.2004 21.455 17.27C20.9757 18.2108 20.2108 18.9757 19.27 19.455C18.2004 20 16.8003 20 14 20H10C7.19974 20 5.79961 20 4.73005 19.455C3.78924 18.9757 3.02433 18.2108 2.54497 17.27C2 16.2004 2 14.8003 2 12Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    name: "maia",
    title: "Maia",
    descKey: "styleDescMaia",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <circle
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    name: "lyra",
    title: "Lyra",
    descKey: "styleDescLyra",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M7.84308 3.80211C9.8718 2.6007 10.8862 2 12 2C13.1138 2 14.1282 2.6007 16.1569 3.80211L16.8431 4.20846C18.8718 5.40987 19.8862 6.01057 20.4431 7C21 7.98943 21 9.19084 21 11.5937V12.4063C21 14.8092 21 16.0106 20.4431 17C19.8862 17.9894 18.8718 18.5901 16.8431 19.7915L16.1569 20.1979C14.1282 21.3993 13.1138 22 12 22C10.8862 22 9.8718 21.3993 7.84308 20.1979L7.15692 19.7915C5.1282 18.5901 4.11384 17.9894 3.55692 17C3 16.0106 3 14.8092 3 12.4063V11.5937C3 9.19084 3 7.98943 3.55692 7C4.11384 6.01057 5.1282 5.40987 7.15692 4.20846L7.84308 3.80211Z"
          stroke="currentColor"
          strokeWidth="2"
        />
      </svg>
    ),
  },
  {
    name: "mira",
    title: "Mira",
    descKey: "styleDescMira",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M5.92089 5.92089C8.15836 3.68342 9.2771 2.56468 10.5857 2.19562C11.5105 1.93479 12.4895 1.93479 13.4143 2.19562C14.7229 2.56468 15.8416 3.68342 18.0791 5.92089C20.3166 8.15836 21.4353 9.2771 21.8044 10.5857C22.0652 11.5105 22.0652 12.4895 21.8044 13.4143C21.4353 14.7229 20.3166 15.8416 18.0791 18.0791C15.8416 20.3166 14.7229 21.4353 13.4143 21.8044C12.4895 22.0652 11.5105 22.0652 10.5857 21.8044C9.2771 21.4353 8.15836 20.3166 5.92089 18.0791C3.68342 15.8416 2.56468 14.7229 2.19562 13.4143C1.93479 12.4895 1.93479 11.5105 2.19562 10.5857C2.56468 9.2771 3.68342 8.15836 5.92089 5.92089Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    name: "luma",
    title: "Luma",
    descKey: "styleDescLuma",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M2 12C2 8.134 5.134 5 9 5H15C18.866 5 22 8.134 22 12C22 15.866 18.866 19 15 19H9C5.134 19 2 15.866 2 12Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    name: "rhea",
    title: "Rhea",
    descKey: "styleDescRhea",
    icon: (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <path
          d="M3 12C3 9.79086 4.79086 8 7 8H17C19.2091 8 21 9.79086 21 12C21 14.2091 19.2091 16 17 16H7C4.79086 16 3 14.2091 3 12Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
];

const ICON_LIBRARY_LOGOS: Record<IconLibraryName, ReactElement<{ className?: string }>> = {
  lucide: (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d="M14 12a4 4 0 0 0-8 0 8 8 0 1 0 16 0 11.97 11.97 0 0 0-4-8.944" />
      <path d="M10 12a4 4 0 0 0 8 0 8 8 0 1 0-16 0 11.97 11.97 0 0 0 4.063 9" />
    </svg>
  ),
  hugeicons: (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d="M2 9.5H22" />
      <path d="M20.5 9.5H3.5L4.23353 15.3682C4.59849 18.2879 4.78097 19.7477 5.77343 20.6239C6.76589 21.5 8.23708 21.5 11.1795 21.5H12.8205C15.7629 21.5 17.2341 21.5 18.2266 20.6239C19.219 19.7477 19.4015 18.2879 19.7665 15.3682L20.5 9.5Z" />
      <path d="M5 9C5 5.41015 8.13401 2.5 12 2.5C15.866 2.5 19 5.41015 19 9" />
    </svg>
  ),
  remixicon: (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 2C17.5228 2 22 6.47715 22 12C22 15.3137 19.3137 18 16 18C12.6863 18 10 15.3137 10 12C10 11.4477 9.55228 11 9 11C8.44772 11 8 11.4477 8 12C8 16.4183 11.5817 20 16 20C16.8708 20 17.7084 19.8588 18.4932 19.6016C16.7458 21.0956 14.4792 22 12 22C6.6689 22 2.3127 17.8283 2.0166 12.5713C2.23647 9.45772 4.83048 7 8 7C11.3137 7 14 9.68629 14 13C14 13.5523 14.4477 14 15 14C15.5523 14 16 13.5523 16 13C16 8.58172 12.4183 5 8 5C6.50513 5 5.1062 5.41032 3.90918 6.12402C5.72712 3.62515 8.67334 2 12 2Z" />
    </svg>
  ),
};

function composeMenuColor(color: MenuColorChoice, surface: MenuSurfaceChoice): MenuColorName {
  if (color === "default") {
    return surface === "translucent" ? "default-translucent" : "default";
  }
  return surface === "translucent" ? "inverted-translucent" : "inverted";
}

function ColorSwatchDot({ color, className }: { color?: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0 rounded-full ring-1 ring-foreground/15",
        className
      )}
      style={{ backgroundColor: color || "var(--muted-foreground)" }}
    />
  );
}

interface CustomizerPickerFieldProps {
  label: string;
  valueLabel: string;
  indicator: ReactNode;
  disabled?: boolean;
  lockParam?: LockableParam;
  locked?: boolean;
  onToggleLock?: (param: LockableParam) => void;
  lockTitle?: string;
  unlockTitle?: string;
  contentClassName?: string;
  onClosePreview?: () => void;
  children: ReactNode;
}

function CustomizerPickerField({
  label,
  valueLabel,
  indicator,
  disabled = false,
  lockParam,
  locked = false,
  onToggleLock,
  lockTitle,
  unlockTitle,
  contentClassName,
  onClosePreview,
  children,
}: CustomizerPickerFieldProps) {
  return (
    <div className="group/picker relative min-w-0">
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) {
            onClosePreview?.();
          }
        }}
      >
        <DropdownMenuTrigger asChild disabled={disabled}>
          <button
            type="button"
            disabled={disabled}
            className={cn(
              "relative flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 border border-border bg-background px-2.5 py-2 text-left transition-colors select-none hover:bg-muted/65 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 data-[state=open]:bg-muted",
              SHADCN_CONTROL_RADIUS
            )}
          >
            <div className="flex min-w-0 flex-1 flex-col pr-6">
              <span className="truncate text-[11px] leading-tight text-muted-foreground">
                {label}
              </span>
              <span className="truncate text-sm leading-snug font-medium text-foreground">
                {valueLabel}
              </span>
            </div>
            <div className="pointer-events-none flex size-4 shrink-0 items-center justify-center text-foreground">
              {indicator}
            </div>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="bottom"
          className={cn("min-w-44 max-h-72", contentClassName)}
          onMouseLeave={onClosePreview}
        >
          {children}
        </DropdownMenuContent>
      </DropdownMenu>

      {lockParam && onToggleLock ? (
        <button
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onToggleLock(lockParam);
          }}
          data-locked={locked}
          title={locked ? unlockTitle : lockTitle}
          aria-label={locked ? unlockTitle : lockTitle}
          className={cn(
            "pointer-events-none absolute top-1/2 right-8 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring group-hover/picker:pointer-events-auto group-hover/picker:opacity-100 group-focus-within/picker:pointer-events-auto group-focus-within/picker:opacity-100 data-[locked=true]:pointer-events-auto data-[locked=true]:text-foreground data-[locked=true]:opacity-100"
          )}
        >
          {locked ? (
            <IconPlaceholder
              lucide="Lock"
              hugeicons="SquareLock01Icon"
              remixicon="RiLockLine"
              className="size-3.5"
            />
          ) : (
            <IconPlaceholder
              lucide="Unlock"
              hugeicons="SquareUnlock01Icon"
              remixicon="RiLockUnlockLine"
              className="size-3.5"
            />
          )}
        </button>
      ) : null}
    </div>
  );
}

export function ThemeCustomizer() {
  const { t } = useTranslation("settings");
  const { resolvedTheme } = useTheme();
  const {
    style,
    baseColor,
    theme,
    chartColor,
    font,
    fontHeading,
    iconLibrary,
    radius,
    menuColor,
    menuAccent,
    preset,
    setStyle,
    setBaseColor,
    setThemeColor,
    setChartColor,
    setFont,
    setFontHeading,
    setIconLibrary,
    setRadius,
    updateDesignSystem,
    setMenuAccent,
    applyPreset,
    setPreviewOverride,
    clearPreviewOverride,
    randomizeDesignSystem,
    resetDesignSystem,
  } = useStyle();

  const [locks, setLocks] = useState<Set<LockableParam>>(() => new Set());
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const lastSolidMenuAccentRef = useRef<MenuAccentName>(menuAccent);

  const isDark = resolvedTheme === "dark";
  const colorChoice: MenuColorChoice = isInvertedMenuColor(menuColor) ? "inverted" : "default";
  const surfaceChoice: MenuSurfaceChoice = isTranslucentMenuColor(menuColor)
    ? "translucent"
    : "solid";

  useEffect(() => {
    if (surfaceChoice === "solid") {
      lastSolidMenuAccentRef.current = menuAccent;
    }
  }, [menuAccent, surfaceChoice]);

  const toggleLock = useCallback((param: LockableParam) => {
    setLocks((prev) => {
      const next = new Set(prev);
      if (next.has(param)) {
        next.delete(param);
      } else {
        next.add(param);
      }
      return next;
    });
  }, []);

  const availableThemes = useMemo(() => getThemesForBaseColor(baseColor), [baseColor]);
  const baseMatchingThemes = useMemo(
    () => availableThemes.filter((item) => isBaseColorName(item.name)),
    [availableThemes]
  );
  const accentThemes = useMemo(
    () => availableThemes.filter((item) => !isBaseColorName(item.name)),
    [availableThemes]
  );
  const sansFonts = useMemo(
    () => FONT_OPTIONS.filter((item) => item.type === "sans"),
    []
  );
  const monoFonts = useMemo(
    () => FONT_OPTIONS.filter((item) => item.type === "mono"),
    []
  );

  const currentStyleMeta = STYLE_METAS.find((item) => item.name === style) ?? STYLE_METAS[0];
  const currentBaseColor = BASE_COLORS.find((item) => item.name === baseColor) ?? BASE_COLORS[0];
  const currentTheme = availableThemes.find((item) => item.name === theme) ?? availableThemes[0];
  const currentChartColor =
    availableThemes.find((item) => item.name === chartColor) ?? availableThemes[0];
  const currentBodyFont = FONT_OPTIONS.find((item) => item.value === font) ?? FONT_OPTIONS[0];
  const currentHeadingFont =
    fontHeading === "inherit"
      ? currentBodyFont
      : (FONT_OPTIONS.find((item) => item.value === fontHeading) ?? currentBodyFont);
  const currentIconLib =
    ICON_LIBRARY_OPTIONS.find((item) => item.value === iconLibrary) ?? ICON_LIBRARY_OPTIONS[0];
  const currentPreset = PRESETS.find((item) => item.name === preset);

  const radiusLocked = isRadiusLockedForStyle(style);
  const effectiveRadius = resolveEffectiveRadius(style, radius);
  const currentRadiusMeta = RADII.find((item) => item.name === effectiveRadius) ?? RADII[0];

  const getRadiusLabel = (name: RadiusName): string => {
    switch (name) {
      case "default":
        return t("radiusDefault");
      case "none":
        return t("radiusNone");
      case "small":
        return t("radiusSmall");
      case "medium":
        return t("radiusMedium");
      case "large":
        return t("radiusLarge");
    }
  };

  const menuSummaryLabel = useMemo(() => {
    const colorLabel = colorChoice === "inverted" ? t("menuInverted") : t("menuDefault");
    const surfaceLabel = surfaceChoice === "translucent" ? t("menuTranslucent") : t("menuSolid");
    return `${colorLabel} · ${surfaceLabel}`;
  }, [colorChoice, surfaceChoice, t]);

  const handleMenuColorChoice = (nextColor: MenuColorChoice) => {
    const nextMenuColor = composeMenuColor(nextColor, surfaceChoice);
    updateDesignSystem({
      menuColor: nextMenuColor,
      ...(isTranslucentMenuColor(nextMenuColor) ? { menuAccent: "subtle" } : {}),
    });
  };

  const handleMenuSurfaceChoice = (nextSurface: MenuSurfaceChoice) => {
    const nextMenuColor = composeMenuColor(colorChoice, nextSurface);
    updateDesignSystem({
      menuColor: nextMenuColor,
      menuAccent: nextSurface === "translucent" ? "subtle" : lastSolidMenuAccentRef.current,
    });
  };

  const previewMenuColorChoice = (nextColor: MenuColorChoice) => {
    const nextMenuColor = composeMenuColor(nextColor, surfaceChoice);
    setPreviewOverride({
      menuColor: nextMenuColor,
      ...(isTranslucentMenuColor(nextMenuColor) ? { menuAccent: "subtle" } : {}),
    });
  };

  const previewMenuSurfaceChoice = (nextSurface: MenuSurfaceChoice) => {
    const nextMenuColor = composeMenuColor(colorChoice, nextSurface);
    setPreviewOverride({
      menuColor: nextMenuColor,
      menuAccent: nextSurface === "translucent" ? "subtle" : lastSolidMenuAccentRef.current,
    });
  };

  const themeSwatchColor = (item: (typeof availableThemes)[number]) => {
    const darkVars = item.cssVars.dark as Record<string, string> | undefined;
    return isBaseColorName(item.name) ? darkVars?.["muted-foreground"] : darkVars?.primary;
  };

  const lockTitle = t("customizerLock");
  const unlockTitle = t("customizerUnlock");

  return (
    <div className="space-y-2.5">
      {/* Preset Selector */}
      <CustomizerPickerField
        label={t("preset")}
        valueLabel={currentPreset ? currentPreset.description : t("customPreset")}
        indicator={
          <span className="size-4 flex items-center justify-center">
            {currentStyleMeta.icon}
          </span>
        }
        contentClassName="w-(--radix-dropdown-menu-trigger-width)"
      >
        <DropdownMenuRadioGroup
          value={preset === "custom" ? "" : preset}
          onValueChange={(value) => {
            if (PRESETS.some((item) => item.name === value)) {
              applyPreset(value as PresetName);
            }
          }}
        >
          <DropdownMenuGroup>
            {PRESETS.map((presetOption) => {
              const styleMeta = STYLE_METAS.find((item) => item.name === presetOption.style);
              return (
                <DropdownMenuRadioItem
                  key={presetOption.name}
                  value={presetOption.name}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {styleMeta ? <span className="size-3.5 shrink-0">{styleMeta.icon}</span> : null}
                    <div className="min-w-0">
                      <div className="truncate font-medium">{presetOption.title}</div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {presetOption.description}
                      </div>
                    </div>
                  </div>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
      </CustomizerPickerField>

      <Separator />

      {/* Core Create Pickers Grid */}
      <div className="grid grid-cols-2 gap-2">
        {/* Style */}
        <CustomizerPickerField
          label={t("style")}
          valueLabel={currentStyleMeta.title}
          indicator={<span className="size-4 flex items-center justify-center">{currentStyleMeta.icon}</span>}
          lockParam="style"
          locked={locks.has("style")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
        >
          <DropdownMenuRadioGroup
            value={style}
            onValueChange={(value) => setStyle(value as StyleName)}
          >
            <DropdownMenuGroup>
              {STYLE_METAS.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                >
                  <span className="size-3.5 shrink-0">{item.icon}</span>
                  <div className="min-w-0">
                    <div className="truncate font-medium">{item.title}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {t(item.descKey)}
                    </div>
                  </div>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Radius */}
        <CustomizerPickerField
          label={t("radius")}
          valueLabel={getRadiusLabel(currentRadiusMeta.name)}
          disabled={radiusLocked}
          indicator={
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              className="size-4 rotate-90"
              aria-hidden="true"
            >
              <path
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M4 20v-5C4 8.925 8.925 4 15 4h5"
              />
            </svg>
          }
          lockParam="radius"
          locked={locks.has("radius")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={effectiveRadius}
            onValueChange={(value) => {
              if (!radiusLocked) {
                setRadius(value as RadiusName);
              }
            }}
          >
            <DropdownMenuGroup>
              <DropdownMenuRadioItem
                value="default"
                onMouseMove={() => setPreviewOverride({ radius: "default" })}
                onFocus={() => setPreviewOverride({ radius: "default" })}
              >
                {getRadiusLabel("default")}
              </DropdownMenuRadioItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {RADII.filter((item) => item.name !== "default").map((item) => {
                const optionDisabled = style === "rhea" && item.name === "large";
                return (
                  <DropdownMenuRadioItem
                    key={item.name}
                    value={item.name}
                    disabled={optionDisabled}
                    onMouseMove={() => {
                      if (!optionDisabled) {
                        setPreviewOverride({ radius: item.name });
                      }
                    }}
                    onFocus={() => {
                      if (!optionDisabled) {
                        setPreviewOverride({ radius: item.name });
                      }
                    }}
                  >
                    {getRadiusLabel(item.name)}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Base Color */}
        <CustomizerPickerField
          label={t("baseColor")}
          valueLabel={currentBaseColor.title}
          indicator={
            <ColorSwatchDot
              color={currentBaseColor.cssVars.dark?.["muted-foreground"]}
              className="size-4"
            />
          }
          lockParam="baseColor"
          locked={locks.has("baseColor")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={baseColor}
            onValueChange={(value) => setBaseColor(value as BaseColorName)}
          >
            <DropdownMenuGroup>
              {BASE_COLORS.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                  onMouseMove={() => setPreviewOverride({ baseColor: item.name })}
                  onFocus={() => setPreviewOverride({ baseColor: item.name })}
                >
                  <ColorSwatchDot
                    color={item.cssVars.dark?.["muted-foreground"]}
                    className="size-3"
                  />
                  <span>{item.title}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Theme (Accent Color) */}
        <CustomizerPickerField
          label={t("themeColor")}
          valueLabel={currentTheme.title}
          indicator={<ColorSwatchDot color={themeSwatchColor(currentTheme)} className="size-4" />}
          lockParam="theme"
          locked={locks.has("theme")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={theme}
            onValueChange={(value) => setThemeColor(value as ThemeName)}
          >
            <DropdownMenuGroup>
              {baseMatchingThemes.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                  onMouseMove={() => setPreviewOverride({ theme: item.name })}
                  onFocus={() => setPreviewOverride({ theme: item.name })}
                >
                  <ColorSwatchDot color={themeSwatchColor(item)} className="size-3" />
                  <span>{item.title}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {accentThemes.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                  onMouseMove={() => setPreviewOverride({ theme: item.name })}
                  onFocus={() => setPreviewOverride({ theme: item.name })}
                >
                  <ColorSwatchDot color={themeSwatchColor(item)} className="size-3" />
                  <span>{item.title}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Chart Color */}
        <CustomizerPickerField
          label={t("chartColor")}
          valueLabel={currentChartColor.title}
          indicator={
            <ColorSwatchDot color={themeSwatchColor(currentChartColor)} className="size-4" />
          }
          lockParam="chartColor"
          locked={locks.has("chartColor")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={chartColor}
            onValueChange={(value) => setChartColor(value as ChartColorName)}
          >
            <DropdownMenuGroup>
              {baseMatchingThemes.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                  onMouseMove={() => setPreviewOverride({ chartColor: item.name })}
                  onFocus={() => setPreviewOverride({ chartColor: item.name })}
                >
                  <ColorSwatchDot color={themeSwatchColor(item)} className="size-3" />
                  <span>{item.title}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {accentThemes.map((item) => (
                <DropdownMenuRadioItem
                  key={item.name}
                  value={item.name}
                  onMouseMove={() => setPreviewOverride({ chartColor: item.name })}
                  onFocus={() => setPreviewOverride({ chartColor: item.name })}
                >
                  <ColorSwatchDot color={themeSwatchColor(item)} className="size-3" />
                  <span>{item.title}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Menu Accent */}
        <CustomizerPickerField
          label={t("menuAccent")}
          valueLabel={menuAccent === "bold" ? t("menuAccentBold") : t("menuAccentSubtle")}
          indicator={
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              className="size-4 text-foreground"
              aria-hidden="true"
            >
              <path
                d="M19 12.1294L12.9388 18.207C11.1557 19.9949 10.2641 20.8889 9.16993 20.9877C8.98904 21.0041 8.80705 21.0041 8.62616 20.9877C7.53195 20.8889 6.64039 19.9949 4.85726 18.207L2.83687 16.1811C1.72104 15.0622 1.72104 13.2482 2.83687 12.1294M19 12.1294L10.9184 4.02587M19 12.1294H2.83687M10.9184 4.02587L2.83687 12.1294M10.9184 4.02587L8.89805 2"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                data-accent={menuAccent}
                className="fill-muted-foreground/30 data-[accent=bold]:fill-foreground"
              />
              <path
                d="M22 20C22 21.1046 21.1046 22 20 22C18.8954 22 18 21.1046 18 20C18 18.8954 20 17 20 17C20 17 22 18.8954 22 20Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                data-accent={menuAccent}
                className="fill-muted-foreground/30 data-[accent=bold]:fill-foreground"
              />
            </svg>
          }
          lockParam="menuAccent"
          locked={locks.has("menuAccent")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={menuAccent}
            onValueChange={(value) => setMenuAccent(value as MenuAccentName)}
          >
            <DropdownMenuGroup>
              {MENU_ACCENTS.map((item) => {
                const optionDisabled =
                  item.value === "bold" && isTranslucentMenuColor(menuColor);
                return (
                  <DropdownMenuRadioItem
                    key={item.value}
                    value={item.value}
                    disabled={optionDisabled}
                    onMouseMove={() => {
                      if (!optionDisabled) {
                        setPreviewOverride({ menuAccent: item.value });
                      }
                    }}
                    onFocus={() => {
                      if (!optionDisabled) {
                        setPreviewOverride({ menuAccent: item.value });
                      }
                    }}
                  >
                    {item.value === "bold" ? t("menuAccentBold") : t("menuAccentSubtle")}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Body Font */}
        <CustomizerPickerField
          label={t("font")}
          valueLabel={currentBodyFont.label}
          indicator={
            <span
              className="text-xs leading-none font-medium"
              style={{ fontFamily: currentBodyFont.family }}
            >
              Aa
            </span>
          }
          lockParam="font"
          locked={locks.has("font")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={font}
            onValueChange={(value) => setFont(value as FontName)}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel>Sans</DropdownMenuLabel>
              {sansFonts.map((item) => (
                <DropdownMenuRadioItem
                  key={item.value}
                  value={item.value}
                  onMouseMove={() => setPreviewOverride({ font: item.value })}
                  onFocus={() => setPreviewOverride({ font: item.value })}
                >
                  <span style={{ fontFamily: item.family }}>{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Mono</DropdownMenuLabel>
              {monoFonts.map((item) => (
                <DropdownMenuRadioItem
                  key={item.value}
                  value={item.value}
                  onMouseMove={() => setPreviewOverride({ font: item.value })}
                  onFocus={() => setPreviewOverride({ font: item.value })}
                >
                  <span style={{ fontFamily: item.family }}>{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Heading Font */}
        <CustomizerPickerField
          label={t("fontHeading")}
          valueLabel={
            fontHeading === "inherit"
              ? `${currentBodyFont.label} (${t("fontHeadingInherit")})`
              : currentHeadingFont.label
          }
          indicator={
            <span
              className="text-xs leading-none font-semibold"
              style={{ fontFamily: currentHeadingFont.family }}
            >
              Aa
            </span>
          }
          lockParam="fontHeading"
          locked={locks.has("fontHeading")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={fontHeading}
            onValueChange={(value) => setFontHeading(value as FontHeadingName)}
          >
            <DropdownMenuGroup>
              <DropdownMenuRadioItem
                value="inherit"
                onMouseMove={() => setPreviewOverride({ fontHeading: "inherit" })}
                onFocus={() => setPreviewOverride({ fontHeading: "inherit" })}
              >
                {currentBodyFont.label} ({t("fontHeadingInherit")})
              </DropdownMenuRadioItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Sans</DropdownMenuLabel>
              {sansFonts.map((item) => (
                <DropdownMenuRadioItem
                  key={item.value}
                  value={item.value}
                  onMouseMove={() => setPreviewOverride({ fontHeading: item.value })}
                  onFocus={() => setPreviewOverride({ fontHeading: item.value })}
                >
                  <span style={{ fontFamily: item.family }}>{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Mono</DropdownMenuLabel>
              {monoFonts.map((item) => (
                <DropdownMenuRadioItem
                  key={item.value}
                  value={item.value}
                  onMouseMove={() => setPreviewOverride({ fontHeading: item.value })}
                  onFocus={() => setPreviewOverride({ fontHeading: item.value })}
                >
                  <span style={{ fontFamily: item.family }}>{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Icon Library */}
        <CustomizerPickerField
          label={t("iconLibrary")}
          valueLabel={currentIconLib.label}
          indicator={
            <span className="size-4 flex items-center justify-center">
              {ICON_LIBRARY_LOGOS[iconLibrary]}
            </span>
          }
          lockParam="iconLibrary"
          locked={locks.has("iconLibrary")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuRadioGroup
            value={iconLibrary}
            onValueChange={(value) => setIconLibrary(value as IconLibraryName)}
          >
            <DropdownMenuGroup>
              {ICON_LIBRARY_OPTIONS.map((item) => (
                <DropdownMenuRadioItem
                  key={item.value}
                  value={item.value}
                  onMouseMove={() => setPreviewOverride({ iconLibrary: item.value })}
                  onFocus={() => setPreviewOverride({ iconLibrary: item.value })}
                >
                  <span className="size-3.5 shrink-0">{ICON_LIBRARY_LOGOS[item.value]}</span>
                  <span>{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
        </CustomizerPickerField>

        {/* Menu Surface & Color */}
        <CustomizerPickerField
          label={t("menuSurface")}
          valueLabel={menuSummaryLabel}
          indicator={
            <IconPlaceholder
              lucide="Menu"
              hugeicons="Menu02Icon"
              remixicon="RiMenu2Line"
              className="size-4"
            />
          }
          lockParam="menuColor"
          locked={locks.has("menuColor")}
          onToggleLock={toggleLock}
          lockTitle={lockTitle}
          unlockTitle={unlockTitle}
          onClosePreview={clearPreviewOverride}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("menuColorGroup")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={colorChoice}
              onValueChange={(value) => handleMenuColorChoice(value as MenuColorChoice)}
            >
              <DropdownMenuRadioItem
                value="default"
                onMouseMove={() => previewMenuColorChoice("default")}
                onFocus={() => previewMenuColorChoice("default")}
              >
                {t("menuDefault")}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem
                value="inverted"
                disabled={isDark}
                onMouseMove={() => {
                  if (!isDark) previewMenuColorChoice("inverted");
                }}
                onFocus={() => {
                  if (!isDark) previewMenuColorChoice("inverted");
                }}
              >
                {t("menuInverted")}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("menuAppearanceGroup")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={surfaceChoice}
              onValueChange={(value) => handleMenuSurfaceChoice(value as MenuSurfaceChoice)}
            >
              <DropdownMenuRadioItem
                value="solid"
                onMouseMove={() => previewMenuSurfaceChoice("solid")}
                onFocus={() => previewMenuSurfaceChoice("solid")}
              >
                {t("menuSolid")}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem
                value="translucent"
                onMouseMove={() => previewMenuSurfaceChoice("translucent")}
                onFocus={() => previewMenuSurfaceChoice("translucent")}
              >
                {t("menuTranslucent")}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </CustomizerPickerField>
      </div>

      {/* Shuffle & Reset Actions */}
      <div className="flex items-center gap-2 pt-0.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="flex-1"
          onClick={() => randomizeDesignSystem(locks)}
        >
          <IconPlaceholder
            lucide="Shuffle"
            hugeicons="ShuffleIcon"
            remixicon="RiShuffleLine"
          />
          {t("customizerShuffle")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setResetDialogOpen(true)}
        >
          <IconPlaceholder
            lucide="RotateCcw"
            hugeicons="RotateLeft01Icon"
            remixicon="RiRestartLine"
          />
          {t("customizerReset")}
        </Button>
      </div>

      <AlertDialog open={resetDialogOpen} onOpenChange={setResetDialogOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("customizerResetTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("customizerResetDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("customizerCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setLocks(new Set());
                resetDesignSystem();
              }}
            >
              {t("customizerResetConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
