import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";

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
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { buildToolRoutePath } from "@/features/boomflow/router";
import { useAppStore } from "@/features/boomflow/store";
import { useCustomSkillStore } from "@/features/boomflow/stores/custom-skill-store";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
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
  SkillToolCategory,
  SkillToolItem
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

type HomeOrganizeMode = "grouped" | "filter";
type HomeDensityMode = "grid" | "list";
type AllegroStageFilter = "all" | "qa_output" | "lib" | "route" | "setup";

interface HomeLayoutPrefs {
  activeTab: SkillToolCategory | null;
  organizeMode: HomeOrganizeMode;
  density: HomeDensityMode;
}

const HOME_PREFS_STORAGE_KEY = "boomflow-home-prefs-v1";

function loadHomePrefs(): HomeLayoutPrefs {
  const fallback: HomeLayoutPrefs = {
    activeTab: null,
    organizeMode: "grouped",
    density: "grid"
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(HOME_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<HomeLayoutPrefs>;
    return {
      activeTab:
        parsed.activeTab === "capture" || parsed.activeTab === "allegro"
          ? parsed.activeTab
          : null,
      organizeMode: parsed.organizeMode === "filter" ? "filter" : "grouped",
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

const WORKFLOW_GROUP_IDS: readonly AllegroWorkflowGroup[] = [
  "qa_output",
  "lib",
  "route",
  "setup",
  "ext"
];

const STAGE_FILTER_IDS: readonly AllegroStageFilter[] = [
  "all",
  "qa_output",
  "lib",
  "route",
  "setup"
];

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
  const { t } = useTranslation(["home", "constants"]);
  const navigate = useNavigate();

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));
  const captureReady = useAppStore((s) => Boolean(s.captureBridgeStatus?.bridgeReady));

  const customSkills = useCustomSkillStore((s) => s.skills);
  const customSkillsLoaded = useCustomSkillStore((s) => s.loaded);
  const refreshCustomSkills = useCustomSkillStore((s) => s.refreshSkills);

  const usedToolIds = useToolUsageStore((s) => s.usedToolIds);
  const pinnedToolIds = useToolUsageStore((s) => s.pinnedToolIds);
  const markToolUsed = useToolUsageStore((s) => s.markToolUsed);
  const togglePinnedTool = useToolUsageStore((s) => s.togglePinnedTool);

  useEffect(() => {
    if (bridgeAvailable && !customSkillsLoaded) {
      void refreshCustomSkills();
    }
  }, [bridgeAvailable, customSkillsLoaded, refreshCustomSkills]);

  const [prefs, setPrefs] = useState<HomeLayoutPrefs>(loadHomePrefs);
  const [stageFilter, setStageFilter] = useState<AllegroStageFilter>("all");
  const [homeSearchKeyword, setHomeSearchKeyword] = useState("");
  const [selectedSearchIndex, setSelectedSearchIndex] = useState(0);
  const [hoveredTool, setHoveredTool] = useState<HoveredToolPreview | null>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);

  const homeSearchInputRef = useRef<HTMLInputElement | null>(null);

  const isInteractionLocked = busy;
  const normalizedSearch = homeSearchKeyword.trim().toLowerCase();
  const isSearching = normalizedSearch.length > 0;

  // Smart default tab: honor saved preference; otherwise follow whichever host bridge is active
  const activeTab: SkillToolCategory =
    prefs.activeTab ?? (allegroReady && !captureReady ? "allegro" : "capture");

  const updatePrefs = useCallback((patch: Partial<HomeLayoutPrefs>) => {
    setPrefs((prev) => {
      const next: HomeLayoutPrefs = { ...prev, ...patch };
      saveHomePrefs(next);
      return next;
    });
  }, []);

  const clearHover = useCallback(() => setHoveredTool(null), []);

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

    // Sort active hits ahead of maintenance hits
    return hits.sort((a, b) => Number(a.disabled) - Number(b.disabled));
  }, [isSearching, normalizedSearch, customSkills, isInteractionLocked, getToolBadge, t]);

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
        setSelectedSearchIndex((prev) => (prev + 1) % globalSearchHits.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedSearchIndex(
          (prev) => (prev - 1 + globalSearchHits.length) % globalSearchHits.length
        );
      } else if (event.key === "Enter") {
        const hit = globalSearchHits[effectiveSearchIndex];
        if (!hit || hit.disabled) return;
        event.preventDefault();
        clearHover();
        if (hit.tool) {
          markToolUsed(hit.tool.id);
        }
        navigate(hit.route);
      }
    },
    [isSearching, globalSearchHits, effectiveSearchIndex, clearHover, markToolUsed, navigate]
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
            onMouseEnter={() => setHoveredTool(preview)}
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
              onFocus={() => setHoveredTool(preview)}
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
          onMouseEnter={() => setHoveredTool(preview)}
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
            onFocus={() => setHoveredTool(preview)}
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
    [isInteractionLocked, clearHover]
  );

  const containerClass =
    prefs.density === "list"
      ? "grid grid-cols-1 gap-1.5 sm:grid-cols-2"
      : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4";

  return (
    <div className="flex h-full w-full min-w-0 flex-col bg-background">
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
        <div className="mx-auto w-full max-w-5xl space-y-3 p-3">
          {/* 1. Global Cross-Tab Search Bar (native default tier InputGroup) */}
          <InputGroup>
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
              placeholder={t("searchTools")}
              value={homeSearchKeyword}
              onChange={(event) => {
                setHomeSearchKeyword(event.target.value);
                setSelectedSearchIndex(0);
              }}
              onKeyDown={handleSearchInputKeyDown}
              disabled={isInteractionLocked}
              className="text-xs md:text-xs placeholder:text-muted-foreground/65"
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
          {isSearching ? (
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
          ) : (
            <>
              {/* 3. Pinned Quick Launch Strip (Pure Native Button size="xs" pills, monochrome icons) */}
              {pinnedTools.length > 0 ? (
                <div className="space-y-1.5" onMouseLeave={clearHover}>
                  <div className="flex items-center px-0.5 text-[11px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1 font-medium">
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
                            navigate(buildToolRoutePath(tool.id));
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

              {/* 4. Capture / Allegro Tabs + Right-side Organize & Compact Layout Buttons */}
              <Tabs
                value={activeTab}
                onValueChange={(value) => {
                  updatePrefs({ activeTab: value as SkillToolCategory });
                  clearHover();
                }}
                className="space-y-3"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <TabsList className="min-w-0">
                    <TabsTrigger
                      value="capture"
                      title={t("tabCapture")}
                      className="gap-1.5 px-2.5 text-xs"
                    >
                      {captureReady ? (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                          aria-hidden="true"
                        />
                      ) : (
                        <IconPlaceholder
                          lucide="CodeIcon"
                          hugeicons="CodeIcon"
                          remixicon="RiFileImageLine"
                          className="size-3.5"
                        />
                      )}
                      <span>{t("tabCaptureShort")}</span>
                      <span className="font-mono text-[10px] opacity-65 tabular-nums">
                        {captureTools.length}
                      </span>
                    </TabsTrigger>
                    <TabsTrigger
                      value="allegro"
                      title={t("tabAllegro")}
                      className="gap-1.5 px-2.5 text-xs"
                    >
                      {allegroReady ? (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                          aria-hidden="true"
                        />
                      ) : (
                        <IconPlaceholder
                          lucide="AppWindowIcon"
                          hugeicons="CursorInWindowIcon"
                          remixicon="RiFileTextLine"
                          className="size-3.5"
                        />
                      )}
                      <span>{t("tabAllegro")}</span>
                      <span className="font-mono text-[10px] opacity-65 tabular-nums">
                        {allegroActiveTools.length}
                      </span>
                    </TabsTrigger>
                  </TabsList>

                  {/* Right-side native default tier controls (matches TabsList height across themes) */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    {activeTab === "allegro" ? (
                      <Button
                        type="button"
                        size="default"
                        variant={prefs.organizeMode === "filter" ? "secondary" : "outline"}
                        aria-pressed={prefs.organizeMode === "filter"}
                        title={
                          prefs.organizeMode === "grouped"
                            ? t("switchToStageFilter")
                            : t("switchToGrouped")
                        }
                        onClick={() =>
                          updatePrefs({
                            organizeMode: prefs.organizeMode === "grouped" ? "filter" : "grouped"
                          })
                        }
                      >
                        <IconPlaceholder
                          lucide="ListFilter"
                          hugeicons="FilterHorizontalIcon"
                          remixicon="RiFilter3Line"
                        />
                        <span>
                          {prefs.organizeMode === "grouped" ? t("modeGrouped") : t("modeFilter")}
                        </span>
                      </Button>
                    ) : null}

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
                  </div>
                </div>

                {/* Capture Tab Content */}
                <TabsContent value="capture" className="mt-0 space-y-3" onMouseLeave={clearHover}>
                  <div role="list" className={containerClass}>
                    {captureTools.map((tool) => renderToolItem(tool, prefs.density))}
                  </div>
                </TabsContent>

                {/* Allegro Tab Content: 4+1 Workflow Groups OR Stage Filter + Collapsible Maintenance */}
                <TabsContent value="allegro" className="mt-0 space-y-3.5" onMouseLeave={clearHover}>
                  {prefs.organizeMode === "filter" ? (
                    <>
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        size="sm"
                        spacing={0}
                        value={stageFilter}
                        onValueChange={(val) => {
                          if (
                            val === "all" ||
                            val === "qa_output" ||
                            val === "lib" ||
                            val === "route" ||
                            val === "setup"
                          ) {
                            setStageFilter(val);
                          }
                        }}
                        className="grid w-full grid-cols-5"
                      >
                        {STAGE_FILTER_IDS.map((sid) => (
                          <ToggleGroupItem
                            key={sid}
                            value={sid}
                            className="px-1.5 text-xs data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                          >
                            {t(`stages.${sid}`)}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>

                      <div role="list" className={containerClass}>
                        {allegroActiveTools
                          .filter((tool) =>
                            stageFilter === "all" ? true : tool.workflowGroup === stageFilter
                          )
                          .map((tool) => renderToolItem(tool, prefs.density))}
                        {stageFilter === "all"
                          ? customSkills.map((skill) =>
                              renderCustomSkillItem(skill, prefs.density)
                            )
                          : null}
                      </div>
                    </>
                  ) : (
                    <div className="space-y-4">
                      {WORKFLOW_GROUP_IDS.map((groupId) => {
                        const groupTools = allegroActiveTools.filter(
                          (tool) => (tool.workflowGroup ?? "setup") === groupId
                        );
                        const includeCustom = groupId === "ext" && customSkills.length > 0;
                        const count = groupTools.length + (includeCustom ? customSkills.length : 0);
                        if (count === 0) return null;

                        return (
                          <section key={groupId} className="space-y-2">
                            <div className="flex items-center justify-between gap-2 px-0.5">
                              <div className="flex items-center gap-1.5">
                                <h3 className="text-xs font-medium text-muted-foreground">
                                  {t(`groups.${groupId}`)}
                                </h3>
                                <span className="font-mono text-[11px] text-muted-foreground/70 tabular-nums">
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
                  )}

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
                </TabsContent>
              </Tabs>
            </>
          )}
        </div>
      </ScrollArea>

      {/* Docked bottom live inspector bar — flush above app footer, fixed height (no layout shift) */}
      <div className="h-[64px] shrink-0 border-t border-border bg-muted/25 px-3">
        <div className="mx-auto flex h-full w-full max-w-5xl items-center">
          {hoveredTool ? (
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
          ) : (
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
          )}
        </div>
      </div>
    </div>
  );
});

HomeView.displayName = "HomeView";
