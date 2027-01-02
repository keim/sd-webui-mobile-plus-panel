// Layer geometry: quads, affine matrices, panel-frame mask
// math, and the shared drag constants. Extracted verbatim
// from App.tsx (phase 1 of the pure-function extraction,
// keim 2026-12-21); no logic changes.
import type { LayerOutlineEffect } from "./outline";

// --- 画像加工 drawing layers -------------------------------------------
// A painted bounding box in natural pixels (upper bound, tracked
// geometrically), a layer stored as an image cropped to that box
// plus the offset it belongs at, and the per-layer record kept
// while a layer is inactive.
export type DrawBBox = { minX: number; minY: number; maxX: number; maxY: number };
export type DrawStoredImage = {
  image: HTMLCanvasElement;
  x: number;
  y: number;
  w: number;
  h: number;
};
// A cutout layer: instead of baked pixels it keeps a bitmap
// plus an affine matrix, and every render (composites, save,
// thumbnails) draws the bitmap through the matrix. A layer
// becomes a cutout layer when a move-mode drag STARTS on it
// (keim spec change 2026-11-30 — not at crop paste time):
// its current bbox region becomes the bitmap with an identity
// affine, and the drag proceeds parametrically, so content
// dragged outside the canvas is not clipped away and
// repeated transforms do not degrade the image. The moment
// a pixel edit touches the layer (pen stroke, merge, crop
// erase) it rasterizes back: the current appearance becomes
// ordinary layer pixels and the matrix is dropped.
export type DrawCutout = {
  image: HTMLCanvasElement;
  x: number;
  y: number;
  affine: AffineMatrix;
};

// Text layer spec (manga phase 3, keim 2026-12-21): text +
// balloon are ONE layer, the balloon is the text background.
// Defined here so DrawLayerData can carry it without a
// circular import; manga/model.ts re-exports these types.
// Structured params are the editing truth (the former
// one-way html generation was removed 2026-12-26: rendering
// never consumed it).
export type TextLayerParams = {
  text: string;
  fontSize: number;
  writingMode: "vertical-rl" | "horizontal-tb";
  // 文字寄せは左寄せ固定 (keim 2026-12-28): no align
  // parameter; rendering is always left (vertical: top).
  color: string;
  fontFamily: string;
  // 文字位置 (keim 2026-12-30): lettering position as the
  // difference between the text bbox center and the
  // balloon bbox center, in page px. Default 0,0 (centers
  // coincide; absent / 0 omitted stored).
  offsetX?: number;
  offsetY?: number;
  // 行間 (keim 2026-12-30): line/column advance as a
  // multiple of fontSize, shared spacing stops + 1
  // (0.7-2.0, default 1.3).
  lineHeight: number;
  // 文字間 (keim 2026-12-30): extra advance between
  // characters in em, shared spacing stops; absent / 0 =
  // standard spacing (omitted stored).
  letterSpacing?: number;
  fontWeight: number;
};
// Balloon tail (keim 2026-12-28): {x, y} is the apex
// (tip). A drag-drawn tail also records its base midpoint
// and base length — the isosceles triangle is apex +
// base midpoint +/- perpendicular half the base length.
// A preset / imported tail has no base: rendering derives
// the base from the balloon center as before.
export type BalloonTail = {
  x: number;
  y: number;
  base?: { x: number; y: number };
  baseWidth?: number;
};
// Balloon shapes (keim 2026-12-30, reorganized again the
// same day): five kinds — ellipse / rect / spike
// (reverse-arc jagged) / uneasy (superellipse + weak
// low-frequency noise) / cloud (hand-random scallops).
// The former n3 kind is folded into the ellipse's shape
// value (the superellipse exponent n), and the former
// none kind is deleted (same-day revision): lettering
// without a balloon is the plain text layer (TXT), not
// a balloon shape. Stored documents are development
// version 0, so old shape values are not converted; a
// balloon layer stored with balloon=null still renders
// lettering-only and regains a shape by picking one.
export type BalloonShape =
  | "ellipse"
  | "rect"
  | "spike"
  | "uneasy"
  | "cloud";
export const DEFAULT_BALLOON_SHAPE: BalloonShape = "ellipse";
export const BALLOON_SHAPE_OPTIONS: readonly {
  value: BalloonShape;
  label: string;
}[] = [
  { value: "ellipse", label: "楕円" },
  { value: "rect", label: "四角" },
  { value: "spike", label: "ギザ" },
  { value: "uneasy", label: "不安" },
  { value: "cloud", label: "雲形" },
];
export function balloonShapeLabel(shape: BalloonShape): string {
  return (
    BALLOON_SHAPE_OPTIONS.find((o) => o.value === shape)?.label ?? shape
  );
}
// Adjustment values (keim 2026-12-30): two sliders in the
// balloon operation panel's formerly blank cell. The
// shape value has seven stops 0-6 (same-day revision:
// 楕円 n gains 3.5 — 2 / 2.25 / 2.5 / 2.75 / 3 / 3.5 /
// 4); the width wobble has five stops 0-4. Both are
// shared layer properties like shape / fill, and each
// shape's setting is remembered independently, shared
// app-wide (model.ts balloonAdjustSettings; switching
// shape applies that shape's remembered values, not a
// reset). Meaning per shape: ellipse and uneasy shape
// value = superellipse exponent n; rect = corner
// radius; spike / cloud = height difference scale
// (tip-valley / bulge-joint), with the random scatter
// width fixed at the reported 1. Width wobble: ellipse
// / rect keep the seeded circumferential thickness
// wobble; uneasy couples the thickness wobble with a
// Perlin-noise multiplier (stop 0 = the reported
// noise, stop 4 = 1.2x it); spike / cloud are NOT
// random — the stop is the strength of the
// deterministic corner-sharpening thickness modulation
// (spike: outer tips thin; cloud: inner joints thin).
// Standard values (keim 2026-12-30, shape value / width
// wobble): ellipse 3/0, rect 0/0, spike 3/3, uneasy
// 3/2, cloud 3/2.
export const BALLOON_SHAPE_VALUE_MAX = 6;
export const BALLOON_WIDTH_WOBBLE_MAX = 4;
export const BALLOON_ELLIPSE_N = [2, 2.25, 2.5, 2.75, 3, 3.5, 4] as const;
export const BALLOON_RECT_CORNER_PX = [0, 6, 12, 18, 24, 36, 56] as const;
// Height-difference scale for spike / cloud. The
// standard stop is 3 (= 1) for both (keim 2026-12-30
// defaults: spike 3/3, cloud 3/2); stop 4 (= 1.3) is
// one step up. The random scatter around it stays at
// the reported width 1 (乱数幅は1採用).
export const BALLOON_HEIGHT_SCALE = [0.3, 0.6, 0.85, 1, 1.3, 1.7, 2.2] as const;
// Uneasy Perlin-noise multiplier per width-wobble stop
// (keim 2026-12-30): stop 0 keeps the reported noise,
// stop 4 scales it by 1.2.
export const BALLOON_UNEASY_NOISE_SCALE = [1, 1.05, 1.1, 1.15, 1.2] as const;
// SDF width modulation amplitude (fraction of the base
// width) per wobble stop, for the seeded circumferential
// wobble (ellipse / rect / uneasy).
export const BALLOON_WOBBLE_AMPLITUDE = [0, 0.15, 0.3, 0.5, 0.75] as const;
// Corner-sharpening strength per wobble stop for spike
// (factor falls with normalized radius) and cloud
// (factor rises with normalized radius: inner joints
// thin). Deterministic, no random component.
export const BALLOON_SPIKE_SHARPEN = [0, 0.6, 1.2, 1.9, 2.7] as const;
export const BALLOON_CLOUD_SHARPEN = [0, 1.5, 3, 4.5, 6] as const;
export function defaultBalloonShapeValue(shape: BalloonShape): number {
  // Standards (keim 2026-12-30): ellipse / spike /
  // uneasy / cloud stop 3 (n=2.75 / height difference
  // 1), rect stop 0 (corner 0px).
  return shape === "rect" ? 0 : 3;
}
export function defaultBalloonWidthWobble(shape: BalloonShape): number {
  // Standards (keim 2026-12-30): ellipse / rect 0
  // (clean line), spike 3, uneasy / cloud 2.
  return shape === "ellipse" || shape === "rect"
    ? 0
    : shape === "spike"
      ? 3
      : 2;
}
export function clampBalloonShapeValue(v: number | undefined, shape: BalloonShape): number {
  const n = v == null || !Number.isFinite(v) ? defaultBalloonShapeValue(shape) : Math.round(v);
  return Math.min(BALLOON_SHAPE_VALUE_MAX, Math.max(0, n));
}
export function clampBalloonWidthWobble(v: number | undefined, shape: BalloonShape): number {
  const n = v == null || !Number.isFinite(v) ? defaultBalloonWidthWobble(shape) : Math.round(v);
  return Math.min(BALLOON_WIDTH_WOBBLE_MAX, Math.max(0, n));
}
// Per-lobe pattern seed (keim 2026-12-30): the random
// shapes (spike / uneasy / cloud) derive their hand-drawn
// irregularity from a fixed seed stored with the lobe, so
// re-rendering, moving and saving never change the
// pattern. Assigned when a lobe is created; kept across
// shape switches.
export function newBalloonSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}
export type BalloonSpec = {
  shape: BalloonShape;
  // Adjustment values (keim 2026-12-30), shared by every
  // lobe: shapeValue 0-6 (ellipse / uneasy exponent n /
  // rect corner radius / spike, cloud height
  // difference), widthWobble 0-4 (SDF outline thickness
  // modulation). Absent = the shape's standard value.
  shapeValue?: number;
  widthWobble?: number;
  seed?: number;
  tail: BalloonTail | null;
  // Balloon color (keim 2026-12-27); default white.
  fill: string;
  // No padding concept (keim 2026-12-21): the layer rect IS
  // the balloon rect. Font size is absolute; scaling the
  // layer stretches only the balloon, which is how the
  // margin around the text is adjusted.
};
// Effect-lines layer spec (manga phase 5): concentration /
// speed lines, parameters only — the bitmap is a transparent
// cache regenerated from this spec, like the text layer.
export type DrawEffectSpec = {
  effect: "concentration" | "speed";
  // Layer rect in page coordinates (lines fill this rect).
  rect: DrawBBox;
  // Concentration center (page coords); defaults to rect center.
  center: { x: number; y: number } | null;
  // Speed lines are always horizontal (keim 2026-12-24);
  // range / angle are edited by transforming the layer.
  // Line count across the rect (concentration: around circle).
  density: number;
  // Spacing variance toggle (keim 2026-12-29): whether each
  // line's position jitters from the equal-spacing grid.
  // true = the former variance-10 amount (up to half a
  // spacing either way, default), false = the former 0
  // (perfectly equal spacing).
  variance: boolean;
  // Clustering 0-10 (keim 2026-12-29): consecutive lines
  // are thinned in runs. `density` lines make 8 periods;
  // density * (cluster * 0.05 / 8) lines at the end of
  // each period are dropped, so 10 drops half overall
  // (density 60: 30 drawn of 60, in 8 short runs).
  // 0 = no thinning (default).
  cluster: number;
  // Concentration: blank radius around the center (page px).
  innerRadius: number;
  lineWidth: number;
  color: string;
};
// Fill layer spec (renamed from gradient layer, keim
// 2026-12-25): two colors filling rect. Type solid /
// horizontal (left->right) / vertical (top->bottom) /
// radial (center start color -> end color at half the long
// side). Stored data without fillType reads as horizontal.
// leftColor = start color, rightColor = end color (field
// names kept for stored-data compatibility). Parameters
// only, same contract as text / effect.
export type FillType = "solid" | "horizontal" | "vertical" | "radial";
export type DrawGradientSpec = {
  rect: DrawBBox;
  leftColor: string;
  rightColor: string;
  fillType?: FillType;
};

