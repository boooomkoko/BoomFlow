import { useLayoutEffect, useState } from "react";

import { useAppStore } from "@/features/boomflow/store";
import { getLogicalWindowWidth } from "@/features/boomflow/utils";

/**
 * Tracks whether the logical window width is at least `breakpointPx`.
 *
 * Performance guarantee:
 * - While the top-bar Wide/Compact VSync glide is actively moving (`windowWidthPhase === "gliding"`),
 *   transient `resize` events are ignored so heavy workbenches never re-render mid-animation.
 * - Subscribes imperatively to the store so `gliding -> settling -> revealing -> null` transitions
 *   cause ZERO redundant React re-renders when the boolean breakpoint did not change.
 * - When entering `"settling"` (still hidden behind the opaque transition overlay), updates once
 *   synchronously before reveal.
 */
export function useResponsiveWide(breakpointPx: number): boolean {
  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= breakpointPx : false
  );

  useLayoutEffect(() => {
    const sync = () => {
      if (useAppStore.getState().windowWidthPhase === "gliding") return;
      const next = getLogicalWindowWidth() >= breakpointPx;
      setIsWide((prev) => (prev === next ? prev : next));
    };

    window.addEventListener("resize", sync);
    const unsub = useAppStore.subscribe((state, prev) => {
      if (
        state.windowWidthPhase !== prev.windowWidthPhase &&
        (state.windowWidthPhase === "settling" || state.windowWidthPhase === null)
      ) {
        sync();
      }
    });

    return () => {
      window.removeEventListener("resize", sync);
      unsub();
    };
  }, [breakpointPx]);

  return isWide;
}
