import { useCallback, useEffect, useRef, useState } from "react";

export interface SvgViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ViewState {
  baseKey: string;
  box: SvgViewBox;
}

export function useSvgPanZoom(baseBox: SvgViewBox, resetKey?: string | number) {
  const [svgElement, setSvgElement] = useState<SVGSVGElement | null>(null);
  const baseKey = `${resetKey ?? ""}|${baseBox.x.toFixed(4)}:${baseBox.y.toFixed(4)}:${baseBox.w.toFixed(4)}:${baseBox.h.toFixed(4)}`;

  const [state, setState] = useState<ViewState>(() => ({
    baseKey,
    box: baseBox,
  }));

  const currentBox = state.baseKey === baseKey ? state.box : baseBox;
  const latestRef = useRef({ currentBox, baseBox, baseKey });

  useEffect(() => {
    latestRef.current = { currentBox, baseBox, baseKey };
  }, [currentBox, baseBox, baseKey]);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startBox: SvgViewBox;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startBox: baseBox,
  });

  useEffect(() => {
    if (!svgElement) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const rect = svgElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const { currentBox: cur, baseBox: base, baseKey: key } = latestRef.current;
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;

      const minW = base.w * 0.08;
      const maxW = base.w * 4.0;
      const clampedW = Math.min(maxW, Math.max(minW, cur.w * factor));
      const actualFactor = clampedW / cur.w;
      const newH = cur.h * actualFactor;

      const scale = Math.max(cur.w / rect.width, cur.h / rect.height);
      const renderedW = cur.w / scale;
      const renderedH = cur.h / scale;
      const padX = (rect.width - renderedW) / 2;
      const padY = (rect.height - renderedH) / 2;

      const mx = cur.x + (e.clientX - rect.left - padX) * scale;
      const my = cur.y + (e.clientY - rect.top - padY) * scale;

      const rx = (mx - cur.x) / cur.w;
      const ry = (my - cur.y) / cur.h;

      setState({
        baseKey: key,
        box: {
          x: mx - rx * clampedW,
          y: my - ry * newH,
          w: clampedW,
          h: newH,
        },
      });
    };

    svgElement.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      svgElement.removeEventListener("wheel", onWheel);
    };
  }, [svgElement]);

  const handlePointerDown = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startBox: latestRef.current.currentBox,
    };
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;

    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const scale = Math.max(drag.startBox.w / rect.width, drag.startBox.h / rect.height);
    const dx = (e.clientX - drag.startX) * scale;
    const dy = (e.clientY - drag.startY) * scale;

    setState({
      baseKey: latestRef.current.baseKey,
      box: {
        ...drag.startBox,
        x: drag.startBox.x - dx,
        y: drag.startBox.y - dy,
      },
    });
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    if (dragRef.current.pointerId !== e.pointerId) return;
    dragRef.current.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const reset = useCallback(() => {
    setState({
      baseKey: latestRef.current.baseKey,
      box: latestRef.current.baseBox,
    });
  }, []);

  const isTransformed =
    Math.abs(currentBox.x - baseBox.x) > baseBox.w * 0.005 ||
    Math.abs(currentBox.y - baseBox.y) > baseBox.h * 0.005 ||
    Math.abs(currentBox.w - baseBox.w) > baseBox.w * 0.01;

  return {
    bindSvg: setSvgElement,
    viewBox: `${currentBox.x} ${currentBox.y} ${currentBox.w} ${currentBox.h}`,
    isTransformed,
    reset,
    handlers: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerUp,
    },
  };
}