// Image layer spec (keim 2026-12-26; tone correction
// deleted and tiling added 2026-12-27): a bitmap layer
// loaded from the image candidate grid (or a manga image
// layer), distinct from a normal raster layer. Flip toggles
// and the tiling flag ride as parameters; the bitmap itself
// is never touched. A pixel edit rasterizes the layer into
// a normal layer with the flip / tiling baked in.
export type DrawImageSpec = {
  flipX: boolean;
  flipY: boolean;
  // Tiling （敷き詰め, keim 2026-12-27): the bitmap is first
  // tiled in local space over the area that the placement
  // affine maps onto the panel-frame bbox, then the affine
  // transforms the whole tiled surface; the result is
  // clipped to the frame bbox. Shrinking the layer makes
  // the pattern finer and still fills the bbox; rotation
  // rotates the pattern; overflow is cut at the bbox.
  tile: boolean;
};
export const DEFAULT_IMAGE_SPEC: DrawImageSpec = {
  flipX: false,
  flipY: false,
  tile: false,
};
export function imageSpecOf(layer: {
  flipX?: boolean;
  flipY?: boolean;
  tile?: boolean;
}): DrawImageSpec {
  return {
    flipX: layer.flipX ?? false,
    flipY: layer.flipY ?? false,
    tile: layer.tile ?? false,
  };
}

// Balloon layer vs plain text layer (keim 2026-12-25): the
// former text layer became the balloon layer (BAL, balloon
// background incl. a no-balloon setting); the new text layer
// (TXT) has no background. Both carry their own outline
// parameter (keim 2026-12-27, per-kind instead of common):
// for BAL it is the balloon's own outline line, for TXT the
// glyph border. Stored layers without a variant are balloon
// layers.
export type TextLayerVariant = "balloon" | "text";

// Stamp layer spec (keim 2026-12-28): multiple single-color
// alpha patterns handled by one layer. `patterns` is the
// layer's stamp set; `enabled` (absent = true) marks the
// stamps usable for new pastes, chosen with the top-left
// checkboxes in the layer-edit stamp list. Each paste in
// `placements` carries its stamp id plus an affine matrix
// (pattern pixels -> spec coordinates), so every paste
// keeps its own shape / scale / rotation. `activePatternId`
// is the draw-type selection: a pattern id, or "random"
// (each new paste adopts a random usable stamp). Pattern
// PNGs are white single-color files kept on the server
// (files/stamps/<id>.png); at archive save the whole set is
// copied into the archive folder under separate ids and
// placement ids are rewritten to the copies. `file` names
// an archive copy; `url` is its display URL (not stored).
// The stamp color multiplies over the pattern; the outline
// is the layer outline fixed outside (width 0 = none).
// `rect` is the placements bbox; the record affine maps
// rect-local to canvas coordinates. `size` is the paste
// width in canvas px for the next paste. Color / size /
// outline are layer-common.
export type StampPatternRef = {
  id: string;
  file?: string | null;
  url?: string | null;
  width: number;
  height: number;
  enabled?: boolean;
};
export type StampPlacement = {
  patternId: string;
  matrix: AffineMatrix;
};
export const STAMP_RANDOM = "random";
export type DrawStampSpec = {
  patterns: StampPatternRef[];
  activePatternId: string;
  color: string;
  outlineColor: string;
  size: number;
  outlineWidth: number;
  rect: DrawBBox;
  placements: StampPlacement[];
};
export function stampPatternOf(
  spec: Pick<DrawStampSpec, "patterns">,
  patternId: string,
): StampPatternRef | null {
  return spec.patterns.find((p) => p.id === patternId) ?? null;
}
export function usableStampPatterns(
  spec: Pick<DrawStampSpec, "patterns">,
): StampPatternRef[] {
  return spec.patterns.filter((p) => p.enabled !== false);
}
// Stamp size slider stops (keim 2027-01-02): 14 stops,
// fine at small sizes and coarse at large ones. The
// default stays 60px.
export const STAMP_SIZE_STOPS = [
  30, 40, 60, 80, 100, 120, 160, 200, 250, 300, 350, 400,
  500, 600,
];
export const DEFAULT_STAMP_SIZE = 60;
// Individual stamp scale drags move the size in 5px steps
// (keim 2027-01-02), finer than the slider stops.
export function quantizeStampDragSize(size: number): number {
  return Math.max(5, Math.round(size / 5) * 5);
}
// A placement's width in canvas px (the size the operation
// panel shows for a selected stamp, keim 2027-01-02): the
// pattern width through the placement matrix and the layer
// placement affine. Null when the placement is gone.
export function stampPlacementCanvasWidth(
  spec: DrawStampSpec,
  index: number,
  layerAffine: AffineMatrix | null,
): number | null {
  const pl = spec.placements[index];
  if (!pl) return null;
  const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
  const pw = pat?.width ?? 256;
  const affine = layerAffine ?? {
    a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
  };
  const canvasM = affineCompose(
    affine,
    affineCompose(
      { a: 1, b: 0, c: 0, d: 1, e: -spec.rect.minX, f: -spec.rect.minY },
      pl.matrix,
    ),
  );
  return Math.hypot(canvasM.a, canvasM.b) * pw;
}
export const DEFAULT_STAMP_OUTLINE_WIDTH = 4;
// Bounding box of every placement (its pattern rect corners
// through its matrix), in spec coordinates. Null when
// nothing is pasted yet.
export function stampPlacementsBBox(
  spec: Pick<DrawStampSpec, "patterns" | "placements">,
): DrawBBox | null {
  if (spec.placements.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pl of spec.placements) {
    const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
    const w = pat?.width ?? 256;
    const h = pat?.height ?? 256;
    const m = pl.matrix;
    for (const [x, y] of [[0,0],[w,0],[w,h],[0,h]] as const) {
      const pt = affineApply(m, x, y);
      minX = Math.min(minX, pt.x); minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x); maxY = Math.max(maxY, pt.y);
    }
  }
  return { minX, minY, maxX, maxY };
}

