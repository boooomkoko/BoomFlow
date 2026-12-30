import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type AnimationEvent as ReactAnimationEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent
} from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import { useStyle } from "@/components/style-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardTitle
} from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput
} from "@/components/ui/input-group";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle
} from "@/components/ui/item";
import { Kbd } from "@/components/ui/kbd";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PluginMarketplaceTab } from "@/features/boomflow/components/plugin-marketplace-tab";
import { resolvePluginText } from "@/features/boomflow/components/declarative-form-renderer";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { resolvePluginVisual } from "@/features/boomflow/utils/plugin-visual";
import {
  buildPluginToolRoutePath,
  buildToolRoutePath,
  navigateApp
} from "@/features/boomflow/router";
import { pluginToolRouteView } from "@/features/boomflow/views/route-views";
import { useAppStore } from "@/features/boomflow/store";
import { useCustomSkillStore } from "@/features/boomflow/stores/custom-skill-store";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
import type { InstalledPluginRecordDto } from "@/features/boomflow/api/boomflow-api";
import {
  getToolById,
  getToolsByCategory,
  isToolDisabled,
  preloadTool,
  TOOL_REGISTRY,
  type AllegroWorkflowGroup,
  type ToolDescriptor
} from "@/features/boomflow/tools";
import type {
  CustomSkillEntry,
  SkillToolItem
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

type HomeTabId = "capture" | "allegro" | "marketplace";
type HomeDensityMode = "grid" | "list";
type TabSlideDirection = "none" | "forward" | "backward";

const HOME_TAB_ORDER: readonly HomeTabId[] = ["capture", "allegro", "marketplace"];

const HOME_TAB_TRIGGER_CLASS =
  "data-active:bg-transparent data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-transparent";

const HOME_TAB_PILL_CLASS =
  "pointer-events-none absolute top-0 left-0 z-0 border border-transparent bg-background opacity-0 shadow-xs transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none style-lyra:shadow-none style-mira:shadow-none style-vega:shadow-sm style-nova:shadow-sm style-luma:shadow-xs dark:border-input dark:bg-input/30 style-luma:dark:border-transparent style-rhea:dark:border-transparent";

const WORKFLOW_GROUP_IDS: readonly AllegroWorkflowGroup[] = [
  "lib",
  "setup",
  "route",
  "qa_output",
  "env",
  "ext"
];

interface HomeLayoutPrefs {
  activeTab: HomeTabId | null;
  density: HomeDensityMode;
}

const HOME_PREFS_STORAGE_KEY = "boomflow-home-prefs-v1";

function loadHomePrefs(): HomeLayoutPrefs {
  const fallback: HomeLayoutPrefs = {
    activeTab: null,
    density: "grid"
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(HOME_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<HomeLayoutPrefs>;
    return {
      activeTab:
        parsed.activeTab === "capture" ||
        parsed.activeTab === "allegro" ||
        parsed.activeTab === "marketplace"
          ? parsed.activeTab
          : null,
      density: parsed.density === "list" ? "list" : "grid"
    };
  } catch {
    return fallback;
  }
}

function saveHomePrefs(prefs: HomeLayoutPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOME_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

const CUSTOM_SKILL_ICON: SkillToolItem["icon"] = {
  lucide: "Terminal",
  hugeicons: "ComputerTerminal01Icon",
  remixicon: "RiTerminalBoxLine"
};

interface HoveredToolPreview {
  title: string;
  description: string;
  icon: SkillToolItem["icon"];
  badge?: {
    label: string;
    variant: "default" | "secondary" | "outline";
    mono?: boolean;
    dot?: boolean;
  };
}

interface HoverPreviewStore {
  getSnapshot: () => HoveredToolPreview | null;
  set: (preview: HoveredToolPreview | null) => void;
  subscribe: (listener: () => void) => () => void;
}

function createHoverPreviewStore(): HoverPreviewStore {
  let current: HoveredToolPreview | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    set: (next) => {
      if (current === next) return;
      if (
        current &&
        next &&
        current.title === next.title &&
        current.description === next.description &&
        current.badge?.label === next.badge?.label &&
        current.badge?.variant === next.badge?.variant
      ) {
        return;
      }
      current = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

const HomeInspectorBar = memo(function HomeInspectorBar({
  store
}: {
  store: HoverPreviewStore;
}) {
  const { t } = useTranslation("home");
  const hoveredTool = useSyncExternalStore(store.subscribe, store.getSnapshot);

  if (!hoveredTool) {
    return (
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <IconPlaceholder
          lucide="Info"
          hugeicons="InformationCircleIcon"
          remixicon="RiInformationLine"
          className="size-3.5 shrink-0 opacity-70"
          aria-hidden="true"
        />
        <span className="truncate">{t("hoverHint")}</span>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 items-start gap-2.5">
      <span className="mt-0.5 inline-flex shrink-0 text-muted-foreground">
        <IconPlaceholder {...hoveredTool.icon} className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">
            {hoveredTool.title}
          </span>
          {hoveredTool.badge ? (
            hoveredTool.badge.dot ? (
              <span
                className="size-1.5 shrink-0 rounded-full bg-primary"
                title={hoveredTool.badge.label}
                aria-label={hoveredTool.badge.label}
              />
            ) : (
              <Badge
                variant={hoveredTool.badge.variant}
                className={cn(
                  "h-4 shrink-0 px-1.5 text-[10px]",
                  hoveredTool.badge.mono && "font-mono font-normal"
                )}
              >
                {hoveredTool.badge.label}
              </Badge>
            )
          ) : null}
        </div>
        <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {hoveredTool.description}
        </p>
      </div>
    </div>
  );
});

HomeInspectorBar.displayName = "HomeInspectorBar";

interface SearchHit {
  key: string;
  kind: "tool" | "skill";
  route: string;
  tool?: ToolDescriptor;
  skill?: CustomSkillEntry;
  title: string;
  subtitle: string;
  description: string;
  domainLabel: string;
  icon: SkillToolItem["icon"];
  disabled: boolean;
  badge?: HoveredToolPreview["badge"];
}

function isMaintenanceTool(tool: ToolDescriptor): boolean {
  return tool.badge === "maintenance";
}

export const HomeView = memo(function HomeView() {
  const { t, i18n } = useTranslation(["home", "constants"]);
  const { style: designStyle, radius: designRadius } = useStyle();

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));
  const captureReady = useAppStore((s) => Boolean(s.captureBridgeStatus?.bridgeReady));

  const customSkills = useCustomSkillStore((s) => s.skills);
  const customSkillsLoaded = useCustomSkillStore((s) => s.loaded);
  const refreshCustomSkills = useCustomSkillStore((s) => s.refreshSkills);

  const installedPlugins = useInstalledPluginsStore((s) => s.plugins);
  const installedPluginsLoaded = useInstalledPluginsStore((s) => s.loaded);
  const refreshInstalledPlugins = useInstalledPluginsStore((s) => s.refreshPlugins);
  const pluginMarketplaceEnabled = useAppStore((s) => s.form.pluginMarketplaceEnabled);

  const usedToolIds = useToolUsageStore((s) => s.usedToolIds);
  const pinnedToolIds = useToolUsageStore((s) => s.pinnedToolIds);
  const markToolUsed = useToolUsageStore((s) => s.markToolUsed);
  const togglePinnedTool = useToolUsageStore((s) => s.togglePinnedTool);

  useEffect(() => {
    if (bridgeAvailable && !customSkillsLoaded) {
      void refreshCustomSkills();
    }
    if (bridgeAvailable && pluginMarketplaceEnabled && !installedPluginsLoaded) {
      void refreshInstalledPlugins();
    }
  }, [
    bridgeAvailable,
    pluginMarketplaceEnabled,
    customSkillsLoaded,
    refreshCustomSkills,
    installedPluginsLoaded,
    refreshInstalledPlugins
  ]);

  const [prefs, setPrefs] = useState<HomeLayoutPrefs>(loadHomePrefs);
  const [homeSearchKeyword, setHomeSearchKeyword] = useState("");
  const [selectedSearchIndex, setSelectedSearchIndex] = useState(0);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [marketplaceRefreshSignal, setMarketplaceRefreshSignal] = useState(0);
  const [marketplaceRefreshing, setMarketplaceRefreshing] = useState(false);
  const [tabSlideDir, setTabSlideDir] = useState<TabSlideDirection>("none");

  const [hoverPreviewStore] = useState(createHoverPreviewStore);
  const homeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const prefsHydratedRef = useRef(false);
  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const tabPillRef = useRef<HTMLSpanElement | null>(null);
  const pillInitializedRef = useRef(false);
  const lastMeasuredTabRef = useRef<HomeTabId | null>(null);

  const isInteractionLocked = busy;
  const normalizedSearch = homeSearchKeyword.trim().toLowerCase();
  const isSearching = normalizedSearch.length > 0;

  // Smart default tab: honor saved preference; otherwise follow whichever host bridge is active
  const fallbackTab: HomeTabId = allegroReady && !captureReady ? "allegro" : "capture";
  const activeTab: HomeTabId =
    prefs.activeTab && (pluginMarketplaceEnabled || prefs.activeTab !== "marketplace")
      ? prefs.activeTab
      : fallbackTab;
  const showGlobalToolSearchResults = isSearching && activeTab !== "marketplace";

  // Lazy-mount each tab on first visit and keep it warm in the DOM thereafter
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<HomeTabId>>(
    () => new Set<HomeTabId>([activeTab])
  );

  // Persist Home preferences asynchronously outside the click/render path
  useEffect(() => {
    if (!prefsHydratedRef.current) {
      prefsHydratedRef.current = true;
      return;
    }
    saveHomePrefs(prefs);
  }, [prefs]);

  const syncTabPill = useCallback((animate: boolean) => {
    const listEl = tabsListRef.current;
    const pillEl = tabPillRef.current;
    if (!listEl || !pillEl) return;
    const activeEl = listEl.querySelector<HTMLElement>(
      '[data-slot="tabs-trigger"][data-state="active"]'
    );
    if (!activeEl) return;
    const width = activeEl.offsetWidth;
    const height = activeEl.offsetHeight;
    if (width <= 0 || height <= 0) return;

    pillEl.style.transition = animate ? "" : "none";
    pillEl.style.transform = `translate3d(${activeEl.offsetLeft}px, ${activeEl.offsetTop}px, 0)`;
    pillEl.style.width = `${width}px`;
    pillEl.style.height = `${height}px`;
    pillEl.style.borderRadius = window.getComputedStyle(activeEl).borderRadius;
    pillEl.style.opacity = "1";
    pillInitializedRef.current = true;
  }, []);

  useLayoutEffect(() => {
    if (showGlobalToolSearchResults) return;
    const tabChanged =
      pillInitializedRef.current &&
      lastMeasuredTabRef.current !== null &&
      lastMeasuredTabRef.current !== activeTab;
    syncTabPill(tabChanged);
    lastMeasuredTabRef.current = activeTab;
  }, [
    activeTab,
    pluginMarketplaceEnabled,
    i18n.language,
    designStyle,
    designRadius,
    showGlobalToolSearchResults,
    syncTabPill
  ]);

  useEffect(() => {
    const listEl = tabsListRef.current;
    if (!listEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncTabPill(false);
    });
    ro.observe(listEl);
    return () => ro.disconnect();
  }, [syncTabPill]);

  const updatePrefs = useCallback((patch: Partial<HomeLayoutPrefs>) => {
    setPrefs((prev) => ({ ...prev, ...patch }));
  }, []);

  const setHoveredTool = useCallback(
    (preview: HoveredToolPreview | null) => {
      hoverPreviewStore.set(preview);
    },
    [hoverPreviewStore]
  );

  const clearHover = useCallback(() => {
    hoverPreviewStore.set(null);
  }, [hoverPreviewStore]);

  const handleTabChange = useCallback(
    (nextValue: string) => {
      const nextTab = nextValue as HomeTabId;
      if (nextTab === activeTab) return;
      const prevIdx = HOME_TAB_ORDER.indexOf(activeTab);
      const nextIdx = HOME_TAB_ORDER.indexOf(nextTab);
      setTabSlideDir(nextIdx >= prevIdx ? "forward" : "backward");
      setVisitedTabs((prev) => {
        if (prev.has(activeTab) && prev.has(nextTab)) return prev;
        const next = new Set(prev);
        next.add(activeTab);
        next.add(nextTab);
        return next;
      });
      updatePrefs({ activeTab: nextTab });
      clearHover();
    },
    [activeTab, updatePrefs, clearHover]
  );

  const handleTabPanelAnimationEnd = useCallback(
    (event: ReactAnimationEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (
        event.animationName === "home-tab-enter-forward" ||
        event.animationName === "home-tab-enter-backward"
      ) {
        setTabSlideDir("none");
      }
    },
    []
  );

  const getToolBadge = useCallback(
    (toolOrId: ToolDescriptor | string): HoveredToolPreview["badge"] => {
      const tool = typeof toolOrId === "string" ? getToolById(toolOrId) : toolOrId;
      const toolId = typeof toolOrId === "string" ? toolOrId : toolOrId.id;
      if (tool?.badge === "maintenance") {
        return { label: t("maintenanceBadge"), variant: "secondary" };
      }
      if (tool?.badge === "beta") {
        return { label: "Beta", variant: "outline" };
      }
      if (!usedToolIds.has(toolId)) {
        return { label: "New", variant: "default", dot: true };
      }
      return undefined;
    },
    [usedToolIds, t]
  );

  const captureTools = useMemo(() => getToolsByCategory("capture"), []);
  const allegroAllTools = useMemo(() => getToolsByCategory("allegro"), []);
  const allegroActiveTools = useMemo(
    () => allegroAllTools.filter((tool) => !isMaintenanceTool(tool)),
    [allegroAllTools]
  );
  const allegroMaintenanceTools = useMemo(
    () => allegroAllTools.filter(isMaintenanceTool),
    [allegroAllTools]
  );

  const enabledToolPlugins = useMemo(
    () =>
      pluginMarketplaceEnabled
        ? installedPlugins.filter(
            (p) =>
              p.status === "enabled" &&
              (p.manifest.contributes?.commands?.length ?? 0) > 0
          )
        : [],
    [installedPlugins, pluginMarketplaceEnabled]
  );

  const capturePlugins = useMemo(
    () =>
      enabledToolPlugins.filter((p) =>
        (p.manifest.contributes?.commands ?? []).some((c) => c.host === "capture")
      ),
    [enabledToolPlugins]
  );

  const allegroPlugins = useMemo(
    () =>
      enabledToolPlugins.filter((p) =>
        (p.manifest.contributes?.commands ?? []).some(
          (c) => c.host === "allegro" || c.host === "standalone"
        )
      ),
    [enabledToolPlugins]
  );

  const pinnedTools = useMemo(() => {
    const out: ToolDescriptor[] = [];
    for (const id of pinnedToolIds) {
      const tool = getToolById(id);
      if (tool && !isMaintenanceTool(tool)) {
        out.push(tool);
      }
    }
    return out;
  }, [pinnedToolIds]);

  const pinnedIdSet = useMemo(() => new Set(pinnedToolIds), [pinnedToolIds]);

  const globalSearchHits = useMemo<SearchHit[]>(() => {
    if (!isSearching) return [];
    const hits: SearchHit[] = [];
    for (const tool of TOOL_REGISTRY) {
      const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
      const translatedKeyword = tool.keywordKey ? t(tool.keywordKey) : (tool.keyword ?? "");
      const translatedDesc = tool.descriptionKey ? t(tool.descriptionKey) : tool.description;
      const tags = Array.isArray(tool.tags) ? tool.tags.join(" ") : "";
      const searchable = [
        tool.id,
        tool.title,
        tool.keyword ?? "",
        tool.description,
        tool.searchAliases ?? "",
        translatedTitle,
        translatedKeyword,
        translatedDesc,
        tags,
        tool.category,
        ...(tool.categories ?? [])
      ]
        .join(" ")
        .toLowerCase();

      if (!searchable.includes(normalizedSearch)) continue;

      const isBoth =
        Array.isArray(tool.categories) &&
        tool.categories.includes("capture") &&
        tool.categories.includes("allegro");
      const domainLabel = isBoth
        ? t("domainBoth")
        : tool.category === "capture"
          ? "Capture"
          : "Allegro";

      hits.push({
        key: `tool:${tool.id}`,
        kind: "tool",
        route: buildToolRoutePath(tool.id),
        tool,
        title: translatedTitle,
        subtitle: translatedKeyword,
        description: translatedDesc,
        domainLabel,
        icon: tool.icon,
        disabled: isInteractionLocked || tool.disabled,
        badge: getToolBadge(tool)
      });
    }

    for (const skill of customSkills) {
      const desc = skill.description || skill.originalFileName;
      const searchable = `${skill.name} ${skill.description} ${skill.originalFileName} ${skill.entryFunction} skill il`.toLowerCase();
      if (!searchable.includes(normalizedSearch)) continue;
      hits.push({
        key: `skill:${skill.id}`,
        kind: "skill",
        route: `${buildToolRoutePath("custom-skill")}?id=${encodeURIComponent(skill.id)}`,
        skill,
        title: skill.name,
        subtitle: skill.originalFileName,
        description: desc,
        domainLabel: ".il",
        icon: CUSTOM_SKILL_ICON,
        disabled: isInteractionLocked,
        badge: { label: ".il", variant: "outline", mono: true }
      });
    }

    for (const plugin of enabledToolPlugins) {
      const title = resolvePluginText(
        plugin.manifest.displayName,
        i18n.language,
        plugin.pluginId
      );
      const desc = resolvePluginText(
        plugin.manifest.description,
        i18n.language,
        plugin.pluginId
      );
      const searchable = `${plugin.pluginId} ${plugin.manifest.publisher} ${title} ${desc} plugin`.toLowerCase();
      if (!searchable.includes(normalizedSearch)) continue;
      const pluginVisual = resolvePluginVisual({
        id: plugin.pluginId,
        slot: plugin.manifest.contributes?.assets?.[0]?.slot ?? null,
        category: (plugin.manifest.contributes?.surfaces ?? []).some(
          (s) => s.renderer === "webui"
        )
          ? "webui"
          : undefined,
        runtimes: (plugin.manifest.contributes?.commands ?? []).map((c) => c.runtime),
      });
      hits.push({
        key: `plugin:${plugin.pluginId}`,
        kind: "skill",
        route: buildPluginToolRoutePath(plugin.pluginId),
        title,
        subtitle: `v${plugin.version}`,
        description: desc,
        domainLabel: "Plugin",
        icon: pluginVisual.icon,
        disabled: isInteractionLocked,
        badge: { label: "Plugin", variant: "secondary", mono: true }
      });
    }

    // Sort active hits ahead of maintenance hits
    return hits.sort((a, b) => Number(a.disabled) - Number(b.disabled));
  }, [
    isSearching,
    normalizedSearch,
    customSkills,
    enabledToolPlugins,
    isInteractionLocked,
    getToolBadge,
    i18n.language,
    t
  ]);

  const effectiveSearchIndex =
    globalSearchHits.length > 0 ? Math.min(selectedSearchIndex, globalSearchHits.length - 1) : 0;

  // Global Ctrl+K shortcut focuses search bar
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isSearchShortcut =
        (event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === "k";
      if (!isSearchShortcut) return;
      event.preventDefault();
      homeSearchInputRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleSearchInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        setHomeSearchKeyword("");
        setSelectedSearchIndex(0);
        return;
      }
      if (!isSearching || globalSearchHits.length === 0) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextIdx = (effectiveSearchIndex + 1) % globalSearchHits.length;
        setSelectedSearchIndex(nextIdx);
        const nextHit = globalSearchHits[nextIdx];
        if (nextHit?.tool && !nextHit.disabled) preloadTool(nextHit.tool.id);
        else if (nextHit?.key.startsWith("plugin:")) pluginToolRouteView.preload();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const nextIdx =
          (effectiveSearchIndex - 1 + globalSearchHits.length) % globalSearchHits.length;
        setSelectedSearchIndex(nextIdx);
        const nextHit = globalSearchHits[nextIdx];
        if (nextHit?.tool && !nextHit.disabled) preloadTool(nextHit.tool.id);
        else if (nextHit?.key.startsWith("plugin:")) pluginToolRouteView.preload();
      } else if (event.key === "Enter") {
        const hit = globalSearchHits[effectiveSearchIndex];
        if (!hit || hit.disabled) return;
        event.preventDefault();
        clearHover();
        if (hit.tool) {
          markToolUsed(hit.tool.id);
        }
        navigateApp(hit.route);
      }
    },
    [isSearching, globalSearchHits, effectiveSearchIndex, clearHover, markToolUsed]
  );

  const handleToolLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, toolId: SkillToolItem["id"]) => {
      if (!isInteractionLocked && !isToolDisabled(toolId)) {
        clearHover();
        markToolUsed(toolId);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    },
    [isInteractionLocked, clearHover, markToolUsed]
  );

  const renderToolItem = useCallback(
    (tool: ToolDescriptor, density: HomeDensityMode) => {
      const disabled = isInteractionLocked || tool.disabled;
      const isMaint = isMaintenanceTool(tool);
      const isPinned = pinnedIdSet.has(tool.id);
      const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
      const translatedKeyword = tool.keywordKey ? t(tool.keywordKey) : (tool.keyword ?? "");
      const translatedDesc = tool.descriptionKey ? t(tool.descriptionKey) : tool.description;
      const badgeInfo = getToolBadge(tool);
      const preview: HoveredToolPreview = {
        title: translatedTitle,
        description: translatedDesc,
        icon: tool.icon,
        badge: badgeInfo
      };

      // Compact list mode: official <Item variant="outline" size="xs">
      if (density === "list") {
        return (
          <Item
            key={tool.id}
            variant="outline"
            size="xs"
            role="listitem"
            onMouseEnter={() => {
              if (!disabled) preloadTool(tool.id);
              setHoveredTool(preview);
            }}
            className={cn(
              "group relative min-w-0 flex-nowrap bg-card transition-colors has-[>a:focus-visible]:border-ring has-[>a:focus-visible]:ring-[3px] has-[>a:focus-visible]:ring-ring/50",
              disabled
                ? "opacity-55"
                : "hover:border-foreground/20 hover:bg-accent/50"
            )}
          >
            <Link
              to={buildToolRoutePath(tool.id)}
              draggable={false}
              onClick={(event) => handleToolLinkClick(event, tool.id)}
              onFocus={() => {
                if (!disabled) preloadTool(tool.id);
                setHoveredTool(preview);
              }}
              onBlur={clearHover}
              aria-disabled={disabled}
              aria-label={translatedTitle}
              tabIndex={disabled ? -1 : undefined}
              className={cn(
                "absolute inset-0 z-0 outline-none",
                disabled ? "cursor-not-allowed" : "cursor-pointer"
              )}
            />
            <ItemMedia
              variant="icon"
              className="pointer-events-none relative z-10 text-muted-foreground transition-colors group-hover:text-foreground"
            >
              <IconPlaceholder {...tool.icon} aria-hidden="true" />
            </ItemMedia>
            <ItemContent className="pointer-events-none relative z-10 min-w-0 flex-row items-center justify-between gap-2">
              <ItemTitle className="block max-w-[58%] shrink-0 truncate text-xs">
                {translatedTitle}
              </ItemTitle>
              <span
                className={cn(
                  "flex min-w-0 flex-1 items-center justify-end gap-1.5",
                  !isMaint && isPinned && "pr-7"
                )}
              >
                {translatedKeyword ? (
                  <span className="min-w-0 truncate text-right text-[11px] text-muted-foreground">
                    {translatedKeyword}
                  </span>
                ) : null}
                {badgeInfo ? (
                  badgeInfo.dot ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-primary"
                      title={badgeInfo.label}
                      aria-label={badgeInfo.label}
                    />
                  ) : (
                    <Badge
                      variant={badgeInfo.variant}
                      className={cn(
                        "h-4 shrink-0 px-1 text-[10px]",
                        badgeInfo.mono ? "font-mono font-normal" : "font-medium"
                      )}
                    >
                      {badgeInfo.label}
                    </Badge>
                  )
                ) : null}
              </span>
            </ItemContent>
            {!isMaint ? (
              <Button
                type="button"
                size="icon-xs"
                variant={isPinned ? "ghost" : "outline"}
                aria-pressed={isPinned}
                aria-label={isPinned ? t("unpinTool") : t("pinTool")}
                title={isPinned ? t("unpinTool") : t("pinTool")}
                onClick={() => togglePinnedTool(tool.id)}
                className={cn(
                  "absolute top-1/2 right-2 z-20 -translate-y-1/2 transition-opacity",
                  isPinned
                    ? "pointer-events-auto text-primary opacity-100"
                    : "pointer-events-none bg-background text-muted-foreground opacity-0 shadow-xs group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                )}
              >
                <IconPlaceholder
                  lucide={isPinned ? "PinOff" : "Pin"}
                  hugeicons={isPinned ? "PinOffIcon" : "PinIcon"}
                  remixicon={isPinned ? "RiUnpinLine" : "RiPushpinLine"}
                />
              </Button>
            ) : null}
          </Item>
        );
      }

      // Grid mode: official <Card size="sm"> with monochrome top icon & stretched link
      return (
        <Card
          key={tool.id}
          size="sm"
          role="listitem"
          onMouseEnter={() => {
            if (!disabled) preloadTool(tool.id);
            setHoveredTool(preview);
          }}
          className={cn(
            "group relative min-w-0 transition-[background-color,box-shadow] has-[>a:focus-visible]:ring-2 has-[>a:focus-visible]:ring-ring",
            disabled
              ? "opacity-55"
              : "hover:bg-accent/40 hover:ring-foreground/20"
          )}
        >
          <Link
            to={buildToolRoutePath(tool.id)}
            draggable={false}
            onClick={(event) => handleToolLinkClick(event, tool.id)}
            onFocus={() => {
              if (!disabled) preloadTool(tool.id);
              setHoveredTool(preview);
            }}
            onBlur={clearHover}
            aria-disabled={disabled}
            aria-label={translatedTitle}
            tabIndex={disabled ? -1 : undefined}
            className={cn(
              "absolute inset-0 z-0 outline-none",
              disabled ? "cursor-not-allowed" : "cursor-pointer"
            )}
          />
          <CardContent className="pointer-events-none relative z-10 flex flex-1 flex-col justify-between gap-2.5">
            <div className="relative flex items-center justify-between gap-1.5">
              <span className="inline-flex size-6 shrink-0 items-center justify-start text-muted-foreground transition-colors group-hover:text-foreground">
                <IconPlaceholder {...tool.icon} className="size-[18px]" aria-hidden="true" />
              </span>
              {badgeInfo ? (
                badgeInfo.dot ? (
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full bg-primary transition-opacity",
                      !isMaint &&
                        (isPinned
                          ? "opacity-0"
                          : "group-hover:opacity-0 group-focus-within:opacity-0")
                    )}
                    title={badgeInfo.label}
                    aria-label={badgeInfo.label}
                  />
                ) : (
                  <Badge
                    variant={badgeInfo.variant}
                    className={cn(
                      "h-5 shrink-0 px-1.5 text-[10px] transition-opacity",
                      badgeInfo.mono ? "font-mono font-normal" : "font-medium",
                      !isMaint &&
                        (isPinned
                          ? "opacity-0"
                          : "group-hover:opacity-0 group-focus-within:opacity-0")
                    )}
                  >
                    {badgeInfo.label}
                  </Badge>
                )
              ) : null}
              {!isMaint ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-pressed={isPinned}
                  aria-label={isPinned ? t("unpinTool") : t("pinTool")}
                  title={isPinned ? t("unpinTool") : t("pinTool")}
                  onClick={() => togglePinnedTool(tool.id)}
                  className={cn(
                    "absolute top-1/2 right-0 -translate-y-1/2 transition-opacity",
                    isPinned
                      ? "pointer-events-auto text-primary opacity-100"
                      : "pointer-events-none text-muted-foreground opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                  )}
                >
                  <IconPlaceholder
                    lucide={isPinned ? "PinOff" : "Pin"}
                    hugeicons={isPinned ? "PinOffIcon" : "PinIcon"}
                    remixicon={isPinned ? "RiUnpinLine" : "RiPushpinLine"}
                  />
                </Button>
              ) : null}
            </div>
            <div className="min-w-0 space-y-0.5">
              <CardTitle className="truncate text-[13px] leading-snug">
                {translatedTitle}
              </CardTitle>
              {translatedKeyword ? (
                <CardDescription className="truncate text-[11px] leading-snug">
                  {translatedKeyword}
                </CardDescription>
              ) : null}
            </div>
          </CardContent>
        </Card>
      );
    },
    [
      isInteractionLocked,
      pinnedIdSet,
      t,
      getToolBadge,
      handleToolLinkClick,
      setHoveredTool,
      clearHover,
      togglePinnedTool
    ]
  );

  const renderCustomSkillItem = useCallback(
    (skill: CustomSkillEntry, density: HomeDensityMode) => {
      const desc = skill.description || skill.originalFileName;
      const badge: HoveredToolPreview["badge"] = {
        label: ".il",
        variant: "outline",
        mono: true
      };
      const preview: HoveredToolPreview = {
        title: skill.name,
        description: desc,
        icon: CUSTOM_SKILL_ICON,
        badge
      };
      const route = `${buildToolRoutePath("custom-skill")}?id=${encodeURIComponent(skill.id)}`;

      if (density === "list") {
        return (
          <Item
            key={skill.id}
            variant="outline"
            size="xs"
            role="listitem"
            onMouseEnter={() => {
              if (!isInteractionLocked) pluginToolRouteView.preload();
              setHoveredTool(preview);
            }}
            className={cn(
              "group relative min-w-0 flex-nowrap bg-card transition-colors has-[>a:focus-visible]:border-ring has-[>a:focus-visible]:ring-[3px] has-[>a:focus-visible]:ring-ring/50",
              isInteractionLocked
                ? "opacity-55"
                : "hover:border-foreground/20 hover:bg-accent/50"
            )}
          >
            <Link
              to={route}
              draggable={false}
              onClick={(event) => {
                if (isInteractionLocked) {
                  event.preventDefault();
                  event.stopPropagation();
                  return;
                }
                clearHover();
              }}
              onFocus={() => {
                if (!isInteractionLocked) pluginToolRouteView.preload();
                setHoveredTool(preview);
              }}
              onBlur={clearHover}
              aria-disabled={isInteractionLocked}
              aria-label={skill.name}
              tabIndex={isInteractionLocked ? -1 : undefined}
              className={cn(
                "absolute inset-0 z-0 outline-none",
                isInteractionLocked ? "cursor-not-allowed" : "cursor-pointer"
              )}
            />
            <ItemMedia
              variant="icon"
              className="pointer-events-none relative z-10 text-muted-foreground transition-colors group-hover:text-foreground"
            >
              <IconPlaceholder {...CUSTOM_SKILL_ICON} aria-hidden="true" />
            </ItemMedia>
            <ItemContent className="pointer-events-none relative z-10 min-w-0 flex-row items-center justify-between gap-2">
              <ItemTitle className="block max-w-[58%] shrink-0 truncate text-xs">
                {skill.name}
              </ItemTitle>
              <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-muted-foreground">
                {skill.originalFileName}
              </span>
            </ItemContent>
          </Item>
        );
      }

      return (
        <Card
          key={skill.id}
          size="sm"
          role="listitem"
          onMouseEnter={() => {
            if (!isInteractionLocked) pluginToolRouteView.preload();
            setHoveredTool(preview);
          }}
          className={cn(
            "group relative min-w-0 transition-[background-color,box-shadow] has-[>a:focus-visible]:ring-2 has-[>a:focus-visible]:ring-ring",
            isInteractionLocked
              ? "opacity-55"
              : "hover:bg-accent/40 hover:ring-foreground/20"
          )}
        >
          <Link
            to={route}
            draggable={false}
            onClick={(event) => {
              if (isInteractionLocked) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              clearHover();
            }}
            onFocus={() => {
              if (!isInteractionLocked) pluginToolRouteView.preload();
              setHoveredTool(preview);
            }}
            onBlur={clearHover}
            aria-disabled={isInteractionLocked}
            aria-label={skill.name}
            tabIndex={isInteractionLocked ? -1 : undefined}
            className={cn(
              "absolute inset-0 z-0 outline-none",
              isInteractionLocked ? "cursor-not-allowed" : "cursor-pointer"
            )}
          />
          <CardContent className="pointer-events-none relative z-10 flex flex-1 flex-col justify-between gap-2.5">
            <div className="flex items-start justify-between gap-1.5">
              <span className="inline-flex size-6 shrink-0 items-center justify-start text-muted-foreground transition-colors group-hover:text-foreground">
                <IconPlaceholder {...CUSTOM_SKILL_ICON} className="size-[18px]" aria-hidden="true" />
              </span>
              <Badge variant="outline" className="h-5 shrink-0 px-1.5 font-mono text-[10px] font-normal">
                .il
              </Badge>
            </div>
            <div className="min-w-0 space-y-0.5">
              <CardTitle className="truncate text-[13px] leading-snug">
                {skill.name}
              </CardTitle>
              <CardDescription className="truncate font-mono text-[11px] leading-snug">
                {skill.originalFileName}
              </CardDescription>
            </div>
          </CardContent>
        </Card>
      );
    },
    [isInteractionLocked, setHoveredTool, clearHover]
  );

  const renderInstalledPluginItem = useCallback(
    (plugin: InstalledPluginRecordDto, density: HomeDensityMode) => {
      const title = resolvePluginText(
        plugin.manifest.displayName,
        i18n.language,
        plugin.pluginId
      );
      const desc = resolvePluginText(
        plugin.manifest.description,
        i18n.language,
        plugin.pluginId
      );
      const pluginVisual = resolvePluginVisual({
        id: plugin.pluginId,
        slot: plugin.manifest.contributes?.assets?.[0]?.slot ?? null,
        category: (plugin.manifest.contributes?.surfaces ?? []).some(
          (s) => s.renderer === "webui"
        )
          ? "webui"
          : undefined,
        runtimes: (plugin.manifest.contributes?.commands ?? []).map((c) => c.runtime),
      });
      const badge: HoveredToolPreview["badge"] = {
        label: "Plugin",
        variant: "secondary",
        mono: true
      };
      const preview: HoveredToolPreview = {
        title,
        description: desc,
        icon: pluginVisual.icon,
        badge
      };
      const route = buildPluginToolRoutePath(plugin.pluginId);

      if (density === "list") {
        return (
          <Item
            key={plugin.pluginId}
            variant="outline"
            size="xs"
            role="listitem"
            onMouseEnter={() => {
              if (!isInteractionLocked) pluginToolRouteView.preload();
              setHoveredTool(preview);
            }}
            className={cn(
              "group relative min-w-0 flex-nowrap bg-card transition-colors has-[>a:focus-visible]:border-ring has-[>a:focus-visible]:ring-[3px] has-[>a:focus-visible]:ring-ring/50",
              isInteractionLocked
                ? "opacity-55"
                : "hover:border-foreground/20 hover:bg-accent/50"
            )}
          >
            <Link
              to={route}
              draggable={false}
              onClick={(event) => {
                if (isInteractionLocked) {
                  event.preventDefault();
                  event.stopPropagation();
                  return;
                }
                clearHover();
              }}
              onFocus={() => {
                if (!isInteractionLocked) pluginToolRouteView.preload();
                setHoveredTool(preview);
              }}
              onBlur={clearHover}
              aria-disabled={isInteractionLocked}
              aria-label={title}
              tabIndex={isInteractionLocked ? -1 : undefined}
              className={cn(
                "absolute inset-0 z-0 outline-none",
                isInteractionLocked ? "cursor-not-allowed" : "cursor-pointer"
              )}
            />
            <ItemMedia
              variant="icon"
              className="pointer-events-none relative z-10 text-muted-foreground transition-colors group-hover:text-foreground"
            >
              <IconPlaceholder {...pluginVisual.icon} aria-hidden="true" />
            </ItemMedia>
            <ItemContent className="pointer-events-none relative z-10 min-w-0 flex-row items-center justify-between gap-2">
              <ItemTitle className="block max-w-[58%] shrink-0 truncate text-xs">
                {title}
              </ItemTitle>
              <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px]">
                Plugin
              </Badge>
            </ItemContent>
          </Item>
        );
      }

      return (
        <Card
          key={plugin.pluginId}
          size="sm"
          role="listitem"
          onMouseEnter={() => {
            if (!isInteractionLocked) pluginToolRouteView.preload();
            setHoveredTool(preview);
          }}
          className={cn(
            "group relative min-w-0 transition-[background-color,box-shadow] has-[>a:focus-visible]:ring-2 has-[>a:focus-visible]:ring-ring",
            isInteractionLocked
              ? "opacity-55"
              : "hover:bg-accent/40 hover:ring-foreground/20"
          )}
        >
          <Link
            to={route}
            draggable={false}
            onClick={(event) => {
              if (isInteractionLocked) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              clearHover();
            }}
            onFocus={() => {
              if (!isInteractionLocked) pluginToolRouteView.preload();
              setHoveredTool(preview);
            }}
            onBlur={clearHover}
            aria-disabled={isInteractionLocked}
            aria-label={title}
            tabIndex={isInteractionLocked ? -1 : undefined}
            className={cn(
              "absolute inset-0 z-0 outline-none",
              isInteractionLocked ? "cursor-not-allowed" : "cursor-pointer"
            )}
          />
          <CardContent className="pointer-events-none relative z-10 flex flex-1 flex-col justify-between gap-2.5">
            <div className="flex items-start justify-between gap-1.5">
              <span className="inline-flex size-6 shrink-0 items-center justify-start text-muted-foreground transition-colors group-hover:text-foreground">
                <IconPlaceholder
                  {...pluginVisual.icon}
                  className="size-[18px]"
                  aria-hidden="true"
                />
              </span>
              <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-[10px] font-medium">
                Plugin
              </Badge>
            </div>
            <div className="min-w-0 space-y-0.5">
              <CardTitle className="truncate text-[13px] leading-snug">
                {title}
              </CardTitle>
              <CardDescription className="truncate text-[11px] leading-snug">
                v{plugin.version}
              </CardDescription>
            </div>
          </CardContent>
        </Card>
      );
    },
    [i18n.language, isInteractionLocked, setHoveredTool, clearHover]
  );

  const containerClass =
    prefs.density === "list"
      ? "grid grid-cols-1 gap-1.5 sm:grid-cols-2"
      : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4";

  const inspectorBarContent = useMemo(
    () => <HomeInspectorBar store={hoverPreviewStore} />,
    [hoverPreviewStore]
  );

  const capturePanelContent = useMemo(
    () => (
      <div role="list" className={containerClass}>
        {captureTools.map((tool) => renderToolItem(tool, prefs.density))}
        {capturePlugins.map((plugin) =>
          renderInstalledPluginItem(plugin, prefs.density)
        )}
      </div>
    ),
    [
      containerClass,
      captureTools,
      capturePlugins,
      prefs.density,
      renderToolItem,
      renderInstalledPluginItem
    ]
  );

  const allegroPanelContent = useMemo(
    () => (
      <>
        <div className="space-y-4">
          {WORKFLOW_GROUP_IDS.map((groupId) => {
            const groupTools = allegroActiveTools.filter(
              (tool) => (tool.workflowGroup ?? "setup") === groupId
            );
            const includeCustom = groupId === "ext" && customSkills.length > 0;
            const includePlugins = groupId === "ext" && allegroPlugins.length > 0;
            const count =
              groupTools.length +
              (includeCustom ? customSkills.length : 0) +
              (includePlugins ? allegroPlugins.length : 0);
            if (count === 0) return null;

            return (
              <section key={groupId} className="space-y-2">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-semibold text-foreground/85">
                      {t(`groups.${groupId}`)}
                    </h3>
                    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                      {count}
                    </span>
                  </div>
                  {groupId === "ext" ? (
                    <Link
                      to={buildToolRoutePath("custom-skill")}
                      onClick={clearHover}
                      className="text-xs font-medium text-primary hover:underline"
                    >
                      {t("manageCustomSkills")}
                    </Link>
                  ) : null}
                </div>

                <div role="list" className={containerClass}>
                  {groupTools.map((tool) => renderToolItem(tool, prefs.density))}
                  {includePlugins
                    ? allegroPlugins.map((plugin) =>
                        renderInstalledPluginItem(plugin, prefs.density)
                      )
                    : null}
                  {includeCustom
                    ? customSkills.map((skill) =>
                        renderCustomSkillItem(skill, prefs.density)
                      )
                    : null}
                </div>
              </section>
            );
          })}
        </div>

        {/* Collapsible Maintenance Tools Section (Collapsed by Default) */}
        {allegroMaintenanceTools.length > 0 ? (
          <Collapsible
            open={maintenanceOpen}
            onOpenChange={setMaintenanceOpen}
            className="border-t border-border/70 pt-2"
          >
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex w-full items-center justify-between px-1 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <span>{t("maintenanceSection")}</span>
                  <span className="font-mono text-[11px] opacity-75 tabular-nums">
                    ({allegroMaintenanceTools.length})
                  </span>
                </span>
                <IconPlaceholder
                  lucide="ChevronDown"
                  hugeicons="ArrowDown01Icon"
                  remixicon="RiArrowDownSLine"
                  className={cn(
                    "size-3.5 transition-transform",
                    maintenanceOpen && "rotate-180"
                  )}
                />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="px-0.5 pt-2 pb-1">
              <div role="list" className={containerClass}>
                {allegroMaintenanceTools.map((tool) =>
                  renderToolItem(tool, prefs.density)
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </>
    ),
    [
      allegroActiveTools,
      allegroPlugins,
      customSkills,
      allegroMaintenanceTools,
      containerClass,
      prefs.density,
      maintenanceOpen,
      renderToolItem,
      renderInstalledPluginItem,
      renderCustomSkillItem,
      clearHover,
      t
    ]
  );

  const getTabPanelMotionClass = (tabId: HomeTabId): string | undefined => {
    if (activeTab !== tabId || tabSlideDir === "none") return undefined;
    return tabSlideDir === "forward"
      ? "home-tab-panel-forward"
      : "home-tab-panel-backward";
  };

  const captureMounted = visitedTabs.has("capture") || activeTab === "capture";
  const allegroMounted = visitedTabs.has("allegro") || activeTab === "allegro";
  const marketplaceMounted =
    pluginMarketplaceEnabled &&
    (visitedTabs.has("marketplace") || activeTab === "marketplace");

  return (
    <ToolActionLayout
      footerClassName="flex h-[64px] items-center py-0"
      actionsClassName="flex h-full items-center"
      actions={inspectorBarContent}
    >
      {/* 1. Global Cross-Tab Search Bar (native default tier InputGroup) */}
          <InputGroup
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("button, input")) return;
              homeSearchInputRef.current?.focus();
            }}
          >
            <InputGroupAddon align="inline-start">
              <IconPlaceholder
                lucide="SearchIcon"
                hugeicons="Search01Icon"
                remixicon="RiSearchLine"
                className="size-3.5 text-muted-foreground/70"
              />
            </InputGroupAddon>
            <InputGroupInput
              ref={homeSearchInputRef}
              placeholder={
                activeTab === "marketplace"
                  ? t("marketplace.searchPlaceholder")
                  : t("searchTools")
              }
              value={homeSearchKeyword}
              onChange={(event) => {
                setHomeSearchKeyword(event.target.value);
                setSelectedSearchIndex(0);
              }}
              onKeyDown={handleSearchInputKeyDown}
              disabled={isInteractionLocked}
              className="h-auto py-0 text-xs md:text-xs placeholder:text-muted-foreground/65"
            />
            <InputGroupAddon align="inline-end">
              {isSearching ? (
                <InputGroupButton
                  type="button"
                  size="icon-xs"
                  onClick={() => {
                    setHomeSearchKeyword("");
                    setSelectedSearchIndex(0);
                    homeSearchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                >
                  <IconPlaceholder
                    lucide="X"
                    hugeicons="Cancel01Icon"
                    remixicon="RiCloseLine"
                  />
                </InputGroupButton>
              ) : (
                <Kbd>Ctrl+K</Kbd>
              )}
            </InputGroupAddon>
          </InputGroup>

          {/* 2. Global Cross-Tab Search Results (official <Item variant="outline" size="xs">) */}
          {showGlobalToolSearchResults ? (
            <div className="space-y-2" onMouseLeave={clearHover}>
              {globalSearchHits.length > 0 ? (
                <>
                  <div className="flex items-center justify-between px-0.5 text-[11px] text-muted-foreground">
                    <span>{t("searchResultCount", { count: globalSearchHits.length })}</span>
                    <span className="font-mono">{t("searchKeyboardHint")}</span>
                  </div>
                  <div role="list" className="space-y-1.5">
                    {globalSearchHits.map((hit, idx) => {
                      const isHighlighted = idx === effectiveSearchIndex;
                      const preview: HoveredToolPreview = {
                        title: hit.title,
                        description: hit.description,
                        icon: hit.icon,
                        badge: hit.badge
                      };
                      return (
                        <Item
                          key={hit.key}
                          variant="outline"
                          size="xs"
                          role="listitem"
                          onMouseEnter={() => {
                            setSelectedSearchIndex(idx);
                            if (hit.tool && !hit.disabled) preloadTool(hit.tool.id);
                            setHoveredTool(preview);
                          }}
                          className={cn(
                            "group relative min-w-0 flex-nowrap bg-card transition-colors has-[>a:focus-visible]:border-ring has-[>a:focus-visible]:ring-[3px] has-[>a:focus-visible]:ring-ring/50",
                            hit.disabled
                              ? "opacity-55"
                              : isHighlighted
                                ? "border-foreground/25 bg-accent/60"
                                : "hover:border-foreground/20 hover:bg-accent/50"
                          )}
                        >
                          <Link
                            to={hit.route}
                            draggable={false}
                            onClick={(event) => {
                              if (hit.disabled) {
                                event.preventDefault();
                                event.stopPropagation();
                                return;
                              }
                              clearHover();
                              if (hit.tool) markToolUsed(hit.tool.id);
                            }}
                            onFocus={() => {
                              setSelectedSearchIndex(idx);
                              setHoveredTool(preview);
                            }}
                            onBlur={clearHover}
                            aria-disabled={hit.disabled}
                            aria-label={hit.title}
                            tabIndex={hit.disabled ? -1 : undefined}
                            className={cn(
                              "absolute inset-0 z-0 outline-none",
                              hit.disabled ? "cursor-not-allowed" : "cursor-pointer"
                            )}
                          />
                          <ItemMedia
                            variant="icon"
                            className="pointer-events-none relative z-10 text-muted-foreground transition-colors group-hover:text-foreground"
                          >
                            <IconPlaceholder {...hit.icon} aria-hidden="true" />
                          </ItemMedia>
                          <ItemContent className="pointer-events-none relative z-10 min-w-0">
                            <div className="flex items-center justify-between gap-2">
                              <ItemTitle className="min-w-0 truncate text-xs">
                                {hit.title}
                              </ItemTitle>
                              <Badge
                                variant="outline"
                                className="h-4 shrink-0 px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
                              >
                                {hit.domainLabel}
                              </Badge>
                            </div>
                            {hit.subtitle ? (
                              <ItemDescription className="line-clamp-1 text-[11px]">
                                {hit.subtitle}
                              </ItemDescription>
                            ) : null}
                          </ItemContent>
                        </Item>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="py-10 text-center text-muted-foreground">
                  <p className="text-sm font-medium text-foreground">{t("noToolsFound")}</p>
                  <p className="mt-1 text-xs">{t("tryAdjustingSearch")}</p>
                </div>
              )}
            </div>
          ) : null}

          {/* 3. Pinned Quick Launch Strip (Pure Native Button size="xs" pills, monochrome icons) */}
          {!showGlobalToolSearchResults && pinnedTools.length > 0 ? (
            <div className="space-y-1.5" onMouseLeave={clearHover}>
              <div className="flex items-center px-0.5 text-xs text-foreground/85">
                <span className="inline-flex items-center gap-1 font-semibold">
                  <IconPlaceholder
                    lucide="Pin"
                    hugeicons="PinIcon"
                    remixicon="RiPushpinLine"
                    className="size-3"
                  />
                  {t("pinnedQuickLaunch")}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {pinnedTools.map((tool) => {
                  const disabled = isInteractionLocked || tool.disabled;
                  const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
                  const translatedDesc = tool.descriptionKey
                    ? t(tool.descriptionKey)
                    : tool.description;
                  const preview: HoveredToolPreview = {
                    title: translatedTitle,
                    description: translatedDesc,
                    icon: tool.icon,
                    badge: getToolBadge(tool)
                  };
                  return (
                    <Button
                      key={tool.id}
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={disabled}
                      onMouseEnter={() => {
                        if (!disabled) preloadTool(tool.id);
                        setHoveredTool(preview);
                      }}
                      onFocus={() => setHoveredTool(preview)}
                      onBlur={clearHover}
                      onClick={() => {
                        clearHover();
                        markToolUsed(tool.id);
                        navigateApp(buildToolRoutePath(tool.id));
                      }}
                      className="max-w-full gap-1.5"
                    >
                      <IconPlaceholder
                        {...tool.icon}
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate">{translatedTitle}</span>
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* 4. Capture / Allegro / Marketplace Tabs (Lazy-Mounted + Keep-Alive + Sliding Pill) */}
          <Tabs
            value={activeTab}
            onValueChange={handleTabChange}
            className={cn("space-y-3", showGlobalToolSearchResults && "hidden")}
          >
            <div className="flex min-w-0 items-center justify-between gap-2">
              <TabsList ref={tabsListRef} className="relative isolate min-w-0">
                <span
                  ref={tabPillRef}
                  aria-hidden="true"
                  className={HOME_TAB_PILL_CLASS}
                />
                <TabsTrigger
                  value="capture"
                  title={t("tabCapture")}
                  className={HOME_TAB_TRIGGER_CLASS}
                >
                  <IconPlaceholder
                    lucide="Workflow"
                    hugeicons="FlowSquareIcon"
                    remixicon="RiFlowChart"
                    className="relative z-10"
                  />
                  <span className="relative z-10">{t("tabCaptureShort")}</span>
                </TabsTrigger>
                <TabsTrigger
                  value="allegro"
                  title={t("tabAllegro")}
                  className={HOME_TAB_TRIGGER_CLASS}
                >
                  <IconPlaceholder
                    lucide="AppWindowIcon"
                    hugeicons="CursorInWindowIcon"
                    remixicon="RiFileTextLine"
                    className="relative z-10"
                  />
                  <span className="relative z-10">{t("tabAllegro")}</span>
                </TabsTrigger>
                {pluginMarketplaceEnabled ? (
                  <TabsTrigger
                    value="marketplace"
                    title={t("tabMarketplace")}
                    className={HOME_TAB_TRIGGER_CLASS}
                  >
                    <IconPlaceholder
                      lucide="Package"
                      hugeicons="PackageIcon"
                      remixicon="RiArchiveLine"
                      className="relative z-10"
                    />
                    <span className="relative z-10 truncate">{t("tabMarketplace")}</span>
                  </TabsTrigger>
                ) : null}
              </TabsList>

              {/* Right-side native default tier icon button (matches TabsList height across themes) */}
              <div className="flex shrink-0 items-center gap-1.5">
                {activeTab === "marketplace" ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    disabled={!bridgeAvailable || marketplaceRefreshing}
                    aria-busy={marketplaceRefreshing}
                    aria-label={
                      marketplaceRefreshing
                        ? t("marketplace.refreshing")
                        : t("marketplace.refresh")
                    }
                    title={
                      marketplaceRefreshing
                        ? t("marketplace.refreshing")
                        : t("marketplace.refresh")
                    }
                    onClick={() => setMarketplaceRefreshSignal((prev) => prev + 1)}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="Refresh01Icon"
                      remixicon="RiRefreshLine"
                      className={cn(marketplaceRefreshing && "animate-spin")}
                    />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="icon"
                    variant={prefs.density === "list" ? "secondary" : "outline"}
                    aria-pressed={prefs.density === "list"}
                    aria-label={
                      prefs.density === "list" ? t("switchToGrid") : t("switchToCompact")
                    }
                    title={prefs.density === "list" ? t("switchToGrid") : t("switchToCompact")}
                    onClick={() =>
                      updatePrefs({ density: prefs.density === "grid" ? "list" : "grid" })
                    }
                  >
                    <IconPlaceholder
                      lucide={prefs.density === "grid" ? "List" : "LayoutGrid"}
                      hugeicons={prefs.density === "grid" ? "Menu01Icon" : "GridViewIcon"}
                      remixicon={
                        prefs.density === "grid" ? "RiListUnordered" : "RiLayoutGridLine"
                      }
                    />
                  </Button>
                )}
              </div>
            </div>

            {/* Capture Tab Content (Lazy-Mounted Once + Keep-Alive) */}
            {captureMounted ? (
              <TabsContent
                value="capture"
                forceMount
                onAnimationEnd={handleTabPanelAnimationEnd}
                className={cn(
                  "mt-0 space-y-3 data-[state=inactive]:hidden",
                  getTabPanelMotionClass("capture")
                )}
                onMouseLeave={clearHover}
              >
                {capturePanelContent}
              </TabsContent>
            ) : null}

            {/* Allegro Tab Content (Lazy-Mounted Once + Keep-Alive) */}
            {allegroMounted ? (
              <TabsContent
                value="allegro"
                forceMount
                onAnimationEnd={handleTabPanelAnimationEnd}
                className={cn(
                  "mt-0 space-y-3.5 data-[state=inactive]:hidden",
                  getTabPanelMotionClass("allegro")
                )}
                onMouseLeave={clearHover}
              >
                {allegroPanelContent}
              </TabsContent>
            ) : null}

            {/* Plugin Marketplace Tab Content (Shell-First Progressive Load + Keep-Alive) */}
            {marketplaceMounted ? (
              <TabsContent
                value="marketplace"
                forceMount
                onAnimationEnd={handleTabPanelAnimationEnd}
                className={cn(
                  "mt-0 data-[state=inactive]:hidden",
                  getTabPanelMotionClass("marketplace")
                )}
              >
                <PluginMarketplaceTab
                  active={activeTab === "marketplace"}
                  bridgeAvailable={bridgeAvailable}
                  searchQuery={activeTab === "marketplace" ? homeSearchKeyword : ""}
                  refreshSignal={marketplaceRefreshSignal}
                  onRefreshingChange={setMarketplaceRefreshing}
                  onHoverPreview={setHoveredTool}
                />
              </TabsContent>
            ) : null}
          </Tabs>
    </ToolActionLayout>
  );
});

HomeView.displayName = "HomeView";
