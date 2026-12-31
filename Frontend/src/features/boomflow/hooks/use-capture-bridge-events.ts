import { useEffect, useRef } from "react";

import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import type { BridgeEventEnvelope } from "@/features/boomflow/generated";

export type CaptureBridgeEventName =
  | "capture.bridge.connected"
  | "capture.bridge.disconnected"
  | "capture.design.changed"
  | "capture.page.changed"
  | "capture.selection.changed"
  | "capture.schematic.modified"
  | "capture.hover.part"
  | "capture.select.part"
  | "capture.select.cleared";

const EVENT_PRIORITY: Record<string, number> = {
  "capture.design.changed": 100,
  "capture.bridge.connected": 90,
  "capture.bridge.disconnected": 90,
  "capture.schematic.modified": 80,
  "capture.page.changed": 70,
  "capture.selection.changed": 60,
  "capture.select.part": 50,
  "capture.select.cleared": 50,
  "capture.hover.part": 40
};

function getEventPriority(eventName: string): number {
  return EVENT_PRIORITY[eventName] ?? 10;
}

interface UseCaptureBridgeEventsOptions {
  enabled?: boolean;
  events: readonly CaptureBridgeEventName[];
  /**
   * Optional coalescing window in ms. When multiple Capture events arrive in the same burst
   * (e.g. design.changed + page.changed + selection.changed), only the highest-priority
   * event is delivered once after the window expires.
   */
  coalesceMs?: number;
  onEvent: (envelope: BridgeEventEnvelope) => void;
}

export function useCaptureBridgeEvents({
  enabled = true,
  events,
  coalesceMs = 60,
  onEvent
}: UseCaptureBridgeEventsOptions): void {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const eventsKey = events.join(",");

  useEffect(() => {
    if (!enabled) return;

    const allowedSet = new Set<string>(eventsKey ? eventsKey.split(",") : []);
    if (allowedSet.size === 0) return;

    let timerId: number | null = null;
    let pendingEnvelope: BridgeEventEnvelope | null = null;

    const flush = () => {
      timerId = null;
      const next = pendingEnvelope;
      pendingEnvelope = null;
      if (next) {
        onEventRef.current(next);
      }
    };

    let dispose: (() => void) | null = null;
    try {
      dispose = boomflowApi.onCaptureBridgeEvent((envelope) => {
        if (!envelope?.event || !allowedSet.has(envelope.event)) {
          return;
        }
        if (coalesceMs <= 0) {
          onEventRef.current(envelope);
          return;
        }
        if (
          !pendingEnvelope ||
          getEventPriority(envelope.event) >= getEventPriority(pendingEnvelope.event)
        ) {
          pendingEnvelope = envelope;
        }
        if (timerId !== null) {
          window.clearTimeout(timerId);
        }
        timerId = window.setTimeout(flush, coalesceMs);
      });
    } catch {
      // Ignore outside desktop bridge (web preview)
    }

    return () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      pendingEnvelope = null;
      if (dispose) dispose();
    };
  }, [enabled, eventsKey, coalesceMs]);
}
