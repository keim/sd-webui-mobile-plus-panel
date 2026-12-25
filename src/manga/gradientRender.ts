// Fill layer rendering (keim 2026-12-24, renamed / types
// added 2026-12-25): two colors filling spec.rect — solid /
// horizontal / vertical / radial (center start color, end
// color at half the long side).
// Canvas-managed (keim 2026-12-24): parameters only, no
// retained bitmap — the fill is painted directly onto the
// target canvas wherever the layer is composited (manga
// pane, process pane, export), so a page-size white underlay
// costs no full-page bitmap.
import type { AffineMatrix, DrawGradientSpec } from "../geometry";

// Paint the gradient into ctx. `affine` maps rect-local
// coordinates (x - rect.minX, y - rect.minY) to canvas
// coordinates (the process pane's placement); omitted, the
// rect paints at its own page coordinates. The caller sets
// globalAlpha / globalCompositeOperation.
export function paintGradient(
  ctx: CanvasRenderingContext2D,
  spec: DrawGradientSpec,
  affine?: AffineMatrix | null,
): void {
  const { rect } = spec;
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  ctx.save();
  if (affine) {
    ctx.transform(affine.a, affine.b, affine.c, affine.d, affine.e, affine.f);
  } else {
    ctx.translate(rect.minX, rect.minY);
  }
  const fillType = spec.fillType ?? "horizontal";
  if (fillType === "solid" || spec.leftColor === spec.rightColor) {
    ctx.fillStyle = spec.leftColor;
  } else if (fillType === "radial") {
    const grad = ctx.createRadialGradient(
      w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) / 2,
    );
    grad.addColorStop(0, spec.leftColor);
    grad.addColorStop(1, spec.rightColor);
    ctx.fillStyle = grad;
  } else {
    const grad =
      fillType === "vertical"
        ? ctx.createLinearGradient(0, 0, 0, h)
        : ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, spec.leftColor);
    grad.addColorStop(1, spec.rightColor);
    ctx.fillStyle = grad;
  }
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}
