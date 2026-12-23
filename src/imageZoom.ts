import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

// A page-coordinate view handed between panes (keim
// 2026-12-23): the display scale (display px per page px)
// and the screen (client) position of the page origin, so
// the receiving pane can reproduce the exact position and
// magnification instead of refitting.
export type PageViewTransfer = {
  scale: number;
  originX: number;
  originY: number;
};

// Pinch zoom for a full-area image (the Preview, 画像加工,
// Inpaint and 漫画 panes). Movement comes only from the pinch gesture
// itself — two fingers travelling together pan the view; a
// single pointer never moves it (2026-11-28 spec change). The
// transform applies to the image element (transform-origin:
// center); the focal-point math keeps the content point under
// the fingers / cursor stationary while scaling. Scale clamps
// to 1..5; at scale 1 the translation resets to 0. A double
// click resets the view, and the wheel zooms around the cursor.
// `resetKey` changing (another image, or the pane being left)
// resets the view. `onPinchStart` fires when a second pointer
// lands (the Inpaint pane uses it to cancel the mask stroke a
// pinch would otherwise smear).
export function useImageZoom(
  resetKey: string | null,
  opts?: { onPinchStart?: () => void },
) {
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const areaRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<{
    startScale: number;
    startTx: number;
    startTy: number;
    startDist: number;
    startMid: { x: number; y: number };
    focal: { x: number; y: number };
    lastX: number;
    lastY: number;
  } | null>(null);

  useEffect(() => {
    setView({ scale: 1, tx: 0, ty: 0 });
    pointersRef.current.clear();
    gestureRef.current = null;
  }, [resetKey]);

  // Pinch zoom range: -50% .. +800% (0.5x .. 8x, keim
  // 2026-12-03). The view is re-centered only by the
  // double-tap reset, never mid-gesture.
  const clampView = (v: { scale: number; tx: number; ty: number }) => {
    const scale = Math.min(8, Math.max(0.5, v.scale));
    const w = areaRef.current?.clientWidth ?? 0;
    const h = areaRef.current?.clientHeight ?? 0;
    const maxTx = (w * scale) / 2;
    const maxTy = (h * scale) / 2;
    return {
      scale,
      tx: Math.min(maxTx, Math.max(-maxTx, v.tx)),
      ty: Math.min(maxTy, Math.max(-maxTy, v.ty)),
    };
  };

  const centerOffset = (x: number, y: number) => {
    const rect = areaRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: x - (rect.left + rect.width / 2),
      y: y - (rect.top + rect.height / 2),
    };
  };

  const beginGesture = () => {
    const pts = [...pointersRef.current.values()];
    if (pts.length === 0) {
      gestureRef.current = null;
      return;
    }
    const mid = {
      x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
      y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
    };
    gestureRef.current = {
      startScale: view.scale,
      startTx: view.tx,
      startTy: view.ty,
      startDist:
        pts.length === 2 && pts[0] && pts[1]
          ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
          : 0,
      startMid: mid,
      focal: centerOffset(mid.x, mid.y),
      lastX: mid.x,
      lastY: mid.y,
    };
  };

  const handlers = {
    onPointerDown: (e: ReactPointerEvent) => {
      e.preventDefault();
      // No explicit pointer capture: touch pointers are captured
      // implicitly to their target, and a child that manages its
      // own capture (the Inpaint mask canvas) must keep it.
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointersRef.current.size === 2) opts?.onPinchStart?.();
      beginGesture();
    },
    onPointerMove: (e: ReactPointerEvent) => {
      if (!pointersRef.current.has(e.pointerId)) return;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const g = gestureRef.current;
      if (!g) return;
      const pts = [...pointersRef.current.values()];
      const [p0, p1] = pts;
      if (pts.length === 2 && p0 && p1 && g.startDist > 0) {
        const dist = Math.hypot(p0.x - p1.x, p0.y - p1.y);
        const mid = {
          x: (p0.x + p1.x) / 2,
          y: (p0.y + p1.y) / 2,
        };
        const scale = Math.min(8, Math.max(0.5, g.startScale * (dist / g.startDist)));
        // The content point that sat under the start focal, and
        // where that focal has travelled to (two-finger pan).
        const px = (g.focal.x - g.startTx) / g.startScale;
        const py = (g.focal.y - g.startTy) / g.startScale;
        const moved = centerOffset(mid.x, mid.y);
        const dx = moved.x - centerOffset(g.startMid.x, g.startMid.y).x;
        const dy = moved.y - centerOffset(g.startMid.x, g.startMid.y).y;
        setView(
          clampView({
            scale,
            tx: g.focal.x + dx - px * scale,
            ty: g.focal.y + dy - py * scale,
          }),
        );
      }
      // A single pointer never moves the view (spec change
      // 2026-11-28): panning happens only inside the pinch.
    },
    onPointerUp: (e: ReactPointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size === 1) {
        // Re-anchor so the remaining finger does not jump.
        const only = [...pointersRef.current.values()][0];
        if (only) gestureRef.current = {
          startScale: view.scale,
          startTx: view.tx,
          startTy: view.ty,
          startDist: 0,
          startMid: only,
          focal: centerOffset(only.x, only.y),
          lastX: only.x,
          lastY: only.y,
        };
      } else if (pointersRef.current.size === 0) {
        gestureRef.current = null;
      }
    },
    onPointerCancel: (e: ReactPointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size === 0) gestureRef.current = null;
    },
    onDoubleClick: () => setView({ scale: 1, tx: 0, ty: 0 }),
  };

  // Wheel zoom (native listener: React's root wheel handling is
  // passive, so preventDefault needs the direct registration).
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const f = {
        x: e.clientX - (rect.left + rect.width / 2),
        y: e.clientY - (rect.top + rect.height / 2),
      };
      setView((v) => {
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        const scale = Math.min(4, Math.max(0.5, v.scale * factor));
        const px = (f.x - v.tx) / v.scale;
        const py = (f.y - v.ty) / v.scale;
        return clampView({ scale, tx: f.x - px * scale, ty: f.y - py * scale });
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [resetKey]);

  return {
    areaRef,
    handlers,
    scale: view.scale,
    view,
    // Install a view computed from a PageViewTransfer: the
    // scale is clamped to the pinch range, the translation
    // is taken as-is so the transferred position matches
    // exactly (the next pinch re-clamps as usual).
    applyView: (v: { scale: number; tx: number; ty: number }) =>
      setView({
        scale: Math.min(8, Math.max(0.5, v.scale)),
        tx: v.tx,
        ty: v.ty,
      }),
    transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
    // Back to the identity view: the content fitted and
    // centered inside the CURRENT area (which is how the
    // double-tap reset behaves too).
    resetView: () => setView({ scale: 1, tx: 0, ty: 0 }),
  };
}
