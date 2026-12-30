import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { useAppStore } from "@/features/boomflow/store";
import {
  useLayerViewStore,
  type LayerViewPrefs
} from "@/features/boomflow/stores/layer-view-store";
import { keyboardEventToLayerShortcut } from "@/features/boomflow/views/layer-view/layer-view-helpers";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function subscribeEditableFocus(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  let timer: number | null = null;
  const scheduleNotify = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      onStoreChange();
    }, 0);
  };
  const onBlur = () => {
    onStoreChange();
    scheduleNotify();
  };

  document.addEventListener("focusin", onStoreChange, true);
  document.addEventListener("focusout", scheduleNotify, true);
  window.addEventListener("focus", onStoreChange);
  window.addEventListener("blur", onBlur);
  return () => {
    if (timer !== null) window.clearTimeout(timer);
    document.removeEventListener("focusin", onStoreChange, true);
    document.removeEventListener("focusout", scheduleNotify, true);
    window.removeEventListener("focus", onStoreChange);
    window.removeEventListener("blur", onBlur);
  };
}

function getEditableFocusSnapshot(): boolean {
  if (typeof document === "undefined") return false;
  return document.hasFocus() && isEditableElement(document.activeElement);
}

const NUMPAD_TO_TOP_ROW_MAP: Record<string, string> = {
  Num0: "0",
  Num1: "1",
  Num2: "2",
  Num3: "3",
  Num4: "4",
  Num5: "5",
  Num6: "6",
  Num7: "7",
  Num8: "8",
  Num9: "9",
  "Num-": "-",
  "Num+": "="
};

function mirrorNumpadShortcutToTopRow(shortcut: string): string | null {
  for (const [numKey, topKey] of Object.entries(NUMPAD_TO_TOP_ROW_MAP)) {
    if (shortcut === numKey) {
      return topKey;
    }
    if (shortcut.endsWith(`+${numKey}`)) {
      return `${shortcut.slice(0, shortcut.length - numKey.length)}${topKey}`;
    }
  }
  return null;
}

function matchLocalKeydownToAction(
  shortcut: string,
  prefs: LayerViewPrefs
): { action: string; label: string } | null {
  const lower = shortcut.toLowerCase();
  const exact = prefs.bindings.find((b) => b.shortcut.trim().toLowerCase() === lower);
  if (exact) {
    return { action: exact.action, label: shortcut };
  }

  // One-way Numpad fallback: Num0-Num9 / Num- / Num+ (with optional modifiers, e.g. Alt+Num1)
  // trigger matching top-row bindings (1, Alt+1, etc.). Explicit Num* never hijacks top row.
  const mirroredTop = mirrorNumpadShortcutToTopRow(shortcut);
  if (mirroredTop) {
    const mirrored = prefs.bindings.find(
      (b) => b.shortcut.trim().toLowerCase() === mirroredTop.toLowerCase()
    );
    if (mirrored) {
      return { action: mirrored.action, label: shortcut };
    }
  }

  // Automatic +10 expansion (L10..L18)
  if (prefs.numpadPlusTen) {
    const bareExpand = /^(Ctrl|Alt)\+(Num)?([1-9])$/i.exec(shortcut);
    if (bareExpand) {
      const isNumpad = Boolean(bareExpand[2]);
      const digit = Number.parseInt(bareExpand[3], 10);
      const baseAction = `layer:${digit - 1}`;
      const hasBase = prefs.bindings.some((b) => {
        if (b.action !== baseAction) return false;
        const sc = b.shortcut.trim().toLowerCase();
        return isNumpad ? sc === String(digit) || sc === `num${digit}` : sc === String(digit);
      });
      if (hasBase) {
        return { action: `layer:${digit - 1 + 9}`, label: shortcut };
      }
    }

    const altShiftExpand = /^Alt\+Shift\+(Num)?([1-9])$/i.exec(shortcut);
    if (altShiftExpand) {
      const isNumpad = Boolean(altShiftExpand[1]);
      const digit = Number.parseInt(altShiftExpand[2], 10);
      const baseAction = `layer:${digit - 1}`;
      const hasBase = prefs.bindings.some((b) => {
        if (b.action !== baseAction) return false;
        const sc = b.shortcut.trim().toLowerCase();
        return isNumpad ? sc === `alt+${digit}` || sc === `alt+num${digit}` : sc === `alt+${digit}`;
      });
      if (hasBase) {
        return { action: `layer:${digit - 1 + 9}`, label: shortcut };
      }
    }
  }

  return null;
}

/**
 * App-level Allegro Quick Layer Hotkey Host.
 *
 * Mounted once in `App.tsx` so hotkeys stay disabled by default (opt-in) and, once enabled by
 * the user under the `global` scope, work immediately without requiring the Layer View tool to
 * stay open. Automatically pauses while typing into any editable input inside BoomFlow or while
 * recording a new shortcut.
 */
