import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { COMPACT_WINDOW_WIDTH } from "@/features/boomflow/constants";
import { useToolUsageStore } from "@/features/boomflow/stores/tool-usage-store";
import { getToolById } from "@/features/boomflow/tools";
import type { AppView } from "@/features/boomflow/types";
import {
  getLogicalWindowWidth,
  isWindowExpandedByTool,
  loadWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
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
  const isForceWide = currentView === "tool" && Boolean(selectedTool?.layout.forceWide);
  const willAutoExpand = isFullWidth && (isForceWide || loadWideModePref(selectedToolId));
  const pageKey = currentView === "tool" ? `tool-${selectedToolId}` : currentView;

  const [homeDormant, setHomeDormant] = useState(false);
  const [collapsingToCompact, setCollapsingToCompact] = useState(false);
  const [homeJustRevealed, setHomeJustRevealed] = useState(false);
  const collapseSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);

  // Detect synchronously on the very first render after leaving a wide tool so HomeView never
  // lays out as a 3-column wide grid before the window finishes gliding back to 400px.
  const needsCompactCollapse =
    !isFullWidth &&
    isWindowExpandedByTool() &&
    typeof window !== "undefined" &&
    getLogicalWindowWidth() > COMPACT_WINDOW_WIDTH + 40;
  const showCompactSkeleton = collapsingToCompact || needsCompactCollapse;

  const shouldRenderHomeRef = useRef(shouldRenderHome);
  useEffect(() => {
    shouldRenderHomeRef.current = shouldRenderHome;
  }, [shouldRenderHome]);

  // Keep the expanded-by-tool flag synchronized whenever any full-width tool is shown in a wide
  // window (survives HMR, reloads, interrupted collapses, and already-wide entries).
  useEffect(() => {
    if (!isFullWidth) return;
    if (getLogicalWindowWidth() > COMPACT_WINDOW_WIDTH + 40) {
      setWindowExpandedByTool(true);
    }
    const onResize = () => {
      setWindowExpandedByTool(getLogicalWindowWidth() > COMPACT_WINDOW_WIDTH + 40);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isFullWidth, pageKey]);

  useEffect(() => {
    if (currentView === "tool" && selectedTool) {
      useToolUsageStore.getState().markToolUsed(selectedTool.id);
    }
  }, [currentView, selectedTool]);

  useEffect(() => {
    if (isFullWidth && collapsingToCompact) {
      collapseSeqRef.current += 1;
      setCollapsingToCompact(false);
      if (getLogicalWindowWidth() > COMPACT_WINDOW_WIDTH + 40) {
        setWindowExpandedByTool(true);
      }
    }
  }, [isFullWidth, collapsingToCompact]);

  useEffect(() => {
    if (!needsCompactCollapse) return;
    setWindowExpandedByTool(false);
    const seq = ++collapseSeqRef.current;
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setHomeJustRevealed(false);
    setHomeDormant(true);
    setCollapsingToCompact(true);

    const backgroundHex = document.documentElement.classList.contains("dark") ? "#0a0a0a" : "#ffffff";
    void (async () => {
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
      );
      if (collapseSeqRef.current !== seq) return;
      try {
        await boomflowApi.setWindowSize({
          width: COMPACT_WINDOW_WIDTH,
          animate: true,
          durationMs: 200,
          easing: "easeInOut",
          backgroundHex
        });
      } catch {
        // Ignore in browser preview
      }
      if (collapseSeqRef.current !== seq) return;
      setCollapsingToCompact(false);
      if (shouldRenderHomeRef.current) {
        setHomeDormant(false);
      }
      setHomeJustRevealed(true);
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null;
        setHomeJustRevealed(false);
      }, 220);
    })();
  }, [needsCompactCollapse, pageKey]);

  // If the user leaves a wide tool before its expansion crosses 440px, cancel the in-flight glide cleanly.
  useEffect(() => {
    if (isFullWidth || needsCompactCollapse || !isWindowExpandedByTool()) return;
    setWindowExpandedByTool(false);
    const backgroundHex = document.documentElement.classList.contains("dark") ? "#0a0a0a" : "#ffffff";
    void boomflowApi
      .setWindowSize({
        width: COMPACT_WINDOW_WIDTH,
        animate: true,
        durationMs: 160,
        easing: "easeInOut",
        backgroundHex
      })
      .catch(() => {});
  }, [isFullWidth, needsCompactCollapse, pageKey]);

  useEffect(() => {
    if (showCompactSkeleton) {
      setHomeDormant(true);
      return;
    }
    if (shouldRenderHome) {
      setHomeDormant(false);
      return;
    }
    // If entering a tool that will immediately auto-expand to wide mode, suspend HomeView
    // right away so it does not reflow from 2 columns to 3 columns underneath during expansion.
    if (willAutoExpand) {
      setHomeDormant(true);
      return;
    }
    // Otherwise wait for the 250ms tool enter animation before suspending hidden HomeView.
    const timer = window.setTimeout(() => setHomeDormant(true), 280);
    return () => window.clearTimeout(timer);
  }, [shouldRenderHome, showCompactSkeleton, willAutoExpand]);

  useEffect(() => {
    return () => {
      collapseSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, []);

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
      {/* Ultra-lightweight skeleton while gliding back from a wide tool to 400px so HomeView
          never reflows 3 columns -> 2 columns mid-shrink. */}
      {showCompactSkeleton ? (
        <div
          aria-hidden="true"
          style={{ contain: "strict" }}
          className="animate-in fade-in duration-150 ease-in-out absolute inset-0 z-30 flex flex-col gap-3 bg-background p-3"
        >
          <div className="h-9 w-full shrink-0 rounded-md bg-muted/65" />
          <div className="flex shrink-0 items-center justify-between gap-2">
            <div className="h-8 w-44 rounded-md bg-muted/55" />
            <div className="h-7 w-14 rounded-md bg-muted/45" />
          </div>
          <div className="flex flex-1 flex-col gap-2 overflow-hidden">
            <div className="h-14 w-full rounded-lg bg-muted/50" />
            <div className="grid grid-cols-2 gap-2">
              <div className="h-24 rounded-lg bg-muted/45" />
              <div className="h-24 rounded-lg bg-muted/40" />
              <div className="h-24 rounded-lg bg-muted/40" />
              <div className="h-24 rounded-lg bg-muted/35" />
            </div>
            <div className="h-14 w-full rounded-lg bg-muted/30" />
          </div>
        </div>
      ) : null}

      {/* Keep home mounted in an isolated stacking context so scroll position is preserved and nothing leaks over tool views. */}
      <div
        style={
          homeDormant || showCompactSkeleton || willAutoExpand
            ? { contentVisibility: "hidden", contain: "strict" }
            : undefined
        }
        className={cn(
          "absolute inset-0 z-0 isolate",
          !shouldRenderHome && "pointer-events-none",
          homeJustRevealed && shouldRenderHome && "animate-in fade-in duration-200 ease-in-out"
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
              transition: { duration: showCompactSkeleton ? 0.01 : 0.2, ease: [0.4, 0, 0.2, 1] }
            }}
            style={showCompactSkeleton ? { contentVisibility: "hidden", contain: "strict" } : undefined}
            className={cn(
              "absolute inset-0 z-10 bg-background",
              homeJustRevealed && !shouldRenderHome && "animate-in fade-in duration-200 ease-in-out"
            )}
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
