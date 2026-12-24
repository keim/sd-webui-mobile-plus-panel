// Gradient layer rendering (keim 2026-12-24): a horizontal
// two-color gradient filling spec.rect (left edge color ->
// right edge color). Equal colors render as a solid fill.
// Parameters only; the bitmap is regenerated wherever the
// layer is composited (manga pane, process pane, export).
import type { DrawBBox, DrawGradientSpec } from "../geometry";

// Bitmap cropped to spec.rect; bbox = spec.rect.
export function renderGradientBitmap(spec: DrawGradientSpec): {
  canvas: HTMLCanvasElement;
  bbox: DrawBBox;
} {
  const bbox = { ...spec.rect };
  const w = Math.max(1, Math.round(bbox.maxX - bbox.minX));
  const h = Math.max(1, Math.round(bbox.maxY - bbox.minY));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    if (spec.leftColor === spec.rightColor) {
      ctx.fillStyle = spec.leftColor;
    } else {
      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, spec.leftColor);
      grad.addColorStop(1, spec.rightColor);
      ctx.fillStyle = grad;
    }
    ctx.fillRect(0, 0, w, h);
  }
  return { canvas, bbox };
}
