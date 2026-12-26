import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode
} from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { useAppStore } from "@/features/boomflow/store";
import { cn } from "@/lib/utils";

const DEFAULT_FOOTER_HEIGHT_PX = 56;
const SCROLL_BOTTOM_EPSILON_PX = 4;

type FadeTone = "background" | "card";

function getFadeGradientClass(tone: FadeTone): string {
  return tone === "card"
    ? "bg-linear-to-t from-card/90 via-card/45 to-transparent"
    : "bg-linear-to-t from-background/85 via-background/40 to-transparent";
}

interface FadeScrollAreaProps {
  /** Outer wrapper className (use for grid col-span, flex sizing, etc.). */
  className?: string;
  /** ClassName forwarded to the inner Radix <ScrollArea>. */
  scrollAreaClassName?: string;
  /** ClassName forwarded to the <ScrollArea> viewport. */
  viewportClassName?: string;
  /** Surface color the bottom edge fades into ("background" or "card"). */
  fadeTone?: FadeTone;
  /** Height class for the soft bottom edge fade (defaults to "h-7"). */
  fadeHeightClassName?: string;
  children: ReactNode;
}

/**
 * Reusable `<ScrollArea>` with a scroll-aware soft bottom edge fade that smoothly
 * appears whenever more content lies below the fold and dissolves at 100% scroll.
 */
export function FadeScrollArea({
  className,
  scrollAreaClassName,
  viewportClassName,
  fadeTone = "background",
  fadeHeightClassName = "h-7",
  children
}: FadeScrollAreaProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollState = useCallback(() => {
    if (useAppStore.getState().windowWidthPhase === "gliding") return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const remaining =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    setHasMoreBelow(remaining > SCROLL_BOTTOM_EPSILON_PX);
  }, []);

  useEffect(() => {
    updateScrollState();
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport && !content) return;

    const ro = new ResizeObserver(() => {
      updateScrollState();
    });
    if (viewport) ro.observe(viewport);
    if (content) ro.observe(content);
    return () => ro.disconnect();
  }, [updateScrollState]);

  return (
    <div className={cn("relative flex min-h-0 flex-1 flex-col", className)}>
      <ScrollArea
        viewportRef={viewportRef}
        onViewportScroll={updateScrollState}
        viewportClassName={viewportClassName}
        className={cn(
          "min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block",
          scrollAreaClassName
        )}
      >
        <div ref={contentRef}>{children}</div>
      </ScrollArea>

      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 z-10 transition-opacity duration-200",
          fadeHeightClassName,
          getFadeGradientClass(fadeTone),
          hasMoreBelow ? "opacity-100" : "opacity-0"
        )}
      />
    </div>
  );
}

interface ToolActionLayoutProps extends ComponentPropsWithoutRef<"div"> {
  /** Pinned bottom frosted bar; omit or pass null for scroll-only pages (still shows soft bottom edge fade). */
  actions?: ReactNode;
  /** Extra classes for the scrollable inner content wrapper (already applies mx-auto max-w-5xl p-3). */
  contentClassName?: string;
  /** Extra classes for the frosted docked footer bar itself (e.g. fixed height like h-[64px] py-0). */
  footerClassName?: string;
  /** Extra classes for the inner action container inside the docked footer. */
  actionsClassName?: string;
  children: ReactNode;
}

/**
 * Standard BoomFlow scroll + frosted docked-footer layout.
 * Keeps full 12px (`p-3`) scroll gutter (preventing Card `ring-1` / `luma` shadow clipping)
 * while overlaying a frosted-glass bottom bar with scroll-aware edge fade & elevation
 * that smoothly dissolve once scrolled to the bottom.
 */
export function ToolActionLayout({
  actions,
  className,
  contentClassName,
  footerClassName,
  actionsClassName,
  children,
  ...rest
}: ToolActionLayoutProps) {
  const hasActions = Boolean(actions);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);

  const [footerHeight, setFooterHeight] = useState<number>(
    hasActions ? DEFAULT_FOOTER_HEIGHT_PX : 0
  );
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollState = useCallback(() => {
    if (useAppStore.getState().windowWidthPhase === "gliding") return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const remaining =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    setHasMoreBelow(remaining > SCROLL_BOTTOM_EPSILON_PX);
  }, []);

  useLayoutEffect(() => {
    if (!hasActions) {
      setFooterHeight(0);
      return;
    }
    const el = footerRef.current;
    if (!el) return;

    const measure = () => {
      if (useAppStore.getState().windowWidthPhase === "gliding") return;
      const next = Math.ceil(el.getBoundingClientRect().height);
      if (next > 0) {
        setFooterHeight((prev) => (prev === next ? prev : next));
      }
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasActions]);

  useEffect(() => {
    updateScrollState();
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport && !content) return;

    const ro = new ResizeObserver(() => {
      updateScrollState();
    });
    if (viewport) ro.observe(viewport);
    if (content) ro.observe(content);

    return () => ro.disconnect();
  }, [updateScrollState, footerHeight, hasActions]);

  const scrollAreaStyle = hasActions
    ? ({ "--tool-footer-h": `${footerHeight}px` } as CSSProperties)
    : undefined;

  return (
    <div
      className={cn(
        "relative flex h-full min-h-0 w-full flex-1 flex-col bg-background",
        className
      )}
      {...rest}
    >
      <ScrollArea
        viewportRef={viewportRef}
        onViewportScroll={updateScrollState}
        style={scrollAreaStyle}
        className={cn(
          "min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block",
          hasActions &&
            "[&_[data-slot=scroll-area-scrollbar][data-orientation=vertical]]:bottom-(--tool-footer-h)!"
        )}
      >
        <div
          ref={contentRef}
          style={hasActions ? { paddingBottom: footerHeight + 12 } : undefined}
          className={cn("mx-auto w-full max-w-5xl space-y-3 p-3", contentClassName)}
        >
          {children}
        </div>
      </ScrollArea>

      {/* Soft scroll-aware edge fade right above the docked bar (or bottom edge when no docked bar) */}
      <div
        aria-hidden="true"
        style={{ bottom: hasActions ? footerHeight : 0 }}
        className={cn(
          "pointer-events-none absolute inset-x-0 z-10 h-7 transition-opacity duration-200",
          getFadeGradientClass("background"),
          hasMoreBelow ? "opacity-100" : "opacity-0"
        )}
      />

      {hasActions ? (
        <div
          ref={footerRef}
          className={cn(
            "absolute inset-x-0 bottom-0 z-20 border-t px-3 py-2.5 transition-[background-color,border-color,box-shadow] duration-200",
            "bg-background/92 supports-backdrop-filter:bg-background/78 supports-backdrop-filter:backdrop-blur-md",
            hasMoreBelow
              ? "border-border/65 shadow-[0_-10px_24px_-14px_rgba(0,0,0,0.18)] dark:shadow-[0_-10px_28px_-12px_rgba(0,0,0,0.55)]"
              : "border-border shadow-none",
            footerClassName
          )}
        >
          <div className={cn("mx-auto w-full max-w-5xl", actionsClassName)}>
            {actions}
          </div>
        </div>
      ) : null}
    </div>
  );
}
