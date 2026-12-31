// Text layer rendering (manga phase 3, keim 2026-12-21):
// balloon background + text rendered to a transparent bitmap
// (the non-current cache of the design; the current layer
// edits the string, the bitmap regenerates on every change).
// Vertical writing (vertical-rl) is the manga default:
// columns run right to left, characters top to bottom.
// The per-kind outline (keim 2026-12-27) is baked into this
// bitmap: for a balloon layer it is the balloon's own
// outline line (from the balloon shape alpha only, so
// lettering overflowing the balloon gets no fringe); for a
// plain text layer it is the glyph border.
import {
  affineApply,
  BALLOON_ELLIPSE_N,
  BALLOON_CLOUD_SHARPEN,
  BALLOON_HEIGHT_SCALE,
  BALLOON_SPIKE_SHARPEN,
  BALLOON_UNEASY_NOISE_SCALE,
  BALLOON_RECT_CORNER_PX,
  BALLOON_WOBBLE_AMPLITUDE,
  clampBalloonShapeValue,
  clampBalloonWidthWobble,
  newBalloonSeed,
  textAnchorFromRect,
  textBlockBBoxOf,
  textBlockSizeOf,
  clampLetterSpacing,
  steppedTextFontSize,
  textLayerBBox,
  verticalGlyphKind,
  verticalTextCells,
  type AffineMatrix,
  type BalloonItem,
  type BalloonSpec,
  type BalloonTail,
  type DrawBBox,
  type DrawTextSpec,
  type LayerQuad,
  type TextLayerParams,
} from "../geometry";

// Every balloon lobe of the layer (keim 2026-12-28;
// shared properties 2026-12-29): the primary (rect +
// balloon, lettering anchor) plus any extra lobes. Shape
// and balloon color come from the shared layer balloon
// spec for every lobe. Empty when the layer has no
// balloon.
export type BalloonLobe = BalloonSpec & {
  rect: DrawBBox;
  text: string;
  offsetX: number;
  offsetY: number;
};
export function balloonLobes(spec: DrawTextSpec): BalloonLobe[] {
  if (spec.variant === "text" || !spec.balloon) return [];
  const shared = {
    shape: spec.balloon.shape,
    shapeValue: spec.balloon.shapeValue,
    widthWobble: spec.balloon.widthWobble,
    fill: spec.balloon.fill,
  };
  return [
    {
      ...shared,
      seed: spec.balloon.seed,
      tail: spec.balloon.tail,
      rect: spec.rect,
      text: spec.params.text,
      offsetX: spec.params.offsetX ?? 0,
      offsetY: spec.params.offsetY ?? 0,
    },
    ...(spec.extraBalloons ?? []).map((b) => ({
      ...shared,
      seed: b.seed,
      tail: b.tail,
      rect: b.rect,
      text: b.text ?? "",
      offsetX: b.offsetX ?? 0,
      offsetY: b.offsetY ?? 0,
    })),
  ];
}

// Lettering params of one lobe (keim 2026-12-28; shared
// 2026-12-29): index -1 = primary balloon, otherwise the
// extraBalloons index. Every property except the text
// and its offset is the shared layer params.
export function lobeParams(
  spec: DrawTextSpec,
  lobeIndex: number,
): TextLayerParams {
  if (spec.variant === "text") {
    // One placement per text layer (keim 2026-12-30).
    return spec.params;
  }
  if (lobeIndex < 0) return spec.params;
  const lobe = balloonLobes(spec)[lobeIndex + 1];
  if (!lobe) return spec.params;
  return {
    ...spec.params,
    text: lobe.text,
    offsetX: lobe.offsetX,
    offsetY: lobe.offsetY,
  };
}

// The single plain-text placement (keim 2026-12-30:
// one text per layer; the former extraTexts are gone).
// Index -1 is the only item index, kept so balloon /
// text selection shares one index space.
export function textAnchorOf(
  spec: DrawTextSpec,
  _itemIndex = -1,
): { x: number; y: number } {
  if (spec.x != null && spec.y != null) return { x: spec.x, y: spec.y };
  return textAnchorFromRect(spec.params, spec.rect);
}
// Normalize a plain-text spec: the anchor is
// materialized, params offset is meaningless and
// zeroed, and rect becomes the derived text block —
// the layer range. Balloon specs pass through.
export function normalizeTextSpec(spec: DrawTextSpec): DrawTextSpec {
  if (spec.variant !== "text") return spec;
  const a = textAnchorOf(spec, -1);
  const params = { ...spec.params, offsetX: 0, offsetY: 0 };
  return {
    ...spec,
    params,
    x: a.x,
    y: a.y,
    balloon: null,
    rect: textLayerBBox(params, a.x, a.y),
  };
}
export function textItemCount(_spec: DrawTextSpec): number {
  return 1;
}
// The single text block contains a spec point; -1 =
// hit, null = outside. An empty text still gets a
// font-size square block so it can be tapped / edited.
export function textItemIndexAt(
  spec: DrawTextSpec,
  p: { x: number; y: number },
): number | null {
  const bb = textBlockBBox(spec, -1);
  return p.x >= bb.minX && p.x <= bb.maxX &&
    p.y >= bb.minY && p.y <= bb.maxY
    ? -1
    : null;
}
// Deleting the single text (keim 2026-12-30) leaves
// an empty text layer keeping its anchor / settings.
export function textItemRemoved(
  spec: DrawTextSpec,
  _itemIndex = -1,
): DrawTextSpec {
  return normalizeTextSpec({
    ...spec,
    params: { ...spec.params, text: "" },
  });
}

// Topmost lobe containing a spec point (keim 2026-12-28):
// extras paint over the primary, so they win. -1 =
// primary, otherwise extraBalloons index, null = outside
// every balloon.
export function lobeIndexAt(
  spec: DrawTextSpec,
  p: { x: number; y: number },
): number | null {
  const lobes = balloonLobes(spec);
  for (let i = lobes.length - 1; i >= 0; i--) {
    if (pointInBalloon(lobes[i]!, p)) return i - 1;
  }
  return null;
}
import {
  outlineBandRGBA,
  signedDistanceField,
  type LayerOutlineEffect,
} from "../outline";

