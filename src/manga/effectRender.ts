// Effect-lines rendering (manga phase 5): concentration
// (集中線) and speed (流線) layers are parameters only.
// Canvas-managed (keim 2026-12-24): no retained bitmap; the
// deterministic lines are filled directly onto the target
// canvas wherever the layer is composited (manga pane,
// process pane, page export). Each line is a pentagon
// (keim 2026-12-25): one pointed end like a pen stroke
// under changing pressure, widening to the specified width
// over the taper length, then uniform to the far end.
import type { AffineMatrix, DrawEffectSpec } from "../geometry";

export type EffectSegment = {
  // (x1, y1) is the pointed tip; (x2, y2) is the far end.
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  // Full (uniform-part) width of this line.
  width: number;
  // Distance from the tip over which the line widens from
  // a point to the full width.
  taperLength: number;
};

export type EffectPoint = { x: number; y: number };

// Pentagon outline of one effect line: tip, the two
// shoulder points where the full width is reached, and the
// two far-end corners. A line shorter than its taper
// length never reaches full width; its shoulder points
// coincide with the far-end corners at the partial width
// the taper had reached there.
export function effectLinePolygon(seg: EffectSegment): EffectPoint[] {
  const dx = seg.x2 - seg.x1;
  const dy = seg.y2 - seg.y1;
  const len = Math.hypot(dx, dy);
  if (len === 0) {
    const p = { x: seg.x1, y: seg.y1 };
    return [p, p, p, p, p];
  }
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const taper = Math.max(0, seg.taperLength);
  const shoulderDist = Math.min(taper, len);
  const shoulderHalf =
    (seg.width / 2) * (taper === 0 ? 1 : shoulderDist / taper);
  const farHalf =
    (seg.width / 2) * (taper === 0 ? 1 : Math.min(1, len / taper));
  const sx = seg.x1 + ux * shoulderDist;
  const sy = seg.y1 + uy * shoulderDist;
  return [
    { x: seg.x1, y: seg.y1 },
    { x: sx + nx * shoulderHalf, y: sy + ny * shoulderHalf },
    { x: seg.x2 + nx * farHalf, y: seg.y2 + ny * farHalf },
    { x: seg.x2 - nx * farHalf, y: seg.y2 - ny * farHalf },
    { x: sx - nx * shoulderHalf, y: sy - ny * shoulderHalf },
  ];
}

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
    // Radius of the layer's long-side end from the center
    // (keim 2026-12-25): the line widens from its tip at
    // the inner radius to full width at the midpoint
    // between the inner radius and this radius, then stays
    // uniform further out.
    const longEnd =
      w >= h
        ? Math.max(cx - rect.minX, rect.maxX - cx)
        : Math.max(cy - rect.minY, rect.maxY - cy);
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
        taperLength: Math.max(0, (longEnd - inner) / 2),
      });
    }
    return segments;
  }
  // Speed lines: always horizontal (keim 2026-12-24) —
  // parallel streaks spread across the vertical axis with
  // varied lengths. Range / angle are edited by transforming
  // the layer (affine), not by a direction parameter.
  for (let i = 0; i < density; i++) {
    const t = density === 1 ? 0.5 : i / (density - 1);
    const across = rect.minY + t * h + (rand(i + 1) - 0.5) * (h / density);
    const len = w * (0.35 + rand(i + 1000) * 0.65);
    const start = rand(i + 2000) * Math.max(0, w - len);
    const a = rect.minX + start;
    const b = a + len;
    const width = Math.max(0.5, spec.lineWidth * (0.6 + rand(i + 3000) * 0.9));
    // Tip at the right end (keim 2026-12-25): widen over
    // half the layer width going left, uniform beyond.
    segments.push({
      x1: b,
      y1: across,
      x2: a,
      y2: across,
      width,
      taperLength: w / 2,
    });
  }
  return segments;
}

// Fill the effect-line pentagons into ctx, clipped to
// spec.rect.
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
  ctx.fillStyle = spec.color;
  for (const seg of effectLineSegments(spec)) {
    const pts = effectLinePolygon(seg);
    ctx.beginPath();
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}
