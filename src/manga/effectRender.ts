// Effect-lines rendering (manga phase 5): concentration
// (集中線) and speed (流線) layers are parameters only.
// Canvas-managed (keim 2026-12-24): no retained bitmap; the
// deterministic lines are filled directly onto the target
// canvas wherever the layer is composited (manga pane,
// process pane, page export). Each line is a pentagon
// (keim 2026-12-25): one pointed end like a pen stroke
// under changing pressure, widening to the specified width
// over the taper length, then uniform to the far end.
//
// Line width / density are computed on the affine-
// transformed layer rect (keim 2026-12-25): widening the
// layer keeps the line width and spacing and increases the
// line count instead of stretching the lines. Segments are
// therefore generated in transformed-rect coordinates
// (rect size times the affine axis lengths) with absolute
// width / inner radius, then mapped back into rect-local
// coordinates for painting through the affine. `density`
// is the line count at the untransformed rect size; the
// painted count scales with the transformed size (speed:
// height ratio, concentration: perimeter ratio). The
// affine itself is recorded in the manga JSON (keim
// 2026-12-26), so density is stored unfolded.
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

// Affine axis lengths: how much the placement stretches
// the rect along its own x / y axes (rotation included,
// translation ignored). No affine = untransformed.
export function effectAffineScale(
  affine?: AffineMatrix | null,
): { x: number; y: number } {
  if (!affine) return { x: 1, y: 1 };
  return {
    x: Math.max(1e-6, Math.hypot(affine.a, affine.b)),
    y: Math.max(1e-6, Math.hypot(affine.c, affine.d)),
  };
}

// Factor the painted line count grows by under the affine:
// speed lines keep their vertical spacing, so the count
// follows the transformed height; concentration lines keep
// their spacing around the rect, so the count follows the
// transformed perimeter.
export function effectDensityFactor(
  spec: DrawEffectSpec,
  affine?: AffineMatrix | null,
): number {
  const { rect } = spec;
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  const scale = effectAffineScale(affine);
  if (spec.effect === "speed") return scale.y;
  return (w * scale.x + h * scale.y) / (w + h);
}

const EFFECT_COUNT_MIN = 4;
const EFFECT_COUNT_MAX = 4000;

function clampEffectCount(n: number): number {
  return Math.max(EFFECT_COUNT_MIN, Math.min(EFFECT_COUNT_MAX, Math.round(n)));
}

