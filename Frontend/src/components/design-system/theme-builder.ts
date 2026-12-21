import {
  BASE_COLORS,
  getBaseColor,
  getTheme,
  getThemesForBaseColor,
  type BaseColorName,
  type ChartColorName,
  type ThemeName,
} from "@/components/design-system/themes"
import type {
  FontHeadingName,
  FontName,
  IconLibraryName,
  StyleName,
} from "@/components/style-options"

export const MENU_ACCENTS = [
  { value: "subtle", label: "Subtle" },
  { value: "bold", label: "Bold" },
] as const

export type MenuAccentItem = (typeof MENU_ACCENTS)[number]
export type MenuAccentName = MenuAccentItem["value"]

export const MENU_COLORS = [
  { value: "default", label: "Default / Solid" },
  { value: "default-translucent", label: "Default / Translucent" },
  { value: "inverted", label: "Inverted / Solid" },
  { value: "inverted-translucent", label: "Inverted / Translucent" },
] as const

export type MenuColorItem = (typeof MENU_COLORS)[number]
export type MenuColorName = MenuColorItem["value"]

export const RADII = [
  { name: "default", label: "Default", value: "" },
  { name: "none", label: "None", value: "0" },
  { name: "small", label: "Small", value: "0.45rem" },
  { name: "medium", label: "Medium", value: "0.625rem" },
  { name: "large", label: "Large", value: "0.875rem" },
] as const

export type RadiusItem = (typeof RADII)[number]
export type RadiusName = RadiusItem["name"]

export type LockableParam =
  | "style"
  | "baseColor"
  | "theme"
  | "chartColor"
  | "iconLibrary"
  | "font"
  | "fontHeading"
  | "menuAccent"
  | "menuColor"
  | "radius"

export interface DesignSystemTokens {
  style: StyleName
  baseColor: BaseColorName
  theme: ThemeName
  chartColor: ChartColorName
  font: FontName
  fontHeading: FontHeadingName
  iconLibrary: IconLibraryName
  radius: RadiusName
  menuColor: MenuColorName
  menuAccent: MenuAccentName
}

export function isMenuAccentName(value: string | null | undefined): value is MenuAccentName {
  return typeof value === "string" && MENU_ACCENTS.some((item) => item.value === value)
}

export function isMenuColorName(value: string | null | undefined): value is MenuColorName {
  return typeof value === "string" && MENU_COLORS.some((item) => item.value === value)
}

export function isRadiusName(value: string | null | undefined): value is RadiusName {
  return typeof value === "string" && RADII.some((item) => item.name === value)
}

export function isTranslucentMenuColor(menuColor: MenuColorName): boolean {
  return menuColor === "default-translucent" || menuColor === "inverted-translucent"
}

export function isInvertedMenuColor(menuColor: MenuColorName): boolean {
  return menuColor === "inverted" || menuColor === "inverted-translucent"
}

export function isRadiusLockedForStyle(style: StyleName): boolean {
  return style === "lyra"
}

export function resolveEffectiveRadius(style: StyleName, radius: RadiusName): RadiusName {
  if (isRadiusLockedForStyle(style)) {
    return "none"
  }
  if (style === "rhea" && radius === "large") {
    return "default"
  }
  return radius
}

export interface BuiltRegistryThemeVars {
  theme?: Record<string, string>
  light: Record<string, string>
  dark: Record<string, string>
}

export function buildRegistryThemeVars(
  config: Pick<DesignSystemTokens, "style" | "baseColor" | "theme" | "chartColor" | "menuAccent" | "radius">
): BuiltRegistryThemeVars | null {
  const baseColor = getBaseColor(config.baseColor)
  const theme = getTheme(config.theme)

  if (!baseColor || !theme) {
    return null
  }

  const lightVars: Record<string, string> = {
    ...(baseColor.cssVars.light ?? {}),
    ...(theme.cssVars.light ?? {}),
  }
  const darkVars: Record<string, string> = {
    ...(baseColor.cssVars.dark ?? {}),
    ...(theme.cssVars.dark ?? {}),
  }

  const chartTheme = getTheme(config.chartColor)
  if (chartTheme) {
    const chartLight = chartTheme.cssVars.light as Record<string, string> | undefined
    const chartDark = chartTheme.cssVars.dark as Record<string, string> | undefined
    for (let i = 1; i <= 5; i += 1) {
      const key = `chart-${i}`
      if (chartLight?.[key]) lightVars[key] = chartLight[key]
      if (chartDark?.[key]) darkVars[key] = chartDark[key]
    }
  }

  if (config.menuAccent === "bold") {
    lightVars.accent = lightVars.primary
    lightVars["accent-foreground"] = lightVars["primary-foreground"]
    darkVars.accent = darkVars.primary
    darkVars["accent-foreground"] = darkVars["primary-foreground"]
  }

  const effectiveRadius = resolveEffectiveRadius(config.style, config.radius)
  if (effectiveRadius !== "default") {
    const matchedRadius = RADII.find((r) => r.name === effectiveRadius)
    if (matchedRadius && matchedRadius.value) {
      lightVars.radius = matchedRadius.value
    }
  }

  return {
    light: lightVars,
    dark: darkVars,
  }
}

