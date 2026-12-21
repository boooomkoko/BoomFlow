import { createContext, useContext } from "react"

import type {
  BaseColorName,
  ChartColorName,
  ThemeName,
} from "@/components/design-system/themes"
import type {
  DesignSystemTokens,
  LockableParam,
  MenuAccentName,
  MenuColorName,
  RadiusName,
} from "@/components/design-system/theme-builder"
import {
  DEFAULT_DESIGN_SYSTEM,
  DEFAULT_UI_SCALE,
  PRESETS,
  type FontHeadingName,
  type FontName,
  type IconLibraryName,
  type PresetName,
  type StyleName,
  type StylePreset,
  type UiScale,
} from "@/components/style-options"

export interface StyleContextValue extends DesignSystemTokens {
  effectiveIconLibrary: IconLibraryName
  setStyle: (style: StyleName) => void
  setBaseColor: (baseColor: BaseColorName) => void
  setThemeColor: (theme: ThemeName) => void
  setChartColor: (chartColor: ChartColorName) => void
  setFont: (font: FontName) => void
  setFontHeading: (fontHeading: FontHeadingName) => void
  setIconLibrary: (iconLibrary: IconLibraryName) => void
  setRadius: (radius: RadiusName) => void
  setMenuColor: (menuColor: MenuColorName) => void
  setMenuAccent: (menuAccent: MenuAccentName) => void
  updateDesignSystem: (patch: Partial<DesignSystemTokens>) => void
  setPreviewOverride: (override: Partial<DesignSystemTokens>) => void
  clearPreviewOverride: () => void
  randomizeDesignSystem: (locks?: ReadonlySet<LockableParam>) => void
  resetDesignSystem: () => void
  uiScale: UiScale
  setUiScale: (scale: UiScale) => void
  presets: readonly StylePreset[]
  preset: PresetName | "custom"
  applyPreset: (presetName: PresetName) => void
}

export const StyleContext = createContext<StyleContextValue>({
  ...DEFAULT_DESIGN_SYSTEM,
  effectiveIconLibrary: DEFAULT_DESIGN_SYSTEM.iconLibrary,
  setStyle: () => {},
  setBaseColor: () => {},
  setThemeColor: () => {},
  setChartColor: () => {},
  setFont: () => {},
  setFontHeading: () => {},
  setIconLibrary: () => {},
  setRadius: () => {},
  setMenuColor: () => {},
  setMenuAccent: () => {},
  updateDesignSystem: () => {},
  setPreviewOverride: () => {},
  clearPreviewOverride: () => {},
  randomizeDesignSystem: () => {},
  resetDesignSystem: () => {},
  uiScale: DEFAULT_UI_SCALE,
  setUiScale: () => {},
  presets: PRESETS,
  preset: "custom",
  applyPreset: () => {},
})

export function useStyle() {
  return useContext(StyleContext)
}
