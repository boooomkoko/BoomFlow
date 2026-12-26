import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTheme } from "next-themes"

import {
  BASE_COLOR_BORDER_HEX,
  getThemesForBaseColor,
  isBaseColorName,
  isThemeName,
  type BaseColorName,
  type ChartColorName,
  type ThemeName,
} from "@/components/design-system/themes"
import {
  buildRegistryThemeVars,
  buildThemeCssText,
  createRandomizedDesignSystem,
  isInvertedMenuColor,
  isMenuAccentName,
  isMenuColorName,
  isRadiusName,
  isTranslucentMenuColor,
  resolveEffectiveRadius,
  type DesignSystemTokens,
  type LockableParam,
  type MenuAccentName,
  type MenuColorName,
  type RadiusName,
} from "@/components/design-system/theme-builder"
import { StyleContext } from "@/components/style-context"
import {
  DEFAULT_DESIGN_SYSTEM,
  DEFAULT_UI_SCALE,
  FONT_OPTIONS,
  ICON_LIBRARY_OPTIONS,
  PRESETS,
  STYLE_NAMES,
  UI_SCALE_OPTIONS,
  type FontHeadingName,
  type FontName,
  type IconLibraryName,
  type PresetName,
  type StyleName,
  type UiScale,
} from "@/components/style-options"
import {
  boomflowApi,
  isNativeBridgeAvailable,
} from "@/features/boomflow/api/boomflow-api"

const STYLE_STORAGE_KEY = "boomflow-style"
const BASE_COLOR_STORAGE_KEY = "boomflow-base-color"
const THEME_COLOR_STORAGE_KEY = "boomflow-theme-color"
const CHART_COLOR_STORAGE_KEY = "boomflow-chart-color"
const FONT_STORAGE_KEY = "boomflow-font"
const FONT_HEADING_STORAGE_KEY = "boomflow-font-heading"
const ICON_LIBRARY_STORAGE_KEY = "boomflow-icon-library"
const RADIUS_STORAGE_KEY = "boomflow-radius"
const MENU_COLOR_STORAGE_KEY = "boomflow-menu-color"
const MENU_ACCENT_STORAGE_KEY = "boomflow-menu-accent"
const UI_SCALE_STORAGE_KEY = "boomflow-ui-scale"

const MANAGED_STORAGE_KEYS = new Set([
  STYLE_STORAGE_KEY,
  BASE_COLOR_STORAGE_KEY,
  THEME_COLOR_STORAGE_KEY,
  CHART_COLOR_STORAGE_KEY,
  FONT_STORAGE_KEY,
  FONT_HEADING_STORAGE_KEY,
  ICON_LIBRARY_STORAGE_KEY,
  RADIUS_STORAGE_KEY,
  MENU_COLOR_STORAGE_KEY,
  MENU_ACCENT_STORAGE_KEY,
  UI_SCALE_STORAGE_KEY,
])

const THEME_STYLE_ELEMENT_ID = "design-system-theme-vars"
const PREVIEW_OVERRIDE_DEBOUNCE_MS = 50

function isStyleName(value: string | null): value is StyleName {
  return value !== null && STYLE_NAMES.includes(value as StyleName)
}

function isFontName(value: string | null): value is FontName {
  return value !== null && FONT_OPTIONS.some((fontOption) => fontOption.value === value)
}

function isFontHeadingName(value: string | null): value is FontHeadingName {
  return value === "inherit" || isFontName(value)
}

function isIconLibraryName(value: string | null): value is IconLibraryName {
  return value !== null && ICON_LIBRARY_OPTIONS.some((option) => option.value === value)
}

function parseUiScale(value: string | null): UiScale | null {
  if (value === null) {
    return null
  }
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return null
  }
  const matched = UI_SCALE_OPTIONS.find((option) => Math.abs(option.value - numeric) < 1e-6)
  return matched ? matched.value : null
}

