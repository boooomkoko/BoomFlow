import { iconLibraries, type IconLibraryName as ShadcnIconLibraryName } from "shadcn/icons"

import type {
  BaseColorName,
  ChartColorName,
  ThemeName,
} from "@/components/design-system/themes"
import type {
  DesignSystemTokens,
  MenuAccentName,
  MenuColorName,
  RadiusName,
} from "@/components/design-system/theme-builder"

export const STYLE_NAMES = ["nova", "vega", "maia", "lyra", "mira", "luma", "rhea"] as const
export type StyleName = (typeof STYLE_NAMES)[number]

export const FONT_OPTIONS = [
  {
    value: "geist",
    label: "Geist",
    type: "sans" as const,
    family:
      '"Geist Variable", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "inter",
    label: "Inter",
    type: "sans" as const,
    family:
      '"Inter", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "ibm-plex-sans",
    label: "IBM Plex Sans",
    type: "sans" as const,
    family:
      '"IBM Plex Sans Variable", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "figtree",
    label: "Figtree",
    type: "sans" as const,
    family:
      '"Figtree", "Segoe UI", "DengXian", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "dm-sans",
    label: "DM Sans",
    type: "sans" as const,
    family:
      '"DM Sans Variable", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "space-grotesk",
    label: "Space Grotesk",
    type: "sans" as const,
    family:
      '"Space Grotesk Variable", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    value: "jetbrains-mono",
    label: "JetBrains Mono",
    type: "mono" as const,
    family:
      '"JetBrains Mono", "Consolas", "Microsoft YaHei UI", "Noto Sans SC", monospace',
  },
  {
    value: "geist-mono",
    label: "Geist Mono",
    type: "mono" as const,
    family:
      '"Geist Mono Variable", "Consolas", "Microsoft YaHei UI", "Noto Sans SC", monospace',
  },
] as const

export type FontName = (typeof FONT_OPTIONS)[number]["value"]
export type FontHeadingName = "inherit" | FontName

export type IconLibraryName = Extract<
  ShadcnIconLibraryName,
  "lucide" | "remixicon" | "hugeicons"
>

export const ICON_LIBRARY_OPTIONS: Array<{
  value: IconLibraryName
  label: string
  description: string
}> = [
  {
    value: "lucide",
    label: iconLibraries.lucide.title,
    description: "Clean open-source icons with a familiar line style.",
  },
  {
    value: "hugeicons",
    label: iconLibraries.hugeicons.title,
    description: "Dense and expressive icon set used by official presets.",
  },
  {
    value: "remixicon",
    label: iconLibraries.remixicon.title,
    description: "Product-focused icon language with broad coverage.",
  },
]

export interface StylePreset {
  name: string
  title: string
  description: string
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

export const DEFAULT_DESIGN_SYSTEM: DesignSystemTokens = {
  style: "nova",
  baseColor: "neutral",
  theme: "neutral",
  chartColor: "neutral",
  font: "inter",
  fontHeading: "inherit",
  iconLibrary: "hugeicons",
  radius: "default",
  menuColor: "default",
  menuAccent: "subtle",
}

export const PRESETS = [
  {
    name: "radix-vega",
    title: "Vega",
    description: "Vega / Lucide / Inter",
    style: "vega",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "inter",
    fontHeading: "inherit",
    iconLibrary: "lucide",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-nova",
    title: "Nova",
    description: "Nova / HugeIcons / Inter",
    style: "nova",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "inter",
    fontHeading: "inherit",
    iconLibrary: "hugeicons",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-maia",
    title: "Maia",
    description: "Maia / HugeIcons / Figtree",
    style: "maia",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "figtree",
    fontHeading: "inherit",
    iconLibrary: "hugeicons",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-lyra",
    title: "Lyra",
    description: "Lyra / Remixicon / JetBrains Mono",
    style: "lyra",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "jetbrains-mono",
    fontHeading: "inherit",
    iconLibrary: "remixicon",
    radius: "none",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-mira",
    title: "Mira",
    description: "Mira / HugeIcons / Inter",
    style: "mira",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "inter",
    fontHeading: "inherit",
    iconLibrary: "hugeicons",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-luma",
    title: "Luma",
    description: "Luma / HugeIcons / Figtree",
    style: "luma",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "figtree",
    fontHeading: "inherit",
    iconLibrary: "hugeicons",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
  {
    name: "radix-rhea",
    title: "Rhea",
    description: "Rhea / Lucide / Inter",
    style: "rhea",
    baseColor: "neutral",
    theme: "neutral",
    chartColor: "neutral",
    font: "inter",
    fontHeading: "inherit",
    iconLibrary: "lucide",
    radius: "default",
    menuColor: "default",
    menuAccent: "subtle",
  },
] as const satisfies readonly StylePreset[]

export type PresetName = (typeof PRESETS)[number]["name"]

export const UI_SCALE_OPTIONS = [
  { value: 0.75, label: "75%" },
  { value: 0.8, label: "80%" },
  { value: 0.85, label: "85%" },
  { value: 0.9, label: "90%" },
  { value: 0.95, label: "95%" },
  { value: 1, label: "100%" },
  { value: 1.05, label: "105%" },
  { value: 1.1, label: "110%" },
  { value: 1.15, label: "115%" },
  { value: 1.2, label: "120%" },
  { value: 1.25, label: "125%" },
  { value: 1.35, label: "135%" },
  { value: 1.5, label: "150%" },
] as const

export type UiScale = (typeof UI_SCALE_OPTIONS)[number]["value"]

export const DEFAULT_UI_SCALE: UiScale = 1