// Bitmap extent in page coordinates: the layer rect itself
// (the balloon fills it; there is no padding), extended for
// the spike/cloud/uneasy overshoot, the tail tip, and a
// larger than the rect (font size is absolute, so shrinking
// the balloon can make the text overflow it).
export function textBitmapBBox(spec: DrawTextSpec): DrawBBox {
  if (spec.variant === "text") {
    // No rect (keim 2026-12-29): the bitmap extent is
    // the text block plus the outline band.
    const n = normalizeTextSpec(spec);
    const bb = { ...n.rect };
    const outline = spec.outline;
    const pad =
      outline?.enabled
        ? (outline.position === "outside"
            ? outline.width
            : outline.position === "center"
              ? outline.width / 2
              : 0) + 2
        : 2;
    return {
      minX: Math.floor(bb.minX - pad),
      minY: Math.floor(bb.minY - pad),
      maxX: Math.ceil(bb.maxX + pad),
      maxY: Math.ceil(bb.maxY + pad),
    };
  }
  const r = spec.rect;
  const rx = (r.maxX - r.minX) / 2;
  const ry = (r.maxY - r.minY) / 2;
  const over = spec.balloon ? balloonOvershoot(spec.balloon.shape, spec.balloon.shapeValue) : 0;
  let minX = r.minX - rx * over - 2;
  let minY = r.minY - ry * over - 2;
  let maxX = r.maxX + rx * over + 2;
  let maxY = r.maxY + ry * over + 2;
  // Every lettering (keim 2026-12-28; shared properties
  // 2026-12-29): balloon lobes share the layer params
  // with their own text / offset anchored to their rect;
  // plain-text extras anchor by xy (handled below).
  // Every lettering (keim 2026-12-28; shared properties
  // 2026-12-29; center-difference position 2026-12-30):
  // cover each lobe's text block.
  for (let i = 0; i < balloonLobes(spec).length; i++) {
    const bb = textBlockBBox(spec, i - 1);
    minX = Math.min(minX, bb.minX - 2);
    minY = Math.min(minY, bb.minY - 2);
    maxX = Math.max(maxX, bb.maxX + 2);
    maxY = Math.max(maxY, bb.maxY + 2);
  }
  // Outline band extent (keim 2026-12-27): outside extends
  // the full width past the shape, center half of it.
  const outline = spec.outline;
  // Width wobble (keim 2026-12-30) can thicken the band
  // past the base width; pad for the maximum factor.
  const wobbleAmp = spec.balloon
    ? (BALLOON_WOBBLE_AMPLITUDE[
        clampBalloonWidthWobble(spec.balloon.widthWobble, spec.balloon.shape)
      ] ?? 0)
    : 0;
  const outlinePad =
    outline?.enabled && spec.balloon
      ? (outline.position === "outside"
          ? outline.width * (1 + wobbleAmp * 1.4)
          : outline.position === "center"
            ? (outline.width * (1 + wobbleAmp * 1.4)) / 2
            : 0) + 2
      : 0;
  minX -= outlinePad;
  minY -= outlinePad;
  maxX += outlinePad;
  maxY += outlinePad;
  for (const lobe of balloonLobes(spec)) {
    const lrx = (lobe.rect.maxX - lobe.rect.minX) / 2;
    const lry = (lobe.rect.maxY - lobe.rect.minY) / 2;
    const lover = balloonOvershoot(lobe.shape, lobe.shapeValue);
    minX = Math.min(minX, lobe.rect.minX - lrx * lover - 2 - outlinePad);
    minY = Math.min(minY, lobe.rect.minY - lry * lover - 2 - outlinePad);
    maxX = Math.max(maxX, lobe.rect.maxX + lrx * lover + 2 + outlinePad);
    maxY = Math.max(maxY, lobe.rect.maxY + lry * lover + 2 + outlinePad);
    if (lobe.tail) {
      minX = Math.min(minX, lobe.tail.x - outlinePad);
      minY = Math.min(minY, lobe.tail.y - outlinePad);
      maxX = Math.max(maxX, lobe.tail.x + outlinePad);
      maxY = Math.max(maxY, lobe.tail.y + outlinePad);
      if (lobe.tail.base) {
        const half = (lobe.tail.baseWidth ?? 0) / 2;
        minX = Math.min(minX, lobe.tail.base.x - half - outlinePad);
        minY = Math.min(minY, lobe.tail.base.y - half - outlinePad);
        maxX = Math.max(maxX, lobe.tail.base.x + half + outlinePad);
        maxY = Math.max(maxY, lobe.tail.base.y + half + outlinePad);
      }
    }
  }
  return {
    minX: Math.floor(minX),
    minY: Math.floor(minY),
    maxX: Math.ceil(maxX),
    maxY: Math.ceil(maxY),
  };
}

// Lettering block extent in spec (page) coordinates: the
// rectangle the glyphs occupy at the current offset. The
// draw-mode テキスト tool frames this block with the dashed
// outline instead of the whole layer (keim 2026-12-28).
// Widths use the same per-character fontSize estimate as
// textBitmapBBox (no canvas measurement in a pure helper).
export function textBlockBBox(
  spec: DrawTextSpec,
  lobeIndex = -1,
): DrawBBox {
  const params = lobeParams(spec, lobeIndex);
  if (spec.variant === "text") {
    // Plain text (keim 2026-12-29): block from its xy
    // anchor; no rect is involved.
    return textBlockBBoxOf(params, params.text, textAnchorOf(spec, lobeIndex));
  }
  const rect =
    lobeIndex < 0
      ? spec.rect
      : (spec.extraBalloons?.[lobeIndex]?.rect ?? spec.rect);
  // Center-difference position (keim 2026-12-30): the
  // text bbox center sits at the balloon bbox center
  // plus the offset; default 0,0.
  const { width: blockW, height: blockH } = textBlockSizeOf(
    params,
    params.text,
  );
  const cx = (rect.minX + rect.maxX) / 2 + (params.offsetX ?? 0);
  const cy = (rect.minY + rect.maxY) / 2 + (params.offsetY ?? 0);
  return {
    minX: cx - blockW / 2,
    minY: cy - blockH / 2,
    maxX: cx + blockW / 2,
    maxY: cy + blockH / 2,
  };
}