// One additional balloon lobe of a balloon layer (keim
// 2026-12-28; shared properties 2026-12-29): a balloon
// layer can carry several balloons, and every layer
// property (shape, balloon color, font, size, colors,
// outline, writing mode) is shared by all of them — the
// primary one is DrawTextSpec.rect + balloon + params,
// extras carry only their rect, pattern seed, tail,
// lettering text and lettering offset. Overlapping lobes
// render as one union
// shape, so the outline follows the merged outer contour
// with no line on the internal boundary.
export type BalloonItem = {
  rect: DrawBBox;
  // Own pattern seed (keim 2026-12-30): shape is shared
  // by the layer, but each lobe's hand-drawn irregularity
  // is its own and survives promotion to primary.
  seed?: number;
  tail: BalloonTail | null;
  text?: string;
  offsetX?: number;
  offsetY?: number;
};

// Lettering block extent from an xy anchor (keim
// 2026-12-29): horizontal x = left edge, y = block
// center; vertical x = block center, y = top edge.
// Widths use the per-character fontSize estimate (no
// canvas measurement in a pure helper). An empty text
// still gets a font-size square so it can be tapped.
// Lettering spacing (keim 2026-12-30): 文字間 and 行間
// share one stop table; 文字間 adopts the stop as em,
// 行間 adopts stop + 1 as the fontSize multiple
// (0.7..2.0). Shared by the process-pane 設定 popup and
// the manga-pane サイズ popup; values are layer-shared
// params and carry over as last-used settings like font /
// size / color. Off-stop saved values snap to the
// nearest stop (judgment: the previous continuous ranges
// leave values like 0.15 / 1.4 behind; the default 行間
// is stop 0.3 = 1.3, the nearest stop below the old 1.4).
export const SPACING_STEPS = [
  -0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.5, 0.7, 1,
] as const;
export const DEFAULT_LINE_HEIGHT = 1.3;
function snapSpacingStep(value: number): number {
  let best: number = SPACING_STEPS[0];
  for (const step of SPACING_STEPS)
    if (Math.abs(step - value) < Math.abs(best - value)) best = step;
  return best;
}
export function clampLetterSpacing(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? snapSpacingStep(value)
    : 0;
}
export function clampLineHeight(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? 1 + snapSpacingStep(value - 1)
    : DEFAULT_LINE_HEIGHT;
}
export function letterSpacingStopIndex(value: number | undefined): number {
  return SPACING_STEPS.indexOf(
    clampLetterSpacing(value) as (typeof SPACING_STEPS)[number],
  );
}
export function lineHeightStopIndex(value: number | undefined): number {
  return SPACING_STEPS.indexOf(
    (Math.round((clampLineHeight(value) - 1) * 10) / 10) as
      (typeof SPACING_STEPS)[number],
  );
}
// Vertical-writing glyph handling (keim 2026-12-31):
// long-vowel / wave / dash rotate 90 degrees, brackets
// and quotes rotate 90 degrees clockwise, the ellipsis
// becomes the vertical presentation form, 、。 move to
// the cell's upper right, small kana shift to the
// cell's upper right, and halfwidth (ASCII) glyphs
// rotate 90 degrees clockwise — except ? / ! runs,
// which sit side by side horizontally (tate-chu-yoko),
// up to three per cell; a longer run chunks into cells
// of three (judgment). Halfwidth katakana stay upright
// (judgment: 半角 here reads as ASCII letters / digits /
// symbols, the glyphs that lie sideways in vertical
// manga lettering).
export type VerticalGlyphKind =
  | "upright"
  | "rotate90"
  | "punct"
  | "smallKana"
  | "ellipsis"
  | "tateChuYoko";
const VERTICAL_ROTATE90 = new Set([
  "ー", "〜", "～", "―",
  "（", "）", "「", "」", "『", "』", "【", "】",
  "［", "］", "〈", "〉", "“", "”", "‘", "’",
]);
// Small kana (keim 2026-12-31): hiragana as listed,
// plus the katakana equivalents (judgment: keim said
// 平仮名カタカナの小さい文字, listing hiragana only) and
// small ka/ke; halfwidth small katakana included too.
const VERTICAL_SMALL_KANA = new Set([
  "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "っ", "ゃ", "ゅ", "ょ", "ゎ", "ゕ", "ゖ",
  "ァ", "ィ", "ゥ", "ェ", "ォ", "ッ", "ャ", "ュ", "ョ", "ヮ", "ヵ", "ヶ",
  "ｧ", "ｨ", "ｩ", "ｪ", "ｫ", "ｬ", "ｭ", "ｮ", "ｯ",
]);
export function verticalGlyphKind(cell: string): VerticalGlyphKind {
  if (/^[?!]+$/.test(cell)) return "tateChuYoko";
  if (cell === "…") return "ellipsis";
  if (cell === "、" || cell === "。") return "punct";
  if (VERTICAL_SMALL_KANA.has(cell)) return "smallKana";
  if (VERTICAL_ROTATE90.has(cell)) return "rotate90";
  const cp = cell.codePointAt(0) ?? 0;
  if (cp >= 0x21 && cp <= 0x7e) return "rotate90";
  return "upright";
}
// One vertical line split into cells: each character is
// a cell, except a ? / ! run grouped up to three.
export function verticalTextCells(line: string): string[] {
  const cells: string[] = [];
  const chars = [...line];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "?" || ch === "!") {
      let group = ch;
      while (
        group.length < 3 &&
        i + 1 < chars.length &&
        (chars[i + 1] === "?" || chars[i + 1] === "!")
      ) {
        group += chars[++i];
      }
      cells.push(group);
    } else {
      cells.push(ch);
    }
  }
  return cells;
}

// Lettering block size: spacing sits BETWEEN characters
// (no trailing advance), so a single character never
// grows; line advance keeps the historical lines*advance
// extent. Glyph cells stay fontSize wide, so punctuation
// keeps its in-cell position at any spacing.
export function textBlockSizeOf(
  params: TextLayerParams,
  text: string,
): { width: number; height: number; lines: string[]; lineAdvance: number; charAdvance: number } {
  const lines = text.split("\n");
  const lineAdvance = params.fontSize * clampLineHeight(params.lineHeight);
  const charAdvance =
    params.fontSize * (1 + clampLetterSpacing(params.letterSpacing));
  // Vertical cells (keim 2026-12-31): a ? / ! run of up
  // to three shares one cell, so the block height counts
  // cells, not characters.
  const maxChars = Math.max(
    1,
    ...lines.map((l) =>
      params.writingMode === "vertical-rl"
        ? verticalTextCells(l).length
        : [...l].length,
    ),
  );
  const along = params.fontSize + (maxChars - 1) * charAdvance;
  const across = lines.length * lineAdvance;
  return params.writingMode === "vertical-rl"
    ? { width: across, height: along, lines, lineAdvance, charAdvance }
    : { width: along, height: across, lines, lineAdvance, charAdvance };
}

export function textBlockBBoxOf(
  params: TextLayerParams,
  text: string,
  a: { x: number; y: number },
): DrawBBox {
  const { width: blockW, height: blockH } = textBlockSizeOf(params, text);
  if (params.writingMode === "vertical-rl") {
    return {
      minX: a.x - blockW / 2, minY: a.y,
      maxX: a.x + blockW / 2, maxY: a.y + blockH,
    };
  }
  return {
    minX: a.x, minY: a.y - blockH / 2,
    maxX: a.x + blockW, maxY: a.y + blockH / 2,
  };
}
// A plain text layer's range (keim 2026-12-29; one
// placement per layer 2026-12-30): the single text
// block — there is no invisible rect, so moving the
// text moves the layer range with it.
export function textLayerBBox(
  params: TextLayerParams,
  x: number,
  y: number,
): DrawBBox {
  return textBlockBBoxOf(params, params.text, { x, y });
}
// Anchor a rect-placed primary text would have (creation
// still speaks in rects).
export function textAnchorFromRect(
  params: TextLayerParams,
  rect: DrawBBox,
): { x: number; y: number } {
  const ox = params.offsetX ?? 0;
  const oy = params.offsetY ?? 0;
  return params.writingMode === "vertical-rl"
    ? { x: (rect.minX + rect.maxX) / 2 + ox, y: rect.minY + oy }
    : { x: rect.minX + ox, y: (rect.minY + rect.maxY) / 2 + oy };
}

