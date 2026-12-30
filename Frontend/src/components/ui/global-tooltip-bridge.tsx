"use client";

import { useEffect, useRef, useState } from "react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from "@/components/ui/tooltip";

interface ActiveTooltipState {
  seq: number;
  text: string;
  rect: {
    top: number;
    left: number;
    width: number;
    height: number;
  };
}

interface StashedElement {
  el: HTMLElement;
  title: string;
  observer: MutationObserver;
}

const OPEN_DELAY_MS = 320;
const SKIP_DELAY_WINDOW_MS = 380;
const WARM_OPEN_DELAY_MS = 45;

function findTitledAncestor(start: EventTarget | null, stopAt?: HTMLElement | null): HTMLElement | null {
  if (!(start instanceof Element)) return null;
  if (start.closest('[data-slot="tooltip-content"]')) return null;

  let cur: Element | null = start;
  while (cur) {
    if (stopAt && cur === stopAt) return null;
    if (
      cur instanceof HTMLElement &&
      cur.tagName !== "IFRAME" &&
      !cur.hasAttribute("data-native-title")
    ) {
      const title = cur.getAttribute("title");
      if (title && title.trim().length > 0) {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function readAnchorRect(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return {
    top: Math.round(r.top),
    left: Math.round(r.left),
    width: Math.max(1, Math.round(r.width)),
    height: Math.max(1, Math.round(r.height))
  };
}

/**
 * Globally intercepts native HTML `title` attributes across the entire app and renders them
 * using the official shadcn/ui `<Tooltip>` component so all tooltips inherit the active
 * shadcn style preset, light/dark theme, arrow, collision flipping, and animations with
 * a single shared portal instance (zero per-element Radix wrapper overhead).
 */
export function GlobalTooltipBridge() {
  const [tooltip, setTooltip] = useState<ActiveTooltipState | null>(null);
  const stashedRef = useRef<StashedElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const lastClosedAtRef = useRef<number>(0);
  const suppressUntilRef = useRef<number>(0);
  const seqRef = useRef<number>(0);

  useEffect(() => {
    const clearOpenTimer = () => {
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
    };

    const restoreStashed = (markClosed: boolean) => {
      clearOpenTimer();
      const current = stashedRef.current;
      stashedRef.current = null;
      if (current) {
        current.observer.disconnect();
        if (current.el.isConnected && !current.el.hasAttribute("title")) {
          current.el.setAttribute("title", current.title);
        }
      }
      setTooltip((prev) => {
        if (prev && markClosed) {
          lastClosedAtRef.current = performance.now();
        }
        return null;
      });
    };

    const activateElement = (el: HTMLElement, immediate: boolean) => {
      const rawTitle = el.getAttribute("title")?.trim() ?? "";
      if (!rawTitle) return;

      // Restore any previous hovered element before stashing the new one.
      if (stashedRef.current && stashedRef.current.el !== el) {
        restoreStashed(true);
      }

      // Suppress native OS/browser tooltip immediately while preserving text to restore on leave.
      el.removeAttribute("title");

      const observer = new MutationObserver(() => {
        const updated = el.getAttribute("title");
        if (updated === null) return;
        const trimmed = updated.trim();
        el.removeAttribute("title");
        if (!trimmed) {
          restoreStashed(false);
          return;
        }
        if (stashedRef.current?.el === el) {
          stashedRef.current.title = trimmed;
          setTooltip((prev) =>
            prev
              ? {
                  ...prev,
                  text: trimmed,
                  rect: readAnchorRect(el)
                }
              : prev
          );
        }
      });
      observer.observe(el, { attributes: true, attributeFilter: ["title"] });

      stashedRef.current = { el, title: rawTitle, observer };

      const showNow = () => {
        openTimerRef.current = null;
        const active = stashedRef.current;
        if (!active || active.el !== el || !el.isConnected) return;
        const rect = readAnchorRect(el);
        if (rect.width <= 1 && rect.height <= 1 && rect.top === 0 && rect.left === 0) return;
        seqRef.current += 1;
        setTooltip({
          seq: seqRef.current,
          text: active.title,
          rect
        });
      };

      clearOpenTimer();
      const warm = performance.now() - lastClosedAtRef.current <= SKIP_DELAY_WINDOW_MS;
      const delay = immediate ? 0 : warm ? WARM_OPEN_DELAY_MS : OPEN_DELAY_MS;
      if (delay === 0) {
        showNow();
      } else {
        openTimerRef.current = window.setTimeout(showNow, delay);
      }
    };

    const handleMouseOver = (e: MouseEvent) => {
      if (performance.now() < suppressUntilRef.current) return;
      const target = e.target;
      const active = stashedRef.current;

      // Check whether a nested child inside the current element defines its own title,
      // without walking past `active.el` into an outer titled ancestor.
      const titled = findTitledAncestor(target, active?.el);
      if (titled) {
        if (!active || active.el !== titled) {
          activateElement(titled, false);
        }
        return;
      }

      // Still hovering a descendant of the currently active element (whose title is stashed).
      if (active && target instanceof Node && active.el.contains(target)) {
        return;
      }

      if (active) {
        restoreStashed(true);
      }
    };

    const handleMouseOut = (e: MouseEvent) => {
      const active = stashedRef.current;
      if (!active) return;
      const related = e.relatedTarget;
      if (related instanceof Node && active.el.contains(related)) {
        return;
      }
      restoreStashed(true);
    };

    const handleFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.matches(":focus-visible")) return;
      const titled = findTitledAncestor(target);
      if (titled) {
        activateElement(titled, true);
      }
    };

    const handleDismiss = () => {
      if (stashedRef.current || openTimerRef.current !== null) {
        restoreStashed(false);
      }
    };

    const handleResize = () => {
      suppressUntilRef.current = performance.now() + 280;
      if (stashedRef.current || openTimerRef.current !== null) {
        restoreStashed(false);
      }
    };

    const handleMouseLeaveDocument = (e: MouseEvent) => {
      if (!e.relatedTarget && stashedRef.current) {
        restoreStashed(true);
      }
    };

    document.addEventListener("mouseover", handleMouseOver, true);
    document.addEventListener("mouseout", handleMouseOut, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleDismiss, true);
    document.addEventListener("pointerdown", handleDismiss, true);
    document.addEventListener("keydown", handleDismiss, true);
    document.addEventListener("mouseleave", handleMouseLeaveDocument);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleDismiss);

    return () => {
      document.removeEventListener("mouseover", handleMouseOver, true);
      document.removeEventListener("mouseout", handleMouseOut, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleDismiss, true);
      document.removeEventListener("pointerdown", handleDismiss, true);
      document.removeEventListener("keydown", handleDismiss, true);
      document.removeEventListener("mouseleave", handleMouseLeaveDocument);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleDismiss);
      restoreStashed(false);
    };
  }, []);

  if (!tooltip) return null;

  return (
    <TooltipProvider delayDuration={0} disableHoverableContent>
      <Tooltip key={tooltip.seq} open>
        <TooltipTrigger asChild>
          <span
            aria-hidden="true"
            style={{
              position: "fixed",
              top: tooltip.rect.top,
              left: tooltip.rect.left,
              width: tooltip.rect.width,
              height: tooltip.rect.height,
              pointerEvents: "none",
              zIndex: -1
            }}
          />
        </TooltipTrigger>
        <TooltipContent
          side="top"
          sideOffset={6}
          collisionPadding={10}
          className="pointer-events-none z-[100] max-w-[min(320px,calc(100vw-20px))] break-all whitespace-pre-wrap text-left leading-snug"
        >
          {tooltip.text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
