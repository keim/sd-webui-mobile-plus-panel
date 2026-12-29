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
  balloonInitialOffsetY,
  type AffineMatrix,
  type BalloonItem,
  type BalloonSpec,
  type BalloonTail,
  type DrawBBox,
  type DrawTextSpec,
  type LayerQuad,
  type TextLayerParams,
} from "../geometry";

// Every balloon lobe of the layer (keim 2026-12-28): the
// primary (rect + balloon, lettering anchor) plus any
// extra lobes. Empty when the layer has no balloon.
export function balloonLobes(spec: DrawTextSpec): BalloonItem[] {
  if (spec.variant === "text" || !spec.balloon) return [];
  return [
    { ...spec.balloon, rect: spec.rect, params: spec.params },
    ...(spec.extraBalloons ?? []),
  ];
}

// Lettering params of one lobe (keim 2026-12-28): index
// -1 = primary balloon (spec.params), otherwise the
// extraBalloons index. An extra without params has no
// lettering yet; editing it starts from the primary
// params with an empty string.
export function lobeParams(
  spec: DrawTextSpec,
  lobeIndex: number,
): TextLayerParams {
  if (lobeIndex < 0) return spec.params;
  const extra = spec.extraBalloons?.[lobeIndex];
  return (
    extra?.params ?? {
      ...spec.params,
      text: "",
      offsetX: 0,
      // Initial lettering sits 10% of the balloon height
      // lower (keim 2026-12-29).
      offsetY: extra ? balloonInitialOffsetY(extra.rect) : 0,
    }
  );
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
// the cloud/jagged overshoot, the tail tip, and a text block
// larger than the rect (font size is absolute, so shrinking
// the balloon can make the text overflow it).
export function textBitmapBBox(spec: DrawTextSpec): DrawBBox {
  const r = spec.rect;
  const rx = (r.maxX - r.minX) / 2;
  const ry = (r.maxY - r.minY) / 2;
  const over =
    spec.balloon && (spec.balloon.shape === "cloud" || spec.balloon.shape === "jagged")
      ? 0.14
      : 0;
  let minX = r.minX - rx * over - 2;
  let minY = r.minY - ry * over - 2;
  let maxX = r.maxX + rx * over + 2;
  let maxY = r.maxY + ry * over + 2;
  // Every lobe's lettering (keim 2026-12-28): the primary
  // params anchored to spec.rect, plus each extra lobe's
  // own params anchored to its rect.
  const letterings: { params: TextLayerParams; rect: DrawBBox }[] = [
    { params: spec.params, rect: r },
    ...(spec.extraBalloons ?? [])
      .filter((b) => b.params)
      .map((b) => ({ params: b.params!, rect: b.rect })),
  ];
  for (const { params, rect: lr } of letterings) {
    const lines = params.text.split("\n");
    const advance = params.fontSize * params.lineHeight;
    const blockW =
      params.writingMode === "vertical-rl"
        ? lines.length * advance
        : Math.max(0, ...lines.map((l) => [...l].length)) * params.fontSize;
    const blockH =
      params.writingMode === "vertical-rl"
        ? Math.max(0, ...lines.map((l) => [...l].length)) * params.fontSize
        : lines.length * advance;
    const cx = (lr.minX + lr.maxX) / 2 + (params.offsetX ?? 0);
    const cy = (lr.minY + lr.maxY) / 2 + (params.offsetY ?? 0);
    minX = Math.min(minX, cx - blockW / 2 - 2);
    maxX = Math.max(maxX, cx + blockW / 2 + 2);
    minY = Math.min(minY, cy - blockH / 2 - 2);
    maxY = Math.max(maxY, cy + blockH / 2 + 2);
    // The lettering start edge also rides on the offset
    // (left/top fixed): cover the shifted block fully.
    minX = Math.min(minX, lr.minX + (params.offsetX ?? 0) - 2);
    minY = Math.min(minY, lr.minY + (params.offsetY ?? 0) - 2);
    maxX = Math.max(maxX, lr.minX + (params.offsetX ?? 0) + blockW + 2);
    maxY = Math.max(maxY, lr.minY + (params.offsetY ?? 0) + blockH + 2);
  }
  // Outline band extent (keim 2026-12-27): outside extends
  // the full width past the shape, center half of it.
  const outline = spec.outline;
  const outlinePad =
    outline?.enabled && (spec.variant === "text" || spec.balloon)
      ? (outline.position === "outside"
          ? outline.width
          : outline.position === "center"
            ? outline.width / 2
            : 0) + 2
      : 0;
  minX -= outlinePad;
  minY -= outlinePad;
  maxX += outlinePad;
  maxY += outlinePad;
  for (const lobe of balloonLobes(spec)) {
    const lrx = (lobe.rect.maxX - lobe.rect.minX) / 2;
    const lry = (lobe.rect.maxY - lobe.rect.minY) / 2;
    const lover =
      lobe.shape === "cloud" || lobe.shape === "jagged" ? 0.14 : 0;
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
  const rect =
    lobeIndex < 0
      ? spec.rect
      : (spec.extraBalloons?.[lobeIndex]?.rect ?? spec.rect);
  const lines = params.text.split("\n");
  const advance = params.fontSize * params.lineHeight;
  const maxChars = Math.max(1, ...lines.map((l) => [...l].length));
  const ox = params.offsetX ?? 0;
  const oy = params.offsetY ?? 0;
  if (params.writingMode === "vertical-rl") {
    const blockW = lines.length * advance;
    const blockH = maxChars * params.fontSize;
    const cx = (rect.minX + rect.maxX) / 2 + ox;
    return {
      minX: cx - blockW / 2,
      minY: rect.minY + oy,
      maxX: cx + blockW / 2,
      maxY: rect.minY + oy + blockH,
    };
  }
  const blockW = maxChars * params.fontSize;
  const blockH = lines.length * advance;
  const cy = (rect.minY + rect.maxY) / 2 + oy;
  return {
    minX: rect.minX + ox,
    minY: cy - blockH / 2,
    maxX: rect.minX + ox + blockW,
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
  const spec: DrawTextSpec = {
    ...spec0,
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
  };
  const bb1 = textBitmapBBox(spec);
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
  return { spec, affine };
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
  const x0 = rect.minX;
  const y0 = rect.minY;
  const x1 = rect.maxX;
  const y1 = rect.maxY;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = Math.max(1, (x1 - x0) / 2);
  const ry = Math.max(1, (y1 - y0) / 2);
  ctx.beginPath();
  if (balloon.shape === "rect") {
    const rad = Math.min(18, rx, ry);
    ctx.roundRect(x0, y0, x1 - x0, y1 - y0, rad);
  } else if (balloon.shape === "cloud") {
    // Scalloped edge: arcs around the ellipse perimeter.
    const bumps = Math.max(10, Math.round((rx + ry) / 14));
    for (let i = 0; i < bumps; i++) {
      const a0 = (i / bumps) * Math.PI * 2;
      const a1 = ((i + 1) / bumps) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const px = cx + Math.cos(a0) * rx;
      const py = cy + Math.sin(a0) * ry;
      const mx = cx + Math.cos(am) * rx * 1.1;
      const my = cy + Math.sin(am) * ry * 1.1;
      const qx = cx + Math.cos(a1) * rx;
      const qy = cy + Math.sin(a1) * ry;
      if (i === 0) ctx.moveTo(px, py);
      ctx.quadraticCurveTo(mx, my, qx, qy);
    }
    ctx.closePath();
  } else if (balloon.shape === "jagged") {
    const spikes = Math.max(14, Math.round((rx + ry) / 10));
    for (let i = 0; i < spikes * 2; i++) {
      const a = (i / (spikes * 2)) * Math.PI * 2;
      const f = i % 2 === 0 ? 1.12 : 0.94;
      const px = cx + Math.cos(a) * rx * f;
      const py = cy + Math.sin(a) * ry * f;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  }
}

// Point inside a balloon lobe (keim 2026-12-28): the
// しっぽ draw tool only starts from inside the balloon.
// Ellipse for the round shapes (cloud / jagged overshoot
// ignored), rect for the rect shape.
export function pointInBalloon(
  lobe: BalloonItem,
  p: { x: number; y: number },
): boolean {
  const { rect } = lobe;
  if (lobe.shape === "rect")
    return p.x >= rect.minX && p.x <= rect.maxX &&
      p.y >= rect.minY && p.y <= rect.maxY;
  const cx = (rect.minX + rect.maxX) / 2;
  const cy = (rect.minY + rect.maxY) / 2;
  const rx = Math.max(1, (rect.maxX - rect.minX) / 2);
  const ry = Math.max(1, (rect.maxY - rect.minY) / 2);
  const nx = (p.x - cx) / rx;
  const ny = (p.y - cy) / ry;
  return nx * nx + ny * ny <= 1;
}

// Tail from a しっぽ-tool drag (keim 2026-12-28): the drag
// start (inside the balloon) is the base midpoint, the
// apex sits at 60% of the way from the start toward the
// drag point, and the base length is 8% of the balloon's
// long side. A start outside the balloon adds nothing.
export function tailFromDrag(
  lobe: BalloonItem,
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

// New balloon from a フキダシ-tool drag outside every
// lobe (keim 2026-12-28): generation is drag-only — a
// tap adds nothing. The drag defines the rect from start
// to drag point, each side at least 40px (expanded in
// the drag direction). Shape inherits the primary; the
// lettering params and fill inherit the last-used
// balloon settings app-wide (keim 2026-12-29, passed in
// by the caller; the primary's values when omitted),
// with an empty string and the initial position lowered
// 10% of the balloon height, so the new balloon's text
// edits independently.
export function balloonItemFromPress(
  spec: DrawTextSpec,
  start: { x: number; y: number },
  point: { x: number; y: number },
  inherit?: { params: TextLayerParams; fill: string },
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
    shape: spec.balloon?.shape ?? "normal",
    tail: null,
    fill: inherit?.fill ?? spec.balloon?.fill ?? "#ffffff",
    rect,
    params: {
      ...(inherit?.params ?? spec.params),
      text: "",
      offsetX: 0,
      offsetY: balloonInitialOffsetY(rect),
    },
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
  lobe: BalloonItem,
): DrawTextSpec {
  if (lobeIndex < 0) {
    const { rect, params: _params, ...balloon } = lobe;
    return { ...spec, rect, balloon };
  }
  return {
    ...spec,
    extraBalloons: (spec.extraBalloons ?? []).map((b, i) =>
      i === lobeIndex ? lobe : b,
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

// Eraser-mode lobe removal (keim 2026-12-28): tapping a
// balloon in 消しゴム mode deletes that lobe. Deleting an
// extra just drops it. Deleting the primary promotes the
// first extra into the primary slot (its rect / shape /
// tail / fill / lettering; an extra without lettering
// inherits the primary params with an empty string). With
// no extra left the layer becomes balloon-none and keeps
// its lettering.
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
  const { rect, params, ...balloon } = first;
  return {
    ...spec,
    rect,
    balloon,
    params: params ?? {
      ...spec.params,
      text: "",
      offsetX: 0,
      offsetY: balloonInitialOffsetY(rect),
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

function drawText(
  ctx: CanvasRenderingContext2D,
  params: TextLayerParams,
  rect: DrawBBox,
): void {
  const text = params.text;
  if (!text) return;
  // Glyphs are fill only here; the outline band is painted
  // from the alpha by renderTextBitmap.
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
  const lines = text.split("\n");
  const advance = params.fontSize * params.lineHeight;
  // 文字寄せは左寄せ固定 (keim 2026-12-28): horizontal
  // lines start at the rect's left edge; vertical columns
  // start at the top. The block itself stays centered in
  // the rect on the cross axis.
  const ox = params.offsetX ?? 0;
  const oy = params.offsetY ?? 0;
  if (params.writingMode === "vertical-rl") {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const blockW = lines.length * advance;
    let colX = (rect.minX + rect.maxX) / 2 + blockW / 2 - advance / 2 + ox;
    for (const line of lines) {
      const chars = [...line];
      chars.forEach((ch, i) => {
        const y = rect.minY + params.fontSize / 2 + i * params.fontSize + oy;
        ctx.fillText(ch, colX, y);
      });
      colX -= advance;
    }
  } else {
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const blockH = lines.length * advance;
    let y = (rect.minY + rect.maxY) / 2 - blockH / 2 + advance / 2 + oy;
    for (const line of lines) {
      ctx.fillText(line, rect.minX + ox, y);
      y += advance;
    }
  }
}

// Outline band canvas from a subject canvas's alpha (same
// SDF band as the normal-layer outline effect).
function outlineBandCanvas(
  subject: HTMLCanvasElement,
  effect: LayerOutlineEffect,
): HTMLCanvasElement | null {
  const w = subject.width;
  const h = subject.height;
  const sctx = subject.getContext("2d");
  if (!sctx) return null;
  const img = sctx.getImageData(0, 0, w, h);
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = img.data[i * 4 + 3] ?? 0;
  const sdf = signedDistanceField(alpha, w, h, effect.threshold);
  const { rgba } = outlineBandRGBA(sdf, w, h, effect);
  const band = document.createElement("canvas");
  band.width = w;
  band.height = h;
  band.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
  return band;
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
  const paintBand = (subject: HTMLCanvasElement) => {
    if (!outline) return;
    const band = outlineBandCanvas(subject, outline);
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
    if (outline?.position === "outside") paintBand(balloonCanvas);
    ctx.drawImage(balloonCanvas, 0, 0);
    if (outline && outline.position !== "outside") paintBand(balloonCanvas);
    ctx.save();
    ctx.translate(-bbox.minX, -bbox.minY);
    // Each lobe's lettering over the union shape (keim
    // 2026-12-28).
    for (const lobe of balloonLobes(spec)) {
      if (lobe.params) drawText(ctx, lobe.params, lobe.rect);
    }
    ctx.restore();
  } else if (spec.variant === "text" && outline) {
    const glyphCanvas = document.createElement("canvas");
    glyphCanvas.width = canvas.width;
    glyphCanvas.height = canvas.height;
    const gctx = glyphCanvas.getContext("2d");
    if (gctx) {
      gctx.translate(-bbox.minX, -bbox.minY);
      drawText(gctx, spec.params, spec.rect);
    }
    if (outline.position === "outside") paintBand(glyphCanvas);
    ctx.drawImage(glyphCanvas, 0, 0);
    if (outline.position !== "outside") paintBand(glyphCanvas);
  } else {
    ctx.save();
    ctx.translate(-bbox.minX, -bbox.minY);
    drawText(ctx, spec.params, spec.rect);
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