export type DrawTextSpec = {
  variant?: TextLayerVariant;
  params: TextLayerParams;
  // Primary balloon rect in page coordinates. A plain
  // text layer has NO rect of its own (keim 2026-12-29):
  // the text carries an xy anchor (x / y below; one
  // placement per layer, keim 2026-12-30) and this rect
  // is the derived text block, maintained by
  // normalizeTextSpec and never stored.
  rect: DrawBBox;
  // Primary plain-text xy anchor (text variant only).
  x?: number;
  y?: number;
  balloon: BalloonSpec | null;
  // Additional balloon lobes (keim 2026-12-28); absent /
  // empty = single balloon, as before.
  extraBalloons?: BalloonItem[];
  // Per-kind outline (keim 2026-12-27): balloon outline line
  // (BAL) / glyph border (TXT), baked into the rendered
  // bitmap. Null = no outline.
  outline: LayerOutlineEffect | null;
};

// Layer kind + pointer hit-test mode (keim 2026-12-25):
// the hit-test mode is an independent flag belonging to
// the layer kind, so other kinds can adopt full-rect
// picking later by flipping their entry here. "full" =
// any point inside the placed rect hits (effect lines are
// mostly transparent, so opaque-pixel picking is hard to
// aim); "alpha" = only opaque pixels hit.
export type DrawLayerKind = "normal" | "image" | "balloon" | "text" | "effect" | "gradient" | "stamp";
export type LayerHitTestMode = "alpha" | "full";
export const LAYER_HIT_TEST: Record<DrawLayerKind, LayerHitTestMode> = {
  normal: "alpha",
  image: "alpha",
  balloon: "alpha",
  text: "full",
  effect: "full",
  gradient: "full",
  // Stamp pastes are sparse; opaque-pixel picking would
  // miss between pastes (keim 2026-12-28 judgment).
  stamp: "full",
};
// Font-size slider stops (keim 2026-12-25): plain text
// uses a coarse ladder up to 256; balloon text uses
// 12-48 in 2px steps then 52-96 in 4px steps.
export const TEXT_FONT_SIZE_STOPS = [
  12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 88, 96,
  112, 128, 144, 160, 176, 192, 208, 224, 240, 256,
];
export const BALLOON_FONT_SIZE_STOPS = [
  ...Array.from({ length: 19 }, (_, i) => 12 + i * 2),
  ...Array.from({ length: 12 }, (_, i) => 52 + i * 4),
];
export function fontSizeStopsOf(variant?: TextLayerVariant): number[] {
  return variant === "text" ? TEXT_FONT_SIZE_STOPS : BALLOON_FONT_SIZE_STOPS;
}
// Index of the stop nearest to size (ties go to the
// smaller stop); off-ladder saved sizes keep their value
// until the slider moves.
export function fontSizeStopIndex(stops: number[], size: number): number {
  let best = 0;
  for (let i = 1; i < stops.length; i++) {
    if (Math.abs((stops[i] as number) - size) < Math.abs((stops[best] as number) - size)) best = i;
  }
  return best;
}
export function drawLayerKindOf(data: {
  text?: DrawTextSpec | null;
  effect?: DrawEffectSpec | null;
  gradient?: DrawGradientSpec | null;
  image?: DrawImageSpec | null;
  stamp?: DrawStampSpec | null;
}): DrawLayerKind {
  if (data.stamp) return "stamp";
  if (data.image) return "image";
  if (data.text) return data.text.variant === "text" ? "text" : "balloon";
  if (data.effect) return "effect";
  if (data.gradient) return "gradient";
  return "normal";
}

export type DrawLayerData = {
  // Manga-JSON identity (keim 2026-12-26 unification): the
  // persistent string id and name ride on the record itself
  // instead of a session side map. Null/absent = created in
  // the process pane, id assigned at write-back / archive.
  mangaId?: string | null;
  name?: string;
  stored: DrawStoredImage | null;
  cutout: DrawCutout | null;
  bbox: DrawBBox | null;
  painted: boolean;
  visible: boolean;
  // Locked (keim 2026-12-25): editing forbidden while true.
  locked?: boolean;
  // Manga-pane placed image flag (keim 2026-12-25),
  // carried through the process pane so write-back keeps
  // the replacement target.
  mangaPlaced?: boolean;
  // Compositing against the layers below: a canvas
  // globalCompositeOperation value and an opacity percent.
  blend: string;
  alpha: number;
  // Non-destructive outline effect, NORMAL layers only
  // (keim 2026-12-27 per-kind outline): params only, the
  // layer pixels are never touched. The stroke is generated
  // from the layer alpha in page (image-pixel) coordinates
  // at paint time; null/absent = no effect. Balloon / text
  // layers carry the outline inside their text spec (baked
  // into the bitmap); image / effect / fill layers have no
  // outline parameter at all.
  outline?: LayerOutlineEffect | null;
  // Bumped when the layer pixels settle into a new state
  // (stroke / drag / crop erase); outline cache entries
  // record the version they were generated from.
  contentVersion: number;
  // Non-null = text layer: the bitmap (cutout) is the
  // rendered balloon+text transparent cache, regenerated
  // from this spec on every param change. A pixel edit
  // rasterizes the layer and clears this (it becomes an
  // ordinary image layer).
  text?: DrawTextSpec | null;
  // Non-null = effect-lines layer (phase 5). Canvas-managed
  // (keim 2026-12-24): no retained bitmap; the lines are
  // painted directly onto the target canvas wherever the
  // layer is composited, through `affine` below. The outline
  // effect does not apply to this kind.
  effect?: DrawEffectSpec | null;
  // Non-null = fill layer (keim 2026-12-24, renamed
  // 2026-12-25), canvas-managed like `effect`: direct fill,
  // no bitmap.
  gradient?: DrawGradientSpec | null;
  // Non-null = image layer (keim 2026-12-26): the bitmap is
  // held as a cutout (placement affine) and flip / tone ride
  // as parameters. Pixel edits rasterize it to normal.
  image?: DrawImageSpec | null;
  // Non-null = stamp layer (keim 2026-12-28): canvas-managed
  // like effect / fill; the pattern bitmap is loaded from
  // the server pattern store and painted per placement.
  stamp?: DrawStampSpec | null;
  // Placement of a canvas-managed (effect / gradient / stamp) layer:
  // maps spec-rect-local coordinates (x - rect.minX,
  // y - rect.minY) to canvas coordinates, the same role the
  // cutout affine plays for bitmap layers. Null elsewhere.
  affine?: AffineMatrix | null;
  // Archive provenance (keim 2026-12-22): set only on the
  // initial layer filled from a job/upload original. While
  // the layer bitmap is still that exact canvas, archiving
  // keeps a server reference (server-side copy, no upload);
  // any pixel edit replaces the bitmap and the layer uploads
  // as a local asset with this as sourceRef.
  archiveSourceRef?: { kind: "job" | "upload"; id: number } | null;
  archiveSourceCanvas?: HTMLCanvasElement | null;
  // Display URL of that original (image layers added from
  // the candidate grid carry their own, keim 2026-12-25).
  archiveSourceUrl?: string | null;
};
// Layer blend modes (value = canvas globalCompositeOperation;
// the CSS mix-blend-mode name is the same except source-over,
// which is "normal" in CSS).
export const DRAW_BLEND_MODES = [
  { value: "source-over", label: "通常" },
  { value: "multiply", label: "乗算" },
  { value: "screen", label: "スクリーン" },
  { value: "overlay", label: "オーバーレイ" },
  { value: "darken", label: "暗い方" },
  { value: "lighten", label: "明るい方" },
  { value: "color-dodge", label: "覆い焼き" },
  { value: "color-burn", label: "焼き込み" },
  { value: "hard-light", label: "ハードライト" },
  { value: "soft-light", label: "ソフトライト" },
  { value: "difference", label: "差分" },
  { value: "exclusion", label: "除外" },
  { value: "hue", label: "色相" },
  { value: "saturation", label: "彩度" },
  { value: "color", label: "カラー" },
  { value: "luminosity", label: "輝度" },
] as const;
// Cap on drawing layers: every layer is a natural-size bitmap
// once painted, and mobile browsers bound total canvas memory.
export const DRAW_LAYER_MAX = 10;
// Move-mode bbox drag (切り抜きツールの移動モード): the
// active layer is moved / scaled by its bounding box. "move"
// arms only past the tap threshold; the corner kinds scale
// with the aspect kept (anchored at the opposite corner); the
// edge kinds scale along one axis.
export type CropDragState = {
  pointerId: number;
  // "rotate" comes from the rotation handle above the bbox's
  // top edge and turns the quad around its center.
  kind: "move" | "rotate" | "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";
  start: { x: number; y: number };
  bbox0: DrawBBox;
  snapshot: HTMLCanvasElement | null;
  region: DrawStoredImage | null;
  active: boolean;
  // The layer's destination quad (see LayerQuad below): the
  // drag is computed as an affine quad transform and rendered
  // with a single affine drawImage.
  quad0: LayerQuad;
  quad: LayerQuad;
  // Cutout drags only: the layer's affine at drag start and
  // the live affine (drag transform composed over the start
  // one). The pixels are never touched; the canvas just shows
  // the bitmap re-rendered through the live affine, and the
  // commit writes the live affine back to the layer record.
  affine0: AffineMatrix | null;
  affine: AffineMatrix | null;
  // Text-layer scale drags only (keim 2026-12-21): the spec
  // and bitmap at drag start. Scaling a text layer stretches
  // the balloon rect and re-renders with the font size held
  // absolute, mutating the layer record during the drag, so
  // cancel restores from these.
  textSpec0?: DrawTextSpec | null;
  textImage0?: HTMLCanvasElement | null;
  // Stamp individual-paste drags only (keim 2026-12-28):
  // the placement index being transformed; affine0 /
  // affine hold that placement's matrix (canvas space)
  // instead of the layer placement.
  stampPlacementIndex?: number;
  // Last quantized size shown on the operation panel during
  // an individual stamp scale drag, so the panel syncs only
  // when the 5px step changes (keim 2027-01-02).
  stampDragSize?: number;
};