// Text scale drag (keim 2026-12-21): font size is absolute
// and never scales with the layer. The drag stretches the
// balloon rect (spec) and re-renders; the affine stays
// rotation + translation. Margin around the text is
// adjusted by balloon size alone. `m` is the drag transform
// (quad0 -> quad, canvas space), `affine0` the cutout
// affine at drag start (bitmap pixels -> canvas), `live`
// their composition. Spec points reach canvas space only
// through affine0 applied to bitmap-local coordinates —
// adding the translation delta alone drops the rotation
// and shifts the center after a rotate (keim 2026-12-28).
export function textScaleDrag(
  spec0: DrawTextSpec,
  affine0: AffineMatrix,
  quad0: LayerQuad,
  quad: LayerQuad,
  m: AffineMatrix,
  live: AffineMatrix,
): { spec: DrawTextSpec; affine: AffineMatrix } {
  const bb0 = textBitmapBBox(spec0);
  const toCanvas = (p: { x: number; y: number }) =>
    affineApply(affine0, p.x - bb0.minX, p.y - bb0.minY);
  const dragTail = (tail: BalloonTail | null): BalloonTail | null => {
    if (!tail) return null;
    const tip0 = toCanvas(tail);
    const tip = affineApply(m, tip0.x, tip0.y);
    if (!tail.base) return tip;
    const base0 = toCanvas(tail.base);
    const base = affineApply(m, base0.x, base0.y);
    return {
      ...tip,
      base,
      baseWidth: tail.baseWidth != null
        ? tail.baseWidth * ((edge(quad, 0, 1) / edge(quad0, 0, 1) +
            edge(quad, 0, 3) / edge(quad0, 0, 3)) / 2)
        : undefined,
    };
  };
  const edge = (q: LayerQuad, i: number, j: number) => {
    const a = q[i] as { x: number; y: number };
    const b = q[j] as { x: number; y: number };
    return Math.hypot(b.x - a.x, b.y - a.y) || 1;
  };
  const sx = edge(quad, 0, 1) / edge(quad0, 0, 1);
  const sy = edge(quad, 0, 3) / edge(quad0, 0, 3);
  const w = Math.max(40, (spec0.rect.maxX - spec0.rect.minX) * sx);
  const h = Math.max(40, (spec0.rect.maxY - spec0.rect.minY) * sy);
  const center0 = toCanvas({
    x: (spec0.rect.minX + spec0.rect.maxX) / 2,
    y: (spec0.rect.minY + spec0.rect.maxY) / 2,
  });
  const center1 = affineApply(m, center0.x, center0.y);
  // Plain text (keim 2026-12-30): layer enlargement
  // changes the font size itself (uniform scale; the
  // drag quad keeps aspect for text layers), clamped
  // to the text font-size ladder range. Balloon text
  // stays absolute — balloon size is the margin.
  const fontScale = Math.sqrt(Math.max(0.01, sx * sy));
  const spec: DrawTextSpec = {
    ...spec0,
    ...(spec0.variant === "text"
      ? {
          params: {
            ...spec0.params,
            // 2px steps (keim 2026-12-31).
            fontSize: steppedTextFontSize(
              spec0.params.fontSize * fontScale,
            ),
          },
        }
      : {}),
    rect: {
      minX: center1.x - w / 2,
      minY: center1.y - h / 2,
      maxX: center1.x + w / 2,
      maxY: center1.y + h / 2,
    },
    balloon: spec0.balloon
      ? {
          ...spec0.balloon,
          tail: dragTail(spec0.balloon.tail),
        }
      : null,
    // Extra lobes follow the same drag transform (keim
    // 2026-12-28): center through m, size by the drag
    // scale, tail tip through m.
    extraBalloons: (spec0.extraBalloons ?? []).map((lobe) => {
      const c0 = toCanvas({
        x: (lobe.rect.minX + lobe.rect.maxX) / 2,
        y: (lobe.rect.minY + lobe.rect.maxY) / 2,
      });
      const c1 = affineApply(m, c0.x, c0.y);
      const lw = Math.max(40, (lobe.rect.maxX - lobe.rect.minX) * sx);
      const lh = Math.max(40, (lobe.rect.maxY - lobe.rect.minY) * sy);
      return {
        ...lobe,
        rect: {
          minX: c1.x - lw / 2,
          minY: c1.y - lh / 2,
          maxX: c1.x + lw / 2,
          maxY: c1.y + lh / 2,
        },
        tail: dragTail(lobe.tail),
      };
    }),
    // The primary plain text rides the same transform by
    // its xy anchor (keim 2026-12-29 rect deletion).
    ...(spec0.variant === "text"
      ? (() => {
          const p0 = toCanvas(textAnchorOf(spec0, -1));
          const c = affineApply(m, p0.x, p0.y);
          return { x: c.x, y: c.y };
        })()
      : {}),
  };
  const specN = normalizeTextSpec(spec);
  const bb1 = textBitmapBBox(specN);
  const theta = Math.atan2(live.b, live.a);
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const bmpCenter0 = toCanvas({
    x: (bb0.minX + bb0.maxX) / 2,
    y: (bb0.minY + bb0.maxY) / 2,
  });
  const target = affineApply(m, bmpCenter0.x, bmpCenter0.y);
  const hw = (bb1.maxX - bb1.minX) / 2;
  const hh = (bb1.maxY - bb1.minY) / 2;
  const affine = {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    e: target.x - (cos * hw - sin * hh),
    f: target.y - (sin * hw + cos * hh),
  };
  return { spec: specN, affine };
}

// Balloon outline (keim 2026-12-30 shape reorganization):
// every shape except rect is generated as outline points
// in spec coordinates, and the same points drive both the
// fill path and the inside test, so hit-testing always
// follows the drawn shape. Random shapes derive their
// irregularity from the lobe's fixed seed (mulberry32):
// spike = reverse-arc jagged (concave quadratic sides,
// hand-scattered tip length / angle / valley depth),
// uneasy = superellipse (n from the shape value) with
// weak low-frequency radial
// noise (Perlin-like sum of sines, ~3% amplitude),
// cloud = hand-random scallops (bump angle / radius /
// bulge scattered). Rect keeps roundRect; its inside test
// is the rect itself (judgment, as before).
export function balloonOvershoot(
  shape: BalloonSpec["shape"],
  shapeValue?: number,
): number {
  // Outline extent past the rect, as a fraction of the
  // half-size (keim 2026-12-30 revision): spike tips
  // reach 1.005 + 0.145 * height + 0.09 scatter; cloud
  // bulges stay near 1.07 whatever the height difference
  // (joints deepen instead); uneasy noise is fixed at
  // the reported width (~0.041).
  const height =
    BALLOON_HEIGHT_SCALE[clampBalloonShapeValue(shapeValue, shape)] ?? 1;
  return shape === "spike"
    ? 0.115 + 0.145 * height
    : shape === "cloud"
      ? 0.1 + 0.02 * height
      : shape === "uneasy"
        ? 0.06
        : 0;
}
function balloonRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function balloonOutlinePoints(
  rect: DrawBBox,
  shape: BalloonSpec["shape"],
  seed = 1,
  shapeValue?: number,
  widthWobble?: number,
): { x: number; y: number }[] {
  const sv = clampBalloonShapeValue(shapeValue, shape);
  const heightScale = BALLOON_HEIGHT_SCALE[sv] ?? 1;
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  const rx = Math.max(1, (rect.maxX - rect.minX) / 2);
  const ry = Math.max(1, (rect.maxY - rect.minY) / 2);
  const pt = (angle: number, f: number) => ({
    x: cx + Math.cos(angle) * rx * f,
    y: cy + Math.sin(angle) * ry * f,
  });
  // Sampled quadratic segment from p0 (exclusive) to p1
  // (inclusive) through control c.
  const quad = (
    out: { x: number; y: number }[],
    p0: { x: number; y: number },
    c: { x: number; y: number },
    p1: { x: number; y: number },
    steps = 8,
  ) => {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      out.push({
        x: u * u * p0.x + 2 * u * t * c.x + t * t * p1.x,
        y: u * u * p0.y + 2 * u * t * c.y + t * t * p1.y,
      });
    }
  };
  if (shape === "spike") {
    const rng = balloonRng(seed);
    const spikes = Math.max(12, Math.round((rx + ry) / 18));
    const verts: { x: number; y: number }[] = [];
    for (let i = 0; i < spikes; i++) {
      const step = (Math.PI * 2) / spikes;
      // Height difference (keim 2026-12-30): tip / valley
      // means split around 1.005 by the height scale;
      // the scatter itself is fixed at width 1 (tip
      // +-0.09, valley +-0.04, angle jitter as reported).
      const tipAngle = i * step + (rng() - 0.5) * step * 0.4;
      const valleyAngle =
        (i + 0.5) * step + (rng() - 0.5) * step * 0.3;
      verts.push(
        pt(tipAngle, 1.005 + 0.145 * heightScale + (rng() - 0.5) * 0.18),
      );
      verts.push(
        pt(valleyAngle, 1.005 - 0.145 * heightScale + (rng() - 0.5) * 0.08),
      );
    }
    const out: { x: number; y: number }[] = [verts[0]!];
    for (let i = 1; i <= verts.length; i++) {
      const p0 = verts[i - 1]!;
      const p1 = verts[i % verts.length]!;
      // Reverse arc: the control point is pulled toward
      // the center past the chord midpoint, so each side
      // caves in and the tip reads as a needle.
      const pull = 0.83 + (rng() - 0.5) * 0.1;
      const c = {
        x: cx + ((p0.x + p1.x) / 2 - cx) * pull,
        y: cy + ((p0.y + p1.y) / 2 - cy) * pull,
      };
      quad(out, p0, c, p1, 6);
    }
    return out;
  }
  if (shape === "cloud") {
    const rng = balloonRng(seed);
    const bumps = Math.max(9, Math.round((rx + ry) / 22));
    const joints: { x: number; y: number }[] = [];
    for (let i = 0; i < bumps; i++) {
      const step = (Math.PI * 2) / bumps;
      // Height difference (keim 2026-12-30): joint /
      // bulge-control means split around 1.0675 by the
      // height scale; scatter fixed at width 1.
      joints.push(
        pt(
          i * step + (rng() - 0.5) * step * 0.5,
          1.0675 - 0.0825 * heightScale + (rng() - 0.5) * 0.07,
        ),
      );
    }
    const out: { x: number; y: number }[] = [joints[0]!];
    for (let i = 1; i <= bumps; i++) {
      const p0 = joints[i - 1]!;
      const p1 = joints[i % bumps]!;
      const midAngle = Math.atan2(
        (p0.y + p1.y) / 2 - cy,
        (p0.x + p1.x) / 2 - cx,
      );
      const c = pt(midAngle, 1.0675 + 0.0825 * heightScale + (rng() - 0.5) * 0.1);
      quad(out, p0, c, p1, 8);
    }
    return out;
  }
  // Superellipse family: the exponent n comes from the
  // shape value for ellipse AND uneasy (keim 2026-12-30
  // revision: 不安の形状値は超楕円n値; 2 / 2.25 / 2.5 /
  // 2.75 / 3 / 3.5 / 4, standard stop 3 = n2.75).
  // Uneasy adds
  // radial Perlin-like noise whose multiplier follows
  // the width-wobble stop (same-day revision: stop 0 =
  // the reported noise, stop 4 = 1.2x it), coupled with
  // the thickness wobble in balloonOutlineWidthScale.
  // Parametric form sign(cos)|cos|^(2/n) keeps the
  // outline on the rect bbox at the four side midpoints.
  const n = BALLOON_ELLIPSE_N[sv] ?? 3;
  const rng = balloonRng(seed);
  const phases = [rng() * 6.28, rng() * 6.28, rng() * 6.28, rng() * 6.28];
  const noiseScale =
    BALLOON_UNEASY_NOISE_SCALE[
      clampBalloonWidthWobble(widthWobble, shape)
    ] ?? 1;
  const noise = (t: number) =>
    shape === "uneasy"
      ? 1 +
        noiseScale *
          (0.016 * Math.sin(3 * t + phases[0]!) +
            0.012 * Math.sin(5 * t + phases[1]!) +
            0.008 * Math.sin(8 * t + phases[2]!) +
            0.005 * Math.sin(13 * t + phases[3]!))
      : 1;
  const out: { x: number; y: number }[] = [];
  const steps = 96;
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const c = Math.cos(t);
    const sn = Math.sin(t);
    const f = noise(t);
    out.push({
      x: cx + Math.sign(c) * Math.pow(Math.abs(c), 2 / n) * rx * f,
      y: cy + Math.sign(sn) * Math.pow(Math.abs(sn), 2 / n) * ry * f,
    });
  }
  return out;
}