export function useLayerViewHotkeyHost(isOnLayerViewTool: boolean): void {
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));

  const prefs = useLayerViewStore((s) => s.prefs);
  const recordingAction = useLayerViewStore((s) => s.recordingAction);
  const setContext = useLayerViewStore((s) => s.setContext);
  const setHotkeyStatus = useLayerViewStore((s) => s.setHotkeyStatus);

  const lastFiredRef = useRef<{ action: string; at: number } | null>(null);
  const localBusyRef = useRef(false);

  const scopeAllows = prefs.hotkeyScope === "global" || isOnLayerViewTool;
  const shouldEnable = bridgeAvailable && prefs.hotkeyEnabled && scopeAllows && allegroReady;

  // Track input focus inside BoomFlow only while hotkeys are actively enabled so shortcuts
  // never hijack typing in BoomFlow inputs, while incurring zero overhead when disabled.
  const subscribeFocus = useCallback(
    (onStoreChange: () => void) =>
      shouldEnable ? subscribeEditableFocus(onStoreChange) : () => {},
    [shouldEnable]
  );
  const boomflowInputFocused = useSyncExternalStore(
    subscribeFocus,
    () => (shouldEnable ? getEditableFocusSnapshot() : false),
    () => false
  );
  const effectiveHookPaused = shouldEnable && (Boolean(recordingAction) || boomflowInputFocused);

  // Subscribe once to Rust dispatcher results (updates live UI store + deduplicated subtle toast)
  useEffect(() => {
    if (!bridgeAvailable) return;
    const dispose = boomflowApi.onLayerViewApplied((evt) => {
      lastFiredRef.current = { action: evt.action, at: Date.now() };
      if (evt.context) {
        setContext(evt.context);
        const label = evt.context.lastActionLabel || evt.action;
        toast.message(`${evt.shortcut} · ${label}`, {
          id: "boomflow-layer-view-hotkey",
          duration: 1200
        });
      } else if (evt.error) {
        toast.error(evt.error, {
          id: "boomflow-layer-view-hotkey",
          duration: 1800
        });
      }
    });
    return () => {
      dispose();
    };
  }, [bridgeAvailable, setContext]);

  // Subscribe to async Allegro env profile status refreshes (live env conflict hints)
  useEffect(() => {
    if (!bridgeAvailable) return;
    const dispose = boomflowApi.onLayerViewHotkeyStatus((status) => {
      setHotkeyStatus(status);
    });
    return () => {
      dispose();
    };
  }, [bridgeAvailable, setHotkeyStatus]);

  // Sync Windows WH_KEYBOARD_LL hook configuration whenever scope/prefs/allegro status change
  useEffect(() => {
    if (!bridgeAvailable) return;

    let cancelled = false;
    void boomflowApi
      .layerViewSyncHotkeys({
        enabled: shouldEnable,
        onlyAllegroOrBoomflow: true,
        includeRefPlane: prefs.includeRefPlane,
        syncActiveLayer: prefs.syncActiveLayer,
        signalOnly: prefs.signalOnly,
        numpadPlusTen: prefs.numpadPlusTen,
        respectAllegroEnv: prefs.respectAllegroEnv,
        paused: effectiveHookPaused,
        bindings: prefs.bindings
      })
      .then((status) => {
        if (!cancelled) {
          setHotkeyStatus(status);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setHotkeyStatus(null);
          useAppStore
            .getState()
            .appendLog(`[error][layer-hotkey] sync failed: ${String(err)}`);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    bridgeAvailable,
    shouldEnable,
    effectiveHookPaused,
    prefs.includeRefPlane,
    prefs.syncActiveLayer,
    prefs.signalOnly,
    prefs.numpadPlusTen,
    prefs.respectAllegroEnv,
    prefs.bindings,
    setHotkeyStatus
  ]);

  // Direct in-window keydown fallback when BoomFlow itself has focus.
  // If WH_KEYBOARD_LL already consumed the key, WebView2 never receives it (zero double firing);
  // if WH_KEYBOARD_LL did not intercept it for any reason, this guarantees BoomFlow-focused keys still fire.
  useEffect(() => {
    if (!shouldEnable || recordingAction) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;

      const parsed = keyboardEventToLayerShortcut(event);
      if (parsed.kind !== "ok") return;

      const matched = matchLocalKeydownToAction(parsed.shortcut, prefs);
      if (!matched) return;

      const now = Date.now();
      const prev = lastFiredRef.current;
      if (prev && prev.action === matched.action && now - prev.at < 180) {
        return;
      }
      if (localBusyRef.current) return;

      event.preventDefault();
      event.stopPropagation();
      lastFiredRef.current = { action: matched.action, at: now };
      localBusyRef.current = true;

      void boomflowApi
        .layerViewExecuteAction({
          action: matched.action,
          includeRefPlane: prefs.includeRefPlane,
          syncActiveLayer: prefs.syncActiveLayer,
          signalOnly: prefs.signalOnly
        })
        .then((ctx) => {
          setContext(ctx);
          const label = ctx.lastActionLabel || matched.action;
          toast.message(`${matched.label} · ${label}`, {
            id: "boomflow-layer-view-hotkey",
            duration: 1200
          });
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(msg, {
            id: "boomflow-layer-view-hotkey",
            duration: 1800
          });
        })
        .finally(() => {
          localBusyRef.current = false;
        });
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [shouldEnable, recordingAction, prefs, setContext]);
}