// --- Layer quad transforms (move-mode internal math) ---------
// A layer's placement is a quad: the four destination corners
// (TL, TR, BR, BL, in natural coordinates) that its bounding
// box maps to. Move-mode transforms are AFFINE ONLY (keim
// decision 2026-11-30): move / scale / rotation all keep the
// quad a parallelogram, and the renderer draws it with a
// single affine setTransform + drawImage. Free-form
// deformation (a general, non-parallelogram quad) is NOT
// handled here — when it is built it will use WebGL as a
// separate rendering path. (The earlier homography +
// triangle-warp renderer was removed entirely: its
// floating-point routing and triangle seams showed polygons
// on Android Chrome.)
export type QuadPoint = { x: number; y: number };
export type LayerQuad = [QuadPoint, QuadPoint, QuadPoint, QuadPoint];

export function quadFromBBox(b: DrawBBox): LayerQuad {
  return [
    { x: b.minX, y: b.minY },
    { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY },
    { x: b.minX, y: b.maxY },
  ];
}

export function quadBBox(q: LayerQuad): DrawBBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of q) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

export function translateQuad(q: LayerQuad, dx: number, dy: number): LayerQuad {
  return q.map((p) => ({ x: p.x + dx, y: p.y + dy })) as LayerQuad;
}

// Scale a quad around an anchor point (kx / ky may differ for
// the single-axis edge drags).
export function scaleQuad(
  q: LayerQuad,
  anchor: QuadPoint,
  kx: number,
  ky: number,
): LayerQuad {
  return q.map((p) => ({
    x: anchor.x + (p.x - anchor.x) * kx,
    y: anchor.y + (p.y - anchor.y) * ky,
  })) as LayerQuad;
}

// Rotate a quad around a center — ready for the rotation UI
// (rotation is affine, so it renders through the same path).
export function rotateQuad(q: LayerQuad, center: QuadPoint, rad: number): LayerQuad {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return q.map((p) => {
    const dx = p.x - center.x;
    const dy = p.y - center.y;
    return { x: center.x + dx * c - dy * s, y: center.y + dx * s + dy * c };
  }) as LayerQuad;
}

// A 2D affine matrix in canvas setTransform order:
// x' = a*x + c*y + e, y' = b*x + d*y + f.
export type AffineMatrix = { a: number; b: number; c: number; d: number; e: number; f: number };

// The affine matrix that maps the source quad onto the
// destination quad, solved from three corner correspondences
// (TL, TR, BL) by Cramer's rule. Valid because every quad in
// this path is a parallelogram (affine transforms only); the
// fourth corner follows. Null when the source is degenerate.
// Screen distance (CSS px) from a bbox's top edge to its
// rotation handle: beyond the top midpoint handle's hit zone
// (12px) plus the rotation handle's own (12px), with margin,
// so the two hit zones never overlap.
// Common drag constants for every UI (keim rule
// 2026-12-19): the drag-start hit area and the snap
// (detent) range are the same display-pixel values
// everywhere — never size them in natural/image pixels.
// - DRAG_HIT_HALF_PX: half-width of a handle's hit zone
//   (40px zone), for bbox / rotation / selection-point /
//   manga-vertex handles alike.
// - SNAP_PX: snap range to a detent position.
// - DRAG_ARM_PX: movement before a press arms as a drag.
export const DRAG_HIT_HALF_PX = 20;
export const SNAP_PX = 12;
export const DRAG_ARM_PX = 12;
// Rotation handle distance: beyond the top midpoint
// handle's hit zone plus its own, with margin.
export const ROT_HANDLE_DIST_PX = DRAG_HIT_HALF_PX * 2 + 8;
// Balloon フキダシ tool vertex resize hit zone
// (keim trial 2026-12-29, inward reach removed
// 2026-12-30): from the vertex the zone reaches 40
// display px OUTWARD of the bbox and 0px inward — at
// balloon sizes an inward reach eats the move / edit
// area, so the resize grab is caught from outside only.
export const VERTEX_OUTWARD_HIT_PX = 40;
export const VERTEX_INWARD_HIT_PX = 0;

// Outward-extended corner hit test for a quad (TL, TR,
// BR, BL): along both edge directions the press may sit
// up to tolOut (same units as the points) outside the
// corner and up to tolIn inside it. The nearest such
// corner wins; dist is in point units.
export function outwardCornerHit(
  quad: LayerQuad,
  point: QuadPoint,
  tolOut: number,
  tolIn: number,
): { corner: number; dist: number } | null {
  let best: { corner: number; dist: number } | null = null;
  for (let i = 0; i < 4; i++) {
    const c = quad[i] as QuadPoint;
    const next = quad[(i + 1) % 4] as QuadPoint;
    const prev = quad[(i + 3) % 4] as QuadPoint;
    const rel = { x: point.x - c.x, y: point.y - c.y };
    let ok = true;
    let dist2 = 0;
    for (const nb of [next, prev]) {
      const ex = nb.x - c.x;
      const ey = nb.y - c.y;
      const len = Math.hypot(ex, ey);
      if (len <= 0) {
        ok = false;
        break;
      }
      // Outward component along this edge's direction.
      const out = -(rel.x * ex + rel.y * ey) / len;
      if (out < -tolIn || out > tolOut) {
        ok = false;
        break;
      }
      dist2 += out * out;
    }
    if (!ok) continue;
    const dist = Math.sqrt(dist2);
    if (!best || dist < best.dist) best = { corner: i, dist };
  }
  return best;
}

// The hit zone of one corner as a polygon (keim
// 2026-12-30: visualize the drag point's hit area as
// the drag-point rectangle itself): the corner plus
// tolOut along both outward edge directions and tolIn
// along both inward ones. Exactly the region
// outwardCornerHit accepts for that corner, in the
// same units as the quad points.
export function outwardCornerHitZone(
  quad: LayerQuad,
  corner: number,
  tolOut: number,
  tolIn: number,
): QuadPoint[] {
  const c = quad[corner] as QuadPoint;
  const next = quad[(corner + 1) % 4] as QuadPoint;
  const prev = quad[(corner + 3) % 4] as QuadPoint;
  const unit = (to: QuadPoint) => {
    const dx = to.x - c.x;
    const dy = to.y - c.y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: dx / len, y: dy / len };
  };
  const u = unit(next);
  const v = unit(prev);
  const at = (a: number, b: number) => ({
    x: c.x + u.x * a + v.x * b,
    y: c.y + u.y * a + v.y * b,
  });
  // a / b run -tolOut (outward) .. tolIn (inward).
  return [
    at(-tolOut, -tolOut),
    at(tolIn, -tolOut),
    at(tolIn, tolIn),
    at(-tolOut, tolIn),
  ];
}