// One lobe's body path (no tail). Filled separately from
// the tail: body and tail subpaths in ONE path wind in
// opposite directions, so the nonzero fill rule cancelled
// their overlap and punched a hole where the tail meets
// the balloon (keim 2026-12-28).
function balloonBodyPath(
  ctx: CanvasRenderingContext2D,
  rect: DrawBBox,
  balloon: BalloonSpec,
): void {
  ctx.beginPath();
  if (balloon.shape === "rect") {
    const rx = Math.max(1, (rect.maxX - rect.minX) / 2);
    const ry = Math.max(1, (rect.maxY - rect.minY) / 2);
    const rad = Math.min(
      BALLOON_RECT_CORNER_PX[clampBalloonShapeValue(balloon.shapeValue, "rect")] ?? 18,
      rx,
      ry,
    );
    ctx.roundRect(
      rect.minX,
      rect.minY,
      rect.maxX - rect.minX,
      rect.maxY - rect.minY,
      rad,
    );
    return;
  }
  const pts = balloonOutlinePoints(rect, balloon.shape, balloon.seed ?? 1, balloon.shapeValue, balloon.widthWobble);
  pts.forEach((p, i) => {
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  });
  ctx.closePath();
}

// Point inside a balloon lobe (keim 2026-12-28; shape
// reorganization 2026-12-30): the しっぽ draw tool only
// starts from inside the balloon, and a tail tip dropped
// inside removes the tail. Rect tests the rect; every
// other shape tests its drawn outline polygon.
export function pointInBalloon(
  lobe: BalloonLobe,
  p: { x: number; y: number },
): boolean {
  const { rect } = lobe;
  if (lobe.shape === "rect")
    return p.x >= rect.minX && p.x <= rect.maxX &&
      p.y >= rect.minY && p.y <= rect.maxY;
  const pts = balloonOutlinePoints(rect, lobe.shape, lobe.seed ?? 1, lobe.shapeValue, lobe.widthWobble);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    if (
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    )
      inside = !inside;
  }
  return inside;
}

// Tail from a しっぽ-tool drag (keim 2026-12-28): the drag
// start (inside the balloon) is the base midpoint, the
// apex sits at 60% of the way from the start toward the
// drag point, and the base length is 8% of the balloon's
// long side. A start outside the balloon adds nothing.
export function tailFromDrag(
  lobe: BalloonLobe,
  start: { x: number; y: number },
  point: { x: number; y: number },
): BalloonTail | null {
  if (!pointInBalloon(lobe, start)) return null;
  const longSide = Math.max(
    lobe.rect.maxX - lobe.rect.minX,
    lobe.rect.maxY - lobe.rect.minY,
  );
  return {
    x: start.x + (point.x - start.x) * 0.6,
    y: start.y + (point.y - start.y) * 0.6,
    base: { x: start.x, y: start.y },
    baseWidth: longSide * 0.08,
  };
}

// Tail removal (keim 2026-12-30): in しっぽ editing, a
// tap on the balloon, or dropping the tail tip inside
// the balloon, leaves that lobe with no tail.
export function balloonTailRemoved(
  spec: DrawTextSpec,
  lobeIndex: number,
): DrawTextSpec {
  const lobe = balloonLobes(spec)[lobeIndex + 1];
  if (!lobe || !lobe.tail) return spec;
  if (lobeIndex < 0) {
    return {
      ...spec,
      balloon: spec.balloon ? { ...spec.balloon, tail: null } : null,
    };
  }
  return {
    ...spec,
    extraBalloons: (spec.extraBalloons ?? []).map((b, i) =>
      i === lobeIndex ? { ...b, tail: null } : b,
    ),
  };
}

