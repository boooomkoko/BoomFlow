import {
  createElement,
  startTransition,
  Suspense,
  useEffect,
  useState,
  type ComponentType
} from "react";
import { AnimatePresence, motion } from "motion/react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { PluginErrorBoundary } from "@/features/boomflow/components/plugin-error-boundary";
import { PLUGIN_RUNNER_TOOL_ID } from "@/features/boomflow/router";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
import { getToolById } from "@/features/boomflow/tools";
import type { AppView } from "@/features/boomflow/types";
import { GenericToolView } from "@/features/boomflow/views/generic-tool-view";
import { HomeView } from "@/features/boomflow/views/home-view";
import {
  pluginToolRouteView,
  settingsRouteView
} from "@/features/boomflow/views/route-views";

function ToolLoadingFallback({ padded = false }: { padded?: boolean }) {
  return (
    <div
      aria-busy="true"
      aria-label="Loading tool"
      className={cn(
        "flex flex-1 flex-col gap-3 py-1",
        padded && "mx-auto w-full max-w-5xl p-3"
      )}
    >
      <Skeleton className="h-9 w-2/3" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

/**
 * Renders a code-split route view without stalling React Router v7's `startTransition`.
 * - If the chunk is already preloaded, renders synchronously on frame 0 (no skeleton flicker).
 * - If cold, renders `<ToolLoadingFallback />` immediately so the new page enters smoothly,
 *   then loads and reveals the view once the module resolves.
 */
function NonBlockingLazyView({
  routeKey,
  load,
  getLoadedComponent,
  padded = false
}: {
  routeKey: string;
  load: () => Promise<{ default: ComponentType }>;
  getLoadedComponent: () => ComponentType | null;
  padded?: boolean;
}) {
  const [, setLoadTick] = useState(0);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const loadedComponent = getLoadedComponent();

  useEffect(() => {
    if (getLoadedComponent()) return;
    let cancelled = false;
    void load()
      .then(() => {
        if (!cancelled) {
          startTransition(() => {
            setLoadTick((n) => n + 1);
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err : new Error(String(err)));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [routeKey, load, getLoadedComponent]);

  if (loadError) {
    throw loadError;
  }

  if (!loadedComponent) {
    return <ToolLoadingFallback padded={padded} />;
  }

  return (
    <Suspense fallback={<ToolLoadingFallback padded={padded} />}>
      {createElement(loadedComponent)}
    </Suspense>
  );
}

interface AppContentProps {
  currentView: AppView;
  selectedToolId: string;
}

export function AppContent({
  currentView,
  selectedToolId
}: AppContentProps) {
  const selectedTool = getToolById(selectedToolId);

  const shouldRenderHome = currentView === "home";
  const isPluginRunner = currentView === "tool" && selectedToolId === PLUGIN_RUNNER_TOOL_ID;
  const isFlexFill = currentView === "tool" && Boolean(selectedTool?.layout.flexFill);
  const isDockedFooter =
    currentView === "tool" && (isPluginRunner || Boolean(selectedTool?.layout.dockedFooter));
  const isFullWidth = currentView === "tool" && Boolean(selectedTool?.layout.fullWidth);
  const pageKey = currentView === "tool" ? `tool-${selectedToolId}` : currentView;

  const [dormantRouteKey, setDormantRouteKey] = useState<string | null>(null);
  const homeDormant = !shouldRenderHome && dormantRouteKey === pageKey;

  useEffect(() => {
    if (currentView === "tool" && selectedTool) {
      useToolUsageStore.getState().markToolUsed(selectedTool.id);
    }
  }, [currentView, selectedTool]);

  useEffect(() => {
    if (shouldRenderHome) {
      return;
    }
    // Wait for the 240ms tool/settings enter transition before suspending hidden HomeView.
    const timer = window.setTimeout(() => setDormantRouteKey(pageKey), 260);
    return () => window.clearTimeout(timer);
  }, [shouldRenderHome, pageKey]);

  const renderToolBody = () => {
    if (currentView === "tool") {
      if (isPluginRunner) {
        const pluginParam =
          typeof window !== "undefined"
            ? new URLSearchParams(window.location.search).get("id") || "plugin"
            : "plugin";
        return (
          <PluginErrorBoundary pluginId={pluginParam}>
            <NonBlockingLazyView
              key={pageKey}
              routeKey={pageKey}
              load={pluginToolRouteView.load}
              getLoadedComponent={pluginToolRouteView.getLoadedComponent}
              padded
            />
          </PluginErrorBoundary>
        );
      }
      if (selectedTool) {
        return (
          <NonBlockingLazyView
            key={pageKey}
            routeKey={pageKey}
            load={selectedTool.loader}
            getLoadedComponent={selectedTool.getLoadedComponent}
            padded={isDockedFooter}
          />
        );
      }
      return <GenericToolView title={selectedToolId} />;
    }

    return (
      <NonBlockingLazyView
        key={pageKey}
        routeKey={pageKey}
        load={settingsRouteView.load}
        getLoadedComponent={settingsRouteView.getLoadedComponent}
      />
    );
  };

  return (
    <div className="relative h-full">
      {/* Keep home mounted in an isolated stacking context so scroll position is preserved and nothing leaks over tool views. */}
      <div
        style={homeDormant ? { contentVisibility: "hidden", contain: "strict" } : undefined}
        className={cn(
          "absolute inset-0 z-0 isolate",
          !shouldRenderHome && "pointer-events-none"
        )}
        aria-hidden={!shouldRenderHome}
      >
        <HomeView />
      </div>
      {/* Non-home view uses an isolated scroll container with transition animation. */}
      <AnimatePresence initial={false}>
        {!shouldRenderHome && (
          <motion.div
            key={pageKey}
            initial={{ opacity: 0, y: 8 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.24, ease: [0.4, 0, 0.2, 1] }
            }}
            exit={{
              opacity: 0,
              y: 8,
              transition: { duration: 0.2, ease: [0.4, 0, 0.2, 1] }
            }}
            className="absolute inset-0 z-10 bg-background"
          >
            {isDockedFooter ? (
              <div className="flex h-full min-h-0 flex-col">
                {renderToolBody()}
              </div>
            ) : isFlexFill ? (
              <ScrollArea className="h-full [&_[data-slot=scroll-area-viewport]>div]:!flex [&_[data-slot=scroll-area-viewport]>div]:h-full [&_[data-slot=scroll-area-viewport]>div]:flex-col">
                <div
                  className={cn(
                    "mx-auto flex min-h-0 w-full flex-1 flex-col gap-3 p-3",
                    isFullWidth ? "max-w-none" : "max-w-5xl"
                  )}
                >
                  {renderToolBody()}
                </div>
              </ScrollArea>
            ) : (
              <ToolActionLayout contentClassName={isFullWidth ? "max-w-none" : undefined}>
                {renderToolBody()}
              </ToolActionLayout>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