// Balloon move drag zone (keim 2026-12-30): below the
// bottom edge, in the 40 display px strip between the
// two bottom vertex (red) hit zones, a green zone is
// the balloon-move grab area — the finger stays below
// the balloon instead of covering it. The zone spans
// the bottom edge exactly (BL..BR) and reaches tolOut
// outward of it.
export const BALLOON_MOVE_HIT_PX = 40;
// While lettering moves (keim 2026-12-30), the drag
// point is shifted to 20 display px below the text
// bbox, so the finger does not cover the text.
export const TEXT_DRAG_POINT_BELOW_PX = 20;
// Lettering offset detent (keim 2026-12-30): not a snap
// — the same catch as a layer meeting the image edge.
// While dragging balloon lettering, the relative
// position (center difference) follows the pointer
// exactly until it crosses 0 on an axis; across 0 it
// parks ON 0 while the pointer's overshoot (up to the
// band, the layer detent's 20 display px, converted to
// spec units by the caller) is absorbed by the drag
// point sliding — the drag point may drift from its
// 20px-below position, which keim allowed. Past the
// band it follows again, trailing by the band. Nothing
// is pulled in and nothing jumps. The catch arms from
// the side the raw offset starts on (startX / startY,
// including the drag-point shift): a raw offset that
// already starts across 0 is not caught, matching the
// layer detent's start-beyond guard. Starting exactly
// on 0 catches in either direction.
export const LETTERING_DETENT_BAND_PX = 20;
function detentLetteringAxis(
  v: number,
  v0: number,
  band: number,
): number {
  if (v0 > 0) return v < -band ? v + band : v <= 0 ? 0 : v;
  if (v0 < 0) return v > band ? v - band : v >= 0 ? 0 : v;
  return Math.abs(v) <= band ? 0 : v - Math.sign(v) * band;
}
export function detentLetteringOffset(
  offsetX: number,
  offsetY: number,
  startX: number,
  startY: number,
  bandSpec: number,
): { offsetX: number; offsetY: number } {
  return {
    offsetX: detentLetteringAxis(offsetX, startX, bandSpec),
    offsetY: detentLetteringAxis(offsetY, startY, bandSpec),
  };
}
export function balloonMoveHitZone(
  quad: LayerQuad,
  tolOut: number,
): QuadPoint[] {
  const bl = quad[3] as QuadPoint;
  const br = quad[2] as QuadPoint;
  const ex = br.x - bl.x;
  const ey = br.y - bl.y;
  const len = Math.hypot(ex, ey) || 1;
  // Outward of the bottom edge (away from the interior).
  const ox = (-ey / len) * tolOut;
  const oy = (ex / len) * tolOut;
  return [
    { x: bl.x, y: bl.y },
    { x: br.x, y: br.y },
    { x: br.x + ox, y: br.y + oy },
    { x: bl.x + ox, y: bl.y + oy },
  ];
}
export function balloonMoveHit(
  quad: LayerQuad,
  point: QuadPoint,
  tolOut: number,
): boolean {
  const bl = quad[3] as QuadPoint;
  const br = quad[2] as QuadPoint;
  const ex = br.x - bl.x;
  const ey = br.y - bl.y;
  const len = Math.hypot(ex, ey);
  if (len <= 0) return false;
  const rel = { x: point.x - bl.x, y: point.y - bl.y };
  const along = (rel.x * ex + rel.y * ey) / len;
  const out = (rel.x * -ey + rel.y * ex) / len;
  return along >= 0 && along <= len && out >= 0 && out <= tolOut;
}

export function affineIdentity(): AffineMatrix {
  return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

// outer ∘ inner (inner is applied to the point first).
export function affineCompose(
  outer: AffineMatrix,
  inner: AffineMatrix,
): AffineMatrix {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    e: outer.a * inner.e + outer.c * inner.f + outer.e,
    f: outer.b * inner.e + outer.d * inner.f + outer.f,
  };
}

export function affineInvert(m: AffineMatrix): AffineMatrix | null {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < 1e-12) return null;
  return {
    a: m.d / det,
    b: -m.b / det,
    c: -m.c / det,
    d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det,
    f: (m.b * m.e - m.a * m.f) / det,
  };
}

export function affineApply(
  m: AffineMatrix,
  x: number,
  y: number,
): { x: number; y: number } {
  return {
    x: m.a * x + m.c * y + m.e,
    y: m.b * x + m.d * y + m.f,
  };
}

// Draw a bitmap placed at (ox, oy) in layer space through an
// affine that maps layer coordinates to layer coordinates.
export function drawBitmapAffine(
  ctx: CanvasRenderingContext2D,
  image: HTMLCanvasElement,
  ox: number,
  oy: number,
  m: AffineMatrix,
) {
  ctx.save();
  // Compose with the caller's transform (thumbnail scaling,
  // 2026-12-19): setTransform here used to wipe it, so a
  // cutout layer's thumbnail was drawn at page coordinates
  // into the small canvas — a top-left crop.
  ctx.transform(
    m.a,
    m.b,
    m.c,
    m.d,
    m.e + m.a * ox + m.c * oy,
    m.f + m.b * ox + m.d * oy,
  );
  ctx.drawImage(image, 0, 0);
  ctx.restore();
}

// Draw an image layer's bitmap: placement affine composed
// with the flip (around the bitmap's own rect, so the placed
// frame does not move). ox / oy follow drawBitmapAffine's
// convention. With tiling on and a tileRect (the panel-frame
// bbox in destination coordinates), the bitmap is first
// tiled in local space over the area the affine maps onto
// tileRect, then the affine transforms the whole tiled
// surface (keim 2026-12-27: tile first, affine after); the
// destination is clipped to tileRect, so overflow is cut
// and the bbox stays filled at any scale / rotation. Flip
// mirrors each tile's content, so the grid does not move.
export function drawImageLayerBitmap(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource & { width: number; height: number },
  ox: number,
  oy: number,
  m: AffineMatrix,
  spec: DrawImageSpec,
  tileRect?: DrawBBox | null,
) {
  ctx.save();
  const e = m.e + m.a * ox + m.c * oy;
  const f = m.f + m.b * ox + m.d * oy;
  const drawOne = (x: number, y: number) => {
    if (spec.flipX || spec.flipY) {
      ctx.save();
      ctx.translate(x, y);
      ctx.transform(
        spec.flipX ? -1 : 1,
        0,
        0,
        spec.flipY ? -1 : 1,
        spec.flipX ? image.width : 0,
        spec.flipY ? image.height : 0,
      );
      ctx.drawImage(image, 0, 0);
      ctx.restore();
    } else {
      ctx.drawImage(image, x, y);
    }
  };
  const det = m.a * m.d - m.b * m.c;
  if (
    spec.tile &&
    tileRect &&
    image.width > 0 &&
    image.height > 0 &&
    Math.abs(det) > 1e-12
  ) {
    ctx.beginPath();
    ctx.rect(
      tileRect.minX,
      tileRect.minY,
      tileRect.maxX - tileRect.minX,
      tileRect.maxY - tileRect.minY,
    );
    ctx.clip();
    // Local area the affine maps onto tileRect: inverse-map
    // the bbox corners, tile over their local bounds.
    const inv = (px: number, py: number) => ({
      x: (m.d * (px - e) - m.c * (py - f)) / det,
      y: (-m.b * (px - e) + m.a * (py - f)) / det,
    });
    const corners = [
      inv(tileRect.minX, tileRect.minY),
      inv(tileRect.maxX, tileRect.minY),
      inv(tileRect.maxX, tileRect.maxY),
      inv(tileRect.minX, tileRect.maxY),
    ];
    const lx0 = Math.min(...corners.map((c) => c.x));
    const lx1 = Math.max(...corners.map((c) => c.x));
    const ly0 = Math.min(...corners.map((c) => c.y));
    const ly1 = Math.max(...corners.map((c) => c.y));
    const i0 = Math.floor(lx0 / image.width);
    const i1 = Math.min(i0 + 512, Math.ceil(lx1 / image.width));
    const j0 = Math.floor(ly0 / image.height);
    const j1 = Math.min(j0 + 512, Math.ceil(ly1 / image.height));
    ctx.transform(m.a, m.b, m.c, m.d, e, f);
    for (let j = j0; j < j1; j++) {
      for (let i = i0; i < i1; i++) {
        drawOne(i * image.width, j * image.height);
      }
    }
  } else {
    ctx.transform(m.a, m.b, m.c, m.d, e, f);
    drawOne(0, 0);
  }
  ctx.restore();
}