// Settle a tail drag drop (keim 2026-12-30): the tail
// shows live during the drag; on drop, an apex inside
// its own balloon removes the tail instead of keeping
// a hidden internal one.
export function balloonTailDropSettled(
  spec: DrawTextSpec,
  lobeIndex: number,
): DrawTextSpec {
  const lobe = balloonLobes(spec)[lobeIndex + 1];
  if (!lobe?.tail || !pointInBalloon(lobe, lobe.tail)) return spec;
  return balloonTailRemoved(spec, lobeIndex);
}

// New balloon from a フキダシ-tool drag outside every
// lobe (keim 2026-12-28): generation is drag-only — a
// tap adds nothing. The drag defines the rect from start
// to drag point, each side at least 40px (expanded in
// the drag direction). Every property is shared with the
// layer (keim 2026-12-29), so the new lobe carries only
// its rect, an empty text, and the default lettering
// position (center difference 0,0, keim 2026-12-30).
export function balloonItemFromPress(
  _spec: DrawTextSpec,
  start: { x: number; y: number },
  point: { x: number; y: number },
): BalloonItem {
  const rect: DrawBBox = {
    minX: Math.min(start.x, point.x),
    minY: Math.min(start.y, point.y),
    maxX: Math.max(start.x, point.x),
    maxY: Math.max(start.y, point.y),
  };
  if (rect.maxX - rect.minX < 40) {
    if (point.x >= start.x) rect.maxX = rect.minX + 40;
    else rect.minX = rect.maxX - 40;
  }
  if (rect.maxY - rect.minY < 40) {
    if (point.y >= start.y) rect.maxY = rect.minY + 40;
    else rect.minY = rect.maxY - 40;
  }
  return {
    tail: null,
    rect,
    seed: newBalloonSeed(),
    text: "",
    offsetX: 0,
    offsetY: 0,
  };
}

// Independent lobe move / resize (keim 2026-12-28): the
// フキダシ draw tool drags each balloon on its own —
// inside drag moves that lobe, a bbox-vertex drag resizes
// it with the opposite vertex fixed. No rotation: rects
// stay axis-aligned in spec coordinates (an existing layer
// rotation rides on the cutout affine and is preserved).
// The tail follows its lobe: translated on move, mapped
// proportionally through the rect change on resize.
function withLobe(
  spec: DrawTextSpec,
  lobeIndex: number,
  lobe: BalloonLobe,
): DrawTextSpec {
  if (lobeIndex < 0) {
    return {
      ...spec,
      rect: lobe.rect,
      balloon: spec.balloon
        ? { ...spec.balloon, tail: lobe.tail }
        : null,
    };
  }
  return {
    ...spec,
    extraBalloons: (spec.extraBalloons ?? []).map((b, i) =>
      i === lobeIndex
        ? {
            rect: lobe.rect,
            seed: lobe.seed,
            tail: lobe.tail,
            text: lobe.text,
            offsetX: lobe.offsetX,
            offsetY: lobe.offsetY,
          }
        : b,
    ),
  };
}

export function balloonLobeMoved(
  spec: DrawTextSpec,
  lobeIndex: number,
  dx: number,
  dy: number,
): DrawTextSpec {
  const lobe = balloonLobes(spec)[lobeIndex + 1];
  if (!lobe) return spec;
  const tail = lobe.tail
    ? {
        ...lobe.tail,
        x: lobe.tail.x + dx,
        y: lobe.tail.y + dy,
        base: lobe.tail.base
          ? { x: lobe.tail.base.x + dx, y: lobe.tail.base.y + dy }
          : undefined,
      }
    : null;
  return withLobe(spec, lobeIndex, {
    ...lobe,
    rect: {
      minX: lobe.rect.minX + dx,
      minY: lobe.rect.minY + dy,
      maxX: lobe.rect.maxX + dx,
      maxY: lobe.rect.maxY + dy,
    },
    tail,
  });
}

// corner: 0 = NW, 1 = NE, 2 = SE, 3 = SW (bbox vertices).
// The dragged vertex follows `point`, the opposite vertex
// stays fixed, and neither side goes under 40px.
export function balloonLobeResized(
  spec: DrawTextSpec,
  lobeIndex: number,
  corner: number,
  point: { x: number; y: number },
): DrawTextSpec {
  const lobe = balloonLobes(spec)[lobeIndex + 1];
  if (!lobe) return spec;
  const r = lobe.rect;
  const rect: DrawBBox = { ...r };
  if (corner === 0 || corner === 3)
    rect.minX = Math.min(point.x, r.maxX - 40);
  else rect.maxX = Math.max(point.x, r.minX + 40);
  if (corner === 0 || corner === 1)
    rect.minY = Math.min(point.y, r.maxY - 40);
  else rect.maxY = Math.max(point.y, r.minY + 40);
  const sx = (rect.maxX - rect.minX) / Math.max(1, r.maxX - r.minX);
  const sy = (rect.maxY - rect.minY) / Math.max(1, r.maxY - r.minY);
  const map = (p: { x: number; y: number }) => ({
    x: rect.minX + (p.x - r.minX) * sx,
    y: rect.minY + (p.y - r.minY) * sy,
  });
  const tail = lobe.tail
    ? {
        ...map(lobe.tail),
        base: lobe.tail.base ? map(lobe.tail.base) : undefined,
        baseWidth:
          lobe.tail.baseWidth != null
            ? lobe.tail.baseWidth * ((sx + sy) / 2)
            : undefined,
      }
    : null;
  return withLobe(spec, lobeIndex, { ...lobe, rect, tail });
}

// Whole-layer geometry (keim 2026-12-31 manga-pane
// balloon edit): the manga pane selects / moves /
// resizes the balloon or text LAYER as one unit, so a
// multi-balloon layer moves together. The layer bbox
// is the union of every lobe rect and tail tip / base
// (plain text / balloon-none: the lettering block).
export function balloonLayerBBox(spec: DrawTextSpec): DrawBBox {
  const lobes = balloonLobes(spec);
  if (lobes.length === 0) return textBlockBBox(spec, -1);
  let bb: DrawBBox | null = null;
  const grow = (x: number, y: number) => {
    bb = bb
      ? {
          minX: Math.min(bb.minX, x), minY: Math.min(bb.minY, y),
          maxX: Math.max(bb.maxX, x), maxY: Math.max(bb.maxY, y),
        }
      : { minX: x, minY: y, maxX: x, maxY: y };
  };
  for (const lobe of lobes) {
    grow(lobe.rect.minX, lobe.rect.minY);
    grow(lobe.rect.maxX, lobe.rect.maxY);
    if (lobe.tail) {
      grow(lobe.tail.x, lobe.tail.y);
      if (lobe.tail.base) grow(lobe.tail.base.x, lobe.tail.base.y);
    }
  }
  return bb!;
}