function safeStorageGet(key: string): string | null {
  if (typeof window === "undefined") {
    return null
  }
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeStorageSet(key: string, value: string): void {
  if (typeof window === "undefined") {
    return
  }
  try {
    localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

interface DesignSystemState extends DesignSystemTokens {
  uiScale: UiScale
}

function normalizeDesignSystemPatch(
  previous: DesignSystemTokens,
  patch: Partial<DesignSystemTokens>
): DesignSystemTokens {
  const nextStyle = patch.style ?? previous.style
  const nextBaseColor = patch.baseColor ?? previous.baseColor
  const availableThemes = getThemesForBaseColor(nextBaseColor)

  let nextTheme = patch.theme ?? previous.theme
  if (patch.baseColor !== undefined && patch.theme === undefined) {
    if (isBaseColorName(previous.theme)) {
      nextTheme = nextBaseColor
    }
  }
  if (!availableThemes.some((item) => item.name === nextTheme)) {
    nextTheme = nextBaseColor
  }

  let nextChartColor = patch.chartColor ?? previous.chartColor
  if (patch.baseColor !== undefined && patch.chartColor === undefined) {
    if (isBaseColorName(previous.chartColor)) {
      nextChartColor = nextBaseColor
    }
  }
  if (!availableThemes.some((item) => item.name === nextChartColor)) {
    nextChartColor = nextTheme
  }

  const rawRadius = patch.radius ?? previous.radius
  const nextRadius = resolveEffectiveRadius(nextStyle, rawRadius)

  const nextMenuColor = patch.menuColor ?? previous.menuColor
  let nextMenuAccent = patch.menuAccent ?? previous.menuAccent
  if (isTranslucentMenuColor(nextMenuColor)) {
    nextMenuAccent = "subtle"
  }

  return {
    style: nextStyle,
    baseColor: nextBaseColor,
    theme: nextTheme,
    chartColor: nextChartColor,
    font: patch.font ?? previous.font,
    fontHeading: patch.fontHeading ?? previous.fontHeading,
    iconLibrary: patch.iconLibrary ?? previous.iconLibrary,
    radius: nextRadius,
    menuColor: nextMenuColor,
    menuAccent: nextMenuAccent,
  }
}

function persistDesignSystemTokens(tokens: DesignSystemTokens): void {
  safeStorageSet(STYLE_STORAGE_KEY, tokens.style)
  safeStorageSet(BASE_COLOR_STORAGE_KEY, tokens.baseColor)
  safeStorageSet(THEME_COLOR_STORAGE_KEY, tokens.theme)
  safeStorageSet(CHART_COLOR_STORAGE_KEY, tokens.chartColor)
  safeStorageSet(FONT_STORAGE_KEY, tokens.font)
  safeStorageSet(FONT_HEADING_STORAGE_KEY, tokens.fontHeading)
  safeStorageSet(ICON_LIBRARY_STORAGE_KEY, tokens.iconLibrary)
  safeStorageSet(RADIUS_STORAGE_KEY, tokens.radius)
  safeStorageSet(MENU_COLOR_STORAGE_KEY, tokens.menuColor)
  safeStorageSet(MENU_ACCENT_STORAGE_KEY, tokens.menuAccent)
}

function getInitialState(): DesignSystemState {
  const savedStyle = safeStorageGet(STYLE_STORAGE_KEY)
  const style = isStyleName(savedStyle) ? savedStyle : DEFAULT_DESIGN_SYSTEM.style
  const presetForStyle = PRESETS.find((preset) => preset.style === style)

  const savedBaseColor = safeStorageGet(BASE_COLOR_STORAGE_KEY)
  const baseColor = isBaseColorName(savedBaseColor)
    ? savedBaseColor
    : DEFAULT_DESIGN_SYSTEM.baseColor

  const savedTheme = safeStorageGet(THEME_COLOR_STORAGE_KEY)
  const rawTheme = isThemeName(savedTheme) ? savedTheme : baseColor

  const savedChartColor = safeStorageGet(CHART_COLOR_STORAGE_KEY)
  const rawChartColor = isThemeName(savedChartColor) ? savedChartColor : rawTheme

  const savedFont = safeStorageGet(FONT_STORAGE_KEY)
  const font = isFontName(savedFont)
    ? savedFont
    : (presetForStyle?.font ?? DEFAULT_DESIGN_SYSTEM.font)

  const savedFontHeading = safeStorageGet(FONT_HEADING_STORAGE_KEY)
  const fontHeading = isFontHeadingName(savedFontHeading)
    ? savedFontHeading
    : DEFAULT_DESIGN_SYSTEM.fontHeading

  const savedIconLibrary = safeStorageGet(ICON_LIBRARY_STORAGE_KEY)
  const iconLibrary = isIconLibraryName(savedIconLibrary)
    ? savedIconLibrary
    : (presetForStyle?.iconLibrary ?? DEFAULT_DESIGN_SYSTEM.iconLibrary)

  const savedRadius = safeStorageGet(RADIUS_STORAGE_KEY)
  const rawRadius = isRadiusName(savedRadius) ? savedRadius : DEFAULT_DESIGN_SYSTEM.radius

  const savedMenuColor = safeStorageGet(MENU_COLOR_STORAGE_KEY)
  const menuColor = isMenuColorName(savedMenuColor)
    ? savedMenuColor
    : DEFAULT_DESIGN_SYSTEM.menuColor

  const savedMenuAccent = safeStorageGet(MENU_ACCENT_STORAGE_KEY)
  const menuAccent = isMenuAccentName(savedMenuAccent)
    ? savedMenuAccent
    : DEFAULT_DESIGN_SYSTEM.menuAccent

  const uiScale = parseUiScale(safeStorageGet(UI_SCALE_STORAGE_KEY)) ?? DEFAULT_UI_SCALE

  const normalized = normalizeDesignSystemPatch(DEFAULT_DESIGN_SYSTEM, {
    style,
    baseColor,
    theme: rawTheme,
    chartColor: rawChartColor,
    font,
    fontHeading,
    iconLibrary,
    radius: rawRadius,
    menuColor,
    menuAccent,
  })

  return {
    ...normalized,
    uiScale,
  }
}

function isSameOverride(
  a: Partial<DesignSystemTokens> | null,
  b: Partial<DesignSystemTokens> | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aKeys = Object.keys(a) as (keyof DesignSystemTokens)[]
  const bKeys = Object.keys(b) as (keyof DesignSystemTokens)[]
  return aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key])
}

export function StyleProvider({ children }: { children: ReactNode }) {
  const { theme: activeColorTheme } = useTheme()
  const [designSystemState, setDesignSystemState] = useState<DesignSystemState>(getInitialState)
  const [previewOverride, setPreviewOverrideState] = useState<Partial<DesignSystemTokens> | null>(
    null
  )
  const [isDark, setIsDark] = useState<boolean>(
    () => typeof document !== "undefined" && document.documentElement.classList.contains("dark")
  )
  const previewTimerRef = useRef<number | null>(null)

  const cancelPendingPreview = useCallback(() => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
  }, [])

  useEffect(() => cancelPendingPreview, [cancelPendingPreview])

  useEffect(() => {
    if (typeof document === "undefined") {
      return
    }
    const rootElement = document.documentElement
    const syncDark = () => {
      setIsDark(rootElement.classList.contains("dark"))
    }
    syncDark()
    const observer = new MutationObserver(syncDark)
    observer.observe(rootElement, {
      attributes: true,
      attributeFilter: ["class"],
    })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key && MANAGED_STORAGE_KEYS.has(event.key)) {
        setDesignSystemState(getInitialState())
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const updateDesignSystem = useCallback((patch: Partial<DesignSystemTokens>) => {
    setDesignSystemState((previous) => {
      const nextTokens = normalizeDesignSystemPatch(previous, patch)
      persistDesignSystemTokens(nextTokens)
      return {
        ...nextTokens,
        uiScale: previous.uiScale,
      }
    })
  }, [])

  const setStyle = useCallback(
    (nextStyle: StyleName) => updateDesignSystem({ style: nextStyle }),
    [updateDesignSystem]
  )

  const setBaseColor = useCallback(
    (nextBaseColor: BaseColorName) => updateDesignSystem({ baseColor: nextBaseColor }),
    [updateDesignSystem]
  )

  const setThemeColor = useCallback(
    (nextTheme: ThemeName) => updateDesignSystem({ theme: nextTheme }),
    [updateDesignSystem]
  )

  const setChartColor = useCallback(
    (nextChartColor: ChartColorName) => updateDesignSystem({ chartColor: nextChartColor }),
    [updateDesignSystem]
  )

  const setFont = useCallback(
    (nextFont: FontName) => updateDesignSystem({ font: nextFont }),
    [updateDesignSystem]
  )

  const setFontHeading = useCallback(
    (nextFontHeading: FontHeadingName) => updateDesignSystem({ fontHeading: nextFontHeading }),
    [updateDesignSystem]
  )

  const setIconLibrary = useCallback(
    (nextIconLibrary: IconLibraryName) => updateDesignSystem({ iconLibrary: nextIconLibrary }),
    [updateDesignSystem]
  )

  const setRadius = useCallback(
    (nextRadius: RadiusName) => updateDesignSystem({ radius: nextRadius }),
    [updateDesignSystem]
  )

  const setMenuColor = useCallback(
    (nextMenuColor: MenuColorName) => updateDesignSystem({ menuColor: nextMenuColor }),
    [updateDesignSystem]
  )

  const setMenuAccent = useCallback(
    (nextMenuAccent: MenuAccentName) => updateDesignSystem({ menuAccent: nextMenuAccent }),
    [updateDesignSystem]
  )

  const setUiScale = useCallback((nextScale: UiScale) => {
    setDesignSystemState((previous) => ({ ...previous, uiScale: nextScale }))
    safeStorageSet(UI_SCALE_STORAGE_KEY, String(nextScale))
  }, [])

  const applyPreset = useCallback((presetName: PresetName) => {
    const matched = PRESETS.find((currentPreset) => currentPreset.name === presetName)
    if (!matched) {
      return
    }
    const nextTokens: DesignSystemTokens = {
      style: matched.style,
      baseColor: matched.baseColor,
      theme: matched.theme,
      chartColor: matched.chartColor,
      font: matched.font,
      fontHeading: matched.fontHeading,
      iconLibrary: matched.iconLibrary,
      radius: matched.radius,
      menuColor: matched.menuColor,
      menuAccent: matched.menuAccent,
    }
    setDesignSystemState((previous) => ({
      ...nextTokens,
      uiScale: previous.uiScale,
    }))
    persistDesignSystemTokens(nextTokens)
  }, [])

  const resetDesignSystem = useCallback(() => {
    cancelPendingPreview()
    setPreviewOverrideState(null)
    setDesignSystemState((previous) => ({
      ...DEFAULT_DESIGN_SYSTEM,
      uiScale: previous.uiScale,
    }))
    persistDesignSystemTokens(DEFAULT_DESIGN_SYSTEM)
  }, [cancelPendingPreview])

  const randomizeDesignSystem = useCallback(
    (locks?: ReadonlySet<LockableParam>) => {
      cancelPendingPreview()
      setPreviewOverrideState(null)
      setDesignSystemState((previous) => {
        const nextTokens = createRandomizedDesignSystem(
          previous,
          locks ?? new Set<LockableParam>(),
          {
            styles: STYLE_NAMES,
            fonts: FONT_OPTIONS,
            iconLibraries: ICON_LIBRARY_OPTIONS.map((item) => item.value),
          }
        )
        persistDesignSystemTokens(nextTokens)
        return {
          ...nextTokens,
          uiScale: previous.uiScale,
        }
      })
    },
    [cancelPendingPreview]
  )

  const setPreviewOverride = useCallback(
    (next: Partial<DesignSystemTokens>) => {
      cancelPendingPreview()
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null
        setPreviewOverrideState((current) => (isSameOverride(current, next) ? current : next))
      }, PREVIEW_OVERRIDE_DEBOUNCE_MS)
    },
    [cancelPendingPreview]
  )

  const clearPreviewOverride = useCallback(() => {
    cancelPendingPreview()
    setPreviewOverrideState(null)
  }, [cancelPendingPreview])

  const effectiveTokens = useMemo<DesignSystemTokens>(() => {
    if (!previewOverride) {
      return designSystemState
    }
    return normalizeDesignSystemPatch(designSystemState, previewOverride)
  }, [designSystemState, previewOverride])

  // Apply style-* and base-color-* classes synchronously before paint.
  useLayoutEffect(() => {
    const body = document.body
    const classesToRemove: string[] = []

    body.classList.forEach((className) => {
      if (className.startsWith("style-") || className.startsWith("base-color-")) {
        classesToRemove.push(className)
      }
    })

    if (classesToRemove.length) {
      body.classList.remove(...classesToRemove)
    }

    body.classList.add(`style-${effectiveTokens.style}`, `base-color-${effectiveTokens.baseColor}`)
  }, [effectiveTokens.style, effectiveTokens.baseColor])

  // Apply dynamic official OKLCH CSS variables (:root + .dark + --radius + bold accent).
  const registryThemeVars = useMemo(
    () =>
      buildRegistryThemeVars({
        style: effectiveTokens.style,
        baseColor: effectiveTokens.baseColor,
        theme: effectiveTokens.theme,
        chartColor: effectiveTokens.chartColor,
        menuAccent: effectiveTokens.menuAccent,
        radius: effectiveTokens.radius,
      }),
    [
      effectiveTokens.style,
      effectiveTokens.baseColor,
      effectiveTokens.theme,
      effectiveTokens.chartColor,
      effectiveTokens.menuAccent,
      effectiveTokens.radius,
    ]
  )

  useLayoutEffect(() => {
    if (!registryThemeVars) {
      return
    }
    let styleElement = document.getElementById(THEME_STYLE_ELEMENT_ID) as HTMLStyleElement | null
    if (!styleElement) {
      styleElement = document.createElement("style")
      styleElement.id = THEME_STYLE_ELEMENT_ID
      document.head.appendChild(styleElement)
    }
    styleElement.textContent = buildThemeCssText(registryThemeVars)
  }, [registryThemeVars])

  // Apply body font and heading font synchronously.
  useLayoutEffect(() => {
    const bodyFontOption = FONT_OPTIONS.find(
      (currentFont) => currentFont.value === effectiveTokens.font
    )
    if (!bodyFontOption) {
      return
    }

    const headingFontOption =
      effectiveTokens.fontHeading === "inherit"
        ? bodyFontOption
        : (FONT_OPTIONS.find(
            (currentFont) => currentFont.value === effectiveTokens.fontHeading
          ) ?? bodyFontOption)

    const rootElement = document.documentElement
    rootElement.style.setProperty("--font-sans", bodyFontOption.family)
    rootElement.style.setProperty("--font-heading", headingFontOption.family)
    rootElement.dataset.font = effectiveTokens.font
    rootElement.dataset.fontHeading = effectiveTokens.fontHeading
  }, [effectiveTokens.font, effectiveTokens.fontHeading])

  useLayoutEffect(() => {
    document.documentElement.dataset.iconLibrary = effectiveTokens.iconLibrary
  }, [effectiveTokens.iconLibrary])

  // Apply official menu surface (solid vs translucent) and color inversion (.cn-menu-target).
  useLayoutEffect(() => {
    const isInverted = isInvertedMenuColor(effectiveTokens.menuColor)
    const isTranslucent = isTranslucentMenuColor(effectiveTokens.menuColor)
    let frameId = 0

    const updateMenuElements = () => {
      const allElements = document.querySelectorAll<HTMLElement>(
        ".cn-menu-target, [data-menu-translucent]"
      )
      if (allElements.length === 0) {
        return
      }

      allElements.forEach((element) => {
        element.style.transition = "none"
      })

      allElements.forEach((element) => {
        if (element.classList.contains("cn-menu-target")) {
          if (isInverted) {
            element.classList.add("dark")
          } else {
            element.classList.remove("dark")
          }
        }

        if (isTranslucent) {
          element.classList.add("cn-menu-translucent")
          element.removeAttribute("data-menu-translucent")
        } else if (element.classList.contains("cn-menu-translucent")) {
          element.classList.remove("cn-menu-translucent")
          element.setAttribute("data-menu-translucent", "")
        }
      })

      void document.body.offsetHeight
      allElements.forEach((element) => {
        element.style.transition = ""
      })
    }

    const scheduleMenuUpdate = () => {
      if (frameId) {
        return
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = 0
        updateMenuElements()
      })
    }

    updateMenuElements()

    const observer = new MutationObserver(() => {
      scheduleMenuUpdate()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
    })

    return () => {
      observer.disconnect()
      if (frameId) {
        window.cancelAnimationFrame(frameId)
      }
    }
  }, [effectiveTokens.menuColor])

  // Sync Windows native DWM shadow, corner radius, dark mode, and base-color border tint.
  useLayoutEffect(() => {
    if (!isNativeBridgeAvailable()) {
      return
    }

    const effectiveRadius = resolveEffectiveRadius(effectiveTokens.style, effectiveTokens.radius)
    const borderPalette = BASE_COLOR_BORDER_HEX[effectiveTokens.baseColor]
    const borderHex = isDark ? borderPalette.dark : borderPalette.light
    const colorMode: "system" | "light" | "dark" =
      activeColorTheme === "light" || activeColorTheme === "dark" || activeColorTheme === "system"
        ? activeColorTheme
        : "system"

    let cancelled = false
    void boomflowApi
      .setWindowAppearance({
        style: effectiveTokens.style,
        isDark,
        colorMode,
        radius: effectiveRadius,
        borderHex,
      })
      .then((result) => {
        if (cancelled || !result) {
          return
        }
        const rootElement = document.documentElement
        rootElement.dataset.nativeWindowShadow = result.nativeShadow ? "true" : "false"
        rootElement.dataset.nativeWindowCorners = result.nativeCorners ? "true" : "false"
        rootElement.dataset.nativeWindowBorder = result.nativeBorder ? "true" : "false"
        rootElement.style.setProperty("--window-corner-radius", `${result.cornerRadiusPx}px`)
      })
      .catch(() => {
        // Ignore native chrome errors outside desktop host
      })

    return () => {
      cancelled = true
    }
  }, [effectiveTokens.style, effectiveTokens.baseColor, effectiveTokens.radius, isDark, activeColorTheme])

  // Sync WebView zoom / display scale.
  useLayoutEffect(() => {
    const rootElement = document.documentElement
    rootElement.dataset.uiScale = String(designSystemState.uiScale)

    if (isNativeBridgeAvailable()) {
      rootElement.style.zoom = ""
      void boomflowApi.setWindowZoom(designSystemState.uiScale).catch(() => {
        rootElement.style.zoom =
          designSystemState.uiScale === DEFAULT_UI_SCALE ? "" : String(designSystemState.uiScale)
      })
      return
    }

    rootElement.style.zoom =
      designSystemState.uiScale === DEFAULT_UI_SCALE ? "" : String(designSystemState.uiScale)
  }, [designSystemState.uiScale])

  const preset = useMemo<PresetName | "custom">(() => {
    const matchedPreset = PRESETS.find(
      (currentPreset) =>
        currentPreset.style === designSystemState.style &&
        currentPreset.baseColor === designSystemState.baseColor &&
        currentPreset.theme === designSystemState.theme &&
        currentPreset.chartColor === designSystemState.chartColor &&
        currentPreset.font === designSystemState.font &&
        currentPreset.fontHeading === designSystemState.fontHeading &&
        currentPreset.iconLibrary === designSystemState.iconLibrary &&
        currentPreset.radius === designSystemState.radius &&
        currentPreset.menuColor === designSystemState.menuColor &&
        currentPreset.menuAccent === designSystemState.menuAccent
    )
    return matchedPreset?.name ?? "custom"
  }, [designSystemState])

  const value = useMemo(
    () => ({
      style: designSystemState.style,
      baseColor: designSystemState.baseColor,
      theme: designSystemState.theme,
      chartColor: designSystemState.chartColor,
      font: designSystemState.font,
      fontHeading: designSystemState.fontHeading,
      iconLibrary: designSystemState.iconLibrary,
      effectiveIconLibrary: effectiveTokens.iconLibrary,
      radius: designSystemState.radius,
      menuColor: designSystemState.menuColor,
      menuAccent: designSystemState.menuAccent,
      setStyle,
      setBaseColor,
      setThemeColor,
      setChartColor,
      setFont,
      setFontHeading,
      setIconLibrary,
      setRadius,
      setMenuColor,
      setMenuAccent,
      updateDesignSystem,
      setPreviewOverride,
      clearPreviewOverride,
      randomizeDesignSystem,
      resetDesignSystem,
      uiScale: designSystemState.uiScale,
      setUiScale,
      presets: PRESETS,
      preset,
      applyPreset,
    }),
    [
      designSystemState,
      effectiveTokens.iconLibrary,
      setStyle,
      setBaseColor,
      setThemeColor,
      setChartColor,
      setFont,
      setFontHeading,
      setIconLibrary,
      setRadius,
      setMenuColor,
      setMenuAccent,
      updateDesignSystem,
      setPreviewOverride,
      clearPreviewOverride,
      randomizeDesignSystem,
      resetDesignSystem,
      setUiScale,
      preset,
      applyPreset,
    ]
  )

  return <StyleContext.Provider value={value}>{children}</StyleContext.Provider>
}
