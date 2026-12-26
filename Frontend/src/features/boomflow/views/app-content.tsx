import { lazy, Suspense, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
import { getToolById } from "@/features/boomflow/tools";
import type { AppView } from "@/features/boomflow/types";
import { GenericToolView } from "@/features/boomflow/views/generic-tool-view";
import { HomeView } from "@/features/boomflow/views/home-view";

const SettingsView = lazy(() =>
  import("@/features/boomflow/views/settings-view").then((m) => ({
    default: m.SettingsView
  }))
);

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
      <div className="h-9 w-2/3 animate-pulse rounded-md bg-muted/60" />
      <div className="h-28 w-full animate-pulse rounded-lg bg-muted/45" />
      <div className="h-24 w-full animate-pulse rounded-lg bg-muted/35" />
    </div>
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
  const isFlexFill = currentView === "tool" && Boolean(selectedTool?.layout.flexFill);
  const isDockedFooter = currentView === "tool" && Boolean(selectedTool?.layout.dockedFooter);
  const isFullWidth = currentView === "tool" && Boolean(selectedTool?.layout.fullWidth);
  const pageKey = currentView === "tool" ? `tool-${selectedToolId}` : currentView;

  const [homeDormant, setHomeDormant] = useState(false);

  useEffect(() => {
    if (currentView === "tool" && selectedTool) {
      useToolUsageStore.getState().markToolUsed(selectedTool.id);
    }
  }, [currentView, selectedTool]);

  useEffect(() => {
    if (shouldRenderHome) {
      setHomeDormant(false);
      return;
    }
    // Wait for the 240ms tool enter transition before suspending hidden HomeView.
    const timer = window.setTimeout(() => setHomeDormant(true), 260);
    return () => window.clearTimeout(timer);
  }, [shouldRenderHome]);

  const renderToolBody = () => {
    if (currentView === "tool") {
      if (selectedTool) {
        const ToolComponent = selectedTool.component;
        return (
          <Suspense fallback={<ToolLoadingFallback padded={isDockedFooter} />}>
            <ToolComponent />
          </Suspense>
        );
      }
      return <GenericToolView title={selectedToolId} />;
    }

    return (
      <Suspense fallback={<ToolLoadingFallback />}>
        <SettingsView />
      </Suspense>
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