export function balloonLayerMoved(
  spec: DrawTextSpec,
  dx: number,
  dy: number,
): DrawTextSpec {
  const moveTail = (tail: BalloonSpec["tail"]) =>
    tail
      ? {
          ...tail,
          x: tail.x + dx,
          y: tail.y + dy,
          base: tail.base
            ? { x: tail.base.x + dx, y: tail.base.y + dy }
            : undefined,
        }
      : null;
  const moveRect = (r: DrawBBox): DrawBBox => ({
    minX: r.minX + dx, minY: r.minY + dy,
    maxX: r.maxX + dx, maxY: r.maxY + dy,
  });
  return {
    ...spec,
    rect: moveRect(spec.rect),
    ...(spec.x != null ? { x: spec.x + dx } : {}),
    ...(spec.y != null ? { y: spec.y + dy } : {}),
    balloon: spec.balloon
      ? { ...spec.balloon, tail: moveTail(spec.balloon.tail) }
      : spec.balloon,
    extraBalloons: (spec.extraBalloons ?? []).map((b) => ({
      ...b, rect: moveRect(b.rect), tail: moveTail(b.tail),
    })),
  };
}

// Vertex resize of the whole layer: every lobe rect /
// tail / lettering offset maps proportionally through
// the layer-bbox change, opposite vertex fixed, the
// bbox never under 40px per side. Font size stays
// absolute (balloon lettering never scales with the
// balloon; plain text resizes by font size instead).
export function balloonLayerResized(
  spec: DrawTextSpec,
  corner: number,
  point: { x: number; y: number },
): DrawTextSpec {
  const bb = balloonLayerBBox(spec);
  const next: DrawBBox = { ...bb };
  if (corner === 0 || corner === 3)
    next.minX = Math.min(point.x, bb.maxX - 40);
  else next.maxX = Math.max(point.x, bb.minX + 40);
  if (corner === 0 || corner === 1)
    next.minY = Math.min(point.y, bb.maxY - 40);
  else next.maxY = Math.max(point.y, bb.minY + 40);
  const sx = (next.maxX - next.minX) / Math.max(1, bb.maxX - bb.minX);
  const sy = (next.maxY - next.minY) / Math.max(1, bb.maxY - bb.minY);
  const map = (p: { x: number; y: number }) => ({
    x: next.minX + (p.x - bb.minX) * sx,
    y: next.minY + (p.y - bb.minY) * sy,
  });
  const mapRect = (r: DrawBBox): DrawBBox => {
    const a = map({ x: r.minX, y: r.minY });
    const b = map({ x: r.maxX, y: r.maxY });
    return { minX: a.x, minY: a.y, maxX: b.x, maxY: b.y };
  };
  const mapTail = (tail: BalloonSpec["tail"]) =>
    tail
      ? {
          ...map(tail),
          base: tail.base ? map(tail.base) : undefined,
          baseWidth:
            tail.baseWidth != null
              ? tail.baseWidth * ((sx + sy) / 2)
              : undefined,
        }
      : null;
  return {
    ...spec,
    rect: mapRect(spec.rect),
    params: {
      ...spec.params,
      offsetX: (spec.params.offsetX ?? 0) * sx,
      offsetY: (spec.params.offsetY ?? 0) * sy,
    },
    balloon: spec.balloon
      ? { ...spec.balloon, tail: mapTail(spec.balloon.tail) }
      : spec.balloon,
    extraBalloons: (spec.extraBalloons ?? []).map((b) => ({
      ...b,
      rect: mapRect(b.rect),
      tail: mapTail(b.tail),
      offsetX: (b.offsetX ?? 0) * sx,
      offsetY: (b.offsetY ?? 0) * sy,
    })),
  };
}

// Eraser-mode lobe removal (keim 2026-12-28): tapping a
// balloon in 消しゴム mode deletes that lobe. Deleting an
// extra just drops it. Deleting the primary promotes the
// first extra into the primary slot (its rect / tail /
// text / offset; shared properties stay). With no extra
// left the layer becomes balloon-none and keeps its
// lettering.
export function balloonLobeRemoved(
  spec: DrawTextSpec,
  lobeIndex: number,
): DrawTextSpec {
  const extras = spec.extraBalloons ?? [];
  if (lobeIndex >= 0) {
    return {
      ...spec,
      extraBalloons: extras.filter((_, i) => i !== lobeIndex),
    };
  }
  const [first, ...rest] = extras;
  if (!first) return { ...spec, balloon: null, extraBalloons: [] };
  return {
    ...spec,
    rect: first.rect,
    balloon: spec.balloon
      ? { ...spec.balloon, seed: first.seed, tail: first.tail }
      : null,
    params: {
      ...spec.params,
      text: first.text ?? "",
      offsetX: first.offsetX ?? 0,
      offsetY: first.offsetY ?? 0,
    },
    extraBalloons: rest,
  };
}

// One lobe's tail path: a triangle from inside the balloon
// toward the tip. Filled as its own path (see above).
function balloonTailPath(
  ctx: CanvasRenderingContext2D,
  rect: DrawBBox,
  balloon: BalloonSpec,
): boolean {
  if (!balloon.tail) return false;
  // Drag-drawn tail (keim 2026-12-28): recorded base
  // midpoint + base length; the base is perpendicular to
  // the midpoint -> apex direction (isosceles triangle).
  if (balloon.tail.base && balloon.tail.baseWidth) {
    const tip = balloon.tail;
    const base = balloon.tail.base;
    const dx = tip.x - base.x;
    const dy = tip.y - base.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const half = balloon.tail.baseWidth / 2;
    ctx.beginPath();
    ctx.moveTo(base.x - uy * half, base.y + ux * half);
    ctx.lineTo(tip.x, tip.y);
    ctx.lineTo(base.x + uy * half, base.y - ux * half);
    ctx.closePath();
    return true;
  }
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  const rx = Math.max(1, (rect.maxX - rect.minX) / 2);
  const ry = Math.max(1, (rect.maxY - rect.minY) / 2);
  const tip = balloon.tail;
  const dx = tip.x - cx;
  const dy = tip.y - cy;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const baseDist = Math.min(rx, ry) * 0.55;
  const bx = cx + ux * baseDist;
  const by = cy + uy * baseDist;
  const half = Math.max(10, Math.min(rx, ry) * 0.22);
  ctx.beginPath();
  ctx.moveTo(bx - uy * half, by + ux * half);
  ctx.lineTo(tip.x, tip.y);
  ctx.lineTo(bx + uy * half, by - ux * half);
  ctx.closePath();
  return true;
}

function setupTextFont(
  ctx: CanvasRenderingContext2D,
  params: TextLayerParams,
): void {
  ctx.fillStyle = params.color;
  // Quote the family: an unquoted digit-leading name
  // (851マカポップ) is an invalid CSS identifier, the
  // whole font shorthand is rejected, and the canvas
  // silently keeps the default 10px (keim 2026-12-28).
  const generic = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/
    .test(params.fontFamily);
  const family = generic
    ? params.fontFamily
    : `"${params.fontFamily.replace(/["\\]/g, "\\$&")}"`;
  ctx.font = `${params.fontWeight} ${params.fontSize}px ${family}`;
}

function drawText(
  ctx: CanvasRenderingContext2D,
  params: TextLayerParams,
  rect: DrawBBox,
): void {
  const text = params.text;
  if (!text) return;
  // Glyphs are fill only here; the outline band is painted
  // from the alpha by renderTextBitmap.
  setupTextFont(ctx, params);
  // Center-difference position (keim 2026-12-30): the
  // text bbox center is the balloon bbox center plus the
  // offset. Convert to the drawTextAt anchor (vertical:
  // x = block center, y = top; horizontal: x = left,
  // y = block center). 文字寄せは左寄せ固定 within the
  // block itself.
  const { width: blockW, height: blockH } = textBlockSizeOf(params, text);
  const cx = (rect.minX + rect.maxX) / 2 + (params.offsetX ?? 0);
  const cy = (rect.minY + rect.maxY) / 2 + (params.offsetY ?? 0);
  const anchor =
    params.writingMode === "vertical-rl"
      ? { x: cx, y: cy - blockH / 2 }
      : { x: cx - blockW / 2, y: cy };
  drawTextAt(ctx, params, anchor);
}