export function affineFromQuads(src: LayerQuad, dst: LayerQuad): AffineMatrix | null {
  const s0 = src[0] as QuadPoint;
  const s1 = src[1] as QuadPoint;
  const s3 = src[3] as QuadPoint;
  const d0 = dst[0] as QuadPoint;
  const d1 = dst[1] as QuadPoint;
  const d3 = dst[3] as QuadPoint;
  const det =
    s0.x * (s1.y - s3.y) + s1.x * (s3.y - s0.y) + s3.x * (s0.y - s1.y);
  if (Math.abs(det) < 1e-9) return null;
  const solve = (u0: number, u1: number, u3: number) => ({
    p: (u0 * (s1.y - s3.y) + u1 * (s3.y - s0.y) + u3 * (s0.y - s1.y)) / det,
    q: (u0 * (s3.x - s1.x) + u1 * (s0.x - s3.x) + u3 * (s1.x - s0.x)) / det,
    r:
      (u0 * (s1.x * s3.y - s3.x * s1.y) +
        u1 * (s3.x * s0.y - s0.x * s3.y) +
        u3 * (s0.x * s1.y - s1.x * s0.y)) /
      det,
  });
  const sx = solve(d0.x, d1.x, d3.x);
  const sy = solve(d0.y, d1.y, d3.y);
  return { a: sx.p, c: sx.q, e: sx.r, b: sy.p, d: sy.q, f: sy.r };
}

// --- Layer frame transforms: scale, then rotate ----------
// The 9 drag points (keim 2026-12-19, fundamental rework):
// a layer's transform is scale FIRST, rotation SECOND. The
// frame is the pre-rotation layer rectangle with rotation
// applied — a rotated rectangle (the quad), never its
// axis-aligned bounding box. Handles sit on the quad's
// corners and edge midpoints; the rotation point sits out
// along the top edge's normal and rotates with the layer.
// Scaling drags are judged in the layer's local axes: the
// pointer delta is inverse-rotated into local x/y, and the
// pre-rotation rectangle stretches along those axes, with
// the opposite corner / edge anchored in place. Corner
// drags scale uniformly (the local delta projected onto
// the diagonal); edge drags scale one local axis. Shared
// by the layer tool and the manga panel layer (which is
// always parametric).
export type LayerHandleKind =
  | "nw" | "ne" | "se" | "sw" | "n" | "e" | "s" | "w" | "rotate";

export function quadCenter(q: LayerQuad): QuadPoint {
  return {
    x: (q[0].x + q[2].x) / 2,
    y: (q[0].y + q[2].y) / 2,
  };
}

// Local axes of a frame quad: u along the top edge
// (TL->TR), v along the left edge (TL->BL), with the
// rectangle's width / height.
export function quadAxes(q: LayerQuad): {
  u: QuadPoint;
  v: QuadPoint;
  w: number;
  h: number;
} | null {
  const ex = { x: q[1].x - q[0].x, y: q[1].y - q[0].y };
  const ey = { x: q[3].x - q[0].x, y: q[3].y - q[0].y };
  const w = Math.hypot(ex.x, ex.y);
  const h = Math.hypot(ey.x, ey.y);
  if (w <= 0 || h <= 0) return null;
  return {
    u: { x: ex.x / w, y: ex.y / w },
    v: { x: ey.x / h, y: ey.y / h },
    w,
    h,
  };
}

export function layerFrameHandles(
  q: LayerQuad,
  rotDist: number,
): { kind: LayerHandleKind; x: number; y: number }[] {
  const mid = (a: QuadPoint, b: QuadPoint) => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  });
  const topMid = mid(q[0], q[1]);
  const axes = quadAxes(q);
  // Outward normal of the top edge = local -y direction.
  const tip = axes
    ? {
        x: topMid.x - axes.v.x * rotDist,
        y: topMid.y - axes.v.y * rotDist,
      }
    : { x: topMid.x, y: topMid.y - rotDist };
  return [
    { kind: "nw", x: q[0].x, y: q[0].y },
    { kind: "ne", x: q[1].x, y: q[1].y },
    { kind: "se", x: q[2].x, y: q[2].y },
    { kind: "sw", x: q[3].x, y: q[3].y },
    { kind: "n", ...topMid },
    { kind: "e", ...mid(q[1], q[2]) },
    { kind: "s", ...mid(q[2], q[3]) },
    { kind: "w", ...mid(q[3], q[0]) },
    { kind: "rotate", ...tip },
  ];
}

// Rotation snap (keim 2026-12-25): the layer's absolute
// angle catches on 45-degree steps from 0 within the common
// SNAP_PX display-pixel range, converted to an angle at the
// pointer's radius. `scale` is image px per display px.
export function snapRotationAngle(
  angle: number,
  radius: number,
  scale = 1,
): number {
  const step = Math.PI / 4;
  const snapped = Math.round(angle / step) * step;
  const threshold =
    radius > 0 ? (SNAP_PX * Math.max(scale, 0.01)) / radius : 0;
  return Math.abs(snapped - angle) <= threshold ? snapped : angle;
}

// Text rotation detent (keim 2026-12-31, overall rule:
// a catch — 引っかかり — is a detent, not a snap,
// unless stated otherwise). The absolute angle follows
// the pointer exactly until it crosses a catch angle
// (every 45 degrees, plus the angles of the other text
// layers in the same panel); across it, it parks ON
// the catch angle while the pointer's overshoot (the
// layer detent's 20 display px at the pointer radius)
// is absorbed by the drag point sliding. Past the
// band it follows again, catching up gradually so it
// reaches the next catch angle exactly when the
// pointer does — no pull-in, no jump. A catch angle
// the drag starts beyond is not caught (start guard,
// like the layer detent); starting ON a catch angle
// parks in either direction. `angle` / `startAngle`
// are unwrapped absolute angles, `extraTargets` the
// other layers' angles (any winding), `radius` the
// pointer radius and `scale` image px per display px.
export function detentRotationAngle(
  angle: number,
  startAngle: number,
  radius: number,
  scale = 1,
  extraTargets: readonly number[] = [],
): number {
  if (radius <= 0 || angle === startAngle) return angle;
  const band =
    (LETTERING_DETENT_BAND_PX * Math.max(scale, 0.01)) / radius;
  const dir = angle > startAngle ? 1 : -1;
  // Catch angles near the swept range: 45-degree
  // multiples plus the extra targets at every winding.
  const lo = Math.min(startAngle, angle) - Math.PI;
  const hi = Math.max(startAngle, angle) + Math.PI;
  const targets: number[] = [];
  const step = Math.PI / 4;
  for (let k = Math.ceil(lo / step); k * step <= hi; k++)
    targets.push(k * step);
  for (const t of extraTargets) {
    const base = Math.atan2(Math.sin(t), Math.cos(t));
    for (
      let k = Math.ceil((lo - base) / (Math.PI * 2));
      base + k * Math.PI * 2 <= hi;
      k++
    )
      targets.push(base + k * Math.PI * 2);
  }
  targets.sort((a, b) => a - b);
  // The last catch angle crossed from the start (the
  // start itself counts when it sits on one).
  const crossed = targets.filter((t) =>
    dir > 0
      ? t >= startAngle - 1e-9 && t <= angle
      : t <= startAngle + 1e-9 && t >= angle,
  );
  if (crossed.length === 0) return angle;
  const target =
    dir > 0 ? crossed[crossed.length - 1]! : crossed[0]!;
  const next =
    dir > 0
      ? targets.find((t) => t > target + 1e-9)
      : [...targets].reverse().find((t) => t < target - 1e-9);
  const segment =
    next != null ? Math.abs(next - target) : step;
  const plateau = Math.min(band, segment / 2);
  const over = (angle - target) * dir;
  if (over <= plateau) return target;
  if (next == null || segment <= plateau)
    return angle - dir * plateau;
  // Catch up across the rest of the segment so the
  // angle meets the pointer at the next catch angle.
  const f = (over - plateau) / (segment - plateau);
  return target + (next - target) * f;
}

// Guideline detent (keim 2026-12-31): while a text
// moves, its anchor catches on the guideline point's
// x / y lines with the same detent as the lettering
// offset — follow exactly until crossing the line,
// park on it for the 20-display-px band, then trail.
// `raw` / `start` are the anchor positions (canvas or
// page coordinates), `line` the guideline point, and
// `band` the band in the same units.
export function detentGuidelinePoint(
  raw: { x: number; y: number },
  start: { x: number; y: number },
  line: { x: number; y: number },
  band: number,
): { x: number; y: number } {
  const axis = (v: number, v0: number, t: number) =>
    detentLetteringAxis(v - t, v0 - t, band) + t;
  return {
    x: axis(raw.x, start.x, line.x),
    y: axis(raw.y, start.y, line.y),
  };
}