// Clustering (まとまり, keim 2026-12-29): `density` lines
// make 8 periods; density * (cluster * 0.05 / 8)
// consecutive lines per period are thinned on average, so
// the overall thinning rate stays cluster * 0.05 (10
// thins half: density 60 draws 30 of 60, in 8 short
// runs). 0 thins none. The periodicity is kept, but how
// each period clusters is blurred randomly (keim
// 2026-12-29): per-period thinned counts vary by a
// deterministic weight of 0.55-1.45 (allocated so the
// block total stays exact), and the thinned run sits at
// a random offset inside its period instead of always
// trailing it, so kept runs merge across period
// boundaries unevenly. Seeds include the density-block
// index, so repetitions under an affine do not repeat
// the same pattern. This blur is always on; the ばらつき
// toggle only governs line-position jitter. Period
// boundaries use cumulative flooring (floor(k*density/8))
// so small densities still thin proportionally.
export function effectClusterKept(
  index: number,
  density: number,
  cluster: number,
): boolean {
  const block = Math.max(1, Math.round(density));
  const value = Math.max(0, Math.min(10, cluster));
  const totalThinned = Math.round(block * value * 0.05);
  if (totalThinned <= 0) return true;
  const blockIndex = Math.floor(index / block);
  const pos = index - blockIndex * block;
  const starts: number[] = [];
  const sizes: number[] = [];
  for (let k = 0; k < 8; k++) {
    const start = Math.floor((k * block) / 8);
    starts.push(start);
    sizes.push(Math.floor(((k + 1) * block) / 8) - start);
  }
  // Weighted allocation of the exact block total.
  const weights = sizes.map((_, k) =>
    0.55 + rand(91000 + blockIndex * 977 + k * 131) * 0.9);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (totalThinned * w) / weightSum);
  const thinned = raw.map((r) => Math.floor(r));
  let remainder = totalThinned - thinned.reduce((a, b) => a + b, 0);
  const byFraction = raw
    .map((r, k) => ({ k, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.k - b.k);
  for (const { k } of byFraction) {
    if (remainder <= 0) break;
    thinned[k]! += 1;
    remainder -= 1;
  }
  // Keep at least one drawn line per period when the
  // block is large enough; redistribute any excess to
  // periods with room, heaviest weight first.
  const caps = sizes.map((size) =>
    Math.max(0, size - (block >= 16 ? 1 : 0)));
  let excess = 0;
  for (let k = 0; k < 8; k++) {
    if (thinned[k]! > caps[k]!) {
      excess += thinned[k]! - caps[k]!;
      thinned[k] = caps[k]!;
    }
  }
  const byWeight = weights
    .map((w, k) => ({ k, w }))
    .sort((a, b) => b.w - a.w || a.k - b.k);
  while (excess > 0) {
    let placed = false;
    for (const { k } of byWeight) {
      if (excess <= 0) break;
      if (thinned[k]! < caps[k]!) {
        thinned[k]! += 1;
        excess -= 1;
        placed = true;
      }
    }
    if (!placed) break;
  }
  for (let k = 0; k < 8; k++) {
    const start = starts[k]!;
    const size = sizes[k]!;
    if (pos >= start + size) continue;
    const kept = size - thinned[k]!;
    // Random offset of the thinned run inside the period.
    const offset = Math.min(
      kept,
      Math.floor(rand(92000 + blockIndex * 977 + k * 131) * (kept + 1)),
    );
    const inPeriod = pos - start;
    return inPeriod < offset || inPeriod >= offset + thinned[k]!;
  }
  return true;
}

// Segments in transformed-rect coordinates: origin at the
// rect's top-left, size = rect size times the affine axis
// lengths. Widths, spacing and the inner radius are
// absolute (transformed-space) pixels.
function effectSegmentsTransformed(
  spec: DrawEffectSpec,
  scale: { x: number; y: number },
): EffectSegment[] {
  const { rect } = spec;
  const w0 = Math.max(1, rect.maxX - rect.minX);
  const h0 = Math.max(1, rect.maxY - rect.minY);
  const w = w0 * scale.x;
  const h = h0 * scale.y;
  const density = Math.max(4, Math.min(400, Math.round(spec.density)));
  // Spacing variance toggle (keim 2026-12-29): positional
  // jitter around the equal-spacing grid, as a fraction of
  // one spacing. あり = the former variance-10 amount
  // (±1/2 spacing); なし = the former 0 (equal spacing).
  // A legacy numeric value reads as >0 = あり. The rand()
  // seeds are fixed per line index, so the pattern is
  // deterministic across re-renders.
  const jitter =
    spec.variance === true ||
    (typeof spec.variance === "number" && (spec.variance as number) > 0)
      ? 1
      : 0;
  const cluster = Math.max(0, Math.min(10, spec.cluster ?? 0));
  const count = clampEffectCount(density * effectDensityFactor(spec, {
    a: scale.x, b: 0, c: 0, d: scale.y, e: 0, f: 0,
  }));
  const segments: EffectSegment[] = [];
  if (spec.effect === "concentration") {
    const cx0 = spec.center?.x ?? (rect.minX + rect.maxX) / 2;
    const cy0 = spec.center?.y ?? (rect.minY + rect.maxY) / 2;
    const cx = (cx0 - rect.minX) * scale.x;
    const cy = (cy0 - rect.minY) * scale.y;
    const outer = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)) + 8;
    // Radius of the layer's long-side end from the center
    // (keim 2026-12-25): the line widens from its tip at
    // the inner radius to full width at the midpoint
    // between the inner radius and this radius, then stays
    // uniform further out.
    const longEnd =
      w >= h ? Math.max(cx, w - cx) : Math.max(cy, h - cy);
    for (let i = 0; i < count; i++) {
      if (!effectClusterKept(i, density, cluster)) continue;
      const angle =
        (i / count) * Math.PI * 2 +
        (rand(i + 1) - 0.5) * ((Math.PI * 2) / count) * jitter;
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
  // parallel streaks spread across the vertical axis.
  // Range / angle are edited by transforming the layer
  // (affine), not by a direction parameter. Every line
  // starts at the left edge; the pointed tip at the right
  // scatters over the right half of the layer width
  // (keim 2026-12-25), widening over half the layer width
  // going left from the tip, uniform beyond. Line
  // positions anchor to the nominal spacing (rect height /
  // density) from the top, so growing the layer height
  // keeps existing lines in place and adds lines below.
  const spacing = h0 / density;
  for (let i = 0; i < count; i++) {
    if (!effectClusterKept(i, density, cluster)) continue;
    const across =
      (i + 0.5) * spacing + (rand(i + 1) - 0.5) * spacing * jitter;
    const tip = w * (0.5 + rand(i + 1000) * 0.5);
    const width = Math.max(0.5, spec.lineWidth * (0.6 + rand(i + 3000) * 0.9));
    segments.push({
      x1: tip,
      y1: across,
      x2: 0,
      y2: across,
      width,
      taperLength: w / 2,
    });
  }
  return segments;
}

// Line segments in page coordinates filling spec.rect,
// computed on the affine-transformed rect (see header) and
// mapped back. Width / taper are reported in transformed
// (absolute) pixels.
export function effectLineSegments(
  spec: DrawEffectSpec,
  affine?: AffineMatrix | null,
): EffectSegment[] {
  const { rect } = spec;
  const scale = effectAffineScale(affine);
  return effectSegmentsTransformed(spec, scale).map((seg) => ({
    x1: rect.minX + seg.x1 / scale.x,
    y1: rect.minY + seg.y1 / scale.y,
    x2: rect.minX + seg.x2 / scale.x,
    y2: rect.minY + seg.y2 / scale.y,
    width: seg.width,
    taperLength: seg.taperLength,
  }));
}

// Fill the effect-line pentagons into ctx, clipped to
// spec.rect.
// `affine` maps rect-local coordinates (x - rect.minX,
// y - rect.minY) to canvas coordinates (the process pane's
// placement); omitted, the rect paints at its own page
// coordinates. The caller sets globalAlpha /
// globalCompositeOperation. Pentagon vertices are computed
// in transformed-rect coordinates (absolute width) and
// mapped back through the axis scales, so the affine
// places them without stretching the line width.
export function paintEffectLines(
  ctx: CanvasRenderingContext2D,
  spec: DrawEffectSpec,
  affine?: AffineMatrix | null,
): void {
  const { rect } = spec;
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  const scale = effectAffineScale(affine);
  ctx.save();
  if (affine) {
    ctx.transform(affine.a, affine.b, affine.c, affine.d, affine.e, affine.f);
    ctx.translate(-rect.minX, -rect.minY);
  }
  ctx.beginPath();
  ctx.rect(rect.minX, rect.minY, w, h);
  ctx.clip();
  ctx.fillStyle = spec.color;
  for (const seg of effectSegmentsTransformed(spec, scale)) {
    const pts = effectLinePolygon(seg).map((p) => ({
      x: rect.minX + p.x / scale.x,
      y: rect.minY + p.y / scale.y,
    }));
    ctx.beginPath();
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}
