import { lazy, type ComponentType, type LazyExoticComponent } from "react";

import type {
  IconNames,
  SkillToolCategory,
  SkillToolItem,
  SkillToolTag
} from "@/features/boomflow/types";

export type ToolStatusBadge = "beta" | "maintenance";
export type ToolBridgeRequirement = "allegro" | "capture" | "both" | "none";
export type AllegroWorkflowGroup = "lib" | "setup" | "route" | "qa_output" | "env" | "ext";

export interface ToolLayoutSpec {
  /** Occupy full available vertical height inside AppContent (formerly FLEX_FILL_TOOL_IDS). */
  flexFill?: boolean;
  /** Render with a full-height container so the tool manages its own ScrollArea + docked bottom action bar via ToolActionLayout. */
  dockedFooter?: boolean;
  /** Remove max-w-5xl container constraint so the workbench fills the current window width. */
  fullWidth?: boolean;
  /** Reserved for P2 pop-out floating window support. */
  popoutable?: boolean;
}

export type ToolModuleLoader = () => Promise<{ default: ComponentType }>;

export interface ToolDefinitionSpec {
  id: string;
  title: string;
  titleKey?: string;
  keyword?: string;
  keywordKey?: string;
  description: string;
  descriptionKey?: string;
  tags: SkillToolTag[];
  category: SkillToolCategory;
  categories?: SkillToolCategory[];
  /** Allegro workflow section grouping in HomeView (Library, Board Setup, Route/Silk, QA/Output, Ext). */
  workflowGroup?: AllegroWorkflowGroup;
  /** Extra abbreviations, acronyms, and pinyin initials for HomeView global quick search. */
  searchAliases?: string;
  icon: IconNames;
  /** Pinned full-width hero card in Bento home grid (e.g. library-creator). */
  isHero?: boolean;
  /** Static lifecycle badge; unused non-badged tools still receive dynamic "New" badge in HomeView. */
  badge?: ToolStatusBadge;
  /** Explicit disabled override (defaults to badge === "maintenance"). */
  disabled?: boolean;
  /** Declared EDA host bridge requirement for diagnostics and preflight checks. */
  requiresBridge: ToolBridgeRequirement;
  layout?: ToolLayoutSpec;
  loader: ToolModuleLoader;
}

export interface ToolDescriptor extends SkillToolItem {
  isHero: boolean;
  workflowGroup?: AllegroWorkflowGroup;
  searchAliases?: string;
  badge?: ToolStatusBadge;
  disabled: boolean;
  requiresBridge: ToolBridgeRequirement;
  layout: ToolLayoutSpec;
  loader: ToolModuleLoader;
  getLoadedComponent: () => ComponentType | null;
  component: LazyExoticComponent<ComponentType>;
}

export function defineTool(spec: ToolDefinitionSpec): ToolDescriptor {
  let cachedPromise: Promise<{ default: ComponentType }> | null = null;
  let resolvedComponent: ComponentType | null = null;
  const cachedLoader: ToolModuleLoader = () => {
    if (!cachedPromise) {
      cachedPromise = spec
        .loader()
        .then((mod) => {
          resolvedComponent = mod.default;
          return mod;
        })
        .catch((err) => {
          cachedPromise = null;
          throw err;
        });
    }
    return cachedPromise;
  };

  return {
    id: spec.id,
    title: spec.title,
    titleKey: spec.titleKey,
    keyword: spec.keyword,
    keywordKey: spec.keywordKey,
    description: spec.description,
    descriptionKey: spec.descriptionKey,
    tags: spec.tags,
    category: spec.category,
    categories: spec.categories,
    workflowGroup: spec.workflowGroup,
    searchAliases: spec.searchAliases,
    icon: spec.icon,
    isHero: Boolean(spec.isHero),
    badge: spec.badge,
    disabled: spec.disabled ?? spec.badge === "maintenance",
    requiresBridge: spec.requiresBridge,
    layout: spec.layout ?? {},
    loader: cachedLoader,
    getLoadedComponent: () => resolvedComponent,
    component: lazy(cachedLoader)
  };
}
