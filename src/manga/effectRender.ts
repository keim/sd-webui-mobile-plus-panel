// Effect-lines rendering (manga phase 5): concentration
// (集中線) and speed (流線) layers are parameters only.
// Canvas-managed (keim 2026-12-24): no retained bitmap; the
// deterministic line segments are stroked directly onto the
// target canvas wherever the layer is composited (manga
// pane, process pane, page export).
import type { AffineMatrix, DrawEffectSpec } from "../geometry";

export type EffectSegment = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
};

// Deterministic pseudo-random in [0,1) from an integer seed,
// so re-renders of the same spec are identical (no flicker
// between composite regenerations).
function rand(seed: number): number {
  let x = (seed * 2654435761) >>> 0;
  x ^= x >> 13;
  x = (x * 1274126177) >>> 0;
  x ^= x >> 16;
  return (x >>> 0) / 4294967296;
}

// Line segments in page coordinates filling spec.rect.
export function effectLineSegments(spec: DrawEffectSpec): EffectSegment[] {
  const { rect } = spec;
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  const density = Math.max(4, Math.min(400, Math.round(spec.density)));
  const segments: EffectSegment[] = [];
  if (spec.effect === "concentration") {
    const cx = spec.center?.x ?? (rect.minX + rect.maxX) / 2;
    const cy = spec.center?.y ?? (rect.minY + rect.maxY) / 2;
    const outer = Math.hypot(Math.max(cx - rect.minX, rect.maxX - cx), Math.max(cy - rect.minY, rect.maxY - cy)) + 8;
    for (let i = 0; i < density; i++) {
      const angle = (i / density) * Math.PI * 2 + (rand(i + 1) - 0.5) * (Math.PI / density);
      const inner = Math.max(0, spec.innerRadius) * (0.75 + rand(i + 1000) * 0.5);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      segments.push({
        x1: cx + cos * inner,
        y1: cy + sin * inner,
        x2: cx + cos * outer,
        y2: cy + sin * outer,
        width: Math.max(0.5, spec.lineWidth * (0.6 + rand(i + 2000) * 0.9)),
      });
    }
    return segments;
  }
  // Speed lines: parallel streaks flowing toward `direction`,
  // spread across the perpendicular axis with varied lengths.
  const horizontal = spec.direction === "left" || spec.direction === "right";
  const span = horizontal ? h : w;
  const length = horizontal ? w : h;
  for (let i = 0; i < density; i++) {
    const t = density === 1 ? 0.5 : i / (density - 1);
    const across = (horizontal ? rect.minY : rect.minX) + t * span + (rand(i + 1) - 0.5) * (span / density);
    const len = length * (0.35 + rand(i + 1000) * 0.65);
    const start = rand(i + 2000) * Math.max(0, length - len);
    const a = (horizontal ? rect.minX : rect.minY) + start;
    const b = a + len;
    const width = Math.max(0.5, spec.lineWidth * (0.6 + rand(i + 3000) * 0.9));
    if (horizontal) {
      segments.push({ x1: a, y1: across, x2: b, y2: across, width });
    } else {
      segments.push({ x1: across, y1: a, x2: across, y2: b, width });
    }
  }
  return segments;
}

// Stroke the effect lines into ctx, clipped to spec.rect.
// `affine` maps rect-local coordinates (x - rect.minX,
// y - rect.minY) to canvas coordinates (the process pane's
// placement); omitted, the rect paints at its own page
// coordinates. The caller sets globalAlpha /
// globalCompositeOperation.
export function paintEffectLines(
  ctx: CanvasRenderingContext2D,
  spec: DrawEffectSpec,
  affine?: AffineMatrix | null,
): void {
  const { rect } = spec;
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  ctx.save();
  if (affine) {
    ctx.transform(affine.a, affine.b, affine.c, affine.d, affine.e, affine.f);
    ctx.translate(-rect.minX, -rect.minY);
  }
  ctx.beginPath();
  ctx.rect(rect.minX, rect.minY, w, h);
  ctx.clip();
  ctx.strokeStyle = spec.color;
  ctx.lineCap = "round";
  for (const seg of effectLineSegments(spec)) {
    ctx.lineWidth = seg.width;
    ctx.beginPath();
    ctx.moveTo(seg.x1, seg.y1);
    ctx.lineTo(seg.x2, seg.y2);
    ctx.stroke();
  }
  ctx.restore();
}
