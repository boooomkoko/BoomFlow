import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import enCommon from "./locales/en/common.json";
import enSettings from "./locales/en/settings.json";
import enStore from "./locales/en/store.json";
import enConstants from "./locales/en/constants.json";
import enHeaderFooter from "./locales/en/header-footer.json";
import enHome from "./locales/en/home.json";
import enSilkTool from "./locales/en/silk-tool.json";
import enAutoRefdes from "./locales/en/auto-refdes.json";
import enRouteCopy from "./locales/en/route-copy.json";
import enCalculator from "./locales/en/calculator.json";
import enAutoVia from "./locales/en/auto-via.json";
import enDiffViaKeepout from "./locales/en/diff-via-keepout.json";
import enPadCornerVoid from "./locales/en/pad-corner-void.json";
import enQuickXnet from "./locales/en/quick-xnet.json";
import enColorPreset from "./locales/en/color-preset.json";
import enLibPath from "./locales/en/lib-path.json";
import enEnvShortcut from "./locales/en/env-shortcut.json";
import enQuickGrids from "./locales/en/quick-grids.json";
import enLayerView from "./locales/en/layer-view.json";
import enStackupManager from "./locales/en/stackup-manager.json";
import enQuickExport from "./locales/en/quick-export.json";
import enDesignQa from "./locales/en/design-qa.json";
import enDcIr from "./locales/en/dc-ir.json";
import enAddDynShape from "./locales/en/add-dyn-shape.json";
import enExportSymbol from "./locales/en/export-symbol.json";
import enCaptureOffpage from "./locales/en/capture-offpage.json";
import enCaptureReannotate from "./locales/en/capture-reannotate.json";
import enCapturePartAnnotation from "./locales/en/capture-part-annotation.json";
import enCapturePropertyManager from "./locales/en/capture-property-manager.json";
import enCaptureHoverTooltip from "./locales/en/capture-hover-tooltip.json";
import enLibraryCreator from "./locales/en/library-creator.json";
import enCustomSkill from "./locales/en/custom-skill.json";
import enOta from "./locales/en/ota.json";
import enErrors from "./locales/en/errors.json";

import zhCommon from "./locales/zh/common.json";
import zhSettings from "./locales/zh/settings.json";
import zhStore from "./locales/zh/store.json";
import zhConstants from "./locales/zh/constants.json";
import zhHeaderFooter from "./locales/zh/header-footer.json";
import zhHome from "./locales/zh/home.json";
import zhSilkTool from "./locales/zh/silk-tool.json";
import zhAutoRefdes from "./locales/zh/auto-refdes.json";
import zhRouteCopy from "./locales/zh/route-copy.json";
import zhCalculator from "./locales/zh/calculator.json";
import zhAutoVia from "./locales/zh/auto-via.json";
import zhDiffViaKeepout from "./locales/zh/diff-via-keepout.json";
import zhPadCornerVoid from "./locales/zh/pad-corner-void.json";
import zhQuickXnet from "./locales/zh/quick-xnet.json";
import zhColorPreset from "./locales/zh/color-preset.json";
import zhLibPath from "./locales/zh/lib-path.json";
import zhEnvShortcut from "./locales/zh/env-shortcut.json";
import zhQuickGrids from "./locales/zh/quick-grids.json";
import zhLayerView from "./locales/zh/layer-view.json";
import zhStackupManager from "./locales/zh/stackup-manager.json";
import zhQuickExport from "./locales/zh/quick-export.json";
import zhDesignQa from "./locales/zh/design-qa.json";
import zhDcIr from "./locales/zh/dc-ir.json";
import zhAddDynShape from "./locales/zh/add-dyn-shape.json";
import zhExportSymbol from "./locales/zh/export-symbol.json";
import zhCaptureOffpage from "./locales/zh/capture-offpage.json";
import zhCaptureReannotate from "./locales/zh/capture-reannotate.json";
import zhCapturePartAnnotation from "./locales/zh/capture-part-annotation.json";
import zhCapturePropertyManager from "./locales/zh/capture-property-manager.json";
import zhCaptureHoverTooltip from "./locales/zh/capture-hover-tooltip.json";
import zhLibraryCreator from "./locales/zh/library-creator.json";
import zhCustomSkill from "./locales/zh/custom-skill.json";
import zhOta from "./locales/zh/ota.json";
import zhErrors from "./locales/zh/errors.json";