// Lettering at an xy anchor (keim 2026-12-29): horizontal
// x = left edge, y = block center; vertical x = block
// center, y = top edge. Font setup is drawText's; this
// only places the glyphs, so params must already carry
// the shared font / color (drawText sets them before
// delegating, extra plain texts go through drawTextItem).
function drawTextAt(
  ctx: CanvasRenderingContext2D,
  params: TextLayerParams,
  anchor: { x: number; y: number },
): void {
  const text = params.text;
  if (!text) return;
  const { lines, lineAdvance: advance, charAdvance, width: blockW, height: blockH } =
    textBlockSizeOf(params, text);
  if (params.writingMode === "vertical-rl") {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let colX = anchor.x + blockW / 2 - advance / 2;
    for (const line of lines) {
      // Vertical glyph handling (keim 2026-12-31): see
      // verticalGlyphKind — rotate90 turns the glyph
      // 90 degrees clockwise in its cell, … draws as ︙,
      // 、。 shift to the cell's upper right, and a
      // small kana shift upper right, and a
      // ? / ! group sits side by side horizontally,
      // squeezed to the cell width when three glyphs
      // would overflow the column (judgment).
      verticalTextCells(line).forEach((cell, i) => {
        const y = anchor.y + params.fontSize / 2 + i * charAdvance;
        const kind = verticalGlyphKind(cell);
        if (kind === "rotate90") {
          ctx.save();
          ctx.translate(colX, y);
          ctx.rotate(Math.PI / 2);
          ctx.fillText(cell, 0, 0);
          ctx.restore();
        } else if (kind === "ellipsis") {
          ctx.fillText("︙", colX, y);
        } else if (kind === "punct") {
          // 、。 shift upper right by 0.6em each
          // (keim 2026-12-31, was 0.5em).
          ctx.fillText(
            cell,
            colX + params.fontSize * 0.6,
            y - params.fontSize * 0.6,
          );
        } else if (kind === "smallKana") {
          // Small kana sit low in their em box; shift
          // toward the cell's upper right (keim
          // 2026-12-31), less than 、。 since the glyph
          // itself is larger.
          ctx.fillText(
            cell,
            colX + params.fontSize * 0.16,
            y - params.fontSize * 0.16,
          );
        } else if (kind === "tateChuYoko") {
          const w = ctx.measureText(cell).width;
          const fit = Math.min(1, params.fontSize / Math.max(1, w));
          ctx.save();
          ctx.translate(colX, y);
          ctx.scale(fit, 1);
          ctx.fillText(cell, 0, 0);
          ctx.restore();
        } else {
          ctx.fillText(cell, colX, y);
        }
      });
      colX -= advance;
    }
  } else {
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    let y = anchor.y - blockH / 2 + advance / 2;
    for (const line of lines) {
      if (clampLetterSpacing(params.letterSpacing) === 0) {
        // Standard spacing keeps the whole-line draw, so
        // proportional glyphs and punctuation render
        // exactly as before (keim 2026-12-30 judgment).
        ctx.fillText(line, anchor.x, y);
      } else {
        [...line].forEach((ch, i) => {
          ctx.fillText(ch, anchor.x + i * charAdvance, y);
        });
      }
      y += advance;
    }
  }
}

// The single plain text at its xy anchor.
function drawTextItem(
  ctx: CanvasRenderingContext2D,
  spec: DrawTextSpec,
  item: { text: string; x: number; y: number },
): void {
  const params = { ...spec.params, text: item.text };
  if (!params.text) return;
  setupTextFont(ctx, params);
  drawTextAt(ctx, params, { x: item.x, y: item.y });
}

// Outline band canvas from a subject canvas's alpha (same
// SDF band as the normal-layer outline effect).
function outlineBandCanvas(
  subject: HTMLCanvasElement,
  effect: LayerOutlineEffect,
  widthScale?: Float32Array | null,
): HTMLCanvasElement | null {
  const w = subject.width;
  const h = subject.height;
  const sctx = subject.getContext("2d");
  if (!sctx) return null;
  const img = sctx.getImageData(0, 0, w, h);
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = img.data[i * 4 + 3] ?? 0;
  const sdf = signedDistanceField(alpha, w, h, effect.threshold);
  const { rgba } = outlineBandRGBA(sdf, w, h, effect, widthScale);
  const band = document.createElement("canvas");
  band.width = w;
  band.height = h;
  band.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
  return band;
}

// Balloon outline width modulation (keim 2026-12-30,
// 太さゆれ; revised the same day): a per-pixel
// multiplier for the SDF band width, following the lobe
// with the smallest normalized radius.
// - spike: NOT random. Deterministic corner sharpening:
//   the factor falls with normalized radius, so outer
//   tips (and the tail tip) thin while valleys / roots
//   stay thick; the stop is its strength.
// - cloud: NOT random. Inner joints thin, bulges thick
//   (factor rises with radius up to the bulge range,
//   then falls again so a far tail tip still tapers).
// - ellipse / rect / uneasy: seeded low-frequency
//   circumferential wobble (hand-drawn pen); uneasy
//   also thins with radius as before, and its stop
//   additionally scales the outline Perlin noise
//   (keim 2026-12-30: 0 = reported, 4 = 1.2x).
// Null when the wobble stop is 0 (uniform width).
export function balloonOutlineWidthScale(
  spec: DrawTextSpec,
  w: number,
  h: number,
  bbox: DrawBBox,
): Float32Array | null {
  if (!spec.balloon) return null;
  const shape = spec.balloon.shape;
  const stop = clampBalloonWidthWobble(spec.balloon.widthWobble, shape);
  if (stop <= 0) return null;
  const amp = BALLOON_WOBBLE_AMPLITUDE[stop] ?? 0;
  const spikeSharpen = BALLOON_SPIKE_SHARPEN[stop] ?? 0;
  const cloudSharpen = BALLOON_CLOUD_SHARPEN[stop] ?? 0;
  const lobes = balloonLobes(spec).map((lobe) => {
    const rng = balloonRng((lobe.seed ?? 1) ^ 0x9e3779b9);
    return {
      cx: (lobe.rect.minX + lobe.rect.maxX) / 2,
      cy: (lobe.rect.minY + lobe.rect.maxY) / 2,
      rx: Math.max(1, (lobe.rect.maxX - lobe.rect.minX) / 2),
      ry: Math.max(1, (lobe.rect.maxY - lobe.rect.minY) / 2),
      phases: [rng() * 6.28, rng() * 6.28, rng() * 6.28],
    };
  });
  if (lobes.length === 0) return null;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = bbox.minX + x;
      const py = bbox.minY + y;
      let best = lobes[0]!;
      let bestR = Infinity;
      let bestAngle = 0;
      for (const lobe of lobes) {
        const nx = (px - lobe.cx) / lobe.rx;
        const ny = (py - lobe.cy) / lobe.ry;
        const r = Math.hypot(nx, ny);
        if (r < bestR) {
          bestR = r;
          best = lobe;
          bestAngle = Math.atan2(ny, nx);
        }
      }
      let factor: number;
      if (shape === "spike") {
        factor = 1 - spikeSharpen * (bestR - 0.95);
      } else if (shape === "cloud") {
        factor =
          1 +
          cloudSharpen * (Math.min(bestR, 1.12) - 1.02) -
          (BALLOON_SPIKE_SHARPEN[stop] ?? 0) *
            Math.max(0, bestR - 1.12);
      } else {
        const noise =
          0.55 * Math.sin(3 * bestAngle + best.phases[0]!) +
          0.3 * Math.sin(5 * bestAngle + best.phases[1]!) +
          0.15 * Math.sin(8 * bestAngle + best.phases[2]!);
        factor = 1 + amp * noise;
        if (shape === "uneasy") factor *= 1 + amp * 1.6 * (1.02 - bestR);
      }
      out[y * w + x] = Math.min(1.9, Math.max(0.25, factor));
    }
  }
  return out;
}