function buildCssRule(selector: string, cssVars?: Record<string, string>): string {
  const declarations = Object.entries(cssVars ?? {})
    .filter(([, value]) => Boolean(value))
    .map(([key, value]) => `  --${key}: ${value};`)
    .join("\n")

  if (!declarations) {
    return `${selector} {}\n`
  }

  return `${selector} {\n${declarations}\n}\n`
}

export function buildThemeCssText(cssVars: BuiltRegistryThemeVars): string {
  return [
    buildCssRule(":root", {
      ...(cssVars.theme ?? {}),
      ...(cssVars.light ?? {}),
    }),
    buildCssRule(".dark", cssVars.dark),
  ]
    .filter(Boolean)
    .join("\n")
}

// Official shadcn/ui complementary chart color pairings for Shuffle
const CHART_COLOR_PAIRINGS: Record<string, string[]> = {
  red: ["teal", "sky"],
  orange: ["teal", "blue"],
  amber: ["cyan", "indigo"],
  yellow: ["sky", "violet"],
  lime: ["indigo", "pink"],
  green: ["purple", "rose"],
  emerald: ["purple", "red"],
  teal: ["fuchsia", "red"],
  cyan: ["rose", "amber"],
  sky: ["red", "yellow"],
  blue: ["orange", "yellow"],
  indigo: ["amber", "yellow"],
  violet: ["yellow", "lime"],
  purple: ["green", "lime"],
  fuchsia: ["lime", "teal"],
  pink: ["green", "cyan"],
  rose: ["emerald", "sky"],
}

function randomItem<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]
}

export function createRandomizedDesignSystem(
  current: DesignSystemTokens,
  locks: ReadonlySet<LockableParam>,
  options: {
    styles: readonly StyleName[]
    fonts: readonly { value: FontName; type: "sans" | "mono" }[]
    iconLibraries: readonly IconLibraryName[]
  }
): DesignSystemTokens {
  const style = locks.has("style") ? current.style : randomItem(options.styles)

  const baseColor = locks.has("baseColor")
    ? current.baseColor
    : randomItem(BASE_COLORS).name

  const availableThemes = getThemesForBaseColor(baseColor)
  let theme: ThemeName
  if (locks.has("theme")) {
    theme = availableThemes.some((item) => item.name === current.theme)
      ? current.theme
      : baseColor
  } else {
    theme = randomItem(availableThemes).name
  }

  const pairing = CHART_COLOR_PAIRINGS[theme]
  const pairedCharts = pairing
    ? availableThemes.filter((item) => pairing.includes(item.name))
    : []
  const chartPool = pairedCharts.length > 0 ? pairedCharts : availableThemes

  let chartColor: ChartColorName
  if (locks.has("chartColor")) {
    chartColor = availableThemes.some((item) => item.name === current.chartColor)
      ? current.chartColor
      : theme
  } else {
    chartColor = randomItem(chartPool).name
  }

  const fontPool =
    style === "lyra"
      ? options.fonts.filter((f) => f.type === "mono")
      : options.fonts
  const font = locks.has("font")
    ? current.font
    : randomItem(fontPool.length > 0 ? fontPool : options.fonts).value

  let fontHeading: FontHeadingName
  if (locks.has("fontHeading")) {
    fontHeading = current.fontHeading
  } else if (Math.random() < 0.72) {
    fontHeading = "inherit"
  } else {
    const bodyType = options.fonts.find((f) => f.value === font)?.type
    const contrast = options.fonts.filter((f) => f.type !== bodyType && f.value !== font)
    fontHeading = contrast.length > 0 ? randomItem(contrast).value : "inherit"
  }

  const radiusPool =
    style === "lyra"
      ? RADII.filter((r) => r.name === "none")
      : style === "rhea"
        ? RADII.filter((r) => r.name !== "large")
        : RADII
  const rawRadius = locks.has("radius") ? current.radius : randomItem(radiusPool).name
  const radius = resolveEffectiveRadius(style, rawRadius)

  const iconLibrary = locks.has("iconLibrary")
    ? current.iconLibrary
    : randomItem(options.iconLibraries)

  const lockedMenuAccent = locks.has("menuAccent") ? current.menuAccent : undefined
  const menuColorPool =
    !locks.has("menuColor") && lockedMenuAccent === "bold"
      ? MENU_COLORS.filter((m) => !isTranslucentMenuColor(m.value))
      : MENU_COLORS
  const menuColor = locks.has("menuColor")
    ? current.menuColor
    : randomItem(menuColorPool).value

  const menuAccent: MenuAccentName =
    locks.has("menuAccent") || isTranslucentMenuColor(menuColor)
      ? current.menuAccent === "bold" && isTranslucentMenuColor(menuColor)
        ? "subtle"
        : current.menuAccent
      : randomItem(MENU_ACCENTS).value

  return {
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
  }
}