const LANGUAGE_STORAGE_KEY = "boomflow-language";
const SUPPORTED_LANGUAGES = ["en", "zh"] as const;
type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
const DEFAULT_LANGUAGE: SupportedLanguage = "zh";
const HTML_LANG_BY_LANGUAGE: Record<SupportedLanguage, string> = {
  en: "en",
  zh: "zh-CN",
};

function toHtmlLang(lng: string): string {
  return HTML_LANG_BY_LANGUAGE[lng as SupportedLanguage] ?? lng;
}

function getInitialLanguage(): SupportedLanguage {
  if (typeof window === "undefined") return DEFAULT_LANGUAGE;
  const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
  if (saved && SUPPORTED_LANGUAGES.includes(saved as SupportedLanguage)) {
    return saved as SupportedLanguage;
  }
  return DEFAULT_LANGUAGE;
}

i18n.use(initReactI18next).init({
  resources: {
    en: {
      common: enCommon,
      settings: enSettings,
      store: enStore,
      constants: enConstants,
      "header-footer": enHeaderFooter,
      home: enHome,
      "silk-tool": enSilkTool,
      "auto-refdes": enAutoRefdes,
      "route-copy": enRouteCopy,
      calculator: enCalculator,
      "auto-via": enAutoVia,
      "diff-via-keepout": enDiffViaKeepout,
      "pad-corner-void": enPadCornerVoid,
      "quick-xnet": enQuickXnet,
      "color-preset": enColorPreset,
      "lib-path": enLibPath,
      "env-shortcut": enEnvShortcut,
      "quick-grids": enQuickGrids,
      "layer-view": enLayerView,
      "stackup-manager": enStackupManager,
      "quick-export": enQuickExport,
      "design-qa": enDesignQa,
      "dc-ir": enDcIr,
      "add-dyn-shape": enAddDynShape,
      "export-symbol": enExportSymbol,
      "capture-offpage": enCaptureOffpage,
      "capture-reannotate": enCaptureReannotate,
      "capture-part-annotation": enCapturePartAnnotation,
      "capture-property-manager": enCapturePropertyManager,
      "capture-hover-tooltip": enCaptureHoverTooltip,
      "library-creator": enLibraryCreator,
      "custom-skill": enCustomSkill,
      ota: enOta,
      errors: enErrors,
    },
    zh: {
      common: zhCommon,
      settings: zhSettings,
      store: zhStore,
      constants: zhConstants,
      "header-footer": zhHeaderFooter,
      home: zhHome,
      "silk-tool": zhSilkTool,
      "auto-refdes": zhAutoRefdes,
      "route-copy": zhRouteCopy,
      calculator: zhCalculator,
      "auto-via": zhAutoVia,
      "diff-via-keepout": zhDiffViaKeepout,
      "pad-corner-void": zhPadCornerVoid,
      "quick-xnet": zhQuickXnet,
      "color-preset": zhColorPreset,
      "lib-path": zhLibPath,
      "env-shortcut": zhEnvShortcut,
      "quick-grids": zhQuickGrids,
      "layer-view": zhLayerView,
      "stackup-manager": zhStackupManager,
      "quick-export": zhQuickExport,
      "design-qa": zhDesignQa,
      "dc-ir": zhDcIr,
      "add-dyn-shape": zhAddDynShape,
      "export-symbol": zhExportSymbol,
      "capture-offpage": zhCaptureOffpage,
      "capture-reannotate": zhCaptureReannotate,
      "capture-part-annotation": zhCapturePartAnnotation,
      "capture-property-manager": zhCapturePropertyManager,
      "capture-hover-tooltip": zhCaptureHoverTooltip,
      "library-creator": zhLibraryCreator,
      "custom-skill": zhCustomSkill,
      ota: zhOta,
      errors: zhErrors,
    },
  },
  lng: getInitialLanguage(),
  fallbackLng: "en",
  ns: ["common"],
  defaultNS: "common",
  interpolation: {
    escapeValue: false,
  },
});

i18n.on("languageChanged", (lng) => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, lng);
  document.documentElement.lang = toHtmlLang(lng);
});

if (typeof document !== "undefined") {
  document.documentElement.lang = toHtmlLang(i18n.language);
}

export { LANGUAGE_STORAGE_KEY, SUPPORTED_LANGUAGES };
export type { SupportedLanguage };
export default i18n;
