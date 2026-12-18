import {
  memo,
  useMemo,
  useRef,
  useState,
  useEffect,
  useCallback,
  type CSSProperties,
  type MouseEvent,
  type ReactNode
} from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type DropAnimation
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  useSortable
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@/components/ui/tabs";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS
} from "@/features/boomflow/constants";
import { buildToolRoutePath } from "@/features/boomflow/router";
import { useAppStore } from "@/features/boomflow/store";
import { useCustomSkillStore } from "@/features/boomflow/stores/custom-skill-store";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
import {
  getToolById,
  getToolsByCategory,
  isToolDisabled,
  preloadTool,
  type ToolDescriptor
} from "@/features/boomflow/tools";
import type {
  CustomSkillEntry,
  SkillToolCategory,
  SkillToolItem
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const HOME_CARD_ORDER_STORAGE_KEY = "boomflow-home-card-order-v1";

interface HomeCardOrderState {
  capture: string[];
  allegro: string[];
  customSkills: string[];
}

const EMPTY_CARD_ORDER: HomeCardOrderState = {
  capture: [],
  allegro: [],
  customSkills: []
};

function loadSavedCardOrder(): HomeCardOrderState {
  if (typeof window === "undefined") return EMPTY_CARD_ORDER;
  try {
    const raw = window.localStorage.getItem(HOME_CARD_ORDER_STORAGE_KEY);
    if (!raw) return EMPTY_CARD_ORDER;
    const parsed = JSON.parse(raw) as Partial<HomeCardOrderState>;
    const sanitize = (arr: unknown): string[] =>
      Array.isArray(arr) ? arr.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
    return {
      capture: sanitize(parsed.capture),
      allegro: sanitize(parsed.allegro),
      customSkills: sanitize(parsed.customSkills)
    };
  } catch {
    return EMPTY_CARD_ORDER;
  }
}

function persistCardOrder(order: HomeCardOrderState): void {
  if (typeof window === "undefined") return;
  try {
    const isAllEmpty =
      order.capture.length === 0 &&
      order.allegro.length === 0 &&
      order.customSkills.length === 0;
    if (isAllEmpty) {
      window.localStorage.removeItem(HOME_CARD_ORDER_STORAGE_KEY);
    } else {
      window.localStorage.setItem(HOME_CARD_ORDER_STORAGE_KEY, JSON.stringify(order));
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function isMaintenanceTool(tool: ToolDescriptor): boolean {
  return tool.badge === "maintenance";
}

function sortMaintenanceLast(tools: ToolDescriptor[]): ToolDescriptor[] {
  if (tools.length <= 1) return tools;
  const active: ToolDescriptor[] = [];
  const maintenance: ToolDescriptor[] = [];
  for (const tool of tools) {
    if (isMaintenanceTool(tool)) {
      maintenance.push(tool);
    } else {
      active.push(tool);
    }
  }
  return maintenance.length ? [...active, ...maintenance] : tools;
}

function applySavedOrder<T extends { id: string }>(items: T[], savedIds: string[]): T[] {
  if (!savedIds.length || items.length <= 1) return items;
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: T[] = [];
  const used = new Set<string>();
  for (const id of savedIds) {
    const found = byId.get(id);
    if (found && !used.has(id)) {
      ordered.push(found);
      used.add(id);
    }
  }
  for (const item of items) {
    if (!used.has(item.id)) {
      ordered.push(item);
    }
  }
  return ordered;
}

function hasCustomOrder(currentIds: string[], defaultIds: string[]): boolean {
  if (currentIds.length !== defaultIds.length) return false;
  return currentIds.some((id, idx) => id !== defaultIds[idx]);
}

const DROP_ANIMATION: DropAnimation = {
  sideEffects: defaultDropAnimationSideEffects({
    styles: {
      active: {
        opacity: "0.35"
      }
    }
  })
};

interface HoveredToolPreview {
  title: string;
  description: string;
  icon: SkillToolItem["icon"];
  badge?: {
    label: string;
    variant: "default" | "secondary" | "outline";
    mono?: boolean;
  };
}

const CUSTOM_SKILL_ICON: SkillToolItem["icon"] = {
  lucide: "Terminal",
  hugeicons: "ComputerTerminal01Icon",
  remixicon: "RiTerminalBoxLine"
};

interface SortableGridItemProps {
  id: string;
  disabled: boolean;
  children: (state: { isDragging: boolean }) => ReactNode;
}

function SortableGridItem({ id, disabled, children }: SortableGridItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging
  } = useSortable({ id, disabled });

  const style: CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...(disabled ? {} : listeners)}
      role="listitem"
      tabIndex={undefined}
      className={cn(
        "min-w-0 select-none",
        !disabled && "touch-none",
        isDragging && "z-10 opacity-35"
      )}
    >
      {children({ isDragging })}
    </div>
  );
}

interface CompactCardFaceProps {
  icon: SkillToolItem["icon"];
  title: string;
  subtitle?: string;
  subtitleMono?: boolean;
  badge?: HoveredToolPreview["badge"];
  disabled?: boolean;
  overlay?: boolean;
  draggingPlaceholder?: boolean;
}

function CompactCardFace({
  icon,
  title,
  subtitle,
  subtitleMono,
  badge,
  disabled,
  overlay,
  draggingPlaceholder
}: CompactCardFaceProps) {
  return (
    <div
      className={cn(
        "group flex h-full min-w-0 flex-col justify-between gap-2.5 border bg-card px-3.5 py-3 text-card-foreground transition-colors",
        SHADCN_ITEM_RADIUS,
        overlay
          ? "cursor-grabbing border-primary/40 shadow-lg ring-1 ring-primary/25"
          : draggingPlaceholder
            ? "border-dashed border-primary/40 bg-muted/30"
            : disabled
              ? "border-border opacity-55"
              : "border-border hover:border-foreground/20 hover:bg-accent/40"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div
          className={cn(
            "flex size-8 shrink-0 items-center justify-center border border-border/60 bg-muted/50 text-muted-foreground transition-colors",
            SHADCN_CONTROL_RADIUS,
            overlay
              ? "border-primary/25 bg-primary/10 text-primary"
              : !disabled &&
                "group-hover:border-primary/20 group-hover:bg-primary/10 group-hover:text-primary"
          )}
        >
          <IconPlaceholder {...icon} className="size-4" aria-hidden="true" />
        </div>
        {badge ? (
          <Badge
            variant={badge.variant}
            className={cn(
              "h-5 shrink-0 px-1.5 text-[10px]",
              badge.mono ? "font-mono font-normal" : "font-medium"
            )}
          >
            {badge.label}
          </Badge>
        ) : null}
      </div>
      <div className="min-w-0 space-y-0.5">
        <div className="truncate text-[13px] font-medium leading-snug text-foreground">
          {title}
        </div>
        {subtitle ? (
          <div
            className={cn(
              "truncate text-[11px] leading-snug text-muted-foreground",
              subtitleMono && "font-mono"
            )}
          >
            {subtitle}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const HomeView = memo(function HomeView() {
  const { t } = useTranslation(["home", "constants"]);
  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const customSkills = useCustomSkillStore((s) => s.skills);
  const customSkillsLoaded = useCustomSkillStore((s) => s.loaded);
  const refreshCustomSkills = useCustomSkillStore((s) => s.refreshSkills);
  const usedToolIds = useToolUsageStore((s) => s.usedToolIds);
  const markToolUsed = useToolUsageStore((s) => s.markToolUsed);

  useEffect(() => {
    if (bridgeAvailable && !customSkillsLoaded) {
      void refreshCustomSkills();
    }
  }, [bridgeAvailable, customSkillsLoaded, refreshCustomSkills]);

  const [activeTab, setActiveTab] = useState<SkillToolCategory>("capture");
  const [homeSearchKeyword, setHomeSearchKeyword] = useState("");
  const [hoveredTool, setHoveredTool] = useState<HoveredToolPreview | null>(null);
  const [cardOrder, setCardOrder] = useState<HomeCardOrderState>(loadSavedCardOrder);
  const [activeDragTool, setActiveDragTool] = useState<{
    category: SkillToolCategory;
    id: string;
  } | null>(null);
  const [activeDragSkillId, setActiveDragSkillId] = useState<string | null>(null);

  const homeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const suppressClickRef = useRef(false);

  const isInteractionLocked = busy;
  const normalizedHomeSearchKeyword = homeSearchKeyword.trim().toLowerCase();
  const isDragEnabled = !isInteractionLocked && !normalizedHomeSearchKeyword;
  const isAnyDragging = activeDragTool !== null || activeDragSkillId !== null;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 }
    })
  );

  const filterTools = useCallback(
    (tools: ToolDescriptor[]) => {
      return tools.filter((tool) => {
        const tags = Array.isArray(tool.tags) ? tool.tags : [];
        const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
        const translatedKeyword = tool.keywordKey ? t(tool.keywordKey) : (tool.keyword ?? "");
        const translatedDesc = tool.descriptionKey ? t(tool.descriptionKey) : tool.description;
        const searchable = `${tool.title} ${tool.keyword ?? ""} ${tool.description} ${translatedTitle} ${translatedKeyword} ${translatedDesc} ${tags.join(" ")}`.toLowerCase();
        return !normalizedHomeSearchKeyword || searchable.includes(normalizedHomeSearchKeyword);
      });
    },
    [normalizedHomeSearchKeyword, t]
  );

  const defaultCaptureTools = useMemo(
    () => sortMaintenanceLast(getToolsByCategory("capture")),
    []
  );

  const defaultAllegroTools = useMemo(
    () => sortMaintenanceLast(getToolsByCategory("allegro")),
    []
  );

  const orderedCaptureTools = useMemo(
    () => sortMaintenanceLast(applySavedOrder(defaultCaptureTools, cardOrder.capture)),
    [defaultCaptureTools, cardOrder.capture]
  );

  const orderedAllegroTools = useMemo(
    () => sortMaintenanceLast(applySavedOrder(defaultAllegroTools, cardOrder.allegro)),
    [defaultAllegroTools, cardOrder.allegro]
  );

  const orderedCustomSkills = useMemo(
    () => applySavedOrder(customSkills, cardOrder.customSkills),
    [customSkills, cardOrder.customSkills]
  );

  const captureTools = useMemo(
    () => filterTools(orderedCaptureTools),
    [filterTools, orderedCaptureTools]
  );

  const allegroTools = useMemo(
    () => filterTools(orderedAllegroTools),
    [filterTools, orderedAllegroTools]
  );

  const filteredCustomSkills = useMemo(() => {
    if (!normalizedHomeSearchKeyword) return orderedCustomSkills;
    return orderedCustomSkills.filter((skill) => {
      const searchable = `${skill.name} ${skill.description} ${skill.originalFileName} ${skill.entryFunction}`.toLowerCase();
      return searchable.includes(normalizedHomeSearchKeyword);
    });
  }, [orderedCustomSkills, normalizedHomeSearchKeyword]);

  const canResetActiveTabOrder = useMemo(() => {
    if (normalizedHomeSearchKeyword) return false;
    if (activeTab === "capture") {
      return hasCustomOrder(
        orderedCaptureTools.filter((x) => !x.isHero && !isMaintenanceTool(x)).map((x) => x.id),
        defaultCaptureTools.filter((x) => !x.isHero && !isMaintenanceTool(x)).map((x) => x.id)
      );
    }
    const allegroChanged = hasCustomOrder(
      orderedAllegroTools.filter((x) => !x.isHero && !isMaintenanceTool(x)).map((x) => x.id),
      defaultAllegroTools.filter((x) => !x.isHero && !isMaintenanceTool(x)).map((x) => x.id)
    );
    const customChanged = hasCustomOrder(
      orderedCustomSkills.map((x) => x.id),
      customSkills.map((x) => x.id)
    );
    return allegroChanged || customChanged;
  }, [
    normalizedHomeSearchKeyword,
    activeTab,
    orderedCaptureTools,
    defaultCaptureTools,
    orderedAllegroTools,
    defaultAllegroTools,
    orderedCustomSkills,
    customSkills
  ]);

  const handleResetActiveTabOrder = useCallback(() => {
    setCardOrder((prev) => {
      const next: HomeCardOrderState =
        activeTab === "capture"
          ? { ...prev, capture: [] }
          : { ...prev, allegro: [], customSkills: [] };
      persistCardOrder(next);
      return next;
    });
  }, [activeTab]);

  const scheduleReleaseClickSuppress = useCallback(() => {
    window.requestAnimationFrame(() => {
      suppressClickRef.current = false;
    });
  }, []);

  const handleToolDragStart = useCallback(
    (category: SkillToolCategory, event: DragStartEvent) => {
      suppressClickRef.current = true;
      setHoveredTool(null);
      setActiveDragTool({ category, id: String(event.active.id) });
    },
    []
  );

  const handleToolDragEnd = useCallback(
    (category: SkillToolCategory, event: DragEndEvent) => {
      setActiveDragTool(null);
      scheduleReleaseClickSuppress();
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const sourceList = category === "capture" ? orderedCaptureTools : orderedAllegroTools;
      const heroItem = sourceList.find((item) => item.isHero && !isMaintenanceTool(item)) ?? null;
      const sortableIds = sourceList
        .filter((item) => !item.isHero && !isMaintenanceTool(item))
        .map((item) => item.id);
      const maintenanceIds = sourceList
        .filter((item) => isMaintenanceTool(item))
        .map((item) => item.id);
      const oldIndex = sortableIds.indexOf(String(active.id));
      const newIndex = sortableIds.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0) return;

      const movedIds = arrayMove(sortableIds, oldIndex, newIndex);
      const nextIds = [
        ...(heroItem ? [heroItem.id] : []),
        ...movedIds,
        ...maintenanceIds
      ];

      setCardOrder((prev) => {
        const next: HomeCardOrderState = { ...prev, [category]: nextIds };
        persistCardOrder(next);
        return next;
      });
    },
    [orderedCaptureTools, orderedAllegroTools, scheduleReleaseClickSuppress]
  );

  const handleToolDragCancel = useCallback(() => {
    setActiveDragTool(null);
    scheduleReleaseClickSuppress();
  }, [scheduleReleaseClickSuppress]);

  const handleSkillDragStart = useCallback((event: DragStartEvent) => {
    suppressClickRef.current = true;
    setHoveredTool(null);
    setActiveDragSkillId(String(event.active.id));
  }, []);

  const handleSkillDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveDragSkillId(null);
      scheduleReleaseClickSuppress();
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const ids = orderedCustomSkills.map((s) => s.id);
      const oldIndex = ids.indexOf(String(active.id));
      const newIndex = ids.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0) return;

      const nextIds = arrayMove(ids, oldIndex, newIndex);
      setCardOrder((prev) => {
        const next: HomeCardOrderState = { ...prev, customSkills: nextIds };
        persistCardOrder(next);
        return next;
      });
    },
    [orderedCustomSkills, scheduleReleaseClickSuppress]
  );

  const handleSkillDragCancel = useCallback(() => {
    setActiveDragSkillId(null);
    scheduleReleaseClickSuppress();
  }, [scheduleReleaseClickSuppress]);

  const handleToolLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, toolId: SkillToolItem["id"]) => {
      if (suppressClickRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!isInteractionLocked && !isToolDisabled(toolId)) {
        setHoveredTool(null);
        markToolUsed(toolId);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    },
    [isInteractionLocked, markToolUsed]
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isSearchShortcut =
        (event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === "k";
      if (!isSearchShortcut) {
        return;
      }
      event.preventDefault();
      homeSearchInputRef.current?.focus();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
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
        return { label: "New", variant: "default" };
      }
      return undefined;
    },
    [usedToolIds, t]
  );

  const draggedSkill: CustomSkillEntry | null = useMemo(
    () =>
      activeDragSkillId
        ? orderedCustomSkills.find((s) => s.id === activeDragSkillId) ?? null
        : null,
    [activeDragSkillId, orderedCustomSkills]
  );

  return (
    <div className="flex h-full w-full min-w-0 flex-col bg-background">
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
        <div className="mx-auto w-full max-w-5xl space-y-4 p-3 sm:p-4">
          {/* Search Bar */}
          <InputGroup>
            <InputGroupInput
              ref={homeSearchInputRef}
              placeholder={t("searchTools")}
              value={homeSearchKeyword}
              onChange={(event) => setHomeSearchKeyword(event.target.value)}
              disabled={isInteractionLocked}
            />
            <InputGroupAddon>
              <IconPlaceholder
                lucide="SearchIcon"
                hugeicons="Search01Icon"
                remixicon="RiSearchLine"
              />
            </InputGroupAddon>
            <InputGroupAddon align="inline-end">
              {homeSearchKeyword ? (
                <button
                  type="button"
                  onClick={() => setHomeSearchKeyword("")}
                  className={cn("inline-flex size-5 items-center justify-center text-muted-foreground transition-colors hover:text-foreground", SHADCN_CONTROL_RADIUS)}
                  aria-label="Clear search"
                >
                  <IconPlaceholder
                    lucide="X"
                    hugeicons="Cancel01Icon"
                    remixicon="RiCloseLine"
                    className="size-3.5"
                  />
                </button>
              ) : (
                <Kbd>Ctrl+K</Kbd>
              )}
            </InputGroupAddon>
          </InputGroup>

          {/* Category Tabs & Hybrid 1+2 Keyword Bento Grid */}
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              setActiveTab(value as SkillToolCategory);
              clearHover();
            }}
            className="space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <TabsList>
                <TabsTrigger value="capture">
                  <IconPlaceholder
                    lucide="CodeIcon"
                    hugeicons="CodeIcon"
                    remixicon="RiFileImageLine"
                  />
                  {t("tabCapture")}
                </TabsTrigger>
                <TabsTrigger value="allegro">
                  <IconPlaceholder
                    lucide="AppWindowIcon"
                    hugeicons="CursorInWindowIcon"
                    remixicon="RiFileTextLine"
                  />
                  Allegro
                </TabsTrigger>
              </TabsList>

              {canResetActiveTabOrder ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleResetActiveTabOrder}
                  title={t("resetOrderTitle")}
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="Refresh01Icon"
                    remixicon="RiRefreshLine"
                    className="size-3"
                    aria-hidden="true"
                  />
                  {t("resetOrder")}
                </Button>
              ) : null}
            </div>

            {(["capture", "allegro"] as SkillToolCategory[]).map((cat) => {
              const tools = cat === "capture" ? captureTools : allegroTools;
              const useHeroLayout =
                !normalizedHomeSearchKeyword &&
                tools.length >= 3 &&
                tools.some((item) => item.isHero && !isMaintenanceTool(item));
              const heroTool = useHeroLayout
                ? tools.find((item) => item.isHero && !isMaintenanceTool(item)) ?? null
                : null;
              const gridTools = heroTool
                ? tools.filter((item) => item.id !== heroTool.id)
                : tools;
              const sortableGridTools = gridTools.filter((item) => !isMaintenanceTool(item));
              const maintenanceGridTools = gridTools.filter(isMaintenanceTool);
              const overlayTool =
                activeDragTool && activeDragTool.category === cat
                  ? sortableGridTools.find((item) => item.id === activeDragTool.id) ?? null
                  : null;

              return (
                <TabsContent key={cat} value={cat} className="mt-0 space-y-5">
                  {tools.length ? (
                    <div className="space-y-3" onMouseLeave={clearHover}>
                      {/* Pinned full-width hero card */}
                      {heroTool ? (() => {
                        const isToolDisabledState = isInteractionLocked || heroTool.disabled;
                        const translatedTitle = heroTool.titleKey ? t(heroTool.titleKey) : heroTool.title;
                        const translatedDesc = heroTool.descriptionKey
                          ? t(heroTool.descriptionKey)
                          : heroTool.description;
                        const badgeInfo = getToolBadge(heroTool);
                        const preview: HoveredToolPreview = {
                          title: translatedTitle,
                          description: translatedDesc,
                          icon: heroTool.icon,
                          badge: badgeInfo
                        };

                        return (
                          <div className="min-w-0">
                            <Link
                              to={buildToolRoutePath(heroTool.id)}
                              draggable={false}
                              onClick={(event) => handleToolLinkClick(event, heroTool.id)}
                              onMouseEnter={() => {
                                preloadTool(heroTool.id);
                                if (!isAnyDragging) setHoveredTool(preview);
                              }}
                              onFocus={() => {
                                preloadTool(heroTool.id);
                                if (!isAnyDragging) setHoveredTool(preview);
                              }}
                              onBlur={clearHover}
                              aria-disabled={isToolDisabledState}
                              tabIndex={isToolDisabledState ? -1 : undefined}
                              className={cn(
                                "group flex w-full min-w-0 items-center gap-3.5 border border-border bg-card px-4 py-3.5 text-card-foreground transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
                                SHADCN_ITEM_RADIUS,
                                isToolDisabledState
                                  ? "cursor-not-allowed opacity-55"
                                  : "hover:border-foreground/25 hover:bg-accent/40"
                              )}
                            >
                              <div
                                className={cn(
                                  "flex size-10 shrink-0 items-center justify-center border border-primary/20 bg-primary/10 text-primary transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  !isToolDisabledState && "group-hover:bg-primary/15"
                                )}
                              >
                                <IconPlaceholder
                                  {...heroTool.icon}
                                  className="size-5"
                                  aria-hidden="true"
                                />
                              </div>
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex min-w-0 items-center gap-2">
                                  <span className="truncate text-sm font-semibold leading-snug text-foreground">
                                    {translatedTitle}
                                  </span>
                                  {badgeInfo ? (
                                    <Badge
                                      variant={badgeInfo.variant}
                                      className="h-5 shrink-0 px-1.5 text-[10px] font-medium"
                                    >
                                      {badgeInfo.label}
                                    </Badge>
                                  ) : null}
                                </div>
                                <div className="truncate text-xs leading-snug text-muted-foreground">
                                  {translatedDesc}
                                </div>
                              </div>
                              <IconPlaceholder
                                lucide="ChevronRight"
                                hugeicons="ArrowRight01Icon"
                                remixicon="RiArrowRightSLine"
                                className="size-4 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                                aria-hidden="true"
                              />
                            </Link>
                          </div>
                        );
                      })() : null}

                      {/* Sortable grid cards */}
                      <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        onDragStart={(event) => handleToolDragStart(cat, event)}
                        onDragEnd={(event) => handleToolDragEnd(cat, event)}
                        onDragCancel={handleToolDragCancel}
                      >
                        <SortableContext
                          items={sortableGridTools.map((tool) => tool.id)}
                          strategy={rectSortingStrategy}
                        >
                          <div
                            role="list"
                            className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
                          >
                            {sortableGridTools.map((tool) => {
                              const isToolDisabledState = isInteractionLocked || tool.disabled;
                              const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
                              const translatedKeyword = tool.keywordKey
                                ? t(tool.keywordKey)
                                : (tool.keyword ?? "");
                              const translatedDesc = tool.descriptionKey
                                ? t(tool.descriptionKey)
                                : tool.description;
                              const badgeInfo = getToolBadge(tool);
                              const preview: HoveredToolPreview = {
                                title: translatedTitle,
                                description: translatedDesc,
                                icon: tool.icon,
                                badge: badgeInfo
                              };

                              return (
                                <SortableGridItem
                                  key={tool.id}
                                  id={tool.id}
                                  disabled={!isDragEnabled}
                                >
                                  {({ isDragging }) => (
                                    <Link
                                      to={buildToolRoutePath(tool.id)}
                                      draggable={false}
                                      onClick={(event) => handleToolLinkClick(event, tool.id)}
                                      onMouseEnter={() => {
                                        preloadTool(tool.id);
                                        if (!isAnyDragging) setHoveredTool(preview);
                                      }}
                                      onFocus={() => {
                                        preloadTool(tool.id);
                                        if (!isAnyDragging) setHoveredTool(preview);
                                      }}
                                      onBlur={clearHover}
                                      aria-disabled={isToolDisabledState}
                                      tabIndex={isToolDisabledState ? -1 : undefined}
                                      className={cn(
                                        "block h-full min-w-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                                        SHADCN_ITEM_RADIUS,
                                        isToolDisabledState
                                          ? isDragEnabled
                                            ? "cursor-grab"
                                            : "cursor-not-allowed"
                                          : "cursor-pointer"
                                      )}
                                    >
                                      <CompactCardFace
                                        icon={tool.icon}
                                        title={translatedTitle}
                                        subtitle={translatedKeyword}
                                        badge={badgeInfo}
                                        disabled={isToolDisabledState}
                                        draggingPlaceholder={isDragging}
                                      />
                                    </Link>
                                  )}
                                </SortableGridItem>
                              );
                            })}
                            {maintenanceGridTools.map((tool) => {
                              const translatedTitle = tool.titleKey ? t(tool.titleKey) : tool.title;
                              const translatedKeyword = tool.keywordKey
                                ? t(tool.keywordKey)
                                : (tool.keyword ?? "");
                              const translatedDesc = tool.descriptionKey
                                ? t(tool.descriptionKey)
                                : tool.description;
                              const badgeInfo = getToolBadge(tool);
                              const preview: HoveredToolPreview = {
                                title: translatedTitle,
                                description: translatedDesc,
                                icon: tool.icon,
                                badge: badgeInfo
                              };

                              return (
                                <div key={tool.id} role="listitem" className="min-w-0">
                                  <Link
                                    to={buildToolRoutePath(tool.id)}
                                    draggable={false}
                                    onClick={(event) => handleToolLinkClick(event, tool.id)}
                                    onMouseEnter={() => {
                                      if (!isAnyDragging) setHoveredTool(preview);
                                    }}
                                    onFocus={() => {
                                      if (!isAnyDragging) setHoveredTool(preview);
                                    }}
                                    onBlur={clearHover}
                                    aria-disabled={true}
                                    tabIndex={-1}
                                    className={cn(
                                      "block h-full min-w-0 cursor-not-allowed outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                                      SHADCN_ITEM_RADIUS
                                    )}
                                  >
                                    <CompactCardFace
                                      icon={tool.icon}
                                      title={translatedTitle}
                                      subtitle={translatedKeyword}
                                      badge={badgeInfo}
                                      disabled={true}
                                    />
                                  </Link>
                                </div>
                              );
                            })}
                          </div>
                        </SortableContext>

                        <DragOverlay dropAnimation={DROP_ANIMATION}>
                          {overlayTool ? (
                            <CompactCardFace
                              icon={overlayTool.icon}
                              title={overlayTool.titleKey ? t(overlayTool.titleKey) : overlayTool.title}
                              subtitle={
                                overlayTool.keywordKey
                                  ? t(overlayTool.keywordKey)
                                  : (overlayTool.keyword ?? "")
                              }
                              badge={getToolBadge(overlayTool)}
                              disabled={overlayTool.disabled}
                              overlay
                            />
                          ) : null}
                        </DragOverlay>
                      </DndContext>
                    </div>
                  ) : (
                    <div className="py-10 text-center text-muted-foreground">
                      <p className="text-sm font-medium text-foreground">
                        {t("noToolsFound")}
                      </p>
                      <p className="mt-1 text-xs">{t("tryAdjustingSearch")}</p>
                    </div>
                  )}

                  {cat === "allegro" && filteredCustomSkills.length > 0 ? (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <h3 className="text-xs font-medium text-muted-foreground">
                            {t("myCustomSkills")}
                          </h3>
                          <span className="text-[11px] text-muted-foreground/70 tabular-nums">
                            {filteredCustomSkills.length}
                          </span>
                        </div>
                        <Link
                          to={buildToolRoutePath("custom-skill")}
                          onClick={clearHover}
                          className="text-xs font-medium text-primary hover:underline"
                        >
                          {t("manageCustomSkills")}
                        </Link>
                      </div>

                      <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        onDragStart={handleSkillDragStart}
                        onDragEnd={handleSkillDragEnd}
                        onDragCancel={handleSkillDragCancel}
                      >
                        <SortableContext
                          items={filteredCustomSkills.map((skill) => skill.id)}
                          strategy={rectSortingStrategy}
                        >
                          <div
                            role="list"
                            className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
                            onMouseLeave={clearHover}
                          >
                            {filteredCustomSkills.map((skill) => {
                              const skillDesc = skill.description || skill.originalFileName;
                              const skillBadge: HoveredToolPreview["badge"] = {
                                label: ".il",
                                variant: "outline",
                                mono: true
                              };
                              const preview: HoveredToolPreview = {
                                title: skill.name,
                                description: skillDesc,
                                icon: CUSTOM_SKILL_ICON,
                                badge: skillBadge
                              };

                              return (
                                <SortableGridItem
                                  key={skill.id}
                                  id={skill.id}
                                  disabled={!isDragEnabled}
                                >
                                  {({ isDragging }) => (
                                    <Link
                                      to={`${buildToolRoutePath("custom-skill")}?id=${encodeURIComponent(skill.id)}`}
                                      draggable={false}
                                      onClick={(event) => {
                                        if (suppressClickRef.current || isInteractionLocked) {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          return;
                                        }
                                        clearHover();
                                      }}
                                      onMouseEnter={() => !isAnyDragging && setHoveredTool(preview)}
                                      onFocus={() => !isAnyDragging && setHoveredTool(preview)}
                                      onBlur={clearHover}
                                      className={cn(
                                        "block h-full min-w-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                                        SHADCN_ITEM_RADIUS,
                                        isInteractionLocked ? "cursor-not-allowed" : "cursor-pointer"
                                      )}
                                    >
                                      <CompactCardFace
                                        icon={CUSTOM_SKILL_ICON}
                                        title={skill.name}
                                        subtitle={skill.originalFileName}
                                        subtitleMono
                                        badge={skillBadge}
                                        disabled={isInteractionLocked}
                                        draggingPlaceholder={isDragging}
                                      />
                                    </Link>
                                  )}
                                </SortableGridItem>
                              );
                            })}
                          </div>
                        </SortableContext>

                        <DragOverlay dropAnimation={DROP_ANIMATION}>
                          {draggedSkill ? (
                            <CompactCardFace
                              icon={CUSTOM_SKILL_ICON}
                              title={draggedSkill.name}
                              subtitle={draggedSkill.originalFileName}
                              subtitleMono
                              badge={{ label: ".il", variant: "outline", mono: true }}
                              overlay
                            />
                          ) : null}
                        </DragOverlay>
                      </DndContext>
                    </div>
                  ) : null}
                </TabsContent>
              );
            })}
          </Tabs>
        </div>
      </ScrollArea>

      {/* Docked bottom live inspector bar — flush above app footer, fixed height (no layout shift) */}
      <div className="h-[64px] shrink-0 border-t border-border bg-muted/25 px-3 sm:px-4">
        <div className="mx-auto flex h-full w-full max-w-5xl items-center">
          {isAnyDragging ? (
            <div className="flex min-w-0 items-center gap-2 text-xs text-primary">
              <IconPlaceholder
                lucide="GripVertical"
                hugeicons="DragDropIcon"
                remixicon="RiDraggable"
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="truncate">{t("draggingHint")}</span>
            </div>
          ) : hoveredTool ? (
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <div
                className={cn(
                  "mt-0.5 flex size-6 shrink-0 items-center justify-center bg-primary/10 text-primary",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <IconPlaceholder
                  {...hoveredTool.icon}
                  className="size-3.5"
                  aria-hidden="true"
                />
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">
                    {hoveredTool.title}
                  </span>
                  {hoveredTool.badge ? (
                    <Badge
                      variant={hoveredTool.badge.variant}
                      className={cn(
                        "h-4 shrink-0 px-1.5 text-[10px]",
                        hoveredTool.badge.mono && "font-mono font-normal"
                      )}
                    >
                      {hoveredTool.badge.label}
                    </Badge>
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