// Render balloon+text into a transparent canvas whose origin
// sits at textBitmapBBox(spec).minX/minY in page coordinates.
// The outline parameter is applied here (keim 2026-12-27):
// balloon variant = the balloon's own outline line, drawn
// from the balloon shape alpha (fill color = balloon color,
// default white; lettering on top, overflowing lettering
// gets no fringe); text variant = glyph border from the
// glyph alpha. A balloon layer with no balloon draws no
// outline (there is no balloon line to apply it to).
export function renderTextBitmap(spec: DrawTextSpec): {
  canvas: HTMLCanvasElement;
  bbox: DrawBBox;
} {
  const bbox = textBitmapBBox(spec);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, bbox.maxX - bbox.minX);
  canvas.height = Math.max(1, bbox.maxY - bbox.minY);
  const ctx = canvas.getContext("2d");
  if (!ctx) return { canvas, bbox };
  const outline = spec.outline?.enabled ? spec.outline : null;
  const paintBand = (
    subject: HTMLCanvasElement,
    widthScale?: Float32Array | null,
  ) => {
    if (!outline) return;
    const band = outlineBandCanvas(subject, outline, widthScale);
    if (!band) return;
    ctx.save();
    ctx.globalAlpha = outline.opacity / 100;
    ctx.drawImage(band, 0, 0);
    ctx.restore();
  };
  if (spec.variant !== "text" && spec.balloon) {
    const balloonCanvas = document.createElement("canvas");
    balloonCanvas.width = canvas.width;
    balloonCanvas.height = canvas.height;
    const bctx = balloonCanvas.getContext("2d");
    if (bctx) {
      bctx.translate(-bbox.minX, -bbox.minY);
      // Union fill (keim 2026-12-28): every lobe body and
      // tail filled separately into one alpha shape, so
      // overlapping lobes merge and the SDF outline band
      // follows the merged outer contour only.
      for (const lobe of balloonLobes(spec)) {
        bctx.fillStyle = lobe.fill;
        balloonBodyPath(bctx, lobe.rect, lobe);
        bctx.fill();
        if (balloonTailPath(bctx, lobe.rect, lobe)) bctx.fill();
      }
    }
    // Outside band below the fill; center / inside band
    // above the fill (below the lettering either way).
    const widthScale = outline
      ? balloonOutlineWidthScale(spec, canvas.width, canvas.height, bbox)
      : null;
    if (outline?.position === "outside") paintBand(balloonCanvas, widthScale);
    ctx.drawImage(balloonCanvas, 0, 0);
    if (outline && outline.position !== "outside")
      paintBand(balloonCanvas, widthScale);
    ctx.save();
    ctx.translate(-bbox.minX, -bbox.minY);
    // Each lobe's lettering over the union shape (keim
    // 2026-12-28).
    balloonLobes(spec).forEach((lobe, i) => {
      drawText(ctx, lobeParams(spec, i - 1), lobe.rect);
    });
    ctx.restore();
  } else if (spec.variant === "text" && outline) {
    const glyphCanvas = document.createElement("canvas");
    glyphCanvas.width = canvas.width;
    glyphCanvas.height = canvas.height;
    const gctx = glyphCanvas.getContext("2d");
    if (gctx) {
      gctx.translate(-bbox.minX, -bbox.minY);
      drawTextItem(gctx, spec, {
        text: spec.params.text,
        ...textAnchorOf(spec, -1),
      });
    }
    if (outline.position === "outside") paintBand(glyphCanvas);
    ctx.drawImage(glyphCanvas, 0, 0);
    if (outline.position !== "outside") paintBand(glyphCanvas);
  } else {
    ctx.save();
    ctx.translate(-bbox.minX, -bbox.minY);
    if (spec.variant === "text")
      drawTextItem(ctx, spec, {
        text: spec.params.text,
        ...textAnchorOf(spec, -1),
      });
    else drawText(ctx, spec.params, spec.rect);
    ctx.restore();
  }
  return { canvas, bbox };
}

// Outline band only (no subject), padded so an outside
// band is not clipped. Returns the band canvas and its
// origin offset relative to the input bitmap origin.
export function outlineBandBitmap(
  source: HTMLCanvasElement,
  effect: LayerOutlineEffect,
): { canvas: HTMLCanvasElement; dx: number; dy: number } {
  const pad = Math.ceil(effect.width) + 2;
  const w = source.width + pad * 2;
  const h = source.height + pad * 2;
  const probe = document.createElement("canvas");
  probe.width = w;
  probe.height = h;
  const pctx = probe.getContext("2d");
  const band = document.createElement("canvas");
  band.width = w;
  band.height = h;
  if (!pctx) return { canvas: band, dx: -pad, dy: -pad };
  pctx.drawImage(source, pad, pad);
  const img = pctx.getImageData(0, 0, w, h);
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = img.data[i * 4 + 3] ?? 0;
  const sdf = signedDistanceField(alpha, w, h, effect.threshold);
  const { rgba } = outlineBandRGBA(sdf, w, h, effect);
  band.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
  return { canvas: band, dx: -pad, dy: -pad };
}

// Outline fringe composited with the subject (normal raster
// layers), padded so an outside band is not clipped.
export function outlineBitmap(
  source: HTMLCanvasElement,
  effect: LayerOutlineEffect,
): { canvas: HTMLCanvasElement; dx: number; dy: number } {
  const pad = Math.ceil(effect.width) + 2;
  const w = source.width + pad * 2;
  const h = source.height + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { canvas: source, dx: 0, dy: 0 };
  const { canvas: band } = outlineBandBitmap(source, effect);
  // Outside fringe below the subject; inside/center above
  // (same rule as the process pane).
  ctx.globalAlpha = effect.opacity / 100;
  if (effect.position === "outside") {
    ctx.drawImage(band, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(source, pad, pad);
  } else {
    ctx.drawImage(source, pad, pad);
    ctx.drawImage(band, 0, 0);
    ctx.globalAlpha = 1;
  }
  return { canvas, dx: -pad, dy: -pad };
}