// Text enlargement font size (keim 2026-12-31): the
// scale drag steps the font size by 2px, clamped to
// the text ladder range.
export function steppedTextFontSize(size: number): number {
  return Math.min(256, Math.max(12, Math.round(size / 2) * 2));
}

// The quad after a handle drag from `start` to `point`
// (both natural coordinates). Move drags are handled by
// the callers (translation + image-edge detent).
export function layerHandleDragQuad(
  quad0: LayerQuad,
  handle: LayerHandleKind,
  start: QuadPoint,
  point: QuadPoint,
  scale = 1,
  // Image layers (keim 2026-12-26): edge drags also keep
  // the aspect ratio, scaling uniformly around the opposite
  // edge's midpoint.
  keepAspect = false,
  // Plain-text rotation (keim 2026-12-31): when given
  // (possibly empty), the rotation catch is the detent
  // on 45-degree steps plus these other text layers'
  // angles, instead of the layer tool's snap.
  rotationDetentTargets?: readonly number[],
): LayerQuad {
  const axes = quadAxes(quad0);
  if (!axes) return quad0;
  const { u, v, w, h } = axes;
  if (handle === "rotate") {
    const center = quadCenter(quad0);
    const a0 = Math.atan2(start.y - center.y, start.x - center.x);
    const a1 = Math.atan2(point.y - center.y, point.x - center.x);
    const baseAngle = Math.atan2(u.y, u.x);
    const radius = Math.hypot(point.x - center.x, point.y - center.y);
    const delta = Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0));
    const angle =
      rotationDetentTargets != null
        ? detentRotationAngle(
            baseAngle + delta,
            baseAngle,
            radius,
            scale,
            rotationDetentTargets,
          )
        : snapRotationAngle(baseAngle + delta, radius, scale);
    return rotateQuad(quad0, center, angle - baseAngle);
  }
  // Pointer delta inverse-rotated into local axes.
  const dxw = point.x - start.x;
  const dyw = point.y - start.y;
  const dx = dxw * u.x + dyw * u.y;
  const dy = dxw * v.x + dyw * v.y;
  const shift = (
    idx: number[],
    sx: number,
    sy: number,
  ): LayerQuad =>
    quad0.map((pt, i) =>
      idx.includes(i)
        ? { x: pt.x + u.x * sx + v.x * sy, y: pt.y + u.y * sx + v.y * sy }
        : pt,
    ) as LayerQuad;
  // Edge drags: one local axis, opposite edge anchored.
  // With keepAspect the scale is uniform around the
  // opposite edge's midpoint, so the other axis grows /
  // shrinks symmetrically and the ratio holds.
  const edgeMid = (i: number, j: number): QuadPoint => ({
    x: ((quad0[i] as QuadPoint).x + (quad0[j] as QuadPoint).x) / 2,
    y: ((quad0[i] as QuadPoint).y + (quad0[j] as QuadPoint).y) / 2,
  });
  if (handle === "e") {
    const f = Math.max(0.02, (w + dx) / w);
    return keepAspect
      ? scaleQuad(quad0, edgeMid(0, 3), f, f)
      : shift([1, 2], w * (f - 1), 0);
  }
  if (handle === "w") {
    const f = Math.max(0.02, (w - dx) / w);
    return keepAspect
      ? scaleQuad(quad0, edgeMid(1, 2), f, f)
      : shift([0, 3], w * (1 - f), 0);
  }
  if (handle === "s") {
    const f = Math.max(0.02, (h + dy) / h);
    return keepAspect
      ? scaleQuad(quad0, edgeMid(0, 1), f, f)
      : shift([2, 3], 0, h * (f - 1));
  }
  if (handle === "n") {
    const f = Math.max(0.02, (h - dy) / h);
    return keepAspect
      ? scaleQuad(quad0, edgeMid(2, 3), f, f)
      : shift([0, 1], 0, h * (1 - f));
  }
  // Corner drags: uniform scale around the opposite
  // corner, factor from the local delta projected onto
  // the diagonal (aspect and any prior non-uniform ratio
  // are preserved).
  const cornerIdx =
    handle === "nw" ? 0 : handle === "ne" ? 1 : handle === "se" ? 2 : 3;
  const anchor = quad0[(cornerIdx + 2) % 4] as QuadPoint;
  const diag = {
    x: (cornerIdx === 1 || cornerIdx === 2 ? w : -w),
    y: (cornerIdx === 2 || cornerIdx === 3 ? h : -h),
  };
  const target = { x: diag.x + dx, y: diag.y + dy };
  const denom = diag.x * diag.x + diag.y * diag.y;
  const f =
    denom > 0
      ? Math.max(
          0.02,
          (target.x * diag.x + target.y * diag.y) / denom,
        )
      : 1;
  return scaleQuad(quad0, anchor, f, f);
}

// Point in a frame quad (local coordinates within the
// rectangle), for move-drag interior tests.
export function pointInQuad(q: LayerQuad, pt: QuadPoint): boolean {
  const axes = quadAxes(q);
  if (!axes) return false;
  const rx = pt.x - q[0].x;
  const ry = pt.y - q[0].y;
  const lx = rx * axes.u.x + ry * axes.u.y;
  const ly = rx * axes.v.x + ry * axes.v.y;
  return lx >= 0 && lx <= axes.w && ly >= 0 && ly <= axes.h;
}

// Panel-mask logical size / capacity: the user-visible
// image size in the process pane IS the panel mask's
// bounding box (keim 2026-12-26: the former 512px floor
// is abolished; AI payloads, selection, filters and
// saves are all bbox-based). The compositing bitmap is
// allocated in 512px units with headroom purely to avoid
// frequent reallocation — capacity is never a user-visible
// size. Allocation happens only on mask drop (grow) and
// on entering/leaving the layer tool (shrink allowed)
// — never during a drag.
export const PANEL_CAPACITY_UNIT = 512;
export function panelMaskBBox(
  mask: { x: number; y: number }[] | null,
  fallback: { w: number; h: number },
  origin: { x: number; y: number } = { x: 0, y: 0 },
): { minX: number; minY: number; maxX: number; maxY: number } {
  if (!mask || mask.length === 0) {
    return {
      minX: origin.x,
      minY: origin.y,
      maxX: origin.x + fallback.w,
      maxY: origin.y + fallback.h,
    };
  }
  return {
    minX: Math.min(...mask.map((pt) => pt.x)),
    minY: Math.min(...mask.map((pt) => pt.y)),
    maxX: Math.max(...mask.map((pt) => pt.x)),
    maxY: Math.max(...mask.map((pt) => pt.y)),
  };
}
export function panelLogicalSize(
  mask: { x: number; y: number }[] | null,
  fallback: { w: number; h: number },
  origin: { x: number; y: number } = { x: 0, y: 0 },
): { w: number; h: number } {
  const bb = panelMaskBBox(mask, fallback, origin);
  return {
    w: Math.max(1, Math.round(bb.maxX - bb.minX)),
    h: Math.max(1, Math.round(bb.maxY - bb.minY)),
  };
}
// The bbox as an integer rect in capacity-canvas
// coordinates: the single user-visible frame every
// process-pane operation is based on (keim 2026-12-26).
export function panelBBoxRect(
  mask: { x: number; y: number }[] | null,
  fallback: { w: number; h: number },
  origin: { x: number; y: number } = { x: 0, y: 0 },
): { x: number; y: number; w: number; h: number } {
  const bb = panelMaskBBox(mask, fallback, origin);
  const x = Math.floor(bb.minX);
  const y = Math.floor(bb.minY);
  return {
    x,
    y,
    w: Math.max(1, Math.ceil(bb.maxX) - x),
    h: Math.max(1, Math.ceil(bb.maxY) - y),
  };
}
export function panelCapacityNeeded(logical: { w: number; h: number }) {
  return {
    w: Math.max(
      PANEL_CAPACITY_UNIT,
      Math.ceil(logical.w / PANEL_CAPACITY_UNIT) * PANEL_CAPACITY_UNIT,
    ),
    h: Math.max(
      PANEL_CAPACITY_UNIT,
      Math.ceil(logical.h / PANEL_CAPACITY_UNIT) * PANEL_CAPACITY_UNIT,
    ),
  };
}
