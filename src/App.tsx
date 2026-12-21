import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { HexColorPicker } from "react-colorful";
import {
  api,
  bytesToBase64,
  fetchSdLoras,
  fetchSdModels,
  fileToBase64,
  fetchSdSamplerLists,
  refreshSdLists,
  IS_MOCK_BUILD,
  MOCK_BADGE_LABEL,
  uploadEditorImageWithProgress,
  type ApiRequest,
  type ApiResponse,
} from "./api";
import perlinNoiseUrl from "./assets/perlin-256.png";
import {
  DEFAULT_OUTLINE_EFFECT,
  OUTLINE_WIDTH_MAX,
  outlineBandRGBA,
  signedDistanceField,
  type LayerOutlineEffect,
} from "./outline";
import { loadTagDict, searchTagDict, type TagDictIndex } from "./tagdict";
import {
  appendStyleTemplate,
  applyPromptTemplate,
  formatTemplateValue,
  parseTemplateParams,
  resolveRandomChoices,
  styleSummary,
  substituteTemplateParams,
  templateParamKey,
  templateParamDefaults,
  type TemplateValue,
} from "./prompt";

type Job = ApiResponse<"listJobs">["jobs"][number];
type UploadImage = ApiResponse<"listUploadImages">["uploads"][number];
// The Editor / Inpaint "current image" view: resolved locally
// from the client's selection + imageInfo (the jobs/uploads
// lists) — the same shape the retired server slot view had.
type EditorSource = import("./types").EditorSourceView;
type GenerationArgs = ApiRequest<"createJob">;

// Input props (name / type / step / min / max / maxLength /
// required) for the form fields, as plain literals (2026-11-27:
// formerly the FIELDS snapshot generated from the zod contract;
// the values are HTML input attributes and live here now).
const FIELD_PROPS = {
  saveTextSnippets: {
    snippets: { name: "snippets", maxLength: 2000 },
  },
  createJob: {
    prompt: { name: "prompt", minLength: 1, required: true, maxLength: 4000 },
    negativePrompt: { name: "negativePrompt", maxLength: 4000 },
    width: { name: "width", type: "number", step: 1, required: true, min: 64, max: 4096 },
    height: { name: "height", type: "number", step: 1, required: true, min: 64, max: 4096 },
    seed: { name: "seed", type: "number", step: 1, min: 0, max: 4294967295 },
    steps: { name: "steps", type: "number", step: 1, required: true, min: 1, max: 150 },
    cfg: { name: "cfg", type: "number", step: "any", required: true, min: 0, max: 30 },
    denoisingStrength: { name: "denoisingStrength", type: "number", step: "any", min: 0, max: 1 },
  },
} as const;
// Pane keys. There is no tab bar and no flick navigation: the
// Editor pane is the hub, and panes are reached only through
// in-pane controls (image tap → Inpaint, the parameter panel's
// 「その他」 column → Parameter, the history panel's History
// button → History, and the round 「<」 back buttons on the
// other panes → Editor).
// img2img resize modes (sdapi resize_mode values) as offered by
// the Editor operation panel's selector: Cover = just resize
// (stretch to cover the target size), Crop = crop and resize,
// Contain = resize and fill (whole image fits, bands filled),
// Latent = just resize in latent space.
const RESIZE_MODES = [
  { value: 0, label: "Cover" },
  { value: 1, label: "Crop" },
  { value: 2, label: "Contain" },
  { value: 3, label: "Latent" },
] as const;

// Denoise slider stops (keim spec 2026-12-13): coarse outside
// 0.25..0.75, 0.025 steps inside that range. The slider is
// index-based over this list; a stored value that is not a stop
// (legacy saves) parks the thumb at the nearest stop and snaps
// on the first move.
const DENOISE_STEPS = [
  0, 0.1, 0.2,
  ...Array.from({ length: 21 }, (_, i) => (250 + 25 * i) / 1000),
  0.8, 0.9, 1,
];
// Light-gray scale ticks drawn on the denoise slider track
// (keim spec 2026-12-12).
const DENOISE_TICKS = [0.1, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9];
function denoiseStepIndex(value: string): number {
  const v = Number(value);
  if (!Number.isFinite(v)) return DENOISE_STEPS.indexOf(0.5);
  let best = 0;
  let bestDiff = Infinity;
  DENOISE_STEPS.forEach((stop, i) => {
    const diff = Math.abs(stop - v);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  });
  return best;
}

type PaneKey = "editor" | "text" | "preview" | "inpaint" | "parameters" | "history" | "process" | "detail";

// --- 画像加工 drawing layers -------------------------------------------
// A painted bounding box in natural pixels (upper bound, tracked
// geometrically), a layer stored as an image cropped to that box
// plus the offset it belongs at, and the per-layer record kept
// while a layer is inactive.
type DrawBBox = { minX: number; minY: number; maxX: number; maxY: number };
type DrawStoredImage = {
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
type DrawCutout = {
  image: HTMLCanvasElement;
  x: number;
  y: number;
  affine: AffineMatrix;
};

type DrawLayerData = {
  stored: DrawStoredImage | null;
  cutout: DrawCutout | null;
  bbox: DrawBBox | null;
  painted: boolean;
  visible: boolean;
  // Compositing against the layers below: a canvas
  // globalCompositeOperation value and an opacity percent.
  blend: string;
  alpha: number;
  // Non-destructive outline effect (keim 2026-12-19):
  // params only, the layer pixels are never touched. The
  // stroke is generated from the layer alpha in page
  // (image-pixel) coordinates at paint time; null = no
  // effect ever configured on this layer.
  outline: LayerOutlineEffect | null;
  // Bumped when the layer pixels settle into a new state
  // (stroke / drag / crop erase); outline cache entries
  // record the version they were generated from.
  contentVersion: number;
};
// Layer blend modes (value = canvas globalCompositeOperation;
// the CSS mix-blend-mode name is the same except source-over,
// which is "normal" in CSS).
const DRAW_BLEND_MODES = [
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
const DRAW_LAYER_MAX = 10;
// Move-mode bbox drag (切り抜きツールの移動モード): the
// active layer is moved / scaled by its bounding box. "move"
// arms only past the tap threshold; the corner kinds scale
// with the aspect kept (anchored at the opposite corner); the
// edge kinds scale along one axis.
type CropDragState = {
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
type QuadPoint = { x: number; y: number };
type LayerQuad = [QuadPoint, QuadPoint, QuadPoint, QuadPoint];

function quadFromBBox(b: DrawBBox): LayerQuad {
  return [
    { x: b.minX, y: b.minY },
    { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY },
    { x: b.minX, y: b.maxY },
  ];
}

function quadBBox(q: LayerQuad): DrawBBox {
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

function translateQuad(q: LayerQuad, dx: number, dy: number): LayerQuad {
  return q.map((p) => ({ x: p.x + dx, y: p.y + dy })) as LayerQuad;
}

// Scale a quad around an anchor point (kx / ky may differ for
// the single-axis edge drags).
function scaleQuad(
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
function rotateQuad(q: LayerQuad, center: QuadPoint, rad: number): LayerQuad {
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
type AffineMatrix = { a: number; b: number; c: number; d: number; e: number; f: number };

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
const DRAG_HIT_HALF_PX = 20;
const SNAP_PX = 12;
const DRAG_ARM_PX = 12;
// Rotation handle distance: beyond the top midpoint
// handle's hit zone plus its own, with margin.
const ROT_HANDLE_DIST_PX = DRAG_HIT_HALF_PX * 2 + 8;

function affineIdentity(): AffineMatrix {
  return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

// outer ∘ inner (inner is applied to the point first).
function affineCompose(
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

function affineInvert(m: AffineMatrix): AffineMatrix | null {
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

function affineApply(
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
function drawBitmapAffine(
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

function affineFromQuads(src: LayerQuad, dst: LayerQuad): AffineMatrix | null {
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
type LayerHandleKind =
  | "nw" | "ne" | "se" | "sw" | "n" | "e" | "s" | "w" | "rotate";

function quadCenter(q: LayerQuad): QuadPoint {
  return {
    x: (q[0].x + q[2].x) / 2,
    y: (q[0].y + q[2].y) / 2,
  };
}

// Local axes of a frame quad: u along the top edge
// (TL->TR), v along the left edge (TL->BL), with the
// rectangle's width / height.
function quadAxes(q: LayerQuad): {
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

function layerFrameHandles(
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

// The quad after a handle drag from `start` to `point`
// (both natural coordinates). Move drags are handled by
// the callers (translation + image-edge detent).
function layerHandleDragQuad(
  quad0: LayerQuad,
  handle: LayerHandleKind,
  start: QuadPoint,
  point: QuadPoint,
): LayerQuad {
  const axes = quadAxes(quad0);
  if (!axes) return quad0;
  const { u, v, w, h } = axes;
  if (handle === "rotate") {
    const center = quadCenter(quad0);
    const a0 = Math.atan2(start.y - center.y, start.x - center.x);
    const a1 = Math.atan2(point.y - center.y, point.x - center.x);
    return rotateQuad(quad0, center, a1 - a0);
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
  if (handle === "e") {
    const f = Math.max(0.02, (w + dx) / w);
    return shift([1, 2], w * (f - 1), 0);
  }
  if (handle === "w") {
    const f = Math.max(0.02, (w - dx) / w);
    return shift([0, 3], w * (1 - f), 0);
  }
  if (handle === "s") {
    const f = Math.max(0.02, (h + dy) / h);
    return shift([2, 3], 0, h * (f - 1));
  }
  if (handle === "n") {
    const f = Math.max(0.02, (h - dy) / h);
    return shift([0, 1], 0, h * (1 - f));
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
function pointInQuad(q: LayerQuad, pt: QuadPoint): boolean {
  const axes = quadAxes(q);
  if (!axes) return false;
  const rx = pt.x - q[0].x;
  const ry = pt.y - q[0].y;
  const lx = rx * axes.u.x + ry * axes.u.y;
  const ly = rx * axes.v.x + ry * axes.v.y;
  return lx >= 0 && lx <= axes.w && ly >= 0 && ly <= axes.h;
}

// Panel-mask logical size / capacity (keim 2026-12-19,
// A+B adopted): the image size in the process pane IS the
// panel mask's bounding box (minimum 512x512), while the
// compositing bitmap is allocated in 512px units with
// headroom. Allocation happens only on mask drop (grow)
// and on entering/leaving the layer tool (shrink allowed)
// — never during a drag.
const PANEL_CAPACITY_UNIT = 512;
function panelMaskBBox(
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
function panelLogicalSize(
  mask: { x: number; y: number }[] | null,
  fallback: { w: number; h: number },
  origin: { x: number; y: number } = { x: 0, y: 0 },
): { w: number; h: number } {
  const bb = panelMaskBBox(mask, fallback, origin);
  return {
    w: Math.max(PANEL_CAPACITY_UNIT, Math.round(bb.maxX - bb.minX)),
    h: Math.max(PANEL_CAPACITY_UNIT, Math.round(bb.maxY - bb.minY)),
  };
}
function panelCapacityNeeded(logical: { w: number; h: number }) {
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

// --- Polling self-recovery (2026-11-21) ------------------------------
// Every polling request (the jobs list fetch and each
// pollGenerationJob call) carries a hard timeout: a request that
// does not settle within POLL_REQUEST_TIMEOUT_MS is abandoned —
// the race rejects and the loop moves on to its next tick — so one
// wedged request can no longer stall polling for good. That is
// the failure mode behind the 2026-11-21 incident: the poll loop
// died seconds before a run finished on the host and the UI sat
// on 「生成中」 indefinitely. On top of the per-request timeout,
// the last successful poll time is tracked across both loops: a
// watchdog rebuilds the loops when active jobs exist but no poll
// has succeeded for POLL_STALE_MS, and returning to the
// foreground (visibilitychange) polls immediately.
const POLL_REQUEST_TIMEOUT_MS = 15000;
const POLL_STALE_MS = 20000;

function withPollTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(
      () => reject(new Error("poll-timeout")),
      POLL_REQUEST_TIMEOUT_MS,
    );
  });
  return Promise.race([request, timeout]).finally(() => {
    window.clearTimeout(timer);
  });
}

// --- Downloads (2026-11-21) ------------------------------------------
// Every download in this app (Editor image, History job PNG, saved
// image, upload) goes through DownloadButton, NOT a plain
// <a href download> anchor. A bare anchor hands the tap to the
// WebView's own download handling, and on the phone that could
// leave the page's client wedged afterwards — taps on delete and
// the other controls stopped responding until a reload (the
// 2026-11-21 report; same family as the polling stall above).
// Instead the click handler fetches the file behind the scenes,
// wraps it in an object URL, and fires a temporary anchor for
// THAT url: the page itself never navigates and never hands the
// gesture to the WebView's download path. The fetch carries a
// hard timeout so the button's busy state always clears, and
// onSettled lets the app reconcile its lists the moment a
// download finishes (plus the foreground-return reconcile in App)
// so even a wedged attempt cannot leave stale pending state
// behind. If the fetch itself fails, fall back to opening the
// original URL in a new tab — the file still reaches the user.
const DOWNLOAD_TIMEOUT_MS = 30000;

async function fetchBlobDownload(url: string, fileName: string): Promise<void> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = fileName;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke on a delay: revoking synchronously can cancel the
    // download before the browser has picked the blob up.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  } catch {
    window.open(url, "_blank", "noopener");
  } finally {
    window.clearTimeout(timer);
  }
}

function DownloadButton(props: {
  url: string;
  fileName: string;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  stopPropagation?: boolean;
  onSettled?: () => void;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const queryClient = useQueryClient();
  return (
    <button
      type="button"
      disabled={busy}
      aria-label={props.ariaLabel}
      aria-busy={busy}
      className={props.className}
      style={props.style}
      onClick={(e) => {
        if (props.stopPropagation) e.stopPropagation();
        if (busy) return;
        setBusy(true);
        void (async () => {
          // Backend image URLs are relative ("files/<key>") since the
          // subpath-deployment change; also accept the legacy absolute
          // form ("/mobileplus/files/<key>").
          const key = props.url.startsWith("files/")
            ? props.url.slice("files/".length)
            : props.url.includes("/files/")
              ? props.url.split("/files/").pop()
              : undefined;
          if (key) {
            if (key.startsWith("downloaded/")) return;
            await api.recordDownload({
              sourceKey: key,
              fileName: props.fileName,
            });
          } else if (props.url.startsWith("blob:")) {
            const blob = await (await fetch(props.url)).blob();
            const dataBase64 = bytesToBase64(
              new Uint8Array(await blob.arrayBuffer()),
            );
            await api.recordDownload({
              dataBase64,
              fileName: props.fileName,
            });
          } else {
            return;
          }
          await queryClient.invalidateQueries({
            queryKey: ["downloaded"],
          });
        })().catch(() => undefined);
        void fetchBlobDownload(props.url, props.fileName).finally(() => {
          setBusy(false);
          props.onSettled?.();
        });
      }}
    >
      {props.children}
    </button>
  );
}

// --- Generation templates ---
// Selection is by TEMPLATE, not by model: each template names
// its checkpoint (chosen from the live checkpoint list) and
// carries the negative prompt plus every generation parameter.
// Templates are managed as JSON and edited in the Parameter
// pane. There are no built-in templates and no per-model
// recipes: a fresh install starts from the single common
// default template (see defaultTemplate below).

// One generation template: the JSON-facing unit of selection.
// `settings` is the parameter record (the former per-model
// SettingsSnapshot); the remaining fields are the template's
// own. additionalModules, when present, is composed into the
// payload's override_settings.forge_additional_modules (Forge
// Neo's per-request VAE / text-encoder selection).
type TemplateRecord = {
  title: string;
  model: string;
  negativePrompt: string;
  additionalModules?: string[];
  settings: SettingsSnapshot;
};


// Badge shown at the top-left of the image that is
// currently adopted as the img2img source (元画像) in the
// list views (Editor history panel, List pane, Preview
// strip) — 2026-11-27. The glyph is the picture icon, the
// same as the adopt button's (元画像に採用), since
// 2026-12-02 (keim: a lock read as "locked", not "source").
function SourceLockBadge() {
  return (
    <span
      data-source-lock="true"
      aria-hidden="true"
      className="absolute left-1 top-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[var(--text)]"
      style={{ minHeight: "1rem" }}
    >
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
        <circle cx="9" cy="9" r="2" />
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
      </svg>
    </span>
  );
}

// Fetch an image URL (the workbench's own /files/ route) and
// return its raw base64 — the client now carries the img2img init
// image inside the payload it composes.
async function fetchImageAsBase64(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`image fetch failed: ${res.status}`);
  const blob = await res.blob();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("image read failed"));
    reader.readAsDataURL(blob);
  });
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : "";
}

// A labelled single-button toggle in the Parameter pane
// (2026-11-23): the button shows the current state's
// label and flips the value on tap; the accent fill marks the
// active (true) state, matching the mode toggle cell.
function ToggleSetting(props: {
  label: string;
  stateLabel: string;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <div>
      <span className="block text-xs text-[var(--dim)] mb-1">{props.label}</span>
      <button
        type="button"
        aria-label={props.label}
        aria-pressed={props.active}
        onClick={props.onToggle}
        className={`w-full border border-[var(--border)] px-2 py-2 text-sm ${
          props.active ? "" : "bg-[var(--surface)]"
        }`}
        style={
          props.active
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : {}
        }
      >
        {props.stateLabel}
      </button>
    </div>
  );
}

const SIZE_PRESETS: { key: string; label: string; w: number; h: number }[] = [
  { key: "9:21", label: "9:21", w: 832, h: 1984 },
  { key: "9:16", label: "9:16", w: 960, h: 1728 },
  { key: "2:3", label: "2:3", w: 1024, h: 1536 },
  { key: "1:√2", label: "1:√2", w: 1088, h: 1536 },
  { key: "3:4", label: "3:4", w: 1088, h: 1472 },
  { key: "4:5", label: "4:5", w: 1152, h: 1408 },
  { key: "1:1", label: "1:1", w: 1280, h: 1280 },
  { key: "5:4", label: "5:4", w: 1408, h: 1152 },
  { key: "4:3", label: "4:3", w: 1472, h: 1088 },
  { key: "√2:1", label: "√2:1", w: 1536, h: 1088 },
  { key: "3:2", label: "3:2", w: 1536, h: 1024 },
  { key: "16:9", label: "16:9", w: 1728, h: 960 },
  { key: "21:9", label: "21:9", w: 1984, h: 832 },
];

// Button layout for the size selector, ported from SD WebUI Mobile
// Plus (scripts/panel.html #sspp-size-selector, style.css
// .sspp-size-aspect-grid): a 7-column grid whose top row holds the
// landscape ratios and whose left column holds the portrait ratios;
// the remaining wide area (columns 2–7, rows 2–7) is the ratio
// preview canvas. The grid has 7 rows — there is no FREE/custom
// button or placeholder cell: hand-editing the width/height inputs
// simply clears both the aspect-ratio and the pixel-count
// selections. The `sub` values are the original's second label
// lines.
const SIZE_LANDSCAPE_ROW: { key: string; sub?: string }[] = [
  { key: "1:1" },
  { key: "5:4" },
  { key: "4:3", sub: "Standard" },
  { key: "√2:1" },
  { key: "3:2", sub: "Film" },
  { key: "16:9", sub: "Full HD" },
  { key: "21:9", sub: "Cinema" },
];
const SIZE_PORTRAIT_COL: { key: string; sub?: string }[] = [
  { key: "4:5", sub: "Instagram" },
  { key: "3:4" },
  { key: "1:√2" },
  { key: "2:3" },
  { key: "9:16" },
  { key: "9:21", sub: "SmartPhone" },
];

// Pixel-count options for the size selector (the squareWidth of the
// original SizeSelector calculation). Defaults: 1280p, block size 64 —
// at those values the calculation reproduces the SIZE_PRESETS dimensions.
const PIXEL_SIZES: number[] = [1024, 1280, 1440];
// Process-pane brush sizes (display px): a stepped slider walks
// this list, mirroring the Inpaint brush's sample-circle preview.
// The Inpaint mask brush uses the same list; its blur gets a
// smaller stepped list of its own (the value is a mask-blur px).
const DRAW_BRUSH_SIZES: number[] = [1, 2, 4, 6, 8, 10, 15, 20, 40, 60, 80, 100, 150, 200];

// The directional blur's length choices (px at natural
// size), shared by the filter panel's horizontal / vertical
// blur controls (keim 2026-12-03).
const BLUR_PX_LIST: number[] = [
  0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 60, 90, 120, 150, 200,
];
// The mosaic filter's block sizes (px at natural size),
// picked by slider index like the blur lengths (keim
// 2026-12-06; the step list is keim's discrete set).
const MOSAIC_BLOCK_LIST: number[] = [
  4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 30, 40, 60,
];
// Draw tool types. Each mode has its own list, and the
// selected type is remembered per mode. Every pen is a stamp
// pen described by a parameter set (the pen spec):
//   blurRate       the blur band's share of the stamp radius
//                  (solid : blur = 1 - blurRate : blurRate;
//                  0 = hard disc, 1 = no solid core)
//   alpha          overall alpha, 0..1
//   multiplePerlin multiply the Perlin noise texture in
//   distanceRate   dab spacing per unit of brush size
// The blur band falls off with a normalized exponential,
// k = 2 for every pen. The brush size (太さ) is DEFINED as
// the diameter at which the blur band's alpha reaches 50%
// of the solid (see stampGeometry below), and the stamp
// texture is scaled so its radius maps to
// solidRadius + blurWidth. (There is deliberately no
// absolute blur offset: it made some brush sizes
// unsolvable, and a pure ratio keeps the profile
// size-independent.)
type DrawPenType = {
  id: string;
  name: string;
  blurRate: number;
  alpha: number;
  multiplePerlin: boolean;
  distanceRate: number;
};
// Sign pens: the per-dab alpha is derived so that 8
// overlapping dabs build up to the named coverage —
// 1 - (1 - a)^8 = target. At distanceRate 0.125 a point on a
// stroke is covered by about 8 dabs, so one pass of the pen
// lays down the named alpha.
const alphaFor8Overlaps = (target: number) =>
  1 - Math.pow(1 - target, 1 / 8);
const DRAW_PEN_TYPES: DrawPenType[] = [
  { id: "sign", name: "サインペン", blurRate: 0, alpha: 1, multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign75", name: "75%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.75), multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign50", name: "50%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.5), multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign25", name: "25%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.25), multiplePerlin: false, distanceRate: 0.125 },
  { id: "nijimi", name: "にじみペン", blurRate: 0.5, alpha: 0.293, multiplePerlin: false, distanceRate: 0.25 },
  { id: "pencil", name: "鉛筆", blurRate: 0, alpha: 0.293, multiplePerlin: true, distanceRate: 0.25 },
  { id: "kumo", name: "雲ペン", blurRate: 1, alpha: 0.293, multiplePerlin: true, distanceRate: 0.5 },
];
// Erasers share the pen spec model; their dabs are applied
// with destination-out instead of source-over.
const DRAW_ERASER_TYPES: DrawPenType[] = [
  { id: "eraser", name: "消しゴム", blurRate: 0, alpha: 1, multiplePerlin: false, distanceRate: 0.25 },
  { id: "eraserWeak", name: "消しゴム弱", blurRate: 1, alpha: 0.14, multiplePerlin: false, distanceRate: 0.25 },
];

// --- Stamp pen ------------------------------------------------
// A stamp bitmap is a 256x256 white-plus-alpha mask generated
// at runtime (see the format note in the tech memo): the RGB
// is plain white and the shape lives in the alpha channel; the
// pen color is tinted in at draw time. The mask's solid core
// runs out to solidFrac of the radius, then the blur band
// falls off with the normalized exponential (k = 2) to 0 at
// the rim. Pens with multiplePerlin multiply in the noise
// texture — a pre-rendered 256x256 PNG asset
// (src/assets/perlin-256.png: fBm, 4 octaves, seed 42),
// loaded once at startup; until it arrives those masks fall
// back to the plain profile, and the derived caches are
// invalidated when the texture lands. Perlin pens are dabbed
// with a random rotation per stamp so the noise pattern does
// not repeat visibly along the stroke.
const STAMP_SIZE = 256;
const BLUR_K = 2;
// Position inside the blur band where the normalized
// exponential (k = 2) falls to 50%:
// ln(2 / (1 + e^-2)) / 2 ≈ 0.283.
const BLUR_T50 = Math.log(2 / (1 + Math.exp(-BLUR_K))) / BLUR_K;

function stampFalloff(rFrac: number, solidFrac: number): number {
  if (rFrac <= solidFrac) return 1;
  if (rFrac >= 1) return 0;
  const t = (rFrac - solidFrac) / (1 - solidFrac);
  return (Math.exp(-BLUR_K * t) - Math.exp(-BLUR_K)) / (1 - Math.exp(-BLUR_K));
}

// Solves the stamp geometry for a brush size. blurRate is
// the blur band's share of the total radius
// (solid = total * (1 - blurRate), blur = total * blurRate),
// and the size is DEFINED as the 50%-alpha diameter:
//   size / 2 = solid + blur * BLUR_T50
//            = total * (1 - blurRate * (1 - BLUR_T50))
// The stamp is drawn (solid + blur) * 2 px across, with the
// texture's 128px radius mapped to solid + blur. The profile
// (solidFrac = 1 - blurRate) does not depend on the size, so
// one mask per pen serves every brush size.
function stampGeometry(
  spec: DrawPenType,
  size: number,
): { solid: number; blur: number; total: number; solidFrac: number } {
  const half = Math.max(0, (Number(size) || 0) / 2);
  const rate = Math.max(0, Math.min(1, spec.blurRate));
  const total = half / (1 - rate * (1 - BLUR_T50));
  const solid = total * (1 - rate);
  const blur = total * rate;
  return { solid, blur, total, solidFrac: total > 0 ? solid / total : 1 };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The Perlin noise texture for the 雲ペン family: a
// pre-rendered 256x256 grayscale PNG asset, loaded once.
// Holds the decoded RGBA bytes once the image arrives.
let perlinNoiseData: Uint8ClampedArray | null = null;
let perlinLoadStarted = false;

function ensurePerlinNoise() {
  if (perlinLoadStarted) return;
  perlinLoadStarted = true;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement("canvas");
    c.width = STAMP_SIZE;
    c.height = STAMP_SIZE;
    const x = c.getContext("2d");
    if (!x) return;
    x.drawImage(img, 0, 0, STAMP_SIZE, STAMP_SIZE);
    perlinNoiseData = x.getImageData(0, 0, STAMP_SIZE, STAMP_SIZE).data;
    // Masks/tints built from the plain falloff while the
    // texture was still loading are stale: drop the Perlin
    // pens' entries so the next stroke rebuilds from the
    // texture.
    const perlinIds = new Set(
      DRAW_PEN_TYPES.filter((p) => p.multiplePerlin).map((p) => p.id),
    );
    for (const key of [...stampMaskCache.keys()]) {
      if (perlinIds.has(key.split(":")[0] as string)) {
        stampMaskCache.delete(key);
      }
    }
    for (const key of [...tintedStampCache.keys()]) {
      if (perlinIds.has(key.split(":")[0] as string)) {
        tintedStampCache.delete(key);
      }
    }
  };
  img.src = perlinNoiseUrl;
}

const stampMaskCache = new Map<string, HTMLCanvasElement>();

// The stamp mask for one pen (the profile is
// size-independent, so masks are cached per pen), white RGB
// with the shape in alpha.
function getStampMask(spec: DrawPenType): HTMLCanvasElement {
  const key = spec.id;
  const cached = stampMaskCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = STAMP_SIZE;
  canvas.height = STAMP_SIZE;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const img = ctx.createImageData(STAMP_SIZE, STAMP_SIZE);
    const solidFrac = 1 - Math.max(0, Math.min(1, spec.blurRate));
    const noise = spec.multiplePerlin ? perlinNoiseData : null;
    const half = STAMP_SIZE / 2;
    for (let y = 0; y < STAMP_SIZE; y++) {
      for (let x = 0; x < STAMP_SIZE; x++) {
        const idx = y * STAMP_SIZE + x;
        const d = Math.hypot(x - half + 0.5, y - half + 0.5) / half;
        let a = stampFalloff(d, solidFrac);
        if (noise) a *= (noise[idx * 4] as number) / 255;
        const o = idx * 4;
        img.data[o] = 255;
        img.data[o + 1] = 255;
        img.data[o + 2] = 255;
        img.data[o + 3] = Math.round(255 * Math.max(0, Math.min(1, a)));
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  stampMaskCache.set(key, canvas);
  return canvas;
}

const tintedStampCache = new Map<string, HTMLCanvasElement>();

// Kick the noise texture load off at startup so it is ready
// long before the first 雲ペン stroke.
ensurePerlinNoise();

// The stamp mask tinted with a pen color (white RGB pushed
// through source-in), cached per pen + color.
function getTintedStamp(
  spec: DrawPenType,
  color: string,
): HTMLCanvasElement {
  const key = `${spec.id}:${color}`;
  const cached = tintedStampCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = STAMP_SIZE;
  canvas.height = STAMP_SIZE;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.drawImage(getStampMask(spec), 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, STAMP_SIZE, STAMP_SIZE);
    ctx.globalCompositeOperation = "source-over";
  }
  tintedStampCache.set(key, canvas);
  return canvas;
}

// Dab placements along a stroke path: the first point, then
// one dab every `spacing` px of arc length (the pen's
// distanceRate × its brush size), carrying the remainder
// across segments so the density is speed-independent.
// Angles come from a seeded PRNG (the stroke's seed), so the
// preview renders and the commit replay produce the
// identical dab sequence; only Perlin pens consume the
// angles.
function computeStampPlacements(
  points: { x: number; y: number }[],
  spacing: number,
  seed: number,
  randomRotation: boolean,
): { x: number; y: number; angle: number }[] {
  const out: { x: number; y: number; angle: number }[] = [];
  const first = points[0];
  if (!first) return out;
  const rand = mulberry32(seed);
  const nextAngle = () => (randomRotation ? rand() * Math.PI * 2 : 0);
  out.push({ x: first.x, y: first.y, angle: nextAngle() });
  spacing = Math.max(1, spacing);
  let since = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1] as { x: number; y: number };
    const to = points[i] as { x: number; y: number };
    const segLen = Math.hypot(to.x - from.x, to.y - from.y);
    if (segLen <= 0) continue;
    let walked = 0;
    while (since + (segLen - walked) >= spacing) {
      walked += spacing - since;
      const f = walked / segLen;
      out.push({
        x: from.x + (to.x - from.x) * f,
        y: from.y + (to.y - from.y) * f,
        angle: nextAngle(),
      });
      since = 0;
    }
    since += segLen - walked;
  }
  return out;
}
const MASK_BLUR_SIZES: number[] = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16];

// Index of the stepped-slider stop nearest to a saved value
// (saved settings can hold values between stops; the slider
// snaps to a stop on the first change).
function nearestStepIndex(sizes: number[], value: number): number {
  let best = 0;
  let bestDist = Infinity;
  sizes.forEach((s, i) => {
    const d = Math.abs(s - value);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

// Color-temperature channel gains for a -100..100 slider value
// (positive = warm). The single definition shared by the CSS
// preview (an SVG feColorMatrix), the eyedropper and — mirrored
// in Python — the save path in workbench_backend.py.
// sRGB <-> linear conversion for the focus-depth
// vignetting (applied in linear space, like real light
// falloff). The forward table is exact sRGB EOTF; the
// inverse is the exact sRGB OETF with clamping.
const SRGB_TO_LINEAR: readonly number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    table.push(c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  }
  return table;
})();
function linearToSrgbByte(v: number): number {
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(c * 255)));
}

function temperatureGains(t: number): { r: number; g: number; b: number } {
  const k = Math.max(-100, Math.min(100, t)) / 100;
  return { r: 1 + 0.25 * k, g: 1 + 0.05 * k, b: 1 - 0.25 * k };
}

const DEFAULT_PIXEL_SIZE = 1280;
const DEFAULT_BLOCK_SIZE = "64";

// One side of an aspect ratio key ("W:H"): the token "√2" stands
// for the approximation 1.414 in every pixel calculation.
function parseAspectPart(part: string): number {
  return part === "√2" ? 1.414 : Number(part);
}

// Port of SizeSelector._calculateAspectSize (SD WebUI Mobile Plus
// size_selector.js): given the pixel count (squareWidth), the block
// size, and the aspect ratio key ("W:H"), compute the dimensions.
// Returns null when the block size is empty, non-numeric, or <= 0 —
// the original's guard in _applyAspectSelection, in which case the
// caller must not recalculate.
function calculateAspectSize(
  sizeKey: string,
  pixelSize: number,
  blockSizeText: string,
): { w: number; h: number } | null {
  const blockSize = Number.parseInt(blockSizeText, 10);
  if (!Number.isFinite(blockSize) || blockSize <= 0) return null;
  if (!Number.isFinite(pixelSize) || pixelSize <= 0) return null;
  const parts = sizeKey.split(":");
  const widthRatio = parseAspectPart(parts[0] ?? "");
  const heightRatio = parseAspectPart(parts[1] ?? "");
  if (!Number.isFinite(widthRatio) || !Number.isFinite(heightRatio) || heightRatio === 0) {
    return null;
  }
  const area = pixelSize * pixelSize;
  const aspectRatio = widthRatio / heightRatio;
  const w = Math.max(blockSize, Math.round(Math.sqrt(area * aspectRatio) / blockSize) * blockSize);
  const h = Math.max(blockSize, Math.round(Math.sqrt(area / aspectRatio) / blockSize) * blockSize);
  return { w, h };
}

// Port of SizeSelector._renderAspectPreview (SD WebUI Mobile Plus
// size_selector.js), recoloured to this workspace's theme (base
// #F9F8FF, main #26183A, secondary #F96A6A): fills the background,
// draws the quarter guide lines, centres a rectangle of the given
// ratio, and writes the ratio label and the computed dimensions
// inside it. The caller passes ratioW/ratioH as NaN when there is
// nothing valid to preview (no selection, unparseable dimensions),
// in which case only the background and guides are drawn.
// Pinch zoom for a full-area image (the Preview, 画像加工 and
// Inpaint panes). Movement comes only from the pinch gesture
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
function useImageZoom(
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
    transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
    // Back to the identity view: the content fitted and
    // centered inside the CURRENT area (which is how the
    // double-tap reset behaves too).
    resetView: () => setView({ scale: 1, tx: 0, ty: 0 }),
  };
}

function drawAspectPreview(
  canvas: HTMLCanvasElement,
  ratioW: number,
  ratioH: number,
  ratioLabel: string,
  dimW: number | null,
  dimH: number | null,
): void {
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  if (cssW <= 0 || cssH <= 0) return;
  const scale = 2;
  canvas.width = Math.round(cssW * scale);
  canvas.height = Math.round(cssH * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(scale, scale);
  const W = cssW;
  const H = cssH;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#f9f8ff";
  ctx.fillRect(0, 0, W, H);
  const padding = Math.min(W, H) * 0.0625;
  const availW = W - padding * 2;
  const availH = H - padding * 2;
  ctx.strokeStyle = "#dcd6ec";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const gx = padding + (availW / 4) * i;
    const gy = padding + (availH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(gx, padding);
    ctx.lineTo(gx, H - padding);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(padding, gy);
    ctx.lineTo(W - padding, gy);
    ctx.stroke();
  }
  if (!Number.isFinite(ratioW) || !Number.isFinite(ratioH) || ratioW <= 0 || ratioH <= 0) {
    return;
  }
  const ratio = ratioW / ratioH;
  let rectW = availW;
  let rectH = rectW / ratio;
  if (rectH > availH) {
    rectH = availH;
    rectW = rectH * ratio;
  }
  const x = (W - rectW) / 2;
  const y = (H - rectH) / 2;
  ctx.fillStyle = "#fde3e3";
  ctx.fillRect(x, y, rectW, rectH);
  ctx.strokeStyle = "#f96a6a";
  ctx.lineWidth = 3;
  ctx.strokeRect(x, y, rectW, rectH);
  const unit = Math.min(W, H) / 512;
  ctx.fillStyle = "#26183a";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `bold ${Math.max(12, 28 * unit)}px sans-serif`;
  ctx.fillText(ratioLabel, W / 2, H / 2 - 18 * unit);
  if (dimW != null && dimH != null) {
    ctx.font = `${Math.max(11, 24 * unit)}px sans-serif`;
    ctx.fillText(`${dimW} x ${dimH}`, W / 2, H / 2 + 22 * unit);
  }
}


const MONO = "font-mono tabular-nums";

function isActive(job: Job): boolean {
  return job.status === "queued" || job.status === "running";
}

const PHASE_LABELS: Record<string, string> = {
  agent_starting: "エージェント起動中",
  connecting: "接続中",
  preparing: "準備中",
  generating: "画像生成中",
  saving: "保存中",
};

function phaseLabel(job: Job): string | null {
  if (job.phase == null) return null;
  return PHASE_LABELS[job.phase] ?? null;
}

function phaseSince(job: Job): string {
  return job.phaseUpdatedAt ?? job.createdAt;
}

function statusLabel(job: Job): string {
  switch (job.status) {
    case "queued":
      return "キュー待ち";
    case "running":
      return "生成中";
    case "completed":
      return "完了";
    case "failed": {
      const p = phaseLabel(job);
      return p ? `失敗（${p}）` : "失敗";
    }
  }
}

// Short phase names for the generate button's status label (the
// history rows keep the long PHASE_LABELS wording).
// The generate button's own phase wording (keim
// 2026-12-09): shorter than PHASE_LABELS, which the file
// list rows keep.
const BUTTON_PHASE_LABELS: Record<string, string> = {
  agent_starting: "起動中",
  connecting: "接続中",
  preparing: "準備中",
  generating: "生成中",
  saving: "保存中",
};

const PHASE_SHORT: Record<string, string> = {
  agent_starting: "起動",
  connecting: "接続",
  preparing: "準備",
  generating: "生成",
  saving: "保存",
};

function fmtElapsed(fromIso: string, now: number): string {
  const sec = Math.max(0, Math.floor((now - new Date(fromIso).getTime()) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}


// Display JPEG for an upload-library record (max 1280px on the
// long edge, the same scale as a generation job's display JPEG),
// generated client-side at upload time and stored beside the
// original in blob storage so the upload lists and the Editor's
// side preview column can thumbnail from a small file. Returns
// the JPEG bytes as base64, or null when the image cannot be
// decoded / encoded here — the upload then simply stores no
// display version and thumbnails from the original.
async function fileToDisplayJpegBase64(file: File): Promise<string | null> {
  try {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
        const el = new Image();
        el.onload = () => resolveImg(el);
        el.onerror = () => rejectImg(new Error("image decode failed"));
        el.src = url;
      });
      const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
      if (longEdge === 0) return null;
      const scale = Math.min(1, 1280 / longEdge);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const cx = canvas.getContext("2d");
      if (!cx) return null;
      cx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolveBlob) =>
        canvas.toBlob(resolveBlob, "image/jpeg", 0.85),
      );
      if (!blob) return null;
      const buf = await blob.arrayBuffer();
      return bytesToBase64(new Uint8Array(buf));
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

// Display text for a job record's model field: records carry
// the generation template's title, shown as-is.
function modelLabel(key: string | null): string {
  return key ?? "";
}

// --- Word prediction (port of SD WebUI Mobile Plus CandidateOperations) ---
// dictionary[word][contextWord] = score (symmetric co-occurrence), plus
// the special "__first__" key holding scores for prompt-leading words.
type WordDictionary = Record<string, Record<string, number>>;
type Candidate = {
  word: string;
  score: number;
  tagDict?: boolean;
  via?: string;
  // Registered snippet (keim 2026-12-20): shown ahead of the
  // prediction candidates with a light-gray background.
  snippet?: boolean;
};

// Port of UIController._matchWordAtPosition: finds the word token at
// `position` in `text`; directionFlag -1 searches backwards (the token
// ending at or before the position).
function matchWordAtPosition(
  text: string,
  position: number,
  directionFlag = 0,
): { start: number; end: number } | null {
  const re = /[^\s,():{}\[\]<>\/]+|:\s*[\d.]+/g;
  let prevStart = 0;
  let prevEnd = 0;
  const pos = Math.max(0, Math.min(position + directionFlag, text.length));
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (pos <= end) {
      if (start <= pos) return { start, end };
      if (directionFlag < 0) return { start: prevStart, end: prevEnd };
      if (directionFlag > 0) return { start, end };
      return null;
    }
    prevStart = start;
    prevEnd = end;
  }
  return directionFlag < 0 ? { start: prevStart, end: prevEnd } : null;
}

// --- Text snippets (port of SD WebUI Mobile Plus TextSelector) ---
// Flexible prompt matching: separator spelling (commas / whitespace)
// is normalized away, and a ":n" emphasis weight inside the snippet
// matches whether the prompt carries it or not. Ports of
// TextSelector._escapeRegExp / _buildFlexibleSearchPattern /
// _buildPromptTextRegex / _findPromptTextMatch.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildFlexibleSearchPattern(text: string): string {
  return text
    .split(/(__SSPP_OPTIONAL_EMPHASIS__|[,\s]+)/)
    .filter((part) => part !== "")
    .map((part) => {
      if (part === "__SSPP_OPTIONAL_EMPHASIS__") return "(?:\\s*:\\s*[\\d.]+)?";
      return /[ ,\s]+/.test(part) ? "[,\\s]+" : escapeRegExp(part);
    })
    .join("");
}

function buildPromptTextRegex(text: string): RegExp | null {
  const trimmedText = (text || "").trim();
  if (trimmedText === "") return null;
  const pattern = buildFlexibleSearchPattern(
    trimmedText.replace(/:\s*[\d.]+(?=\s*[)>])/g, "__SSPP_OPTIONAL_EMPHASIS__"),
  );
  return new RegExp(pattern);
}

function findPromptTextMatch(
  promptValue: string,
  text: string,
): RegExpExecArray | null {
  const searchPattern = buildPromptTextRegex(text);
  if (!searchPattern) return null;
  return searchPattern.exec(promptValue);
}

// --- Workspace state backup / restore ---
// The form's current values are backed up to the DB as two JSON
// payloads in one record: a settings bundle and a prompt snapshot
// (prompt text + extra negative). The settings bundle (v2,
// 2026-11-24) is the generation-template list: { version: 2,
// activeTitle, templates: [TemplateRecord] }, where a record's
// settings are one SettingsSnapshot. Switching templates restores
// that template's last-used record (its defaults on first use).
// At startup the saved values, when present and valid, override
// the defaults field by field. v1 saves (the per-model bundle,
// or a legacy flat snapshot with a model field) are migrated by
// parseTemplatesBundle.
type SettingsSnapshot = {
  promptTemplate: string;
  // The art-style prompt template （画風テンプレート,
  // 2026-12-12), composed after the positive prompt.
  stylePromptTemplate: string;
  templateValues: Record<string, TemplateValue>;
  sizeKey: string | null;
  width: string;
  height: string;
  pixelSize: number | null;
  blockSize: string;
  // The seed is one unified value (2026-11-27): the field's
  // current value plus a pin. Unpinned generation sends -1
  // (random); pinned generation adopts the field's value.
  seed: string;
  seedPinned: boolean;
  steps: string;
  cfg: string;
  sampler: string;
  scheduler: string;
  img2imgChecked: boolean;
  denoisingStrength: string;
  resizeMode: number;
  maskMode: string;
  maskBlur: string;
  brushSize: string;
  penTool: string;
  // The payload's formerly fixed values, now specifiable from
  // the Parameter pane's 詳細設定 (payload-passthrough follow-up):
  // override_settings_restore_afterwards (default false) and the
  // inpaint trio (fill / full-res / full-res padding).
  // include_init_images stays a fixed false in the composition —
  // no control is offered for it (2026-11-23).
  restoreAfterwards: boolean;
  inpaintingFill: number;
  inpaintFullRes: boolean;
  inpaintFullResPadding: string;
};

type PromptSnapshot = {
  prompt: string;
  negativePrompt: string;
  extraNegativePrompt: string;
};

// Canonical snapshot constructor: fixes the key order so the JSON of
// a restored snapshot string-matches the JSON of the live form state
// built the same way (the dirty checks compare serialized strings).
function settingsSnapshotOf(v: SettingsSnapshot): SettingsSnapshot {
  return {
    promptTemplate: v.promptTemplate,
    stylePromptTemplate: v.stylePromptTemplate,
    templateValues: Object.fromEntries(
      Object.entries(v.templateValues).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ),
    sizeKey: v.sizeKey,
    width: v.width,
    height: v.height,
    pixelSize: v.pixelSize,
    blockSize: v.blockSize,
    seed: v.seed,
    seedPinned: v.seedPinned,
    steps: v.steps,
    cfg: v.cfg,
    sampler: v.sampler,
    scheduler: v.scheduler,
    img2imgChecked: v.img2imgChecked,
    denoisingStrength: v.denoisingStrength,
    resizeMode: v.resizeMode,
    maskMode: v.maskMode,
    maskBlur: v.maskBlur,
    brushSize: v.brushSize,
    penTool: v.penTool,
    restoreAfterwards: v.restoreAfterwards,
    inpaintingFill: v.inpaintingFill,
    inpaintFullRes: v.inpaintFullRes,
    inpaintFullResPadding: v.inpaintFullResPadding,
  };
}

function parseJsonRecord(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to empty record
  }
  return {};
}

function savedString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

// Merges a saved settings record over the current values: each field
// is taken from the save only when present and valid, otherwise the
// current value (the form default at startup) is kept.
function restoredRecord(
  saved: Record<string, unknown>,
  base: SettingsSnapshot,
): SettingsSnapshot {
  const next = { ...base };
  if (typeof saved.promptTemplate === "string") {
    next.promptTemplate = saved.promptTemplate;
  }
  if (typeof saved.stylePromptTemplate === "string") {
    next.stylePromptTemplate = saved.stylePromptTemplate;
  }
  if (
    saved.templateValues &&
    typeof saved.templateValues === "object" &&
    !Array.isArray(saved.templateValues)
  ) {
    const tv: Record<string, TemplateValue> = {};
    for (const [k, val] of Object.entries(
      saved.templateValues as Record<string, unknown>,
    )) {
      if (typeof val === "number" && Number.isFinite(val)) tv[k] = val;
      else if (typeof val === "string") tv[k] = val;
      else if (
        Array.isArray(val) &&
        val.every((x) => typeof x === "string")
      ) {
        tv[k] = [...val];
      }
    }
    next.templateValues = tv;
  }
  if (
    typeof saved.sizeKey === "string" &&
    SIZE_PRESETS.some((p) => p.key === saved.sizeKey)
  ) {
    next.sizeKey = saved.sizeKey;
  } else if (saved.sizeKey === null || saved.sizeKey === "custom") {
    // No aspect selection. ("custom" is what older saves stored for
    // hand-edited dimensions, back when they were a FREE selection.)
    next.sizeKey = null;
  }
  const w = savedString(saved.width);
  if (w != null) next.width = w;
  const h = savedString(saved.height);
  if (h != null) next.height = h;
  if (
    typeof saved.pixelSize === "number" &&
    PIXEL_SIZES.includes(saved.pixelSize)
  ) {
    next.pixelSize = saved.pixelSize;
  } else if (
    typeof saved.pixelSize === "string" &&
    PIXEL_SIZES.includes(Number(saved.pixelSize))
  ) {
    next.pixelSize = Number(saved.pixelSize);
  } else if (saved.pixelSize === null) {
    // No pixel-count selection (dimensions were hand-edited).
    next.pixelSize = null;
  }
  const bs = savedString(saved.blockSize);
  if (bs != null) next.blockSize = bs;
  const seedVal = savedString(saved.seed);
  if (seedVal != null) next.seed = seedVal;
  if (typeof saved.seedPinned === "boolean") {
    next.seedPinned = saved.seedPinned;
  }
  if (seedVal == null && typeof saved.seedMode === "string") {
    // Legacy seedMode/seedText saves (before the 2026-11-27
    // unification): fixed and reuse become a pinned seed holding
    // the stored text; random becomes an unpinned -1.
    const legacyText = savedString(saved.seedText);
    if (saved.seedMode === "fixed" || saved.seedMode === "reuse") {
      next.seedPinned = true;
      if (legacyText != null) next.seed = legacyText;
    } else if (saved.seedMode === "random") {
      next.seedPinned = false;
      next.seed = "-1";
    }
  }
  const steps = savedString(saved.steps);
  if (steps != null) next.steps = steps;
  const cfg = savedString(saved.cfg);
  if (cfg != null) next.cfg = cfg;
  if (typeof saved.sampler === "string" && saved.sampler !== "") {
    next.sampler = saved.sampler;
  }
  if (typeof saved.scheduler === "string" && saved.scheduler !== "") {
    next.scheduler = saved.scheduler;
  }
  if (typeof saved.img2imgChecked === "boolean") {
    next.img2imgChecked = saved.img2imgChecked;
  }
  const dn = savedString(saved.denoisingStrength);
  if (dn != null) next.denoisingStrength = dn;
  if (
    saved.resizeMode === 0 || saved.resizeMode === 1 ||
    saved.resizeMode === 2 || saved.resizeMode === 3
  ) {
    next.resizeMode = saved.resizeMode;
  }
  // Legacy saves stored the denoise under editorDenoise.
  if (dn == null) {
    const legacyDn = savedString(saved.editorDenoise);
    if (legacyDn != null) next.denoisingStrength = legacyDn;
  }
  if (saved.maskMode === "masked" || saved.maskMode === "not masked") {
    next.maskMode = saved.maskMode;
  }
  const mb = savedString(saved.maskBlur);
  if (mb != null) next.maskBlur = mb;
  const brushSaved = savedString(saved.brushSize);
  if (brushSaved != null) {
    const n = Number(brushSaved);
    if (Number.isFinite(n) && n >= 1 && n <= 250) next.brushSize = brushSaved;
  }
  if (saved.penTool === "pen" || saved.penTool === "eraser") {
    next.penTool = saved.penTool;
  }
  if (typeof saved.restoreAfterwards === "boolean") {
    next.restoreAfterwards = saved.restoreAfterwards;
  }
  if (
    saved.inpaintingFill === 0 || saved.inpaintingFill === 1 ||
    saved.inpaintingFill === 2 || saved.inpaintingFill === 3
  ) {
    next.inpaintingFill = saved.inpaintingFill;
  }
  if (typeof saved.inpaintFullRes === "boolean") {
    next.inpaintFullRes = saved.inpaintFullRes;
  }
  const frp = savedString(saved.inpaintFullResPadding);
  if (frp != null) {
    const n = Number(frp);
    if (Number.isInteger(n) && n >= 0 && n <= 256) {
      next.inpaintFullResPadding = frp;
    }
  }
  return settingsSnapshotOf(next);
}


// The common default template: one set of defaults for every
// model, used for a fresh install's single template and by
// the Parameter pane's reset button. The image size / seed /
// mode fields in it are the app-wide initial values (they are
// not template parameters; they only seed the form on a fresh
// install's full apply). Its model is empty: the first
// checkpoint of the live list is adopted once it loads.

function commonDefaultSettings(): SettingsSnapshot {
  return settingsSnapshotOf({
    promptTemplate: "%prompt%",
    stylePromptTemplate: "",
    templateValues: {},
    sizeKey: "3:4",
    width: "1088",
    height: "1472",
    pixelSize: DEFAULT_PIXEL_SIZE,
    blockSize: DEFAULT_BLOCK_SIZE,
    seed: "-1",
    seedPinned: false,
    steps: "20",
    cfg: "6",
    sampler: "DPM++ 2M",
    scheduler: "Karras",
    img2imgChecked: false,
    denoisingStrength: "0.5",
    resizeMode: 0,
    maskMode: "not masked",
    maskBlur: "5",
    brushSize: "50",
    penTool: "pen",
    restoreAfterwards: false,
    inpaintingFill: 1,
    inpaintFullRes: false,
    inpaintFullResPadding: "32",
  });
}

function defaultTemplate(): TemplateRecord {
  return {
    title: "テンプレート",
    model: "",
    negativePrompt: "",
    settings: commonDefaultSettings(),
  };
}


// The canonical saved-settings JSON (v2): the template list with
// the active template's title. Fixed key order so the dirty
// checks compare stable strings.
function templateRecordJson(t: TemplateRecord): Record<string, unknown> {
  return {
    title: t.title,
    model: t.model,
    negativePrompt: t.negativePrompt,
    ...(t.additionalModules && t.additionalModules.length > 0
      ? { additionalModules: t.additionalModules }
      : {}),
    settings: settingsSnapshotOf(t.settings),
  };
}

function templatesBundleJson(
  activeTitle: string,
  templates: TemplateRecord[],
): string {
  return JSON.stringify({
    version: 2,
    activeTitle,
    templates: templates.map(templateRecordJson),
  });
}

// Parses the saved settings into the template list (v2 format
// only; older formats are not migrated, so a save that does not
// parse reads as a fresh install). Missing settings fields are
// filled from the common defaults.
function parseTemplatesBundle(
  saved: Record<string, unknown>,
): { activeTitle: string; templates: TemplateRecord[] } | null {
  if (Object.keys(saved).length === 0) return null;
  if (saved.version !== 2 || !Array.isArray(saved.templates)) return null;
  const templates: TemplateRecord[] = [];
  const seen = new Set<string>();
  for (const raw of saved.templates) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const title = typeof e.title === "string" ? e.title : "";
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const base = commonDefaultSettings();
    const settings =
      e.settings && typeof e.settings === "object" && !Array.isArray(e.settings)
        ? restoredRecord(e.settings as Record<string, unknown>, base)
        : base;
    let additionalModules: string[] | undefined;
    if (Array.isArray(e.additionalModules)) {
      const mods = e.additionalModules.filter(
        (m): m is string => typeof m === "string" && m !== "",
      );
      if (mods.length > 0) additionalModules = mods;
    }
    templates.push({
      title,
      model: typeof e.model === "string" ? e.model : "",
      negativePrompt:
        typeof e.negativePrompt === "string" ? e.negativePrompt : "",
      ...(additionalModules ? { additionalModules } : {}),
      settings,
    });
  }
  if (templates.length === 0) return null;
  const activeTitle =
    typeof saved.activeTitle === "string" &&
    templates.some((t) => t.title === saved.activeTitle)
      ? saved.activeTitle
      : templates[0]!.title;
  return { activeTitle, templates };
}

function restoredPrompt(
  saved: Record<string, unknown>,
  current: PromptSnapshot,
): PromptSnapshot {
  return {
    prompt: typeof saved.prompt === "string" ? saved.prompt : current.prompt,
    negativePrompt:
      typeof saved.negativePrompt === "string"
        ? saved.negativePrompt
        : current.negativePrompt,
    extraNegativePrompt:
      typeof saved.extraNegativePrompt === "string"
        ? saved.extraNegativePrompt
        : current.extraNegativePrompt,
  };
}

export function App() {
  const queryClient = useQueryClient();
  const jobsQuery = useQuery({
    queryKey: ["jobs"],
    queryFn: () => withPollTimeout(api.listJobs({})),
  });
  // Saved images (the History pane's 「保存」 tab): copies of
  // generation results stored under "{counter}-{seed}" names,
  // independent of the jobs list above.
  const savedQuery = useQuery({
    queryKey: ["savedImages"],
    queryFn: () => api.listSavedImages({}),
  });
  const savedImages = useMemo(
    () => savedQuery.data?.saved ?? [],
    [savedQuery.data],
  );
  // Downloaded copies (the History pane's 「ダウンロード」
  // tab): a temporary store of everything the user has
  // downloaded, pruned server-side after a week.
  const downloadedQuery = useQuery({
    queryKey: ["downloaded"],
    queryFn: () => api.listDownloaded({}),
  });
  const downloadedItems = useMemo(
    () => downloadedQuery.data?.items ?? [],
    [downloadedQuery.data],
  );
  const trashQuery = useQuery({
    queryKey: ["trash"],
    queryFn: () => api.listTrash({}),
  });
  const trashItems = useMemo(
    () => trashQuery.data?.items ?? [],
    [trashQuery.data],
  );
  // Generation prompt history (keim 2026-12-20): prompt +
  // thumbnail copy only, recorded server-side at generation
  // start when the prompt changed.
  const promptHistoryQuery = useQuery({
    queryKey: ["promptHistory"],
    queryFn: () => api.listPromptHistory({}),
  });
  const promptHistoryItems = useMemo(
    () => promptHistoryQuery.data?.items ?? [],
    [promptHistoryQuery.data],
  );
  // Upload library (the History pane's 「アップロード」 tab, and
  // half of the Editor side preview column's merged list): one
  // record per uploaded image, accumulated server-side.
  const uploadsQuery = useQuery({
    queryKey: ["uploadImages"],
    queryFn: () => api.listUploadImages({}),
  });
  const uploadImages = useMemo(
    () => uploadsQuery.data?.uploads ?? [],
    [uploadsQuery.data],
  );
  const jobs = useMemo(() => jobsQuery.data?.jobs ?? [], [jobsQuery.data]);
  const hasActive = jobs.some(isActive);

  // Polling self-recovery state (see the POLL_* constants above):
  // pollEpoch is the watchdog's restart lever — bumping it tears
  // both polling loops down and rebuilds them; lastPollSuccessRef
  // is stamped by every successful jobs fetch and every successful
  // pollGenerationJob response; pollNowRef exposes the current
  // pollGenerationJob sweep to the visibility handler;
  // hasActiveRef mirrors hasActive for that handler.
  const [pollEpoch, setPollEpoch] = useState(0);
  const lastPollSuccessRef = useRef(Date.now());
  const pollNowRef = useRef<(() => void) | null>(null);
  const hasActiveRef = useRef(false);
  useEffect(() => {
    hasActiveRef.current = hasActive;
    // A job becoming active starts a fresh staleness window, so
    // the watchdog never fires on a job that just started.
    if (hasActive) lastPollSuccessRef.current = Date.now();
  }, [hasActive]);
  useEffect(() => {
    if (jobsQuery.dataUpdatedAt > 0) {
      lastPollSuccessRef.current = Date.now();
    }
  }, [jobsQuery.dataUpdatedAt]);

  // Poll while any job is in flight.
  useEffect(() => {
    if (!hasActive) return;
    const t = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
    }, 3000);
    return () => clearInterval(t);
  }, [hasActive, queryClient, pollEpoch]);

  // Watchdog: while jobs are active, if no poll has succeeded for
  // POLL_STALE_MS the loops are assumed wedged (a hung request, a
  // background-frozen timer) and are rebuilt — bumping pollEpoch
  // recreates both intervals, the poll effect polls immediately on
  // rebuild, and the list is refetched at once.
  useEffect(() => {
    if (!hasActive) return;
    const t = setInterval(() => {
      if (Date.now() - lastPollSuccessRef.current > POLL_STALE_MS) {
        lastPollSuccessRef.current = Date.now();
        setPollEpoch((e) => e + 1);
        void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      }
    }, 5000);
    return () => clearInterval(t);
  }, [hasActive, queryClient]);

  // Returning to the foreground reconciles at once instead of
  // waiting for the next tick: a backgrounded WebView throttles or
  // freezes its timers, so the first poll after a return is the
  // one that recovers a job that finished while the app was away.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (!hasActiveRef.current) return;
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      pollNowRef.current?.();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () =>
      document.removeEventListener("visibilitychange", onVisibility);
  }, [queryClient]);

  // Download recovery (2026-11-21): after a download the phone's
  // WebView may hand focus to a system download UI and back; if
  // anything in the client wedged in between, the lists must not
  // stay stale. Every download settles through reconcileAfterDownload
  // (DownloadButton's onSettled), and returning to the foreground
  // or regaining window focus reconciles the same way — refetching
  // the image lists is cheap and idempotent, so a download can
  // never leave the UI needing a reload to operate again.
  const reconcileAfterDownload = () => {
    void queryClient.invalidateQueries({ queryKey: ["jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["savedImages"] });
    void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
  };
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      reconcileAfterDownload();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
    // reconcileAfterDownload only touches queryClient (stable);
    // the first-render closure stays valid for the component's
    // lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 1-second ticker for elapsed-time readouts.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActive) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasActive]);

  // Only generation jobs are surfaced anywhere in the UI now; check jobs
  // are no longer created from this screen and never shown.
  const genJobs = useMemo(() => jobs.filter((j) => j.kind === "generate"), [jobs]);

  const lastSeed = useMemo(() => {
    const done = genJobs.find(
      (j) => j.status === "completed" && j.resultSeed != null,
    );
    return done?.resultSeed ?? null;
  }, [genJobs]);

  const activeJobs = useMemo(() => genJobs.filter(isActive), [genJobs]);
  const latestGen = useMemo(() => genJobs[0] ?? null, [genJobs]);
  const history = genJobs;

  // Merged preview list for the Editor's side column: generation
  // outputs (completed jobs with a display image) and upload
  // library records, interleaved by time, newest first. Saved
  // images are NOT part of this list (they are copies of outputs).
  // Tapping either kind sets it as the Editor's current image —
  // a user selection, which also switches the generation mode
  // to the i2i/inpaint side. This merged order is also the basis
  // for the Editor image-area delete's "load the next image"
  // behaviour (§12.18, extended to the merged list) — that
  // automatic load, unlike a tap, does not switch the mode.
  type MergedPreviewItem =
    | { kind: "job"; job: Job; time: number }
    | { kind: "upload"; upload: UploadImage; time: number };
  const mergedPreview = useMemo<MergedPreviewItem[]>(() => {
    const items: MergedPreviewItem[] = [];
    for (const j of history) {
      if (j.status === "completed" && j.displayUrl) {
        items.push({ kind: "job", job: j, time: new Date(j.createdAt).getTime() });
      }
    }
    for (const u of uploadImages) {
      if (u.displayUrl ?? u.imageUrl) {
        items.push({ kind: "upload", upload: u, time: new Date(u.createdAt).getTime() });
      }
    }
    items.sort((a, b) => b.time - a.time);
    return items;
  }, [history, uploadImages]);

  // Baseline for the completion watcher further below: the first
  // jobs payload only RECORDS the newest completed job's id, so a
  // completion that predates this session (e.g. the page was
  // reloaded after it finished) is not mistaken for a fresh
  // in-session completion. Declared before the watcher so it runs
  // first within the same commit.
  const latestCompletedIdRef = useRef<number | null>(null);
  const completionBaselineRef = useRef(false);
  useEffect(() => {
    if (completionBaselineRef.current) return;
    if (!jobsQuery.data) return;
    completionBaselineRef.current = true;
    const latest = genJobs[0];
    if (latest && latest.status === "completed") {
      latestCompletedIdRef.current = latest.id;
    }
  }, [jobsQuery.data, genJobs]);

  // Generation jobs run detached on the host with no worker to write
  // their result back: the client polls pollGenerationJob, which
  // checks the run on the host, advances the display phase, and
  // completes/fails the job server-side.
  const activeDirectIds = useMemo(
    () => genJobs.filter((j) => isActive(j)).map((j) => j.id),
    [genJobs],
  );
  const activeDirectKey = activeDirectIds.join(",");
  // Live sampling progress piggybacked on the poll response
  // (display-only, never persisted), as a per-job display state
  // machine. the server's raw counters cannot be shown as-is: during
  // preparation (model load, init-image encode) sampling_step sits
  // at 0 while sampling_steps still holds the payload steps, an
  // img2img total then switches mid-run to the denoise-adjusted
  // real count, and once sampling finishes the server falls back to idle
  // and the readings stop. So:
  // - `started` flips only when sampling is observably under way
  //   (a poll returns step >= 1 or fraction > 0); before that the
  //   label shows no step counts at all.
  // - `total` is fixed from the sampling_steps of that first
  //   started reading and never changes afterwards (null when that
  //   reading carried no usable total — the label then falls back
  //   to the job's own steps setting).
  // - `done` flips when, after the start, a poll brings back no
  //   progress (idle state or a failed read): sampling is treated
  //   as complete and the label shows (total/total) instead of
  //   freezing at an intermediate count. A later live reading
  //   clears it again — fresh counters win over the inference.
  const [liveProgress, setLiveProgress] = useState<
    Record<
      number,
      { started: boolean; total: number | null; step: number; done: boolean }
    >
  >({});
  useEffect(() => {
    if (activeDirectKey === "") return;
    const ids = activeDirectKey.split(",").map((s) => Number(s));
    const poll = () => {
      for (const id of ids) {
        void withPollTimeout(api.pollGenerationJob({ jobId: id }))
          .then((res) => {
            lastPollSuccessRef.current = Date.now();
            const progress = res.progress;
            setLiveProgress((prev) => {
              const cur = prev[id] ?? {
                started: false,
                total: null,
                step: 0,
                done: false,
              };
              if (progress) {
                const samplingNow =
                  progress.step >= 1 ||
                  (progress.fraction != null && progress.fraction > 0);
                if (!samplingNow) {
                  // Pre-sampling reading (or a stale zeroed one
                  // after the start): nothing displayable changes.
                  return prev;
                }
                const total = cur.started
                  ? cur.total
                  : progress.steps != null && progress.steps > 0
                    ? progress.steps
                    : null;
                if (
                  cur.started &&
                  !cur.done &&
                  cur.total === total &&
                  cur.step === progress.step
                ) {
                  return prev;
                }
                return {
                  ...prev,
                  [id]: {
                    started: true,
                    total,
                    step: progress.step,
                    done: false,
                  },
                };
              }
              // No progress on this poll: after sampling has
              // started that means it has finished (the server went
              // idle) or the read failed — either way the display
              // completes the count instead of freezing mid-way.
              // Before the start it means nothing yet.
              if (cur.started && !cur.done) {
                return { ...prev, [id]: { ...cur, done: true } };
              }
              return prev;
            });
            void queryClient.invalidateQueries({ queryKey: ["jobs"] });
          })
          .catch(() => {
            // A failed (or timed-out) poll is retried on the next
            // interval tick; if failures persist, the watchdog
            // above rebuilds this loop.
          });
      }
    };
    pollNowRef.current = poll;
    poll();
    const t = setInterval(poll, 4000);
    return () => {
      clearInterval(t);
      if (pollNowRef.current === poll) pollNowRef.current = null;
    };
  }, [activeDirectKey, queryClient, pollEpoch]);

  // --- word prediction dictionary (loaded once at startup, kept in memory) ---
  const dictQuery = useQuery({
    queryKey: ["wordDictionary"],
    queryFn: () => api.getWordDictionary({}),
  });
  const dictionary = useMemo<WordDictionary>(() => {
    if (!dictQuery.data) return {};
    try {
      const parsed: unknown = JSON.parse(dictQuery.data.dictionary);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as WordDictionary;
      }
    } catch {
      // fall through to empty dictionary
    }
    return {};
  }, [dictQuery.data]);

  // --- text snippets (loaded at startup from the DB, kept via query) ---
  const snippetsQuery = useQuery({
    queryKey: ["textSnippets"],
    queryFn: () => api.getTextSnippets({}),
  });
  // Snippets carry a category (cat.1-cat.4, keim 2026-12-16);
  // legacy plain-string entries land in cat.1.
  const snippets = useMemo<Array<{ text: string; cat: number }>>(() => {
    if (!snippetsQuery.data) return [];
    try {
      const parsed: unknown = JSON.parse(snippetsQuery.data.snippets);
      if (Array.isArray(parsed)) {
        return parsed.flatMap((entry) => {
          if (typeof entry === "string") return [{ text: entry, cat: 1 }];
          if (
            entry &&
            typeof entry === "object" &&
            typeof (entry as { text?: unknown }).text === "string"
          ) {
            const cat = (entry as { cat?: unknown }).cat;
            return [{
              text: (entry as { text: string }).text,
              cat: typeof cat === "number" && cat >= 1 && cat <= 4 ? cat : 1,
            }];
          }
          return [];
        });
      }
    } catch {
      // fall through to empty list
    }
    return [];
  }, [snippetsQuery.data]);

  // Inline snippet editor: null = closed; index null = adding a new
  // snippet, otherwise editing snippets[index].
  const [snippetEdit, setSnippetEdit] = useState<{
    index: number | null;
    value: string;
  } | null>(null);
  const [snippetEditError, setSnippetEditError] = useState<string | null>(null);
  const [snippetPopupOpen, setSnippetPopupOpen] = useState(false);
  const [snippetTab, setSnippetTab] = useState<number | "lora">(1);
  const lorasQuery = useQuery({
    queryKey: ["sdLoras"],
    queryFn: () => fetchSdLoras(),
    enabled: snippetPopupOpen,
  });
  const [sizePopupOpen, setSizePopupOpen] = useState(false);
  const sizePopupRef = useRef<HTMLDivElement | null>(null);
  const sizeToggleRef = useRef<HTMLButtonElement | null>(null);

  // Size popup dismissal: a pointer-down anywhere outside the popup
  // panel closes it — not only taps on the size toggle button. The
  // toggle itself is excluded so its own click handler can toggle,
  // and the panel is excluded so interacting with the size controls
  // never closes it.
  useEffect(() => {
    if (!sizePopupOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (sizePopupRef.current?.contains(target)) return;
      if (sizeToggleRef.current?.contains(target)) return;
      setSizePopupOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [sizePopupOpen]);

  function closeSnippetPopup() {
    setSnippetPopupOpen(false);
    setSnippetEdit(null);
    setSnippetEditError(null);
    // Return focus to the prompt textarea: closing the popup (× or
    // backdrop tap) must land the user back in the prompt with the
    // focused layout (auxiliary panel) intact, exactly as if the
    // popup had never taken focus. focusPrompt re-focuses the
    // textarea (its onFocus restores promptFocused) and restores
    // the selection the panel operations last left behind.
    focusPrompt(selStart, selEnd);
  }

  const saveSnippets = useMutation({
    mutationFn: (list: Array<{ text: string; cat: number }>) => api.saveTextSnippets({ snippets: list }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["textSnippets"] });
    },
  });

  // Persists a new snippet list: update the query cache immediately so
  // the chips reflect the change, then save the whole list to the DB.
  function persistSnippets(list: Array<{ text: string; cat: number }>) {
    queryClient.setQueryData(["textSnippets"], {
      snippets: JSON.stringify(list),
    });
    saveSnippets.mutate(list);
  }

  // Port of TextSelector.addText: trims, ignores empty input and exact
  // duplicates, otherwise appends to the list.
  function addSnippet(text: string, cat: number) {
    const trimmed = (text || "").trim();
    if (trimmed === "") return;
    if (snippets.some((entry) => entry.text === trimmed && entry.cat === cat)) return;
    persistSnippets([...snippets, { text: trimmed, cat }]);
  }

  // Port of TextSelector.updateTextAt: trims; empty input deletes the
  // snippet at index, otherwise replaces it.
  function updateSnippetAt(index: number, text: string) {
    if (index < 0 || index >= snippets.length) return;
    const trimmed = (text || "").trim();
    const next = [...snippets];
    if (trimmed === "") {
      next.splice(index, 1);
    } else {
      next[index] = { text: trimmed, cat: next[index]?.cat ?? 1 };
    }
    persistSnippets(next);
  }

  function saveSnippetEdit() {
    if (!snippetEdit) return;
    if (snippetEdit.index == null && snippetEdit.value.trim() === "") {
      setSnippetEditError("定型文を入力してください。");
      return;
    }
    setSnippetEditError(null);
    if (snippetEdit.index == null) {
      addSnippet(snippetEdit.value, snippetTab === "lora" ? 1 : snippetTab);
    } else {
      updateSnippetAt(snippetEdit.index, snippetEdit.value);
    }
    setSnippetEdit(null);
  }

  // Port of TextSelector._onSelectText (toggle): when the snippet is
  // already in the prompt (flexible match), remove that part; when it
  // is not, insert it at the cursor, adding a leading space unless the
  // preceding character is already a space. Main prompt textarea only.
  function onToggleSnippet(text: string) {
    if (text === "") return;
    const matched = findPromptTextMatch(activeText, text);
    if (matched) {
      const matchStart = matched.index;
      const matchEnd = matchStart + (matched[0]?.length ?? 0);
      const next = activeText.slice(0, matchStart) + activeText.slice(matchEnd);
      setActiveText(next);
      recordHistory(next);
      focusPrompt(matchStart, matchStart);
      return;
    }
    const start = selStart;
    const end = selEnd;
    const needsLeadingSpace = start > 0 && activeText[start - 1] !== " ";
    const insertText = `${needsLeadingSpace ? " " : ""}${text}`;
    const next = activeText.slice(0, start) + insertText + activeText.slice(end);
    setActiveText(next);
    recordHistory(next);
    const caret = start + insertText.length;
    focusPrompt(caret, caret);
  }

  // --- pane state ---
  const [tab, setTab] = useState<PaneKey>("editor");
  // Pane navigation is mirrored into the browser history
  // (keim 2026-12-08): every pane switch pushes an entry,
  // and the Android back button (popstate) walks the pane
  // stack back. In-app back buttons call history.back()
  // so the two can never disagree. This flag marks a
  // switch that came FROM popstate (it must not push).
  const historyPopRef = useRef(false);
  // The detail pane's target (keim 2026-12-08).
  const [detailSel, setDetailSel] = useState<{
    kind: "job" | "upload" | "saved";
    id: number;
  } | null>(null);
  // The same target as a ref, so switchTab can store it
  // in the history entry synchronously at open time.
  const detailSelRef = useRef<{
    kind: "job" | "upload" | "saved";
    id: number;
  } | null>(null);
  // Editor side-column (thumbnail area) long-press: a 500ms
  // press that stays within 10px navigates to the list pane.
  // The fired flag swallows the click the press would
  // otherwise deliver to the thumbnail underneath (it expires
  // on its own — on devices where a long-press delivers no
  // click at all, the flag must not eat the next real tap).
  const sideLongPressTimerRef = useRef<number | null>(null);
  const sideLongPressStartRef = useRef<{ x: number; y: number } | null>(null);
  // The kind of file under the side-column long-press
  // (null = blank space): the list pane opens on the
  // matching tab for a file, and keeps its current tab
  // for blank space.
  const sideLongPressKindRef = useRef<"job" | "upload" | null>(null);
  const sideLongPressFiredRef = useRef(false);
  // Set when the side column's long-press navigates to the
  // list pane: the finger is still down, and its eventual
  // pointerup lands on the list pane, where it could start
  // a text selection or poke a row (keim 2026-12-08). A
  // document-level capture listener consumes that one
  // pointerup.
  const suppressPointerUpRef = useRef(false);
  useEffect(() => {
    const consume = (e: PointerEvent) => {
      if (!suppressPointerUpRef.current) return;
      suppressPointerUpRef.current = false;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("pointerup", consume, true);
    document.addEventListener("pointercancel", consume, true);
    return () => {
      document.removeEventListener("pointerup", consume, true);
      document.removeEventListener("pointercancel", consume, true);
    };
  }, []);
  const cancelSideLongPress = () => {
    if (sideLongPressTimerRef.current != null) {
      window.clearTimeout(sideLongPressTimerRef.current);
      sideLongPressTimerRef.current = null;
    }
    sideLongPressStartRef.current = null;
    sideLongPressKindRef.current = null;
  };
  const [promptFocused, setPromptFocused] = useState(false);
  const [editorPopup, setEditorPopup] = useState<
    "model" | "style" | "denoise" | "resize" | null
  >(null);

  // Editor / Inpaint popup dismissal (same general rule as the
  // size popup): a pointer-down outside the parameter panel area
  // (panel + its upward popup) closes the open popup; taps on the
  // panel's own toggle buttons are inside the area, so their click
  // handlers toggle normally.
  useEffect(() => {
    if (editorPopup == null) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('[data-popup-area="true"]')) return;
      setEditorPopup(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [editorPopup]);

  // --- Editor / Inpaint image selection state ---
  // Client-managed selections (2026-12-01 rework): which image
  // the Editor shows and which image is the img2img / Inpaint
  // source are LOCAL state holding only an image reference
  // ({kind, id}); both start unset on every app launch, and the
  // server never learns them — where the server needs to know
  // (generation provenance, edited-job saves), the ids ride
  // along in the action's own arguments. The displayable view
  // is resolved from imageInfo, the client's map over the full
  // jobs / uploads lists.
  type ImageRef = { kind: "job" | "upload"; id: number };
  // The Editor's selection additionally accepts a saved image
  // (keim 2026-12-06, plan A): a saved image can be displayed
  // and processed, but it can never become the img2img source
  // (the source selection stays job / upload only).
  type EditorImageRef = ImageRef | { kind: "saved"; id: number };
  const [editorSel, setEditorSel] = useState<EditorImageRef | null>(null);
  const [sourceSel, setSourceSel] = useState<ImageRef | null>(null);
  // The display JPEG behind the editor's main image: switching
  // the selection swaps the URL, and an uncached file can take
  // a moment to arrive. The URL whose load has finished (or
  // failed) is remembered so the view can show a spinner while
  // the current URL is still in flight.
  const [editorImgLoadedUrl, setEditorImgLoadedUrl] = useState<string | null>(null);
  const NONE_SOURCE: EditorSource = {
    kind: "none",
    jobId: null,
    uploadId: null,
    savedId: null,
    resultSeed: null,
    displayUrl: null,
    imageUrl: null,
    mimeType: null,
    byteSize: null,
    fileName: null,
    prompt: null,
  };
  const resolveImageRef = (ref: EditorImageRef | null): EditorSource => {
    if (!ref) return NONE_SOURCE;
    if (ref.kind === "job") {
      const j = jobs.find((x) => x.id === ref.id);
      if (!j || j.status !== "completed" || !(j.displayUrl ?? j.imageUrl)) {
        return NONE_SOURCE;
      }
      return {
        kind: "job",
        jobId: j.id,
        uploadId: null,
        savedId: null,
        resultSeed: j.resultSeed,
        displayUrl: j.displayUrl ?? j.imageUrl,
        imageUrl: j.imageUrl,
        mimeType: "image/png",
        byteSize: j.byteSize,
        fileName: null,
        prompt: j.prompt,
        generationPrompt: j.generationPrompt,
      };
    }
    if (ref.kind === "saved") {
      const sv = savedImages.find((x) => x.id === ref.id);
      if (!sv || !(sv.displayUrl ?? sv.imageUrl)) return NONE_SOURCE;
      // The prompt is inherited from the record the saved copy
      // came from, when that record still exists (the copy
      // itself carries no prompt).
      const originJob =
        sv.sourceKind === "job" && sv.sourceJobId != null
          ? jobs.find((x) => x.id === sv.sourceJobId)
          : undefined;
      const originUpload =
        sv.sourceKind === "upload" && sv.sourceUploadId != null
          ? uploadImages.find((x) => x.id === sv.sourceUploadId)
          : undefined;
      return {
        kind: "saved",
        jobId: null,
        uploadId: null,
        savedId: sv.id,
        resultSeed: sv.seed,
        displayUrl: sv.displayUrl ?? sv.imageUrl,
        imageUrl: sv.imageUrl,
        mimeType: sv.fileExt === "jpg" ? "image/jpeg" : "image/png",
        byteSize: null,
        fileName: sv.name,
        prompt: sv.prompt ?? originJob?.prompt ?? originUpload?.prompt ?? null,
        generationPrompt: sv.generationPrompt ?? originJob?.generationPrompt ?? null,
      };
    }
    const u = uploadImages.find((x) => x.id === ref.id);
    if (!u || !(u.displayUrl ?? u.imageUrl)) return NONE_SOURCE;
    return {
      kind: "upload",
      jobId: null,
      uploadId: u.id,
      savedId: null,
      resultSeed: null,
      displayUrl: u.displayUrl ?? u.imageUrl,
      imageUrl: u.imageUrl,
      mimeType: u.mimeType,
      byteSize: u.byteSize,
      fileName: u.fileName,
      prompt: u.prompt,
      generationPrompt: null,
    };
  };
  // The img2img source, independent of the Editor selection:
  // the image in the prompt row's source image area, the
  // Inpaint pane's target, and the init image of img2img /
  // inpaint generation. It changes only through the source
  // area (upload / detach) and the image area's adopt button.
  const sourceImage: EditorSource = useMemo(
    () => resolveImageRef(sourceSel),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceSel, jobs, uploadImages],
  );
  // Whether a history job / upload is the image currently
  // adopted as the img2img source (元画像): it carries the
  // lock badge in the lists and is excluded from the List
  // pane's bulk deletion (2026-11-27).
  const isSourceJob = (id: number) =>
    sourceImage.kind === "job" && sourceImage.jobId === id;
  const isSourceUpload = (id: number) =>
    sourceImage.kind === "upload" && sourceImage.uploadId === id;
  const editorSource: EditorSource = useMemo(
    () => resolveImageRef(editorSel),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editorSel, jobs, uploadImages, savedImages],
  );
  // The PROCESS pane's own image, managed separately from the
  // Editor's displayed image (keim 2026-12-10): the entry
  // actions snapshot the target here when the pane is entered
  // (from the Editor image or from the saved list), and the
  // pane works on the snapshot for the whole visit — a
  // generation completing mid-visit switches the Editor's
  // image, and the process work must not follow it.
  const [processSource, setProcessSource] = useState<EditorSource | null>(
    null,
  );
  const [editorDenoise, setEditorDenoise] = useState("0.5");
  // Mode toggle state (the operation panel's mode cell): true =
  // the img2img(inpaint) side is selected, false = the txt2img
  // side. It only has an effect while a SOURCE image is set —
  // with no source image the generation is txt2img regardless.
  // NOTHING changes this state automatically: uploads, image
  // selections, generation completions, deletions and detaches
  // all leave it exactly as the user left it. The single
  // exception is the image area's adopt button (元画像に採用),
  // whose very action is "make this the source and switch to
  // img2img". Manual toggling is always available, with or
  // without any image.
  // Persisted in the settings backup under its historical key name.
  const [img2imgChecked, setImg2imgChecked] = useState(false);
  // img2img resize mode for the operation panel's Cover / Crop
  // / Contain / Latent selector: 0 = Cover (just resize),
  // 1 = Crop (crop and resize), 2 = Contain (resize and fill),
  // 3 = Latent (just resize in latent space).
  const [resizeMode, setResizeMode] = useState(0);
  const sourceAreaRef = useRef<HTMLDivElement | null>(null);
  const [sourceAreaSize, setSourceAreaSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = sourceAreaRef.current;
    if (!el) return;
    const update = () =>
      setSourceAreaSize((prev) =>
        prev && prev.w === el.clientWidth && prev.h === el.clientHeight
          ? prev
          : { w: el.clientWidth, h: el.clientHeight },
      );
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [img2imgChecked, tab]);
  const [maskMode, setMaskMode] = useState("masked");
  const [maskBlur, setMaskBlur] = useState("0");
  // The payload's formerly fixed values, edited in the Parameter
  // pane's 詳細設定 and backed up in the settings snapshot.
  const [restoreAfterwards, setRestoreAfterwards] = useState(false);
  const [inpaintingFill, setInpaintingFill] = useState(1);
  const [inpaintFullRes, setInpaintFullRes] = useState(false);
  const [inpaintFullResPadding, setInpaintFullResPadding] = useState("32");
  // Inpaint brush: diameter in DISPLAY pixels (4..200 step 4) and
  // the current tool. Both are backed up in the settings snapshot;
  // the painted mask itself is not (it lives in the mask canvas
  // below, in memory only).
  const [brushSize, setBrushSize] = useState("100");
  const [penTool, setPenTool] = useState<"pen" | "eraser">("pen");
  // Inpaint pen / eraser remember their own brush size:
  // switching modes swaps the live size for the incoming
  // mode's last-used one (same rule as the draw tool).
  const maskModeBrushRef = useRef<{ pen: string; eraser: string }>({
    pen: "100",
    eraser: "100",
  });

  function switchPenTool(next: "pen" | "eraser") {
    if (next === penTool) return;
    maskModeBrushRef.current[penTool] = brushSize;
    setBrushSize(maskModeBrushRef.current[next]);
    setPenTool(next);
  }
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [sourceDragOver, setSourceDragOver] = useState(false);
  const editorFileInputRef = useRef<HTMLInputElement | null>(null);
  const listUploadInputRef = useRef<HTMLInputElement | null>(null);
  // Per-item upload progress rows at the top of the upload
  // list (keim 2026-12-14): waiting -> uploading % -> the
  // real row replaces it; failures stay until the next batch.
  const [listUploadItems, setListUploadItems] = useState<
    {
      key: number;
      fileName: string;
      previewUrl: string;
      status: "waiting" | "uploading" | "error";
      progress: number;
    }[]
  >([]);
  const listUploadKeyRef = useRef(0);

  // Switch the mode toggle to the img2img(inpaint) side, saving
  // the settings snapshot immediately. Used ONLY by the adopt
  // buttons (the Editor's adopt and the Preview's
  // adopt-for-inpaint), whose action includes setting the
  // source image first. The mode toggle button does NOT come
  // through here: the txt2img → img2img switches keep their
  // separate behaviors per place (toggle = mode only, adopt =
  // source + mode, Preview adopt = source + mode + pane move)
  // — deliberately not consolidated (keim, 2026-12-04).
  // img2img vs inpaint is not decided here: the mask's paint
  // splits the two at generation time.
  function switchToI2iSide() {
    markSettingsImmediate();
    setImg2imgChecked(true);
  }

  const uploadImage = useMutation({
    mutationFn: api.uploadEditorImage,
    onSuccess: (res) => {
      // Uploads land in the SOURCE selection (the source image
      // area is the only upload entry point) — a local selection
      // now; the server only stores the record. The mode toggle
      // is NOT switched — mode changes are the user's alone (and
      // the adopt button's).
      void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
      if (!res.ok || !res.upload) {
        setUploadError(res.error ?? "アップロードできませんでした。");
        return;
      }
      setSourceSel({ kind: "upload", id: res.upload.id });
    },
    onError: () =>
      setUploadError(
        "アップロードできませんでした（サイズが大きすぎる可能性があります）。通信状態を確認してください。",
      ),
  });

  // Editor selection setters (client-managed): an image
  // selection changes which image the image area shows, nothing
  // else — the mode toggle and the img2img source selection are
  // untouched. No server round trip: the display switches from
  // local data immediately.
  function setEditorFromJobId(jobId: number) {
    setEditorSel({ kind: "job", id: jobId });
  }
  function setEditorFromUploadId(uploadId: number) {
    setEditorSel({ kind: "upload", id: uploadId });
  }
  function setEditorFromSavedId(savedId: number) {
    setEditorSel({ kind: "saved", id: savedId });
  }

  // THE img2img → txt2img transition — the single place
  // every switch to the txt2img side goes through: the
  // source area's ×, the mode toggle button, and the image
  // area's inverted adopt button all call this and nothing
  // else (keim, 2026-12-04). Entering txt2img ALWAYS
  // unselects the img2img source image, and the selection
  // is not remembered: switching back to the img2img side
  // afterwards starts unselected, with no restore of the
  // previously selected image. The settings snapshot is
  // saved immediately, the same discipline as
  // switchToI2iSide.
  function switchToTxt2imgSide() {
    setSourceSel(null);
    markSettingsImmediate();
    setImg2imgChecked(false);
  }

  // 元画像に採用 (the image area's adopt button): copy the image
  // area's current image into the source selection AND switch
  // the mode toggle to the img2img side — the one automatic mode
  // switch in the app, because it is the button's own action.
  // A local copy now (both selections are client state).
  function adoptSource() {
    if (!editorSel || editorSel.kind === "saved") {
      setUploadError("元画像に採用できませんでした。");
      return;
    }
    setSourceSel(editorSel);
    switchToI2iSide();
  }

  // Preview's adopt button （元画像に設定してInpaintへ移動）: the
  // same adopt as the image area's button, then on to the
  // Inpaint pane — the pane works on the source selection, so
  // the image must land there first.
  function adoptForInpaint() {
    if (!editorSel || editorSel.kind === "saved") {
      setUploadError("元画像に採用できませんでした。");
      return;
    }
    setSourceSel(editorSel);
    switchToI2iSide();
    switchTab("inpaint");
  }

  // 画像加工の保存： bake the 色調 adjustments into a NEW
  // generated image (a completed job) on the server. The new
  // job becomes the Editor's image, like a finished generation
  // (the client selects the returned jobId locally).
  const createEditedJob = useMutation({
    mutationFn: (args: ApiRequest<"createEditedJob">) => api.createEditedJob(args),
    onSuccess: (res) => {
      if (!res.ok) {
        setEditError(res.error ?? "加工結果を保存できませんでした。");
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      if (res.jobId != null) {
        setEditorSel({ kind: "job", id: res.jobId });
      }
      // Panel closing / layer reset on the way out is
      // onExitProcessPane's job (the popstate restore
      // dispatches it through switchTab).
      exitBypassRef.current = true;
      window.history.back();
    },
    onError: () => setEditError("加工結果を保存できませんでした。通信状態を確認してください。"),
  });

  // The process pane's save action (the layer panel's
  // 加工を保存 button and the exit-confirmation popup share
  // it): bake the flattened layer stack into a NEW job via
  // createEditedJob; the mutation's onSuccess selects the
  // new job in the Editor and leaves the pane.
  function saveEditedFromProcessPane() {
    setEditError(null);
    const drawing = drawPainted
      ? (exportDrawBase64() ?? undefined)
      : undefined;
    if (processSource?.kind === "job" && processSource.jobId != null) {
      createEditedJob.mutate({
        sourceKind: "job",
        jobId: processSource.jobId,
        brightness: tone.brightness,
        saturation: tone.saturation,
        contrast: tone.contrast,
        temperature: tone.temperature,
        drawing,
        drawingFull: true,
      });
    } else if (processSource?.kind === "upload" && processSource.uploadId != null) {
      createEditedJob.mutate({
        sourceKind: "upload",
        uploadId: processSource.uploadId,
        brightness: tone.brightness,
        saturation: tone.saturation,
        contrast: tone.contrast,
        temperature: tone.temperature,
        drawing,
        drawingFull: true,
      });
    } else if (processSource?.kind === "saved" && processSource.savedId != null) {
      createEditedJob.mutate({
        sourceKind: "saved",
        savedId: processSource.savedId,
        brightness: tone.brightness,
        saturation: tone.saturation,
        contrast: tone.contrast,
        temperature: tone.temperature,
        drawing,
        drawingFull: true,
      });
    }
  }
  // Whether the Editor's current image can be the source of a
  // process-pane save (job / upload / saved — every kind the
  // Editor can hold).
  const editorCanSaveEdited =
    (processSource?.kind === "job" && processSource.jobId != null) ||
    (processSource?.kind === "upload" && processSource.uploadId != null) ||
    (processSource?.kind === "saved" && processSource.savedId != null);

  // The process pane's top-right back button: with a
  // modifying operation on record it asks whether to save
  // first; otherwise it leaves directly.
  function onProcessBackButton() {
    if (processModifiedRef.current) {
      setExitConfirmOpen(true);
    } else {
      window.history.back();
    }
  }

  // History-panel preview tap (Editor pane): the same Editor
  // selection as 「Editorへ転送」 — the tapped image becomes the
  // Editor's current image — but WITHOUT moving panes: the user
  // stays in the Editor, and tapping the image body itself
  // remains the route into the Preview pane. Neither the mode
  // toggle nor the img2img source selection changes.
  function setSourceFromPreview(job: Job) {
    setUploadError(null);
    setEditorFromJobId(job.id);
  }

  // Upload-library selection (History 「アップロード」 tab detail
  // and the Editor side preview column): the same Editor
  // selection as the history transfer — the tapped upload
  // becomes the Editor's current image. The mode toggle and the
  // img2img source selection are untouched.
  function setSourceFromUploadPreview(upload: UploadImage) {
    setUploadError(null);
    setEditorFromUploadId(upload.id);
  }


  // File picked in the Editor: validate format/size client-side for
  // immediate feedback (the server re-validates), base64-encode,
  // and upload. On success the uploaded image becomes the slot's
  // source image (replacing any transferred history image).
  async function onEditorImageChange(file: File | null) {
    if (!file) return;
    setUploadError(null);
    if (file.type !== "image/png" && file.type !== "image/jpeg") {
      setUploadError("対応形式は PNG / JPEG のみです。");
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      setUploadError("画像サイズは 25MB 以下にしてください。");
      return;
    }
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      // The library's display JPEG (max 1280px) is generated here
      // alongside the original; when it cannot be made, the
      // upload proceeds without one.
      const displayDataBase64 = await fileToDisplayJpegBase64(file);
      uploadImage.mutate({
        dataBase64,
        mimeType,
        fileName: file.name,
        ...(displayDataBase64 != null ? { displayDataBase64 } : {}),
      });
    } catch {
      setUploadError("画像ファイルを読み取れませんでした。");
    }
  }

  async function onListUploadChange(files: FileList | null) {
    if (!files || files.length === 0) return;
    const batch = Array.from(files).map((file) => ({
      file,
      key: ++listUploadKeyRef.current,
      previewUrl: URL.createObjectURL(file),
    }));
    setListUploadItems((prev) => {
      for (const it of prev) URL.revokeObjectURL(it.previewUrl);
      return batch.map((b) => ({
        key: b.key,
        fileName: b.file.name,
        previewUrl: b.previewUrl,
        status: "waiting" as const,
        progress: 0,
      }));
    });
    const patch = (
      key: number,
      fields: Partial<{ status: "waiting" | "uploading" | "error"; progress: number }>,
    ) =>
      setListUploadItems((prev) =>
        prev.map((it) => (it.key === key ? { ...it, ...fields } : it)),
      );
    let done = 0;
    const failed: string[] = [];
    for (const { file, key, previewUrl } of batch) {
      if (
        (file.type !== "image/png" && file.type !== "image/jpeg") ||
        file.size > 25 * 1024 * 1024
      ) {
        failed.push(file.name);
        patch(key, { status: "error" });
        continue;
      }
      patch(key, { status: "uploading", progress: 0 });
      try {
        const { dataBase64, mimeType } = await fileToBase64(file);
        const displayDataBase64 = await fileToDisplayJpegBase64(file);
        const res = await uploadEditorImageWithProgress(
          {
            dataBase64,
            mimeType,
            fileName: file.name,
            ...(displayDataBase64 != null ? { displayDataBase64 } : {}),
          },
          (fraction) => patch(key, { progress: fraction }),
        );
        if (res.ok && res.upload) {
          done += 1;
          // The real row takes over from the progress row.
          await queryClient.invalidateQueries({
            queryKey: ["uploadImages"],
          });
          URL.revokeObjectURL(previewUrl);
          setListUploadItems((prev) => prev.filter((it) => it.key !== key));
        } else {
          failed.push(file.name);
          patch(key, { status: "error" });
        }
      } catch {
        failed.push(file.name);
        patch(key, { status: "error" });
      }
    }
    if (failed.length > 0) {
      setSaveNotice(null);
      setSaveError(
        `アップロードできませんでした：${failed.join("、")}（PNG / JPEG、25MB以下）`,
      );
    } else {
      setSaveError(null);
      setSaveNotice(`アップロードしました：${done}件`);
    }
  }

  // --- form state ---
  const [prompt, setPrompt] = useState("");
  // Generation templates (2026-11-24): the selection unit. The
  // live form state is the ACTIVE template's working copy; the
  // list holds every template's last-stashed record, and the
  // settings save flow substitutes the live copy for the active
  // entry (the same arrangement the per-model records used).
  const [templates, setTemplates] = useState<TemplateRecord[]>(() => [
    defaultTemplate(),
  ]);
  const [activeTitle, setActiveTitle] = useState<string>("テンプレート");
  const [sizeKey, setSizeKey] = useState<string | null>("3:4");
  const [width, setWidth] = useState("1088");
  const [height, setHeight] = useState("1472");
  const [pixelSize, setPixelSize] = useState<number | null>(DEFAULT_PIXEL_SIZE);
  const [blockSize, setBlockSize] = useState<string>(DEFAULT_BLOCK_SIZE);
  const [seedText, setSeedText] = useState("-1");
  const [seedPinned, setSeedPinned] = useState(false);
  // The seed field always shows the current seed value: while
  // unpinned it follows the newest completed generation's
  // resulting seed (2026-11-27). While pinned it is left alone —
  // the pinned value is what generation adopts. Typing in the
  // field is never overwritten.
  useEffect(() => {
    if (seedPinned || lastSeed == null) return;
    if (document.activeElement?.id === "seed-value") return;
    const next = String(lastSeed);
    setSeedText((prev) => (prev === next ? prev : next));
  }, [lastSeed, seedPinned]);
  const [negativePrompt, setNegativePrompt] = useState("");
  // Extra negative (拡張ネガティブ): appended to the
  // template's negative at generation time. Edited in the
  // text pane's one-line field; persisted in the prompt
  // snapshot, not per template (keim 2026-12-11, tentative).
  const [extraNegativePrompt, setExtraNegativePrompt] = useState("");
  const composedNegative = [negativePrompt.trim(), extraNegativePrompt.trim()]
    .filter((v) => v !== "")
    .join(", ");
  const [steps, setSteps] = useState("20");
  const [cfg, setCfg] = useState("5.5");
  const [sampler, setSampler] = useState("DPM++ 2M");
  const [scheduler, setScheduler] = useState("Karras");
  const [promptTemplate, setPromptTemplate] = useState("%prompt%");
  const [stylePromptTemplate, setStylePromptTemplate] = useState("");
  const [templateValues, setTemplateValues] =
    useState<Record<string, TemplateValue>>({});
  // The Parameter pane's template fields (title / model /
  // positive template text) work on drafts; the active template
  // only changes when the 更新 button commits them. The drafts
  // are re-synced from the active template at every structural
  // change (switch, restore, duplicate, delete, reset, commit).
  const [titleDraft, setTitleDraft] = useState("テンプレート");
  const [modelDraft, setModelDraft] = useState("");
  const [templateTextDraft, setTemplateTextDraft] = useState("%prompt%");
  const [styleTemplateTextDraft, setStyleTemplateTextDraft] = useState("");
  const [templateFieldsError, setTemplateFieldsError] =
    useState<string | null>(null);
  const [showTemplateDeleteConfirm, setShowTemplateDeleteConfirm] =
    useState(false);
  const [showTemplateLeaveConfirm, setShowTemplateLeaveConfirm] =
    useState(false);
  const pendingLeaveRef = useRef<PaneKey | null>(null);
  const leaveBypassRef = useRef(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<number[]>([]);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Editor image-area delete: confirmation dialog for deleting the
  // image currently shown in the Editor (the trash button at the
  // image's bottom-right) — a generated job (via deleteJobs) or an
  // upload record (via deleteUploadImage). Separate from the
  // history multi-select delete above.
  const [showEditorDeleteConfirm, setShowEditorDeleteConfirm] = useState(false);
  // --- History pane tabs + saved images ---
  // The History pane's top tabs switch its list between the normal
  // output history ("output") and the saved-image list ("saved").
  // Pane-local state only — not part of the hub navigation.
  const [historyTab, setHistoryTab] = useState<"output" | "saved" | "uploads" | "downloaded" | "prompt" | "trash">("output");
  const [paramTab, setParamTab] = useState<"template" | "model" | "global">("template");
  // Model tab (keim 2026-12-18): checkpoint / LoRA file lists,
  // Civitai URL import (latest version), API key entry.
  const [modelFiles, setModelFiles] = useState<{
    checkpoints: { name: string; size: number }[];
    loras: { name: string; size: number }[];
    hasApiKey: boolean;
    downloads: {
      kind: "checkpoint" | "lora";
      name: string;
      downloaded: number;
      total: number;
      status: "downloading" | "done" | "error";
      error?: string | null;
    }[];
  } | null>(null);
  const [versionPicker, setVersionPicker] = useState<{
    modelName: string;
    versions: {
      id: number;
      name: string;
      createdAt: string;
      fileName: string;
      sizeKB: number;
    }[];
  } | null>(null);
  const [checkingVersions, setCheckingVersions] = useState(false);
  const [apiKeyPopupOpen, setApiKeyPopupOpen] = useState(false);
  const [civitaiUrl, setCivitaiUrl] = useState("");
  const [civitaiKeyText, setCivitaiKeyText] = useState("");
  const [modelTabMsg, setModelTabMsg] = useState<string | null>(null);
  const [modelDeleteTarget, setModelDeleteTarget] = useState<{
    kind: "checkpoint" | "lora";
    name: string;
  } | null>(null);
  const refreshModelLists = () => {
    void refreshSdLists().then(() => {
      void queryClient.invalidateQueries({ queryKey: ["modelList"] });
      void queryClient.invalidateQueries({ queryKey: ["sdLoras"] });
    });
  };
  const reloadModelFiles = () => {
    void api
      .listModelFiles({})
      .then((r) => {
        setModelFiles(r);
        // A download just finished: make the WebUI rescan so
        // the new file appears in the model / LoRA selects.
        if (r.downloads.some((d) => d.status === "done")) {
          refreshModelLists();
        }
      })
      .catch(() => {});
  };
  useEffect(() => {
    if (tab === "parameters" && paramTab === "model") {
      reloadModelFiles();
      refreshModelLists();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, paramTab]);
  const hasActiveDownload = (modelFiles?.downloads ?? []).some(
    (d) => d.status === "downloading",
  );
  useEffect(() => {
    if (!hasActiveDownload) return;
    const timer = window.setInterval(reloadModelFiles, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActiveDownload]);
  // 加工 button entry (keim 2026-12-15): new layer + draw tool.
  const processDrawEntryRef = useRef(false);
  const openProcessForDraw = () => {
    processDrawEntryRef.current = true;
    setProcessSource(editorSource);
    switchTab("process");
  };
  // Output-tab grouping (2026-12-05): consecutive jobs in
  // the list sharing a rootRef fold into one folder row;
  // opening it shows only that run's members (captured at
  // open time) under a breadcrumb. Check scope is the
  // folder (run) only — a split family checks separately.
  const [listGroup, setListGroup] = useState<{ rootRef: string; memberIds: number[] } | null>(null);
  useEffect(() => {
    if (historyTab !== "output") setListGroup(null);
  }, [historyTab]);
  // Opening the downloaded tab always refetches: copies
  // recorded since the last fetch must show up.
  useEffect(() => {
    if (tab === "history" && historyTab === "trash") {
      void queryClient.invalidateQueries({ queryKey: ["trash"] });
    }
    if (tab === "history" && historyTab === "downloaded") {
      void downloadedQuery.refetch();
    }
    if (tab === "history" && historyTab === "prompt") {
      void queryClient.invalidateQueries({ queryKey: ["promptHistory"] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, historyTab]);
  const [uploadDeleteError, setUploadDeleteError] = useState<string | null>(null);
  const [checkedUploadIds, setCheckedUploadIds] = useState<number[]>([]);
  const [showUploadBulkDeleteConfirm, setShowUploadBulkDeleteConfirm] = useState(false);
  const [checkedSavedIds, setCheckedSavedIds] = useState<number[]>([]);
  const [showSavedDeleteConfirm, setShowSavedDeleteConfirm] = useState(false);
  const [savedDeleteError, setSavedDeleteError] = useState<string | null>(null);
  const [checkedDownloadedIds, setCheckedDownloadedIds] = useState<number[]>([]);
  const [checkedTrashIds, setCheckedTrashIds] = useState<number[]>([]);
  const [checkedPromptHistoryIds, setCheckedPromptHistoryIds] = useState<number[]>([]);
  const [promptHistorySearch, setPromptHistorySearch] = useState("");
  const [showDownloadedDeleteConfirm, setShowDownloadedDeleteConfirm] = useState(false);
  const [downloadedDeleteError, setDownloadedDeleteError] = useState<string | null>(null);
  // Save feedback: after a successful save, the assigned
  // "{counter}-{seed}" name is shown briefly (auto-dismissed);
  // a failure keeps its message until the next save attempt.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Image processing pane （画像加工）: the 色調 adjustments, in
  // percent (-100..100, 0 = untouched). Reset on every entry
  // from the Preview pane.
  const [toneOpen, setToneOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  // Inpaint is its own tool since 2026-12-11 (keim): it left
  // the filter panel for the function menu, next to filter.
  const [inpaintOpen, setInpaintOpen] = useState(false);
  // The blend-mode list popup inside the layer panel,
  // targeted at one layer row (keim 2026-12-06: the layer
  // rows carry the blend / alpha / visibility controls; the
  // separate プロパティ tool is gone).
  const [blendPopupOpen, setBlendPopupOpen] = useState(false);
  const [outlinePopupOpen, setOutlinePopupOpen] = useState(false);
  const [outlineColorPickerOpen, setOutlineColorPickerOpen] =
    useState(false);
  const [alphaPopupOpen, setAlphaPopupOpen] = useState(false);
  const [layerTypePopupOpen, setLayerTypePopupOpen] = useState(false);
  const [layerOpen, setLayerOpen] = useState(false);
  const [cropOpen, setCropOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  // Panel-frame mask (keim 2026-12-19, moved from the
  // manga tool into the layer tool; the panel-layer concept
  // is abolished and the manga tool is sealed for now): in
  // the layer tool's preview, after all layers composite,
  // the image is cut out by this mask LAST and the panel
  // frame is drawn in black ink. Four vertices (TL, TR, BR,
  // BL), freely deformable; null = the full-image
  // rectangle. Its 8 drag points (4 vertices + 4 edge
  // midpoints) have top priority; anywhere else, taps hit-
  // test the layers and the topmost layer becomes the
  // scale/rotate edit target (the existing layer tool).
  const [panelMask, setPanelMask] = useState<
    { x: number; y: number }[] | null
  >(null);
  const panelMaskDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origMask: { x: number; y: number }[];
    kind: "mask-vertex" | "mask-edge";
    index: number;
  } | null>(null);
  const [panelCapacity, setPanelCapacity] = useState({
    w: PANEL_CAPACITY_UNIT,
    h: PANEL_CAPACITY_UNIT,
  });
  const panelCompositeRef = useRef<HTMLCanvasElement | null>(null);
  // Source-image origin in current page coordinates. The
  // layer canvases are capacity-sized (512 units) covering
  // the mask bbox + source rect; when the capacity origin
  // moves, all page coordinates shift so the canvas top-
  // left stays (0,0) and this origin tracks the source.
  const [panelOrigin, setPanelOrigin] = useState({ x: 0, y: 0 });
  const panelOriginRef = useRef({ x: 0, y: 0 });
  const panelCapacityRef = useRef({
    w: PANEL_CAPACITY_UNIT,
    h: PANEL_CAPACITY_UNIT,
  });
  // Display freeze while a mask point is dragged (keim
  // 2026-12-19): the logical size changes live, but the
  // display fit must not — otherwise the composited image
  // recenters under the pointer. Frozen at drag start,
  // released on drop (with the capacity allocation).
  // Fixed page-to-screen anchor for the layer tool (keim
  // 2026-12-19): set once on entering the layer tool from
  // the then-current logical fit; mask drags/drops expand
  // the logical frame around it without moving the image.
  const [panelDisplayAnchor, setPanelDisplayAnchor] = useState<{
    scale: number;
    ox: number;
    oy: number;
  } | null>(null);
  // Allocate the compositing bitmap in 512px units. Grow
  // only unless `shrink` (layer-tool enter/exit). Called on
  // mask drop and layer-tool transitions — never mid-drag.
  function ensurePanelCapacity(
    mask: { x: number; y: number }[] | null,
    shrink: boolean,
  ) {
    if (!drawNatural) return;
    const origin = panelOriginRef.current;
    const bb = panelMaskBBox(mask, drawNatural, origin);
    const minX = Math.min(bb.minX, origin.x);
    const minY = Math.min(bb.minY, origin.y);
    const maxX = Math.max(bb.maxX, origin.x + drawNatural.w);
    const maxY = Math.max(bb.maxY, origin.y + drawNatural.h);
    const capX = Math.floor(minX / PANEL_CAPACITY_UNIT) * PANEL_CAPACITY_UNIT;
    const capY = Math.floor(minY / PANEL_CAPACITY_UNIT) * PANEL_CAPACITY_UNIT;
    const needed = {
      w: Math.max(
        PANEL_CAPACITY_UNIT,
        Math.ceil((maxX - capX) / PANEL_CAPACITY_UNIT) *
          PANEL_CAPACITY_UNIT,
      ),
      h: Math.max(
        PANEL_CAPACITY_UNIT,
        Math.ceil((maxY - capY) / PANEL_CAPACITY_UNIT) *
          PANEL_CAPACITY_UNIT,
      ),
    };
    const cur = panelCapacityRef.current;
    const next = shrink
      ? needed
      : {
          w: Math.max(cur.w, needed.w, -capX + cur.w),
          h: Math.max(cur.h, needed.h, -capY + cur.h),
        };
    const dx = -capX;
    const dy = -capY;
    if (dx === 0 && dy === 0 && next.w === cur.w && next.h === cur.h) {
      regenerateAllDrawThumbs(mask);
      return;
    }
    // Shift every page-coordinate record by (dx, dy) so the
    // new capacity top-left is (0,0); screen positions stay
    // put via the anchor adjustment below.
    stashActiveDrawLayer();
    if (dx !== 0 || dy !== 0) {
      drawOutlineCacheRef.current.clear();
      for (const data of drawLayerDataRef.current.values()) {
        if (data.stored) {
          data.stored = {
            ...data.stored,
            x: data.stored.x + dx,
            y: data.stored.y + dy,
          };
        }
        if (data.cutout) {
          data.cutout = {
            ...data.cutout,
            affine: {
              ...data.cutout.affine,
              e: data.cutout.affine.e + dx,
              f: data.cutout.affine.f + dy,
            },
          };
        }
        if (data.bbox) {
          data.bbox = {
            minX: data.bbox.minX + dx,
            minY: data.bbox.minY + dy,
            maxX: data.bbox.maxX + dx,
            maxY: data.bbox.maxY + dy,
          };
        }
      }
      if (drawBBoxRef.current) {
        drawBBoxRef.current = {
          minX: drawBBoxRef.current.minX + dx,
          minY: drawBBoxRef.current.minY + dy,
          maxX: drawBBoxRef.current.maxX + dx,
          maxY: drawBBoxRef.current.maxY + dy,
        };
      }
      cropPointsRef.current = cropPointsRef.current.map((pt) => ({
        x: pt.x + dx,
        y: pt.y + dy,
      }));
      if (cropMaskRef.current) {
        cropMaskRef.current = {
          ...cropMaskRef.current,
          x: cropMaskRef.current.x + dx,
          y: cropMaskRef.current.y + dy,
        };
      }
      if (drawClipboardRef.current) {
        const clip = drawClipboardRef.current;
        drawClipboardRef.current = {
          ...clip,
          stored: {
            ...clip.stored,
            x: clip.stored.x + dx,
            y: clip.stored.y + dy,
          },
        };
      }
      setFaceBoxes((prev) =>
        prev.map((b) => ({ ...b, x: b.x + dx, y: b.y + dy })),
      );
      const newOrigin = { x: origin.x + dx, y: origin.y + dy };
      panelOriginRef.current = newOrigin;
      setPanelOrigin(newOrigin);
      setPanelMask((prev) =>
        prev
          ? prev.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }))
          : prev,
      );
      setPanelDisplayAnchor((prev) =>
        prev
          ? {
              ...prev,
              ox: prev.ox - dx * prev.scale,
              oy: prev.oy - dy * prev.scale,
            }
          : prev,
      );
    }
    panelCapacityRef.current = next;
    setPanelCapacity(next);
    const c =
      panelCompositeRef.current ?? document.createElement("canvas");
    c.width = next.w;
    c.height = next.h;
    panelCompositeRef.current = c;
    drawReloadPendingRef.current = true;
    // After the reload flag: the active layer's thumbnail
    // must render from its stashed (shifted) record, not
    // the live canvas still in pre-shift coordinates.
    regenerateAllDrawThumbs(
      mask ? mask.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })) : null,
    );
  }
  // Manga tool: sealed (keim 2026-12-19). The menu slot
  // stays but is disabled; no tool state can open it.
  const mangaOpen = false;
  // The process pane's download file name (extension-less;
  // the PNG / JPG buttons append it). Set to the default
  // ("s-" + the source image's name) every time the download
  // tool opens.
  const [downloadName, setDownloadName] = useState("");
  // Free-range selection （切り取り）: whether the polygon has
  // been closed (the cut / copy / delete buttons enable on it).
  const [cropClosed, setCropClosed] = useState(false);
  // Whether the closed polygon intersects the image at all
  // (points may sit outside it; the effective selection is
  // the intersection). Cut / copy disable without it.
  const [cropUsable, setCropUsable] = useState(false);
  // The crop tool is selection-only (keim 2026-12-06): the
  // former "move" mode — dragging the active layer's bbox,
  // picking the topmost layer at the pressed pixel — moved
  // to the layer tool. The pointer handlers below serve both
  // tools: cropOpen runs the selection branches, layerOpen
  // runs the bbox-drag branch.

  // --- Process tool lifecycle ----------------------------------
  // Same convention as the panes: a tool's entry / exit
  // processing lives ONLY in its onEnter<Tool> / onExit<Tool>
  // hook, and selectProcessTool — the single tool-switch path
  // — always calls them when the active tool actually
  // changes. The menu buttons just call selectProcessTool.
  // （漫画 is sealed for now, keim 2026-12-19: a disabled
  // menu slot with no lifecycle.)
  type ProcessTool = "draw" | "tone" | "filter" | "inpaint" | "layer" | "crop" | "download" | "manga";

  function onEnterDrawTool() {
    // The draw tool always starts with the pen (the eraser
    // never carries over into a fresh activation).
    switchDrawTool("pen");
  }

  function onEnterDownloadTool() {
    // Default download name: "s-" + the source image's name
    // (a job image's name is "{jobId}-{resultSeed}", a saved
    // image's is its "{counter}-{seed}", an upload's is its
    // file name — the extension is dropped here and re-added
    // by the format buttons).
    const base = editorImageName.replace(/\.[^.]+$/, "");
    setDownloadName(base ? `s-${base}` : "s-image");
  }

  function onExitCropTool() {
    // Leaving the crop tool cancels any drag in flight, but
    // the selection itself is maintained (keim 2026-12-10):
    // it is shared with the filter tool and merely hidden
    // while the draw / layer / download tools are open. Its
    // lifetime matches the layers (pane entry resets it).
    cancelCropDrag();
    cropPointDragRef.current = null;
    cropRectDragRef.current = null;
    setAutoSelectOpen(false);
    setCropSizeOpen(false);
  }

  function onExitProcessTool(tool: ProcessTool | null) {
    if (tool === "crop") onExitCropTool();
    if (tool === "layer") {
      setBlendPopupOpen(false);
      setOutlinePopupOpen(false);
      setOutlineColorPickerOpen(false);
      setAlphaPopupOpen(false);
      setLayerTypePopupOpen(false);
      ensurePanelCapacity(panelMask, true);
      // Leaving the layer tool drops a bbox drag in flight
      // (an armed one rolls back to its snapshot).
      if (cropDragRef.current?.active) cancelCropDrag();
      cropDragRef.current = null;
    }
    if (tool === "filter" || tool === "inpaint") {
      // Leaving the filter / inpaint tool discards any
      // in-progress session (focus depth's depth map /
      // source / focal point, the tone/blur snapshot +
      // preview, and an unconfirmed inpaint result).
      closeFilterSession();
    }
  }

  function onEnterProcessTool(tool: ProcessTool | null) {
    if (tool === "draw") onEnterDrawTool();
    else if (tool === "download") onEnterDownloadTool();
    else if (tool === "inpaint") startInpaint();
    else if (tool === "layer") ensurePanelCapacity(panelMask, true);
  }

  // The process pane's floating tool menu is exclusive: zero or
  // one tool (draw / tone / filter / layer / crop / download) is
  // active at a time. (The layer panel's rows edit each
  // layer's visibility / blend mode / opacity directly; 色調
  // is the suspended tone tool (no menu slot; its sliders live
  // on as the filter's 色補正 with separate state); フィルタ
  // is the filter panel （色補正 / 焦点深度 / ブラー /
  // モザイク). Toggling a tool off falls
  // back to the draw tool — except toggling draw itself off,
  // which leaves nothing selected.
  function selectProcessTool(tool: ProcessTool) {
    if (tool === "manga") return; // sealed (keim 2026-12-19)
    const open = {
      draw: drawOpen,
      tone: toneOpen,
      filter: filterOpen,
      inpaint: inpaintOpen,
      layer: layerOpen,
      crop: cropOpen,
      download: downloadOpen,
      manga: mangaOpen,
    }[tool];
    const next: ProcessTool | null = !open
      ? tool
      : tool === "draw"
        ? null
        : "draw";
    const current: ProcessTool | null = drawOpen
      ? "draw"
      : toneOpen
        ? "tone"
        : filterOpen
          ? "filter"
          : inpaintOpen
            ? "inpaint"
            : layerOpen
            ? "layer"
            : cropOpen
              ? "crop"
              : downloadOpen
                ? "download"
                : mangaOpen
                  ? "manga"
                  : null;
    if (current !== next) {
      onExitProcessTool(current);
      onEnterProcessTool(next);
    }
    setDrawOpen(next === "draw");
    setToneOpen(next === "tone");
    setFilterOpen(next === "filter");
    setInpaintOpen(next === "inpaint");
    setLayerOpen(next === "layer");
    setCropOpen(next === "crop");
    setDownloadOpen(next === "download");
    setColorPickerOpen(false);
    setBlendPopupOpen(false);
    setOutlinePopupOpen(false);
    setOutlineColorPickerOpen(false);
    setAlphaPopupOpen(false);
    setLayerTypePopupOpen(false);
  }
  const [tone, setTone] = useState({ brightness: 0, saturation: 0, contrast: 0, temperature: 0 });
  const [editError, setEditError] = useState<string | null>(null);
  // Save-confirmation popup for the process pane's back
  // button (keim 2026-12-06): shown only when the visit
  // saw a modifying operation (see processModifiedRef).
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  // 画像加工の描画: freehand drawing over the image, operated like
  // the Inpaint mask (offscreen canvas at the image's natural
  // size, a visible mirror canvas, single-pointer strokes, a
  // pinch rolling the in-progress stroke back). Unlike the mask
  // the layer holds real colors with an adjustable alpha, brush
  // size and pen/eraser tool, chosen in the popup panel over the
  // image. Painting is live only while the panel is open. On save
  // the layer goes to the server as a PNG and is composited over
  // the tone-adjusted image. Reset on every entry from Preview.
  const [drawOpen, setDrawOpen] = useState(false);
  const [drawColor, setDrawColor] = useState("#000000");
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [drawTypeOpen, setDrawTypeOpen] = useState(false);
  const [drawBrush, setDrawBrush] = useState(20);
  const [drawTool, setDrawTool] = useState<"pen" | "line" | "eraser">("pen");
  // Pen and eraser each remember their own type: the type
  // states are per mode, so they persist across mode switches
  // by construction. The brush size is likewise remembered
  // per mode — switching swaps the live brush for the
  // incoming mode's last-used one.
  const [drawPenTypeId, setDrawPenTypeId] = useState("sign");
  const [drawEraserTypeId, setDrawEraserTypeId] = useState("eraser");
  const drawPenType =
    DRAW_PEN_TYPES.find((t) => t.id === drawPenTypeId) ??
    (DRAW_PEN_TYPES[0] as DrawPenType);
  const drawEraserType =
    DRAW_ERASER_TYPES.find((t) => t.id === drawEraserTypeId) ??
    (DRAW_ERASER_TYPES[0] as DrawPenType);
  const drawModeSettingsRef = useRef<{
    pen: { brush: number };
    eraser: { brush: number };
  }>({
    pen: { brush: 20 },
    eraser: { brush: 20 },
  });

  function switchDrawTool(next: "pen" | "line" | "eraser") {
    if (next === drawTool) return;
    // The line mode shares the pen's settings (keim
    // 2026-12-07): type, color and brush size are the pen's,
    // so both map onto the "pen" settings slot; only the
    // eraser keeps its own.
    const slotOf = (t: "pen" | "line" | "eraser") =>
      t === "eraser" ? "eraser" : "pen";
    drawModeSettingsRef.current[slotOf(drawTool)] = { brush: drawBrush };
    setDrawBrush(drawModeSettingsRef.current[slotOf(next)].brush);
    setDrawTool(next);
  }
  // Long-press eyedropper: a press held ~500ms without moving
  // adopts the color under the finger and abandons the stroke
  // it started (no paint is left behind).
  const drawLongPressRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    x: number;
    y: number;
    fired: boolean;
  }>({ timer: null, x: 0, y: 0, fired: false });
  const pickImageRef = useRef<{ url: string; img: HTMLImageElement } | null>(null);
  // The brush sample circle is shown only while its size slider
  // is being changed (one flag per pane).
  const [drawBrushChanging, setDrawBrushChanging] = useState(false);
  const [maskBrushChanging, setMaskBrushChanging] = useState(false);
  const [maskBlurChanging, setMaskBlurChanging] = useState(false);
  const [maskBlurPopupOpen, setMaskBlurPopupOpen] = useState(false);

  const [drawPainted, setDrawPainted] = useState(false);
  // 画像加工 canvas stack (DOM, bottom to top): lower composite /
  // current layer / input surface / upper composite. The current
  // layer canvas IS the working canvas — strokes land on it
  // directly, there is no offscreen layer or mirror copy. The
  // lower / upper composites are installed only for now (single
  // layer: nothing is composited into them yet); a future
  // multi-layer step fills them from the stored layer images
  // whenever the active layer changes. The eraser's pinch
  // rollback keeps its own offscreen snapshot canvas.
  const drawLowerRef = useRef<HTMLCanvasElement | null>(null);
  const drawCurrentRef = useRef<HTMLCanvasElement | null>(null);
  // One canvas per layer ABOVE the active one (see the stack
  // comment at the canvas JSX): each carries its layer's
  // blend / alpha as CSS, like the current layer's canvas.
  const drawUpperRefs = useRef(
    new Map<number, HTMLCanvasElement>(),
  );
  // Outline effect canvases: the ACTIVE layer's outline sits
  // on a capacity canvas below the current layer (outside
  // position) or above it (inside / center, where the stroke
  // must cover the subject edge). Upper layers each get a
  // crop-sized outline canvas beside their subject canvas.
  const drawOutlineBelowRef = useRef<HTMLCanvasElement | null>(null);
  const drawOutlineAboveRef = useRef<HTMLCanvasElement | null>(null);
  const drawUpperOutlineRefs = useRef(
    new Map<number, HTMLCanvasElement>(),
  );
  // Generated outline bitmaps per layer, with the distance
  // field retained for the layer being edited so width /
  // color / position changes skip the EDT.
  const drawOutlineCacheRef = useRef(
    new Map<
      number,
      {
        canvas: HTMLCanvasElement;
        x: number;
        y: number;
        sdf: Float32Array | null;
        sdfX: number;
        sdfY: number;
        sdfW: number;
        sdfH: number;
        threshold: number;
        version: number;
      }
    >(),
  );
  const drawSnapshotRef = useRef<HTMLCanvasElement | null>(null);
  // How many of the in-progress eraser stroke's dabs have
  // already been applied to the layer (dabs are applied
  // incrementally as the stroke grows; the placement walk is
  // prefix-stable, so recomputation never moves earlier dabs).
  const drawEraserAppliedRef = useRef(0);
  // The current layer's painted bounding box, tracked
  // geometrically from committed pen strokes (points ± brush
  // radius; the eraser never expands it, and it never shrinks —
  // it is an upper bound used only to crop the stored image).
  // Null while nothing has been committed.
  const drawBBoxRef = useRef<DrawBBox | null>(null);
  // --- drawing layers ---
  // Layer order is kept bottom -> top. Inactive layers exist
  // only as their stored (bbox-cropped) image plus their bbox
  // and painted flag; the active layer lives on the current
  // canvas. The refs are the source of truth for the imperative
  // drawing code; the state below only mirrors them for the
  // layer panel's rendering.
  const [drawLayers, setDrawLayers] = useState<
    {
      id: number;
      thumb: string | null;
      visible: boolean;
      blend: string;
      alpha: number;
      painted: boolean;
      outline: LayerOutlineEffect | null;
      // Cached outline bitmap geometry (page coordinates),
      // for sizing the upper layers' outline canvases.
      outlineGeom: { x: number; y: number; w: number; h: number } | null;
    }[]
  >([{ id: 1, thumb: null, visible: true, blend: "source-over", alpha: 100, painted: false, outline: null, outlineGeom: null }]);
  const [activeDrawLayerId, setActiveDrawLayerId] = useState(1);
  // There is no fixed base image any more: on pane entry the
  // source image is copied into the single initial layer (an
  // ordinary layer in every respect), and the bottom of the
  // stack is a checkerboard backdrop (a repeating CSS pattern,
  // never edited, so it costs no image memory).
  const drawLayerOrderRef = useRef<number[]>([1]);
  const drawActiveLayerRef = useRef(1);
  const drawLayerDataRef = useRef<Map<number, DrawLayerData>>(
    new Map([
      [1, { stored: null, cutout: null, bbox: null, painted: false, visible: true, blend: "source-over", alpha: 100, outline: null, contentVersion: 0 }],
    ]),
  );
  const drawThumbsRef = useRef<Map<number, string | null>>(
    new Map([[1, null]]),
  );
  const drawLayerSeqRef = useRef(2);
  // Pen strokes (experimental, 2026-11-28): the path is
  // accumulated as a point list and rendered on the preview
  // canvas while stroking; the layer canvas is touched only on
  // pointer-up, in ONE stroke of the whole path. A cancel or a
  // pinch simply discards the preview. The eraser keeps the
  // original immediate per-segment painting.
  const drawPreviewRef = useRef<HTMLCanvasElement | null>(null);
  // The crop selection overlay: a full-area canvas in screen
  // coordinates (points may sit outside the image), drawn
  // above the canvas stack with pointer-events: none.
  const cropOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const drawBBoxOverlayRef = useRef<HTMLCanvasElement | null>(null);
  // The crop tool's hidden clipboard: cut / copy park the
  // extracted region here (it is never a layer and is never
  // displayed); paste duplicates it into a new top layer.
  // It lives for one pane visit, like the layers themselves.
  // The crop clipboard (keim, 2026-12-04): it survives
  // leaving the process pane — and switching the Editor
  // image — and dies only with the app session. It
  // remembers which image it was copied from: pasting into
  // a DIFFERENT image centers the content instead of
  // restoring the original position.
  const drawClipboardRef = useRef<{
    stored: DrawStoredImage;
    sourceIdentity: string;
  } | null>(null);
  // Whether this process-pane visit has seen a modifying
  // OPERATION (keim 2026-12-06): pen / eraser strokes, a
  // layer addition, a property change (visibility / blend /
  // alpha), a crop cut, a paste, or a filter confirm. Judged
  // by the operations executed, never by pixel diffs. The
  // back button asks for a save confirmation only when this
  // is set; reset on every pane entry.
  const processModifiedRef = useRef(false);
  function markProcessModified() {
    processModifiedRef.current = true;
  }
  const [hasDrawClipboard, setHasDrawClipboard] = useState(false);
  const drawPointsRef = useRef<{ x: number; y: number }[]>([]);
  // Free-range selection （切り取り）: the tapped polygon points
  // in natural coordinates, whether it is closed, the tap
  // candidate in progress (a second finger or real movement
  // cancels it — pinch zoom stays live, long-press does
  // nothing), and the natural-px-per-display-px scale used to
  // size the overlay markers.
  const cropPointsRef = useRef<{ x: number; y: number }[]>([]);
  const cropClosedRef = useRef(false);
  // Auto-select （自動選択）: a rembg mask can BE the selection
  // instead of a polygon. Held as a stored image (white RGB,
  // the mask as alpha, cropped to its bbox) — the same shape
  // extraction produces for polygons. Mutually exclusive with
  // the polygon: setting one clears the other, and any fresh
  // polygon press clears the mask.
  const cropMaskRef = useRef<DrawStoredImage | null>(null);
  const cropPointersRef = useRef<Set<number>>(new Set());
  const cropTapRef = useRef<{
    pointerId: number;
    point: { x: number; y: number; scale: number };
  } | null>(null);
  const cropDragRef = useRef<CropDragState | null>(null);
  // Selection mode: dragging an existing polygon point. The
  // drag arms only past the tap threshold — a clean release
  // is still a tap (places a point / closes the polygon).
  const cropPointDragRef = useRef<{
    pointerId: number;
    index: number;
    start: { x: number; y: number };
    // The grabbed point's position at press time: the drag
    // keeps the press-to-point offset, so the point does not
    // snap to the finger when the drag arms.
    grab: { x: number; y: number };
    active: boolean;
  } | null>(null);
  // Selection mode: a drag away from every point becomes a
  // rectangle selection — the points in place are reset, the
  // press point is one corner and the drag point the other.
  // The snapshot restores the previous selection if the drag
  // is cancelled (pinch / pointer cancel).
  const cropRectDragRef = useRef<{
    pointerId: number;
    start: { x: number; y: number };
    snapshotPoints: { x: number; y: number }[];
    snapshotClosed: boolean;
    snapshotMask: DrawStoredImage | null;
    active: boolean;
  } | null>(null);
  // Selection mode: a drag that starts inside a CLOSED
  // selection (and away from every point) moves the whole
  // selection, shape unchanged. The snapshot restores the
  // points if the drag is cancelled.
  const cropMoveDragRef = useRef<{
    pointerId: number;
    start: { x: number; y: number };
    snapshotPoints: { x: number; y: number }[];
    active: boolean;
  } | null>(null);
  // Armed by resetDrawLayer: the next pane mount fills the
  // fresh initial layer with a copy of the source image.
  const drawSourceInitPendingRef = useRef(false);
  const drawStrokeStyleRef = useRef<{
    color: string;
    spec: DrawPenType;
    brush: number;
    scale: number;
    seed: number;
  } | null>(null);
  const drawDrawingRef = useRef(false);
  const drawLastPointRef = useRef<{ x: number; y: number } | null>(null);
  // Focus depth （焦点深度） session state: while dofOpen, the
  // depth map and the active layer's source snapshot are held
  // in refs, the focal point (natural coords + its sampled
  // depth value) in state + ref, and the blur strength is an
  // F-curve slider value (0..10 in 0.5 steps). Declared here
  // because the overlay-redraw effect below reads dofOpen /
  // dofFocal in its deps.
  const [dofOpen, setDofOpen] = useState(false);
  const [dofStrength, setDofStrength] = useState(9);
  // Vignetting strength for the focus-depth result
  // (0..10 in 1 steps; maps to a 0..2 EV corner falloff
  // in the natural-vignetting form — see
  // buildDofResultCanvas).
  const [dofVignette, setDofVignette] = useState(0);
  // Momentary filter bypass: while the filter-off
  // button is held, the preview canvas hides and the
  // unfiltered source shows through (hold-to-compare).
  const [dofBypass, setDofBypass] = useState(false);
  const [dofFocal, setDofFocal] = useState<{ x: number; y: number; depth: number } | null>(null);
  const dofFocalRef = useRef<{ x: number; y: number; depth: number } | null>(null);
  const dofDepthRef = useRef<HTMLCanvasElement | null>(null);
  const dofSourceRef = useRef<HTMLCanvasElement | null>(null);
  const dofOverlayRef = useRef<HTMLCanvasElement | null>(null);
  // Live preview (full resolution): the last computed
  // preview result, its dimensions (the preview canvas element
  // follows them), a version counter that triggers the draw
  // into the mounted canvas, and the focal drag in flight.
  // The preview is recomputed ONLY on the focal target's
  // pointer-up and the strength slider's pointer-up (keim
  // spec 2026-12-02) — never continuously during a drag.
  const [dofPreviewDims, setDofPreviewDims] = useState<{ w: number; h: number } | null>(null);
  const [dofPreviewVersion, setDofPreviewVersion] = useState(0);
  const dofPreviewResultRef = useRef<HTMLCanvasElement | null>(null);
  const dofPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dofDragRef = useRef<{ pointerId: number } | null>(null);
  // Filter functions (keim rework 2026-12-03): the filter
  // panel's functions — 色補正 / 焦点深度 / ブラー /
  // モザイク — all
  // operate on the ACTIVE layer only, and while one is
  // selected the layer thumbnail rail is hidden so the
  // target layer cannot change mid-operation. Confirming a
  // function writes its result to a NEW layer directly above
  // the active one (normal blend, not composited into it).
  // The tone/blur sessions share one preview canvas and one
  // source snapshot (the active layer rendered at natural
  // size when the function was selected); focus depth keeps
  // its own session state above.
  type FilterFunc = "tone" | "dof" | "blur" | "mosaic" | "eraser" | "inpaint";
  const [filterFunc, setFilterFunc] = useState<FilterFunc | null>(null);
  // Whether an unconfirmed SD-inpaint result is showing
  // (declared here: the crop-overlay effect reads it to hide
  // the mask checkerboard while the result is displayed).
  const [inpaintHasResult, setInpaintHasResult] = useState(false);
  // Outpaint result preview (keim 2026-12-14): the whole
  // expanded image is displayed, but the working size only
  // grows at 確定.
  const [outpaintPreview, setOutpaintPreview] = useState<{
    dx: number; dy: number; w: number; h: number;
  } | null>(null);
  // Process-inpaint denoise: independent of the main pane's
  // value, initial 0.5 (keim 2026-12-13). Session state.
  const [inpaintDenoise, setInpaintDenoise] = useState("0.5");
  const [inpaintDenoisePopupOpen, setInpaintDenoisePopupOpen] = useState(false);
  // Inpaint panel functions (keim 2026-12-14): インペイント /
  // アウトペイント / 顔認識 / 消しゴム. Entering the inpaint
  // tool shows the panel with NO popup; selecting a function
  // shows the popup (upper row fixed, lower row per
  // function); 確定 creates the layer and hides the popup.
  type InpaintFunc = "inpaint" | "outpaint" | "face" | "eraser";
  const [inpaintFunc, setInpaintFunc] = useState<InpaintFunc | null>(null);
  // Face-recognition ranges (keim 2026-12-15): kept apart
  // from the selection, each toggled by its checkbox, valid
  // until the face function closes.
  const [faceBoxes, setFaceBoxes] = useState<
    { x: number; y: number; w: number; h: number; selected: boolean }[]
  >([]);
  const [outpaintBand, setOutpaintBand] = useState(128);
  const [outpaintDirPopupOpen, setOutpaintDirPopupOpen] = useState(false);
  const [outpaintDir, setOutpaintDir] = useState<
    "up" | "down" | "left" | "right"
  >("up");
  // While a filter function is selected, the process area's
  // bottom inset grows so the area ends at the slider popup's
  // top edge (the "display area", keim 2026-12-06); null
  // keeps the default menu-only inset.
  const [filterAreaInsetPx, setFilterAreaInsetPx] = useState<number | null>(null);
  const [aiAreaInsetPx, setAiAreaInsetPx] = useState<number | null>(null);
  const filterSourceRef = useRef<HTMLCanvasElement | null>(null);
  const [filterPreviewDims, setFilterPreviewDims] = useState<{ w: number; h: number } | null>(null);
  const [filterPreviewVersion, setFilterPreviewVersion] = useState(0);
  const filterPreviewResultRef = useRef<HTMLCanvasElement | null>(null);
  const filterPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // Blur parameters: the base-axis angle (0..180 in 5-degree
  // steps; 0 = horizontal, rotating counterclockwise so 90
  // is vertical) and the blur lengths along the base /
  // perpendicular axes, picked from BLUR_PX_LIST by index.
  const [blurAngle, setBlurAngle] = useState(0);
  const [blurHIdx, setBlurHIdx] = useState(0);
  const [blurVIdx, setBlurVIdx] = useState(0);
  // Blur link: while on, the vertical length follows the
  // horizontal one (the vertical slider is disabled).
  const [blurLinked, setBlurLinked] = useState(false);
  // Mosaic parameter: the block size, picked from
  // MOSAIC_BLOCK_LIST by index (default 10px, keim 2026-12-06).
  const [mosaicBlockIdx, setMosaicBlockIdx] = useState(5);
  // Filter-off hold （色補正 / ブラー / モザイク）: while the button
  // is held, the filter preview is hidden and the source
  // layer shows through — the same compare gesture as
  // focus depth's bypass (keim 2026-12-05). The source
  // layer itself stays hidden during tone and blur
  // sessions alike.
  const [filterBypass, setFilterBypass] = useState(false);
  // 色補正 values: the suspended 色調 panel's four sliders,
  // but a SEPARATE state from `tone` — `tone` still feeds
  // the save payload (always zeros while its panel is
  // suspended), and the filter's values must never leak
  // into a save.
  const [filterTone, setFilterTone] = useState({
    brightness: 0,
    saturation: 0,
    contrast: 0,
    temperature: 0,
  });
  const [drawNatural, setDrawNatural] = useState<{ w: number; h: number } | null>(null);
  const [processBox, setProcessBox] = useState<{ w: number; h: number } | null>(null);
  const processBoxRef = useRef<HTMLDivElement | null>(null);
  // Pinch zoom / drag pan for the Preview and 画像加工 images.
  // The key includes the pane so leaving a pane resets its view.
  const previewZoom = useImageZoom(
    tab === "preview" ? (editorSource.displayUrl ?? "none") : null,
  );
  const processZoom = useImageZoom(
    tab === "process" ? (processSource?.displayUrl ?? "none") : null,
    { onPinchStart: cancelDrawStrokeForPinch },
  );
  // The crop overlay is sized in screen px: redraw it on every
  // process view change (pinch, wheel, double-tap reset) so
  // its boundary and points keep their screen size.
  useEffect(() => {
    if (cropOpen || filterOpen || inpaintOpen) renderCropOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processZoom.transform, cropOpen, filterOpen, inpaintOpen, processBox, filterFunc, dofOpen, inpaintHasResult, inpaintFunc]);
  // The focus-depth focal circle is screen-sized like the
  // crop overlay: redraw it on every view change and whenever
  // the focal point moves.
  useEffect(() => {
    if (dofOpen) renderDofOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processZoom.transform, processBox, dofOpen, dofFocal]);
  // Draw the latest preview result into the mounted preview
  // canvas whenever a recompute lands (or it remounts).
  useEffect(() => {
    const c = dofPreviewCanvasRef.current;
    const r = dofPreviewResultRef.current;
    if (!c || !r) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(r, 0, 0, c.width, c.height);
  }, [dofPreviewVersion, dofPreviewDims, dofOpen]);
  // Same for the shared tone/blur filter preview canvas.
  useEffect(() => {
    const c = filterPreviewCanvasRef.current;
    const r = filterPreviewResultRef.current;
    if (!c || !r) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(r, 0, 0, c.width, c.height);
  }, [filterPreviewVersion, filterPreviewDims, filterFunc]);
  // Filter display area (keim 2026-12-06): while a filter
  // function is selected, the region up to the slider popup's
  // top edge is the display area. The process area's bottom
  // inset grows to the popup's top edge and the view refits
  // (the identity view is exactly "fitted and centered in the
  // area", so the existing ResizeObserver -> drawRect chain
  // does the fitting; double-tap centering follows the same
  // area). Deselecting (including confirm / tool switch)
  // restores the full area and refits again.
  const filterFitPrevKeyRef = useRef("");
  useEffect(() => {
    if (tab !== "process") return;
    // Inpaint is excluded (keim 2026-12-11): showing its
    // panel must not move the preview image.
    const key = filterFunc === "inpaint" ? "" : (filterFunc ?? "");
    const changed = filterFitPrevKeyRef.current !== key;
    filterFitPrevKeyRef.current = key;
    if (!key) {
      setFilterAreaInsetPx(null);
      if (changed && filterFunc !== "inpaint") processZoom.resetView();
      return;
    }
    const area = processBoxRef.current;
    const popup = document.querySelector<HTMLElement>("[data-filter-popup]");
    if (!area || !popup || !area.offsetParent) return;
    const parent = area.offsetParent as HTMLElement;
    const update = () => {
      const px = Math.max(
        0,
        Math.round(
          parent.getBoundingClientRect().bottom -
            popup.getBoundingClientRect().top,
        ),
      );
      setFilterAreaInsetPx(px);
    };
    update();
    if (changed) processZoom.resetView();
    const observer = new ResizeObserver(update);
    observer.observe(popup);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, filterFunc]);
  // AI popup display area (keim 2026-12-14): like the
  // filter functions, showing/hiding the AI popup makes
  // the region up to its top edge the display area and
  // resets the preview position to fit; hiding restores
  // the full area and refits again.
  const aiFitPrevRef = useRef(false);
  useEffect(() => {
    if (tab !== "process") return;
    const open = inpaintOpen && inpaintFunc != null;
    const changed = aiFitPrevRef.current !== open;
    aiFitPrevRef.current = open;
    if (!open) {
      setAiAreaInsetPx(null);
      if (changed) processZoom.resetView();
      return;
    }
    const area = processBoxRef.current;
    const popup = document.querySelector<HTMLElement>("[data-ai-popup]");
    if (!area || !popup || !area.offsetParent) return;
    const parent = area.offsetParent as HTMLElement;
    const update = () => {
      const px = Math.max(
        0,
        Math.round(
          parent.getBoundingClientRect().bottom -
            popup.getBoundingClientRect().top,
        ),
      );
      setAiAreaInsetPx(px);
    };
    update();
    if (changed) processZoom.resetView();
    const observer = new ResizeObserver(update);
    observer.observe(popup);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, inpaintOpen, inpaintFunc]);
  // The active layer's bbox overlay is screen-sized like the
  // crop overlay: redraw on view changes and on the layer UI
  // syncs that follow every bbox recalculation (stroke
  // commits, layer switches, layer operations) — never per
  // pointer move while drawing.
  useEffect(() => {
    if (tab === "process") renderDrawBBoxOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processZoom.transform, processBox, drawLayers, activeDrawLayerId, tab, cropOpen, layerOpen, inpaintFunc, outpaintPreview, panelMask]);
  useEffect(() => {
    if (drawNatural) ensurePanelCapacity(panelMask, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawNatural]);
  useEffect(() => {
    if (!layerOpen) {
      if (panelDisplayAnchor) setPanelDisplayAnchor(null);
      return;
    }
    if (panelDisplayAnchor || !processBox || !drawNatural) return;
    const bb = panelMaskBBox(panelMask, drawNatural, panelOrigin);
    const logical = panelLogicalSize(panelMask, drawNatural, panelOrigin);
    const scale = Math.min(
      processBox.w / logical.w,
      processBox.h / logical.h,
    );
    setPanelDisplayAnchor({
      scale,
      ox: (processBox.w - logical.w * scale) / 2 - bb.minX * scale,
      oy: (processBox.h - logical.h * scale) / 2 - bb.minY * scale,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layerOpen, processBox, drawNatural, panelDisplayAnchor]);
  useEffect(() => {
    // Capacity resize clears every stacked canvas bitmap;
    // repaint the composites (active layer reloads via
    // drawReloadPendingRef).
    if (tab === "process") {
      rebuildDrawComposites();
      paintUpperDrawLayers();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelCapacity]);
  useEffect(() => {
    if (tab === "process") paintUpperDrawLayers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawLayers, activeDrawLayerId, tab]);
  const inpaintZoom = useImageZoom(
    tab === "inpaint" ? (sourceImage.displayUrl ?? "none") : null,
    { onPinchStart: cancelMaskStrokeForPinch },
  );
  useEffect(() => {
    if (saveNotice == null) return;
    const t = setTimeout(() => setSaveNotice(null), 4000);
    return () => clearTimeout(t);
  }, [saveNotice]);

  // --- prompt undo / redo history (session-only, never persisted) ---
  // Recorded snapshots of the main prompt text, oldest first, capped
  // at 10 entries; `index` points at the entry the current text was
  // last recorded as / restored from (-1 while nothing is recorded).
  // Recording happens only at the defined checkpoints: candidate
  // insertion, snippet toggles, space / newline keystrokes, pastes,
  // and the (...) / rate word operations. Plain typing between
  // checkpoints stays unrecorded until the next checkpoint — or until
  // an Undo press, which records the current value first (see
  // onUndo). Independent of the prompt backup/restore mechanism.
  const [undoState, setUndoState] = useState<{ entries: string[]; index: number }>({
    entries: [],
    index: -1,
  });
  // The process-pane inpaint prompt, remembered independently
  // of the main prompt (keim 2026-12-11). Null until first
  // edited: the effective text then starts from the main
  // prompt. The text pane edits whichever target it was
  // entered for; the auxiliary panel, undo history and cursor
  // all follow the target.
  // Each AI function remembers its own prompt (keim
  // 2026-12-14); null = starts from the main prompt.
  const [aiPrompts, setAiPrompts] = useState<
    Record<Exclude<InpaintFunc, "eraser">, string | null>
  >({ inpaint: null, outpaint: null, face: null });
  const inpaintPrompt =
    inpaintFunc === "eraser"
      ? null
      : aiPrompts[inpaintFunc ?? "inpaint"];
  const setInpaintPrompt = (value: string) => {
    const func = inpaintFunc ?? "inpaint";
    if (func === "eraser") return;
    setAiPrompts((prev) => ({ ...prev, [func]: value }));
  };
  const [textTarget, setTextTarget] = useState<"main" | "inpaint">("main");
  const [inpaintUndoState, setInpaintUndoState] = useState<{
    entries: string[];
    index: number;
  }>({ entries: [], index: -1 });
  const activeText =
    textTarget === "inpaint" ? (inpaintPrompt ?? prompt) : prompt;
  const setActiveText = (value: string) => {
    if (textTarget === "inpaint") setInpaintPrompt(value);
    else setPrompt(value);
  };

  // Records a post-operation prompt value: a no-op when it matches
  // the entry at the current position; otherwise drops any redo
  // entries ahead of the position, appends the value, and evicts the
  // oldest entries beyond the 10-entry cap.
  function recordHistory(value: string) {
    const setState =
      textTarget === "inpaint" ? setInpaintUndoState : setUndoState;
    setState((prev) => {
      if (prev.index >= 0 && prev.entries[prev.index] === value) return prev;
      const entries = prev.entries.slice(0, prev.index + 1);
      entries.push(value);
      while (entries.length > 10) entries.shift();
      return { entries, index: entries.length - 1 };
    });
  }

  // --- workspace state backup / restore ---
  // Startup: getWorkspaceState loads the saved settings + prompt; the
  // restore effect below applies them once over the defaults and seeds
  // the dirty-check baselines, so the restore itself never triggers a
  // save. Until the restore has run (or the load failed), no saves
  // happen at all.
  const workspaceQuery = useQuery({
    queryKey: ["workspaceState"],
    queryFn: () => api.getWorkspaceState({}),
  });

  // The template pane's model dropdown is built from the live
  // checkpoint list, fetched directly from /sdapi/v1/sd-models
  // (2026-11-27: the page is served by the WebUI itself, so the
  // read-only lists no longer go through the actions protocol),
  // so checkpoints installed later (the Anima family) are
  // selectable without a panel update. There is deliberately no
  // static fallback list (2026-11-26): when the fetch fails
  // the list is empty and only the current draft (appended below
  // when it is not in the list) remains selectable.
  const modelListQuery = useQuery({
    queryKey: ["modelList"],
    queryFn: () => fetchSdModels(),
  });
  const fetchedModels = modelListQuery.data ?? [];
  const modelOptions = fetchedModels.map((m) => m.name);
  // Latest fetched list for draft syncing: syncTemplateFields
  // normalizes through this ref, because the restore effect can
  // run in the same commit that delivers the list (an effect-only
  // normalization would be overwritten by that sync and never
  // re-fire, the intermediate value never having committed).
  const modelListRef = useRef<{ name: string; stem: string }[]>([]);
  modelListRef.current = fetchedModels;

  // The sampler / scheduler lists likewise come straight from
  // the live server (/sdapi/v1/samplers and /sdapi/v1/schedulers,
  // fetched directly since 2026-11-27), so they cannot drift
  // from what Forge actually offers. While the fetch is pending
  // or has failed, the selects show just the current value.
  const samplerListQuery = useQuery({
    queryKey: ["samplerList"],
    queryFn: () => fetchSdSamplerLists(),
  });
  const samplerOptions = samplerListQuery.data?.samplers ?? [];
  const schedulerOptions = samplerListQuery.data?.schedulers ?? [];

  // Saved templates may carry the bare file stem (e.g.
  // waiNSFWIllustrious_v140) while the live list uses the
  // canonical model_name (illustrious_waiNSFWIllustrious_v140).
  // Both forms resolve as sd_model_checkpoint (verified live
  // 2026-11-26); when the draft matches a fetched stem, migrate
  // the draft to the canonical name, so the dropdown shows one
  // entry per checkpoint and the next commit stores the
  // canonical value.
  useEffect(() => {
    if (fetchedModels.length === 0) return;
    if (modelDraft === "") {
      setModelDraft(fetchedModels[0]!.name);
      return;
    }
    if (fetchedModels.some((m) => m.name === modelDraft)) return;
    const byStem = fetchedModels.find((m) => m.stem === modelDraft);
    if (byStem) setModelDraft(byStem.name);
  }, [fetchedModels, modelDraft]);

  // The save index （保存インデクス） is managed HERE, in the
  // browser (2026-11-23): it starts from the server's
  // latest value (getWorkspaceState.saveIndex, applied once by
  // the restore effect), each save increments it and passes the
  // new value to the save action — which names the file with it
  // and remembers it as the server's latest — and the Parameter
  // pane edits it directly (「現在の保存インデクス値」), with
  // edits committed to the server via setSaveIndex so they
  // survive restarts. It is NOT part of the per-model settings.
  const [saveIndexText, setSaveIndexText] = useState("");
  const [downloadedRetentionText, setDownloadedRetentionText] = useState("");
  const [trashRetentionText, setTrashRetentionText] = useState("");
  const [promptHistoryCapText, setPromptHistoryCapText] = useState("");
  // First-run initialization gate: on a fresh install (no saved
  // settings on the server) the app asks 「初期化しますか？」 and
  // saves NOTHING to the server until the user answers はい
  // (2026-11-28). Declining keeps the session save-free, and the
  // next visit asks again.
  const [initConfirmOpen, setInitConfirmOpen] = useState(false);
  // Startup auto-delete notice (keim 2026-12-20): when the
  // backend retention sweep removed downloaded-history or
  // trash items at startup, show the counts once in a
  // confirmation popup; confirming acks the server so a
  // reload does not show it again.
  const [autoDeletedNotice, setAutoDeletedNotice] = useState<{
    downloaded: number;
    trash: number;
  } | null>(null);
  const autoDeletedShownRef = useRef(false);
  const initPendingRef = useRef(false);
  // Saved settings could not be loaded (request failed, or the
  // stored value cannot be parsed): saving stays disabled so a
  // default-looking state can never overwrite the real settings
  // (the 2026-11-28 incident, where a failed startup load wiped
  // the user's templates).
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = useState(false);
  const saveIndexRef = useRef<number | null>(null);
  function nextSaveIndex(): number {
    const base =
      saveIndexRef.current ?? workspaceQuery.data?.saveIndex ?? 0;
    const next = base + 1;
    saveIndexRef.current = next;
    setSaveIndexText(String(next));
    return next;
  }
  function commitSaveIndex() {
    const parsed = Number(saveIndexText);
    if (
      saveIndexText.trim() !== "" &&
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= 999999999
    ) {
      if (parsed !== saveIndexRef.current) {
        saveIndexRef.current = parsed;
        void api.setSaveIndex({ index: parsed }).catch(() => {
          // Best-effort: the local value still governs this
          // session's saves, and the next successful save hands
          // the server a newer value anyway.
        });
      }
    } else if (saveIndexRef.current != null) {
      // Invalid edit: revert the field to the current value.
      setSaveIndexText(String(saveIndexRef.current));
    }
  }

  function commitPromptHistoryCap() {
    const parsed = Number(promptHistoryCapText);
    if (
      promptHistoryCapText.trim() !== "" &&
      Number.isInteger(parsed) &&
      parsed >= 1 &&
      parsed <= 100000
    ) {
      void api
        .setPromptHistoryCap({ cap: parsed })
        .then(() => {
          void queryClient.invalidateQueries({
            queryKey: ["promptHistory"],
          });
        })
        .catch(() => {});
    }
  }

  function commitRetention(kind: "downloaded" | "trash") {
    const text = kind === "downloaded" ? downloadedRetentionText : trashRetentionText;
    const parsed = Number(text);
    if (text.trim() !== "" && Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650) {
      void api.setRetention(
        kind === "downloaded" ? { downloadedDays: parsed } : { trashDays: parsed },
      ).catch(() => {});
    }
  }

  const liveSnapshot = settingsSnapshotOf({
    promptTemplate,
    stylePromptTemplate,
    templateValues,
    sizeKey,
    width,
    height,
    pixelSize,
    blockSize,
    seed: seedText,
    seedPinned,
    steps,
    cfg,
    sampler,
    scheduler,
    img2imgChecked,
    denoisingStrength: editorDenoise,
    resizeMode,
    maskMode,
    maskBlur,
    brushSize,
    penTool,
    restoreAfterwards,
    inpaintingFill,
    inpaintFullRes,
    inpaintFullResPadding,
  });
  // The saved settings are the template bundle (v2): the live
  // form is the active template's working copy, substituted for
  // its list entry; the other templates keep their stashed
  // records.
  const activeTemplate =
    templates.find((t) => t.title === activeTitle) ?? templates[0]!;
  const liveTemplateRecord: TemplateRecord = {
    ...activeTemplate,
    negativePrompt,
    settings: liveSnapshot,
  };
  // Template parameters (title / model / templates / negative /
  // steps / cfg / sampler / scheduler) persist only when the
  // 更新 button commits them (keim 2026-12-17): the saved bundle
  // carries the stored active record plus the live GLOBAL
  // (non-template) values, so uncommitted template edits never
  // reach the server. templateDirty drives the 更新 button and
  // the leave-confirmation popup.
  const templateDirty =
    titleDraft.trim() !== activeTemplate.title ||
    modelDraft !== activeTemplate.model ||
    templateTextDraft !== activeTemplate.settings.promptTemplate ||
    styleTemplateTextDraft !== activeTemplate.settings.stylePromptTemplate ||
    negativePrompt !== activeTemplate.negativePrompt ||
    steps !== activeTemplate.settings.steps ||
    cfg !== activeTemplate.settings.cfg ||
    sampler !== activeTemplate.settings.sampler ||
    scheduler !== activeTemplate.settings.scheduler;
  const globalLive = {
    sizeKey: liveSnapshot.sizeKey,
    width: liveSnapshot.width,
    height: liveSnapshot.height,
    pixelSize: liveSnapshot.pixelSize,
    blockSize: liveSnapshot.blockSize,
    seed: liveSnapshot.seed,
    seedPinned: liveSnapshot.seedPinned,
    img2imgChecked: liveSnapshot.img2imgChecked,
    maskMode: liveSnapshot.maskMode,
    maskBlur: liveSnapshot.maskBlur,
    brushSize: liveSnapshot.brushSize,
    penTool: liveSnapshot.penTool,
    restoreAfterwards: liveSnapshot.restoreAfterwards,
    inpaintingFill: liveSnapshot.inpaintingFill,
    inpaintFullRes: liveSnapshot.inpaintFullRes,
    inpaintFullResPadding: liveSnapshot.inpaintFullResPadding,
  };
  const settingsJson = templatesBundleJson(
    activeTemplate.title,
    templates.map((t) => ({
      ...t,
      settings: settingsSnapshotOf({
        ...t.settings,
        ...globalLive,
        // Style parameter values are edited from the Editor's
        // 調整 popup, outside the settings pane: the active
        // template's live values persist immediately.
        ...(t.title === activeTemplate.title
          ? {
              templateValues: liveSnapshot.templateValues,
              // Denoise / resize are per-template (keim
              // 2026-12-18) but edited on the main pane, so
              // like templateValues they persist immediately
              // rather than waiting for the 更新 button.
              denoisingStrength: liveSnapshot.denoisingStrength,
              resizeMode: liveSnapshot.resizeMode,
            }
          : {}),
      }),
    })),
  );
  // History display: a job's model field is its template title
  // (or a legacy model key), resolved for display.
  const jobModelLabel = (key: string | null): string => modelLabel(key);
  // The style popup's controls are driven by the committed
  // templates' parameters: the positive template's first, then
  // the art-style template's (%...% parameters are valid in
  // both, keim 2026-12-12), deduplicated by parameter key so a
  // label shared by both gets one control and one value.
  const styleParams = [
    ...parseTemplateParams(promptTemplate),
    ...parseTemplateParams(stylePromptTemplate),
  ].filter(
    (p, i, arr) =>
      arr.findIndex((q) => templateParamKey(q) === templateParamKey(p)) === i,
  );
  const promptSnapshot: PromptSnapshot = {
    prompt,
    negativePrompt,
    extraNegativePrompt,
  };
  const promptJson = JSON.stringify(promptSnapshot);

  const restoredRef = useRef(false);
  const lastSavedSettingsRef = useRef<string | null>(null);
  const lastSavedPromptRef = useRef<string | null>(null);
  const settingsJsonRef = useRef(settingsJson);
  settingsJsonRef.current = settingsJson;
  const promptJsonRef = useRef(promptJson);
  promptJsonRef.current = promptJson;
  const settingsTimerRef = useRef<number | null>(null);
  const promptTimerRef = useRef<number | null>(null);
  // Set by discrete controls (buttons / selects / checkbox) just
  // before they change state: the settings effect then saves
  // immediately instead of after the numeric-input debounce.
  const settingsImmediateRef = useRef(false);

  function markSettingsImmediate() {
    settingsImmediateRef.current = true;
  }

  // A template whose model is still empty (a fresh install's
  // default before any checkpoint was chosen) adopts the first
  // checkpoint of the live list once it loads, so a fresh install
  // can generate without opening the Parameter pane first.
  useEffect(() => {
    if (fetchedModels.length === 0) return;
    if (!activeTemplate || activeTemplate.model !== "") return;
    const first = fetchedModels[0]!.name;
    markSettingsImmediate();
    setTemplates((prev) =>
      prev.map((t) =>
        t.title === activeTemplate.title ? { ...t, model: first } : t,
      ),
    );
  }, [fetchedModels, activeTemplate]);

  function doSaveSettings(json: string) {
    if (json === lastSavedSettingsRef.current) return;
    lastSavedSettingsRef.current = json;
    void api.saveSettings({ settings: json }).catch(() => {
      // Best-effort backup: a failed save is retried implicitly by
      // the next change, which re-sends the whole snapshot.
    });
  }

  function doSavePrompt(json: string) {
    if (json === lastSavedPromptRef.current) return;
    lastSavedPromptRef.current = json;
    void api.savePrompt({ prompt: json }).catch(() => {
      // Best-effort backup, same reasoning as doSaveSettings.
    });
  }

  // 「はい」 on the initialization popup: the initial settings
  // are written to the server now, and normal saving begins.
  function confirmInitialize() {
    setInitConfirmOpen(false);
    initPendingRef.current = false;
    restoredRef.current = true;
    lastSavedPromptRef.current = promptJsonRef.current;
    lastSavedSettingsRef.current = null;
    doSaveSettings(settingsJsonRef.current);
  }

  // 「いいえ」: the popup closes, but the save gate stays shut
  // for the whole session (initPendingRef / restoredRef are
  // untouched), so nothing reaches the server.
  function declineInitialize() {
    setInitConfirmOpen(false);
  }

  // Flush a pending debounced settings save right away (numeric
  // inputs call this on blur).
  function flushSettingsSave() {
    if (!restoredRef.current) return;
    if (settingsTimerRef.current != null) {
      window.clearTimeout(settingsTimerRef.current);
      settingsTimerRef.current = null;
    }
    doSaveSettings(settingsJsonRef.current);
  }

  // Flush a pending debounced prompt save right away (Generate,
  // switching panes, app going to background).
  function flushPromptSave() {
    if (!restoredRef.current) return;
    if (promptTimerRef.current != null) {
      window.clearTimeout(promptTimerRef.current);
      promptTimerRef.current = null;
    }
    doSavePrompt(promptJsonRef.current);
  }

  // One-time restore at startup. A load failure (the request
  // failed, or stored settings exist but cannot be parsed) NEVER
  // enables saving: the defaults stay on screen behind a warning
  // banner with a retry, and the server's settings stay untouched.
  // A true fresh install (no stored settings at all) applies the
  // defaults to the form but likewise saves nothing until the
  // user confirms initialization in the popup.
  useEffect(() => {
    if (restoredRef.current || initPendingRef.current) return;
    if (workspaceQuery.isError) {
      setWorkspaceLoadFailed(true);
      return;
    }
    const data = workspaceQuery.data;
    if (!data) return;
    if (!autoDeletedShownRef.current) {
      autoDeletedShownRef.current = true;
      const ad = data.autoDeleted;
      if (ad && (ad.downloaded > 0 || ad.trash > 0)) {
        setAutoDeletedNotice({
          downloaded: ad.downloaded,
          trash: ad.trash,
        });
      }
    }
    const earlyParsed = parseTemplatesBundle(parseJsonRecord(data.settings));
    if (!earlyParsed) {
      const rawSettings =
        typeof data.settings === "string" ? data.settings.trim() : "";
      if (rawSettings !== "") {
        setWorkspaceLoadFailed(true);
        return;
      }
      // Fresh install: defaults on the form, popup open, and the
      // save gate stays shut until confirmInitialize runs. The
      // save index is not part of the gated settings: it applies
      // here too, exactly as on the normal restore path.
      if (saveIndexRef.current == null && typeof data.saveIndex === "number") {
        saveIndexRef.current = data.saveIndex;
        setSaveIndexText(String(data.saveIndex));
      setDownloadedRetentionText(String(data.downloadedRetentionDays ?? 30));
      setTrashRetentionText(String(data.trashRetentionDays ?? 30));
      setPromptHistoryCapText(String(data.promptHistoryCap ?? 200));
        setDownloadedRetentionText(String(data.downloadedRetentionDays ?? 30));
        setTrashRetentionText(String(data.trashRetentionDays ?? 30));
      setPromptHistoryCapText(String(data.promptHistoryCap ?? 200));
      }
      initPendingRef.current = true;
      setInitConfirmOpen(true);
      const def = defaultTemplate();
      setTemplates([def]);
      setActiveTitle(def.title);
      syncTemplateFields(def);
      const savedRec = parseJsonRecord(data.prompt);
      const savedNeg =
        typeof savedRec.negativePrompt === "string"
          ? savedRec.negativePrompt
          : null;
      if (savedNeg == null) {
        applySettingsRecord(def.settings);
        setNegativePrompt(def.negativePrompt);
      } else {
        setNegativePrompt(savedNeg);
      }
      setPrompt(restoredPrompt(savedRec, { prompt, negativePrompt: "", extraNegativePrompt: "" }).prompt);
      if (typeof savedRec.extraNegativePrompt === "string") {
        setExtraNegativePrompt(savedRec.extraNegativePrompt);
      }
      return;
    }
    restoredRef.current = true;
    setWorkspaceLoadFailed(false);
    // The save index starts from the server's latest value.
    if (saveIndexRef.current == null && typeof data.saveIndex === "number") {
      saveIndexRef.current = data.saveIndex;
      setSaveIndexText(String(data.saveIndex));
      setDownloadedRetentionText(String(data.downloadedRetentionDays ?? 30));
      setTrashRetentionText(String(data.trashRetentionDays ?? 30));
      setPromptHistoryCapText(String(data.promptHistoryCap ?? 200));
    }
    const savedPromptRecord = parseJsonRecord(data.prompt);
    const savedNegative =
      typeof savedPromptRecord.negativePrompt === "string"
        ? savedPromptRecord.negativePrompt
        : null;
    const parsed = earlyParsed;
    let restoredNegative: string | null = null;
    if (parsed) {
      const active =
        parsed.templates.find((t) => t.title === parsed.activeTitle) ??
        parsed.templates[0]!;
      setTemplates(parsed.templates);
      setActiveTitle(active.title);
      applySettingsRecord(active.settings);
      setNegativePrompt(active.negativePrompt);
      restoredNegative = active.negativePrompt;
      syncTemplateFields(active);
      lastSavedSettingsRef.current = templatesBundleJson(
        active.title,
        parsed.templates,
      );
    } else {
      // Unreachable since 2026-11-28 (an unparseable bundle is
      // handled above as a load failure / fresh install), kept as
      // a defensive fallback: exactly one template — the common
      // default (2026-11-24).
      const def = defaultTemplate();
      setTemplates([def]);
      setActiveTitle(def.title);
      syncTemplateFields(def);
      if (savedNegative == null) {
        applySettingsRecord(def.settings);
        setNegativePrompt(def.negativePrompt);
        restoredNegative = def.negativePrompt;
        lastSavedSettingsRef.current = templatesBundleJson(def.title, [def]);
      } else {
        lastSavedSettingsRef.current = settingsJsonRef.current;
      }
    }
    const nextPrompt = restoredPrompt(savedPromptRecord, {
      prompt,
      negativePrompt: "",
      extraNegativePrompt: "",
    });
    setPrompt(nextPrompt.prompt);
    setExtraNegativePrompt(nextPrompt.extraNegativePrompt);
    // The negative comes from the active template when settings
    // were restored; only a settings-less install falls back to
    // the prompt snapshot's negative.
    if (restoredNegative == null) {
      setNegativePrompt(nextPrompt.negativePrompt);
      restoredNegative = nextPrompt.negativePrompt;
    }
    lastSavedPromptRef.current = JSON.stringify({
      prompt: nextPrompt.prompt,
      negativePrompt: restoredNegative,
      extraNegativePrompt: nextPrompt.extraNegativePrompt,
    } satisfies PromptSnapshot);
    // The restore effect re-runs only when the queries settle; the
    // state values it merges over are the startup defaults.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceQuery.data, workspaceQuery.isError]);

  // Settings saving: discrete changes (flagged via
  // markSettingsImmediate) save at once; everything else — the
  // numeric text inputs — saves after a 0.8s debounce (or on blur via
  // flushSettingsSave). Unchanged snapshots are never written.
  useEffect(() => {
    if (!restoredRef.current) return;
    if (settingsJson === lastSavedSettingsRef.current) return;
    if (settingsTimerRef.current != null) {
      window.clearTimeout(settingsTimerRef.current);
      settingsTimerRef.current = null;
    }
    const immediate = settingsImmediateRef.current;
    settingsImmediateRef.current = false;
    if (immediate) {
      doSaveSettings(settingsJson);
      return;
    }
    settingsTimerRef.current = window.setTimeout(() => {
      settingsTimerRef.current = null;
      doSaveSettings(settingsJsonRef.current);
    }, 800);
  }, [settingsJson]);

  // Prompt saving: 5s debounce after the last change (typing,
  // candidate insertion, word operations, snippet toggles all flow
  // through the same prompt state), with immediate flushes at the
  // key moments handled by flushPromptSave callers. Unchanged
  // snapshots are never written.
  useEffect(() => {
    if (!restoredRef.current) return;
    if (promptJson === lastSavedPromptRef.current) return;
    if (promptTimerRef.current != null) {
      window.clearTimeout(promptTimerRef.current);
    }
    promptTimerRef.current = window.setTimeout(() => {
      promptTimerRef.current = null;
      doSavePrompt(promptJsonRef.current);
    }, 5000);
  }, [promptJson]);

  // Flush the prompt backup when the app goes to the background.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushPromptSave();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
    // flushPromptSave works purely through refs; the first-render
    // closure stays valid for the component's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drop pending save timers on unmount.
  useEffect(() => {
    return () => {
      if (settingsTimerRef.current != null) {
        window.clearTimeout(settingsTimerRef.current);
      }
      if (promptTimerRef.current != null) {
        window.clearTimeout(promptTimerRef.current);
      }
    };
  }, []);

  // When the newest generation completes, it becomes the
  // Editor's image: the client selects it locally (the server
  // holds no slot). (latestCompletedIdRef is declared with the
  // baseline effect near the jobs memos; the baseline keeps
  // completions from before this session from re-firing this.)
  // The auto-set image does NOT change the generation mode —
  // only an upload and a user image-list selection do that; a
  // result simply appearing stays neutral.
  useEffect(() => {
    const latest = genJobs[0];
    if (!latest || latest.status !== "completed") return;
    if (latestCompletedIdRef.current === latest.id) return;
    latestCompletedIdRef.current = latest.id;
    setEditorSel({ kind: "job", id: latest.id });
  }, [genJobs]);

  // --- Inpaint mask (App-level: survives pane switches) ---
  // The mask lives in an offscreen canvas at the source image's
  // NATURAL pixel size (never the display size); the Inpaint pane's
  // visible canvas mirrors it, laid exactly over the image's drawn
  // (object-contain) rectangle. Painted pixels are stored as opaque
  // white and the mirror renders at 50% opacity, so on screen the
  // mask is exactly two values — transparent or 50% white — with no
  // build-up where strokes overlap. When the editor_source slot is
  // replaced (upload / history transfer / image-list selection / a
  // completed generation's auto-set), the mask resets to fully
  // transparent ONLY when the new image's pixel size differs from
  // the current mask's; a same-size replacement keeps the painted
  // mask exactly as it is (the mask is a pixel grid, so it maps
  // onto the new image unchanged).
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskSnapshotRef = useRef<HTMLCanvasElement | null>(null);
  const maskDisplayRef = useRef<HTMLCanvasElement | null>(null);
  const maskDrawingRef = useRef(false);
  const maskLastPointRef = useRef<{ x: number; y: number } | null>(null);
  const [maskNatural, setMaskNatural] = useState<{ w: number; h: number } | null>(null);
  const [, setMaskVersion] = useState(0);
  // Reactive mirror of "the mask has at least one painted pixel":
  // drives the Editor mode toggle's i2i-side label ("inpaint"
  // while painted, "img2img" otherwise). Kept in step with the
  // offscreen mask canvas — set true as soon as a pen stroke
  // lands, recomputed exactly on pointer-up (an eraser pass can
  // unpaint the last pixel) and cleared whenever the mask resets
  // with the source image. Generation itself always re-checks
  // maskHasPaint() against the canvas, never this flag.
  const [maskPainted, setMaskPainted] = useState(false);
  const [inpaintBox, setInpaintBox] = useState<{ w: number; h: number } | null>(null);
  const inpaintBoxRef = useRef<HTMLDivElement | null>(null);
  // Editor image area measurement + its display-only mask mirror
  // canvas (the Editor shows the mask composited over the image;
  // painting stays Inpaint-only).
  const [editorBox, setEditorBox] = useState<{ w: number; h: number } | null>(null);
  const editorBoxRef = useRef<HTMLDivElement | null>(null);
  const editorMaskDisplayRef = useRef<HTMLCanvasElement | null>(null);
  // The same mask mirror for the prompt row's source image area
  // (drawn by the same effect as the Editor image area's).
  const sourceMaskDisplayRef = useRef<HTMLCanvasElement | null>(null);

  const editorSourceIdentity =
    editorSource.kind === "job"
      ? `job:${editorSource.jobId}`
      : editorSource.kind === "upload"
        ? `upload:${editorSource.uploadId ?? editorSource.fileName ?? ""}:${editorSource.byteSize ?? ""}`
        : editorSource.kind === "saved"
          ? `saved:${editorSource.savedId}`
          : "none";
  // The EDITOR image's own natural size, measured from its
  // original file (displayUrl can be the resized display JPEG).
  // The name plate describes the DISPLAYED image, so it uses
  // this — NOT maskNatural, which is the img2img SOURCE's size
  // (the two slots are independent; using the source's size for
  // the plate showed the wrong dimensions whenever the
  // displayed image differed from the source, and no size at
  // all while no source was set — reported 2026-11-23).
  // The size-mismatch dot and 「画像サイズをあわせる」 are the
  // opposite: they follow the SOURCE's size (maskNatural).
  const [editorNatural, setEditorNatural] = useState<{
    w: number;
    h: number;
  } | null>(null);
  const editorNaturalIdentityRef = useRef<string | null>(null);
  useEffect(() => {
    if (editorNaturalIdentityRef.current === editorSourceIdentity) return;
    editorNaturalIdentityRef.current = editorSourceIdentity;
    const url = editorSource.imageUrl ?? editorSource.displayUrl;
    if (editorSource.kind === "none" || !url) {
      setEditorNatural(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setEditorNatural({ w: img.naturalWidth, h: img.naturalHeight });
      }
    };
    img.src = url;
    return () => {
      cancelled = true;
    };
  }, [editorSourceIdentity, editorSource]);
  const sourceIdentity =
    sourceImage.kind === "job"
      ? `job:${sourceImage.jobId}`
      : sourceImage.kind === "upload"
        ? `upload:${sourceImage.uploadId ?? sourceImage.fileName ?? ""}:${sourceImage.byteSize ?? ""}`
        : "none";
  const maskSourceRef = useRef<string | null>(null);
  useEffect(() => {
    if (maskSourceRef.current === sourceIdentity) return;
    maskSourceRef.current = sourceIdentity;
    maskDrawingRef.current = false;
    maskLastPointRef.current = null;
    // Size the mask from the ORIGINAL-resolution image: displayUrl
    // can be the resized display JPEG (max 1280px), whose pixel
    // size is NOT the init image's — the mask must match the init
    // image's real dimensions exactly.
    const sizingUrl = sourceImage.imageUrl ?? sourceImage.displayUrl;
    if (sourceImage.kind === "none" || !sizingUrl) {
      maskCanvasRef.current = null;
      setMaskNatural(null);
      setMaskPainted(false);
      setMaskVersion((v) => v + 1);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w <= 0 || h <= 0) return;
      const existing = maskCanvasRef.current;
      if (existing && existing.width === w && existing.height === h) {
        // Same pixel size as the image being replaced: keep the
        // painted mask (and its maskPainted mirror) untouched —
        // only the natural-size record is refreshed so the pane
        // mirrors redraw from the preserved canvas.
        setMaskNatural({ w, h });
        setMaskVersion((v) => v + 1);
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      maskCanvasRef.current = canvas;
      setMaskNatural({ w, h });
      setMaskPainted(false);
      setMaskVersion((v) => v + 1);
    };
    img.src = sizingUrl;
    return () => {
      cancelled = true;
    };
  }, [sourceIdentity, sourceImage.kind, sourceImage.imageUrl, sourceImage.displayUrl]);

  // Measure the Inpaint image area so the mask canvas can be laid
  // exactly over the image's drawn rectangle (letterboxing
  // included).
  useEffect(() => {
    if (tab !== "inpaint") return;
    const el = inpaintBoxRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setInpaintBox({ w: r.width, h: r.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tab]);

  // Mirror the offscreen mask onto the visible canvas whenever the
  // Inpaint pane (re)mounts or the mask is (re)created.
  useEffect(() => {
    if (tab !== "inpaint") return;
    const disp = maskDisplayRef.current;
    const src = maskCanvasRef.current;
    if (!disp || !src) return;
    if (disp.width !== src.width) disp.width = src.width;
    if (disp.height !== src.height) disp.height = src.height;
    const ctx = disp.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, disp.width, disp.height);
    ctx.drawImage(src, 0, 0);
  }, [tab, maskNatural, inpaintBox]);

  // Measure the Editor image area (same letterbox math as the
  // Inpaint pane) so its display-only mask mirror can be laid
  // exactly over the image's drawn rectangle.
  useEffect(() => {
    if (tab !== "editor") return;
    const el = editorBoxRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setEditorBox({ w: r.width, h: r.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tab]);

  // Mirror the offscreen mask onto the Editor pane's display-only
  // canvases (the image area's and the source image area's)
  // whenever the Editor (re)mounts, the mask is (re)created,
  // or the painted state flips (painting itself happens only in
  // the Inpaint pane, so returning here is what refreshes it).
  useEffect(() => {
    if (tab !== "editor") return;
    const src = maskCanvasRef.current;
    if (!src) return;
    for (const disp of [editorMaskDisplayRef.current, sourceMaskDisplayRef.current]) {
      if (!disp) continue;
      if (disp.width !== src.width) disp.width = src.width;
      if (disp.height !== src.height) disp.height = src.height;
      const ctx = disp.getContext("2d");
      if (!ctx) continue;
      ctx.clearRect(0, 0, disp.width, disp.height);
      ctx.drawImage(src, 0, 0);
    }
  }, [tab, maskNatural, editorBox, maskPainted, img2imgChecked]);

  function syncMaskDisplay() {
    const disp = maskDisplayRef.current;
    const src = maskCanvasRef.current;
    if (!disp || !src) return;
    const ctx = disp.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, disp.width, disp.height);
    ctx.drawImage(src, 0, 0);
  }

  // Pointer position on the display canvas, converted to mask
  // (natural-pixel) coordinates; `scale` is natural width / display
  // width. The brush diameter is specified in image (natural)
  // pixels and used as-is on the natural-size mask.
  function maskPointFromEvent(
    e: ReactPointerEvent<HTMLCanvasElement>,
  ): { x: number; y: number; scale: number } | null {
    const disp = maskDisplayRef.current;
    if (!disp) return null;
    const rect = disp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * disp.width,
      y: ((e.clientY - rect.top) / rect.height) * disp.height,
      scale: disp.width / rect.width,
    };
  }

  function drawMaskStroke(
    from: { x: number; y: number },
    to: { x: number; y: number },
  ) {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.lineWidth = Number(brushSize) || 100;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (penTool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0, 0, 0, 1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(255, 255, 255, 1)";
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.globalCompositeOperation = "source-over";
    // A pen stroke always leaves paint behind; the eraser case is
    // settled exactly on pointer-up (see onMaskPointerEnd).
    if (penTool !== "eraser") setMaskPainted(true);
    syncMaskDisplay();
  }

  function onMaskPointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    // A second finger is the start of a pinch, never a stroke.
    if (maskDrawingRef.current) return;
    const point = maskPointFromEvent(e);
    if (!point) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic or already-released pointer: painting still
      // works without capture.
    }
    // Snapshot the mask so a pinch can roll this stroke back.
    const src = maskCanvasRef.current;
    if (src) {
      if (!maskSnapshotRef.current) {
        maskSnapshotRef.current = document.createElement("canvas");
      }
      const snap = maskSnapshotRef.current;
      snap.width = src.width;
      snap.height = src.height;
      snap.getContext("2d")?.drawImage(src, 0, 0);
    }
    maskDrawingRef.current = true;
    maskLastPointRef.current = point;
    // A line from the point to itself, with a round cap, paints
    // the brush circle centred on the pointer.
    drawMaskStroke(point, point);
  }

  function onMaskPointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!maskDrawingRef.current) return;
    const point = maskPointFromEvent(e);
    if (!point) return;
    const last = maskLastPointRef.current ?? point;
    // Interpolate from the previous position so a fast drag leaves
    // no gaps.
    drawMaskStroke(last, point);
    maskLastPointRef.current = point;
  }

  function onMaskPointerEnd(e: ReactPointerEvent<HTMLCanvasElement>) {
    maskDrawingRef.current = false;
    maskLastPointRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    // Exact re-check at stroke end: an eraser pass may have
    // removed the last painted pixel.
    setMaskPainted(maskHasPaint());
  }

  // A pinch starting mid-stroke cancels the stroke: the mask
  // rolls back to the snapshot taken when the stroke began, so
  // the pinch leaves no paint (and un-erases nothing either).
  function cancelMaskStrokeForPinch() {
    if (!maskDrawingRef.current) return;
    maskDrawingRef.current = false;
    maskLastPointRef.current = null;
    const canvas = maskCanvasRef.current;
    const snap = maskSnapshotRef.current;
    if (canvas && snap && canvas.width === snap.width && canvas.height === snap.height) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.globalCompositeOperation = "source-over";
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(snap, 0, 0);
      }
      syncMaskDisplay();
    }
    setMaskPainted(maskHasPaint());
  }

  // Clear the whole mask back to fully transparent (the Inpaint
  // pane's round trash button): the offscreen canvas is wiped,
  // the visible mirror is re-synced, and the painted flag drops —
  // so the effective mode falls back from inpaint to img2img,
  // exactly as an eraser pass over the last pixel would leave it.
  // No confirmation: the button is the whole gesture.
  function clearMask() {
    const canvas = maskCanvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    maskDrawingRef.current = false;
    maskLastPointRef.current = null;
    syncMaskDisplay();
    setMaskPainted(false);
    setMaskVersion((v) => v + 1);
  }

  // True when at least one mask pixel is painted (alpha > 0).
  function maskHasPaint(): boolean {
    const canvas = maskCanvasRef.current;
    if (!canvas) return false;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 0) return true;
    }
    return false;
  }

  // Exports the mask as a base64 opaque binary PNG at natural size:
  // painted pixels (alpha > 0) become white (255), everything else
  // black (0) — the display's 50% white is never sent as grey.
  function exportMaskBase64(): string | null {
    const canvas = maskCanvasRef.current;
    if (!canvas) return null;
    const sctx = canvas.getContext("2d");
    if (!sctx) return null;
    const src = sctx.getImageData(0, 0, canvas.width, canvas.height);
    const out = document.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const octx = out.getContext("2d");
    if (!octx) return null;
    const dst = octx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < src.data.length; i += 4) {
      const v = (src.data[i + 3] ?? 0) > 0 ? 255 : 0;
      dst.data[i] = v;
      dst.data[i + 1] = v;
      dst.data[i + 2] = v;
      dst.data[i + 3] = 255;
    }
    octx.putImageData(dst, 0, 0);
    const url = out.toDataURL("image/png");
    return url.split(",")[1] ?? null;
  }

  // --- 画像加工の描画 layer ---
  // The drawing lives on the current-layer canvas in the DOM
  // (see the canvas stack at the refs above), sized to the Editor
  // image's NATURAL pixels and laid exactly over the image's
  // drawn (object-contain) rectangle. Entering the pane always
  // resets the layer (onEnterProcessPane calls resetDrawLayer),
  // and the canvas element itself is discarded
  // on unmount, so the layer's lifetime is one pane visit; this
  // effect only tracks the natural size and clears the layer
  // state when the source identity changes.
  const drawSourceRef = useRef<string | null>(null);
  const processSourceIdentity =
    processSource == null
      ? "none"
      : processSource.kind === "job"
        ? `job:${processSource.jobId}`
        : processSource.kind === "upload"
          ? `upload:${processSource.uploadId ?? processSource.fileName ?? ""}:${processSource.byteSize ?? ""}`
          : processSource.kind === "saved"
            ? `saved:${processSource.savedId}`
            : "none";
  useEffect(() => {
    if (drawSourceRef.current === processSourceIdentity) return;
    drawSourceRef.current = processSourceIdentity;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    discardDrawPreview();
    resetDrawLayer();
    const sizingUrl = processSource?.imageUrl ?? processSource?.displayUrl;
    if (!processSource || processSource.kind === "none" || !sizingUrl) {
      setDrawNatural(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w <= 0 || h <= 0) return;
      setDrawNatural({ w, h });
    };
    img.src = sizingUrl;
    return () => {
      cancelled = true;
    };
  }, [processSourceIdentity, processSource]);

  // Measure the process image area so the drawing canvas can be
  // laid exactly over the image's drawn rectangle.
  useEffect(() => {
    if (tab !== "process") return;
    const el = processBoxRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setProcessBox({ w: r.width, h: r.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tab]);

  // The composite canvases are fresh elements on every mount;
  // rebuild their contents from the stored layer images whenever
  // the process pane (re)mounts or the geometry settles. The
  // same pass fills the initial layer with the source image
  // copy on a fresh pane entry.
  const processMountTabRef = useRef("");
  useEffect(() => {
    if (tab !== "process") {
      processMountTabRef.current = tab;
      return;
    }
    rebuildDrawComposites();
    initDrawSourceLayer();
    // Returning from a detour (text pane) remounts the canvas
    // elements blank; the active layer's bitmap lives only on
    // its canvas, so reload it from the stored data. Gated to
    // the tab change itself: processBox resizes must not
    // reload, or un-stashed strokes would be lost.
    if (
      processMountTabRef.current !== "process" &&
      !drawSourceInitPendingRef.current
    ) {
      loadDrawLayerToCanvas(drawActiveLayerRef.current);
    }
    processMountTabRef.current = tab;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, drawNatural, processBox]);

  // After a canvas resize (layer cutout), the canvas
  // elements come back cleared at the new size: repaint
  // the active layer and the composites.
  useEffect(() => {
    if (tab !== "process" || !drawReloadPendingRef.current) return;
    drawReloadPendingRef.current = false;
    loadDrawLayerToCanvas(drawActiveLayerRef.current);
    rebuildDrawComposites();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, drawNatural, panelCapacity]);

  // Expand the painted bounding box by a committed pen path
  // (points ± brush radius). Called only on commit — a discarded
  // preview stroke never expands it, and the eraser never does.
  function expandDrawBBox(
    points: { x: number; y: number }[],
    brush: number,
  ) {
    const r = (Number(brush) || 0) / 2;
    const cur = drawBBoxRef.current;
    let minX = cur?.minX ?? Infinity;
    let minY = cur?.minY ?? Infinity;
    let maxX = cur?.maxX ?? -Infinity;
    let maxY = cur?.maxY ?? -Infinity;
    for (const p of points) {
      if (p.x - r < minX) minX = p.x - r;
      if (p.y - r < minY) minY = p.y - r;
      if (p.x + r > maxX) maxX = p.x + r;
      if (p.y + r > maxY) maxY = p.y + r;
    }
    if (!Number.isFinite(minX)) return;
    drawBBoxRef.current = { minX, minY, maxX, maxY };
  }

  // The layer as a stored image: a copy of the current-layer
  // canvas cropped to the painted bounding box (plus a 2px
  // margin against antialiasing fringes, clamped to the canvas),
  // together with the offset it belongs at. This is the form
  // inactive layers will be kept in; with a single layer it is
  // materialized on demand by the eyedropper and the save export,
  // which draw it back at its offset through drawStoredImage.
  // Null while nothing has been committed.
  function materializeDrawLayerImage(): DrawStoredImage | null {
    return cropLayerImage(drawCurrentRef.current, drawBBoxRef.current);
  }

  // Crop an arbitrary full-size canvas to a bbox (see
  // materializeDrawLayerImage for the margin/clamp rules).
  function cropLayerImage(
    src: HTMLCanvasElement | null,
    bbox: DrawBBox | null,
  ): DrawStoredImage | null {
    if (!src || !bbox || src.width <= 0 || src.height <= 0) return null;
    const x = Math.max(0, Math.floor(bbox.minX) - 2);
    const y = Math.max(0, Math.floor(bbox.minY) - 2);
    const x2 = Math.min(src.width, Math.ceil(bbox.maxX) + 2);
    const y2 = Math.min(src.height, Math.ceil(bbox.maxY) + 2);
    const w = x2 - x;
    const h = y2 - y;
    if (w <= 0 || h <= 0) return null;
    const image = document.createElement("canvas");
    image.width = w;
    image.height = h;
    const ctx = image.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(src, x, y, w, h, 0, 0, w, h);
    return { image, x, y, w, h };
  }

  // Draw a stored layer image onto a full-size context at its
  // recorded offset — the one compositing path every consumer
  // (eyedropper, save export, lower/upper composites) goes
  // through.
  function drawStoredImage(
    ctx: CanvasRenderingContext2D,
    stored: { image: HTMLCanvasElement; x: number; y: number },
  ) {
    ctx.drawImage(stored.image, stored.x, stored.y);
  }

  // Draw an INACTIVE layer's content (stored raster image, or a
  // cutout layer's bitmap through its affine) onto a full-size
  // context. The caller sets globalAlpha / composite op.
  function drawInactiveLayerData(
    ctx: CanvasRenderingContext2D,
    data: DrawLayerData,
  ) {
    if (data.cutout) {
      drawBitmapAffine(
        ctx,
        data.cutout.image,
        data.cutout.x,
        data.cutout.y,
        data.cutout.affine,
      );
    } else if (data.stored) {
      drawStoredImage(ctx, data.stored);
    }
  }

  // --- outline effect (keim 2026-12-19) ------------------
  // The stroke is generated from the layer alpha in page
  // coordinates (image pixels) and painted as a separate
  // normal-blend element attached to the layer: below the
  // subject for the outside position, above it for inside /
  // center (where the band must cover the subject edge).
  // Its opacity is the layer alpha times the effect
  // opacity; the layer blend mode applies to the subject
  // only, so a white fringe survives a multiply layer.
  function invalidateOutline(id: number) {
    drawOutlineCacheRef.current.delete(id);
  }

  function outlineCanvasFromBand(
    sdf: Float32Array,
    w: number,
    h: number,
    originX: number,
    originY: number,
    effect: LayerOutlineEffect,
  ): { canvas: HTMLCanvasElement; x: number; y: number } {
    const { rgba, bounds } = outlineBandRGBA(sdf, w, h, effect);
    const canvas = document.createElement("canvas");
    if (!bounds) {
      canvas.width = 1;
      canvas.height = 1;
      return { canvas, x: originX, y: originY };
    }
    const bw = bounds.maxX - bounds.minX + 1;
    const bh = bounds.maxY - bounds.minY + 1;
    canvas.width = bw;
    canvas.height = bh;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const cropped = new Uint8ClampedArray(bw * bh * 4);
      for (let y = 0; y < bh; y++) {
        const srcRow = ((bounds.minY + y) * w + bounds.minX) * 4;
        cropped.set(rgba.subarray(srcRow, srcRow + bw * 4), y * bw * 4);
      }
      ctx.putImageData(new ImageData(cropped, bw, bh), 0, 0);
    }
    return { canvas, x: originX + bounds.minX, y: originY + bounds.minY };
  }

  // The layer's alpha over a page-coordinate region. Cutout
  // layers render through their affine; the active raster
  // layer reads its live canvas (falling back to the stored
  // image when the canvas is blank after a remount).
  function outlineSubjectAlpha(
    id: number,
    data: DrawLayerData,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
  ): Uint8ClampedArray | null {
    const tmp = document.createElement("canvas");
    tmp.width = rw;
    tmp.height = rh;
    const ctx = tmp.getContext("2d");
    if (!ctx) return null;
    if (data.cutout) {
      const shift: AffineMatrix = {
        a: 1, b: 0, c: 0, d: 1, e: -rx, f: -ry,
      };
      drawBitmapAffine(
        ctx,
        data.cutout.image,
        data.cutout.x,
        data.cutout.y,
        affineCompose(shift, data.cutout.affine),
      );
    } else if (
      data.stored &&
      (id !== drawActiveLayerRef.current || !drawHasPaint())
    ) {
      ctx.drawImage(data.stored.image, data.stored.x - rx, data.stored.y - ry);
    } else {
      const cur = drawCurrentRef.current;
      if (!cur) return null;
      ctx.drawImage(cur, rx, ry, rw, rh, 0, 0, rw, rh);
    }
    const px = ctx.getImageData(0, 0, rw, rh).data;
    const alpha = new Uint8ClampedArray(rw * rh);
    for (let i = 0; i < rw * rh; i++) alpha[i] = px[i * 4 + 3] ?? 0;
    return alpha;
  }

  // The cached outline bitmap for a layer, generating it
  // (alpha extract + EDT + band) on a cache miss. The
  // distance field is retained only for the active layer,
  // where the parameter sliders redraw the band from it.
  function getOutlineEntry(id: number, data: DrawLayerData) {
    const effect = data.outline;
    if (!effect?.enabled || !data.painted) return null;
    const cached = drawOutlineCacheRef.current.get(id);
    if (
      cached &&
      cached.threshold === effect.threshold &&
      cached.version === data.contentVersion
    ) {
      return cached;
    }
    const bbox =
      id === drawActiveLayerRef.current
        ? (drawBBoxRef.current ?? data.bbox)
        : data.bbox;
    if (!bbox) return null;
    const capW = drawCurrentRef.current?.width ?? panelCapacityRef.current.w;
    const capH = drawCurrentRef.current?.height ?? panelCapacityRef.current.h;
    const margin = OUTLINE_WIDTH_MAX + 2;
    const rx = Math.max(0, Math.floor(bbox.minX) - margin);
    const ry = Math.max(0, Math.floor(bbox.minY) - margin);
    const rx2 = Math.min(capW, Math.ceil(bbox.maxX) + margin);
    const ry2 = Math.min(capH, Math.ceil(bbox.maxY) + margin);
    const rw = rx2 - rx;
    const rh = ry2 - ry;
    if (rw <= 0 || rh <= 0) return null;
    const alpha = outlineSubjectAlpha(id, data, rx, ry, rw, rh);
    if (!alpha) return null;
    const sdf = signedDistanceField(alpha, rw, rh, effect.threshold);
    const { canvas, x, y } = outlineCanvasFromBand(sdf, rw, rh, rx, ry, effect);
    const entry = {
      canvas,
      x,
      y,
      sdf: id === drawActiveLayerRef.current ? sdf : null,
      sdfX: rx,
      sdfY: ry,
      sdfW: rw,
      sdfH: rh,
      threshold: effect.threshold,
      version: data.contentVersion,
    };
    drawOutlineCacheRef.current.set(id, entry);
    return entry;
  }

  // Redraw the band from the retained distance field after
  // a width / color / position change; without a field the
  // entry is dropped and regenerated on next paint.
  function redrawOutlineBand(id: number, data: DrawLayerData) {
    const effect = data.outline;
    const entry = drawOutlineCacheRef.current.get(id);
    if (!effect || !entry?.sdf) {
      invalidateOutline(id);
      return;
    }
    const { canvas, x, y } = outlineCanvasFromBand(
      entry.sdf,
      entry.sdfW,
      entry.sdfH,
      entry.sdfX,
      entry.sdfY,
      effect,
    );
    entry.canvas = canvas;
    entry.x = x;
    entry.y = y;
  }

  function paintOutlineInto(
    ctx: CanvasRenderingContext2D,
    id: number,
    data: DrawLayerData,
    opacityScale: number,
    transform?: AffineMatrix,
  ) {
    const effect = data.outline;
    if (!effect?.enabled) return;
    const entry = getOutlineEntry(id, data);
    if (!entry) return;
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = Math.max(
      0,
      Math.min(1, (effect.opacity / 100) * opacityScale),
    );
    if (transform) {
      drawBitmapAffine(ctx, entry.canvas, entry.x, entry.y, transform);
    } else {
      ctx.drawImage(entry.canvas, entry.x, entry.y);
    }
    ctx.restore();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  // Paint one layer (outline + subject) in stack order.
  // The subject callback sets its own blend / alpha.
  // opacityScale defaults to the layer alpha; thumbnails
  // and the merge bake pass 1 for the layer whose alpha
  // the result retains.
  function paintLayerWithOutline(
    ctx: CanvasRenderingContext2D,
    id: number,
    data: DrawLayerData,
    subject: () => void,
    opacityScale: number = data.alpha / 100,
  ) {
    const position = data.outline?.enabled ? data.outline.position : null;
    if (position === "outside") {
      paintOutlineInto(ctx, id, data, opacityScale);
    }
    subject();
    if (position === "inside" || position === "center") {
      paintOutlineInto(ctx, id, data, opacityScale);
    }
  }

  // The active layer's outline on its dedicated canvas
  // (below the subject for outside, above for inside /
  // center). During a transform drag the cached bitmap is
  // drawn through the drag affine as an approximation; the
  // drop settles the pixels and regenerates it exactly, so
  // the width returns to the specified image pixels.
  function paintActiveOutline(transform?: AffineMatrix) {
    const clear = (canvas: HTMLCanvasElement | null) => {
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    clear(drawOutlineBelowRef.current);
    clear(drawOutlineAboveRef.current);
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    if (!data?.outline?.enabled || !data.visible) return;
    const target =
      data.outline.position === "outside"
        ? drawOutlineBelowRef.current
        : drawOutlineAboveRef.current;
    const ctx = target?.getContext("2d");
    if (!target || !ctx) return;
    paintOutlineInto(ctx, id, data, data.alpha / 100, transform);
  }

  // Edit the active layer's outline effect (the property
  // popup). Threshold changes re-run the EDT; width / color
  // / position redraw the band from the cached field.
  function updateOutlineEffect(patch: Partial<LayerOutlineEffect>) {
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    const prev = data.outline;
    data.outline = {
      ...(prev ?? DEFAULT_OUTLINE_EFFECT),
      ...patch,
      enabled: patch.enabled ?? prev?.enabled ?? false,
    };
    markProcessModified();
    if (
      patch.threshold !== undefined &&
      patch.threshold !== prev?.threshold
    ) {
      invalidateOutline(id);
    } else if (
      patch.width !== undefined ||
      patch.color !== undefined ||
      patch.position !== undefined
    ) {
      redrawOutlineBand(id, data);
    }
    drawThumbsRef.current.set(
      id,
      data.painted ? makeDrawThumb() : null,
    );
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // The frame quad of a cutout layer: its base rect corners
  // mapped through its affine.
  function cutoutFrameQuad(cutout: DrawCutout): LayerQuad {
    const w = cutout.image.width;
    const h = cutout.image.height;
    return [
      affineApply(cutout.affine, cutout.x, cutout.y),
      affineApply(cutout.affine, cutout.x + w, cutout.y),
      affineApply(cutout.affine, cutout.x + w, cutout.y + h),
      affineApply(cutout.affine, cutout.x, cutout.y + h),
    ];
  }

  // Rasterize the active layer if it is a cutout layer: the
  // current canvas already shows its rendered appearance, so
  // rasterizing is just dropping the parametric form and
  // treating those pixels as an ordinary raster layer. Called
  // before any pixel edit (pen stroke, crop erase, ...).
  function rasterizeActiveCutout() {
    const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    if (!data?.cutout) return;
    data.cutout = null;
    data.bbox = drawBBoxRef.current;
    data.painted = drawHasPaint();
  }

  // --- layer management (order bottom -> top) ---

  function syncDrawLayerUI() {
    setDrawLayers(
      drawLayerOrderRef.current.map((id) => ({
        id,
        thumb: drawThumbsRef.current.get(id) ?? null,
        visible: drawLayerDataRef.current.get(id)?.visible ?? true,
        blend: drawLayerDataRef.current.get(id)?.blend ?? "source-over",
        alpha: drawLayerDataRef.current.get(id)?.alpha ?? 100,
        painted: drawLayerDataRef.current.get(id)?.painted ?? false,
        outline: (() => {
          const o = drawLayerDataRef.current.get(id)?.outline;
          return o ? { ...o } : null;
        })(),
        outlineGeom: (() => {
          const e = drawOutlineCacheRef.current.get(id);
          return e
            ? { x: e.x, y: e.y, w: e.canvas.width, h: e.canvas.height }
            : null;
        })(),
      })),
    );
    setActiveDrawLayerId(drawActiveLayerRef.current);
  }

  function anyDrawLayerPainted(): boolean {
    for (const d of drawLayerDataRef.current.values()) {
      if (d.painted) return true;
    }
    return false;
  }

  // A small square PNG of one layer (keim 2026-12-19
  // revision): the panel-frame bounding box cropped with
  // its SHORT side matched to the square (cover, centered;
  // the long side's overflow is cropped), so the thumbnail
  // shows where the layer sits inside the frame.
  function makeLayerThumb(
    id: number,
    mask: { x: number; y: number }[] | null = panelMask,
  ): string | null {
    const data = drawLayerDataRef.current.get(id);
    if (!data?.painted) return null;
    const bb = drawNatural
      ? panelMaskBBox(mask, drawNatural, panelOriginRef.current)
      : null;
    const bw = bb ? Math.max(1, bb.maxX - bb.minX) : 0;
    const bh = bb ? Math.max(1, bb.maxY - bb.minY) : 0;
    if (!bb || bw <= 0 || bh <= 0) return null;
    const THUMB_PX = 144;
    const scale = THUMB_PX / Math.min(bw, bh);
    const c = document.createElement("canvas");
    c.width = THUMB_PX;
    c.height = THUMB_PX;
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    ctx.save();
    ctx.translate(THUMB_PX / 2, THUMB_PX / 2);
    ctx.scale(scale, scale);
    ctx.translate(-(bb.minX + bw / 2), -(bb.minY + bh / 2));
    const paintSubject = () => {
      const src = drawCurrentRef.current;
      if (
        id === drawActiveLayerRef.current &&
        !data.cutout &&
        !drawReloadPendingRef.current &&
        src &&
        src.width > 0
      ) {
        ctx.drawImage(src, 0, 0);
      } else {
        drawInactiveLayerData(ctx, data);
      }
    };
    if (data.outline?.enabled) {
      paintLayerWithOutline(ctx, id, data, paintSubject, 1);
    } else {
      paintSubject();
    }
    ctx.restore();
    return c.toDataURL("image/png");
  }

  function makeDrawThumb(): string | null {
    return makeLayerThumb(drawActiveLayerRef.current);
  }

  // Refresh every layer's thumbnail for a (possibly new)
  // panel mask; called from ensurePanelCapacity so mask
  // drops / resets / layer-tool transitions keep the bbox
  // crop in sync for inactive layers too.
  function regenerateAllDrawThumbs(
    mask: { x: number; y: number }[] | null,
  ) {
    for (const id of drawLayerOrderRef.current) {
      const data = drawLayerDataRef.current.get(id);
      drawThumbsRef.current.set(
        id,
        data?.painted ? makeLayerThumb(id, mask) : null,
      );
    }
    syncDrawLayerUI();
  }

  // Settle the active layer's painted flag / thumbnail / the
  // shared drawPainted state after a stroke ends. Called from
  // every path that used to end with setDrawPainted(drawHasPaint()).
  function noteActiveDrawLayerPainted() {
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    const painted = drawHasPaint();
    if (data) {
      data.painted = painted;
      data.contentVersion++;
    }
    invalidateOutline(id);
    drawThumbsRef.current.set(id, painted ? makeDrawThumb() : null);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    paintActiveOutline();
  }

  // Park the active layer into its record (stored image + bbox +
  // painted flag + thumbnail) before another layer takes over
  // the current canvas.
  function stashActiveDrawLayer() {
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    if (data.cutout) {
      // A cutout layer stays parametric while inactive; its
      // bitmap + affine are the record, no pixel crop is made.
      data.stored = null;
      data.bbox = drawBBoxRef.current;
      data.painted = true;
    } else {
      data.stored = materializeDrawLayerImage();
      data.bbox = drawBBoxRef.current;
      data.painted = drawHasPaint();
    }
    drawThumbsRef.current.set(id, data.painted ? makeDrawThumb() : null);
  }

  // Bring a layer's stored image onto the current canvas and
  // restore its bbox as the live one.
  function loadDrawLayerToCanvas(id: number) {
    const data = drawLayerDataRef.current.get(id);
    drawBBoxRef.current = data?.bbox ?? null;
    const canvas = drawCurrentRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (data) drawInactiveLayerData(ctx, data);
  }

  // Rebuild the lower / upper composite canvases from the stored
  // images of the layers below / above the active one. Runs on
  // layer switches, reorders, additions, deletions and pane
  // (re)mounts — never per stroke (strokes touch only the
  // current canvas).
  function rebuildDrawComposites() {
    const order = drawLayerOrderRef.current;
    const ai = order.indexOf(drawActiveLayerRef.current);
    const paint = (
      canvas: HTMLCanvasElement | null,
      ids: number[],
    ) => {
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const id of ids) {
        const d = drawLayerDataRef.current.get(id);
        if (d && (d.stored || d.cutout) && d.visible) {
          // Each layer blends / fades against what is already in
          // the composite below it. (The composite is later drawn
          // over the rest of the stack as-is, so the bottom layer
          // of a composite does not blend against the content
          // under the composite itself.)
          paintLayerWithOutline(ctx, id, d, () => {
            ctx.globalAlpha = Math.max(0, Math.min(100, d.alpha)) / 100;
            ctx.globalCompositeOperation =
              d.blend as GlobalCompositeOperation;
            drawInactiveLayerData(ctx, d);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = "source-over";
          });
        }
      }
    };
    paint(drawLowerRef.current, ai > 0 ? order.slice(0, ai) : []);
    paintUpperDrawLayers();
    paintActiveOutline();
  }

  // Paint each upper layer's raw bitmap into its own canvas.
  // The canvas element's style carries the layer's blend mode
  // and alpha (CSS mix-blend-mode / opacity), exactly like the
  // current layer's canvas — so an upper layer blends against
  // the whole stack below it, matching the save-time flatten
  // (compositeDrawLayers). (The former single upper composite
  // baked the upper layers together first, so the group's
  // bottom layer never blended against the current layer and
  // upper layers displayed as normal blends — bug reported by
  // keim on 2026-12-06.) Idempotent: also run from an effect
  // after renders that change the layer UI state, because a
  // freshly mounted upper canvas is not in the ref map yet
  // when a layer operation calls rebuildDrawComposites.
  function paintUpperDrawLayers() {
    let generatedOutline = false;
    for (const [id, canvas] of drawUpperRefs.current) {
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const d = drawLayerDataRef.current.get(id);
      if (d && (d.stored || d.cutout) && d.visible) {
        drawInactiveLayerData(ctx, d);
      }
    }
    for (const [id, canvas] of drawUpperOutlineRefs.current) {
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const d = drawLayerDataRef.current.get(id);
      if (!d?.outline?.enabled || !d.visible) continue;
      const had = drawOutlineCacheRef.current.has(id);
      const entry = getOutlineEntry(id, d);
      if (!entry) continue;
      if (!had) generatedOutline = true;
      // The canvas is crop-sized at the entry geometry; the
      // element style carries opacity / visibility.
      ctx.drawImage(entry.canvas, 0, 0);
    }
    if (generatedOutline) syncDrawLayerUI();
  }

  function selectDrawLayer(id: number) {
    if (id === drawActiveLayerRef.current) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Layer cutout (keim 2026-12-09): resize the working
  // image to the active layer's size. Every layer is
  // baked into the new frame (content outside is
  // clipped; cutout layers lose their parametric form,
  // like a merge). The canvas elements resize through
  // drawNatural; the reload effect below then repaints
  // the active layer.
  const drawReloadPendingRef = useRef(false);
  function cropCanvasToActiveLayer() {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const activeId = drawActiveLayerRef.current;
    const active = drawLayerDataRef.current.get(activeId);
    const canvas = drawCurrentRef.current;
    if (!active || !canvas || !active.bbox) return;
    const W = canvas.width;
    const H = canvas.height;
    const bb = active.bbox;
    const rx = Math.max(0, Math.min(W - 1, Math.floor(bb.minX)));
    const ry = Math.max(0, Math.min(H - 1, Math.floor(bb.minY)));
    const rx2 = Math.max(rx + 1, Math.min(W, Math.ceil(bb.maxX) + 1));
    const ry2 = Math.max(ry + 1, Math.min(H, Math.ceil(bb.maxY) + 1));
    const w = rx2 - rx;
    const h = ry2 - ry;
    if (w <= 0 || h <= 0) return;
    if (rx === 0 && ry === 0 && w === W && h === H) return;
    // Every layer becomes a cutout layer (keim
    // 2026-12-09): the bitmaps are kept whole and the
    // resize is expressed as a translation in each
    // layer's affine, so content outside the new
    // frame is not destroyed.
    const shift: AffineMatrix = { a: 1, b: 0, c: 0, d: 1, e: -rx, f: -ry };
    for (const [id, data] of drawLayerDataRef.current) {
      if (!data.stored && !data.cutout) {
        data.bbox = null;
        drawThumbsRef.current.set(id, null);
        continue;
      }
      if (data.cutout) {
        data.cutout = {
          ...data.cutout,
          affine: affineCompose(shift, data.cutout.affine),
        };
      } else if (data.stored) {
        data.cutout = {
          image: data.stored.image,
          x: data.stored.x,
          y: data.stored.y,
          affine: shift,
        };
        data.stored = null;
      }
      if (data.bbox) {
        data.bbox = {
          minX: data.bbox.minX - rx,
          minY: data.bbox.minY - ry,
          maxX: data.bbox.maxX - rx,
          maxY: data.bbox.maxY - ry,
        };
      }
      invalidateOutline(id);
      if (data.painted) {
        const solo = document.createElement("canvas");
        solo.width = w;
        solo.height = h;
        const soloCtx = solo.getContext("2d");
        if (soloCtx) {
          paintLayerWithOutline(
            soloCtx,
            id,
            data,
            () => drawInactiveLayerData(soloCtx, data),
            1,
          );
          const tscale = Math.min(56 / w, 56 / h, 1);
          const tc = document.createElement("canvas");
          tc.width = Math.max(1, Math.round(w * tscale));
          tc.height = Math.max(1, Math.round(h * tscale));
          tc.getContext("2d")?.drawImage(solo, 0, 0, tc.width, tc.height);
          drawThumbsRef.current.set(id, tc.toDataURL("image/png"));
        }
      } else {
        drawThumbsRef.current.set(id, null);
      }
    }
    drawBBoxRef.current =
      drawLayerDataRef.current.get(activeId)?.bbox ?? null;
    clearCropSelection();
    markProcessModified();
    drawReloadPendingRef.current = true;
    panelOriginRef.current = { x: 0, y: 0 };
    setPanelOrigin({ x: 0, y: 0 });
    setPanelMask(null);
    const cap = panelCapacityNeeded({ w, h });
    panelCapacityRef.current = cap;
    setPanelCapacity(cap);
    setDrawNatural({ w, h });
    processZoom.resetView();
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
  }

  // Add a new empty layer directly above the active one and
  // make it active.
  function addDrawLayer() {
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const id = drawLayerSeqRef.current++;
    const ai = order.indexOf(drawActiveLayerRef.current);
    order.splice(ai + 1, 0, id);
    drawLayerDataRef.current.set(id, {
      stored: null,
      cutout: null,
      bbox: null,
      painted: false,
      visible: true,
      blend: "source-over",
      alpha: 100,
      outline: null,
      contentVersion: 0,
    });
    drawThumbsRef.current.set(id, null);
    drawActiveLayerRef.current = id;
    markProcessModified();
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Move a layer to an absolute stack position (index into
  // the bottom→top order). The drag-reorder gestures' core.
  function reorderDrawLayerTo(id: number, toIdx: number) {
    const order = drawLayerOrderRef.current;
    const from = order.indexOf(id);
    if (from < 0) return;
    const clamped = Math.max(0, Math.min(order.length - 1, toIdx));
    if (from === clamped) return;
    order.splice(from, 1);
    order.splice(clamped, 0, id);
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // --- Layer drag reorder (thumbnail rail) ---
  // Both surfaces list the stack top-first. A press arms a
  // candidate: on the RAIL, moving past 10px starts the drag,
  // while holding still for 500ms opens the layer panel
  // instead (long-press). On the PANEL, holding still for
  // 450ms arms the drag (a press that moves first scrolls the
  // list and cancels via pointercancel). While armed,
  // crossing a sibling's midpoint live-reorders the stack.
  // A finished drag — and the rail long-press — swallows the
  // click that follows so it does not also select the layer.
  const [layerDragId, setLayerDragId] = useState<number | null>(null);
  const layerDragRef = useRef<{
    id: number;
    pointerId: number;
    surface: "panel" | "rail";
    startY: number;
    armed: boolean;
    el: HTMLElement;
    timer: number | undefined;
  } | null>(null);
  const layerDragSwallowRef = useRef(false);

  function layerDragOrderIndex(
    surface: "panel" | "rail",
    clientY: number,
  ): number {
    const attr = surface === "panel" ? "data-layer-row" : "data-layer-rail-thumb";
    const els = document.querySelectorAll(`[${attr}]`);
    let disp = 0;
    els.forEach((el) => {
      if (Number(el.getAttribute(attr)) === layerDragRef.current?.id) return;
      const r = el.getBoundingClientRect();
      if (clientY > r.top + r.height / 2) disp++;
    });
    // disp is the drop slot in display order (0 = top) among
    // the other layers; display slot p maps to order index
    // count-1-p.
    return drawLayerOrderRef.current.length - 1 - disp;
  }

  function onLayerDragPointerDown(
    e: ReactPointerEvent<HTMLElement>,
    id: number,
    surface: "panel" | "rail",
  ) {
    // Presses on a row's alpha slider keep their own drags;
    // presses anywhere else on the row (the visibility
    // buttons included) may arm a reorder drag — a drag
    // that armed swallows the click that follows it (the
    // buttons check layerDragSwallowRef themselves).
    if (surface === "panel" && (e.target as HTMLElement).closest("input")) return;
    const cand = {
      id,
      pointerId: e.pointerId,
      surface,
      startY: e.clientY,
      armed: false,
      el: e.currentTarget,
      timer: undefined as number | undefined,
    };
    layerDragRef.current = cand;
    cand.timer = window.setTimeout(() => {
      if (layerDragRef.current !== cand) return;
      if (surface === "rail") {
        // Long-press on a rail thumbnail opens the layer tool.
        // When it is already open the press is a no-op (the
        // tool toggle would close it) and the following click
        // still selects the layer.
        layerDragRef.current = null;
        if (!layerOpen) {
          layerDragSwallowRef.current = true;
          selectProcessTool("layer");
        }
      } else {
        cand.armed = true;
        setLayerDragId(id);
        try {
          cand.el.setPointerCapture(cand.pointerId);
        } catch {
          // Capture is best-effort; moves still target the row.
        }
      }
    }, surface === "rail" ? 500 : 450);
  }

  function onLayerDragPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const cand = layerDragRef.current;
    if (!cand || cand.pointerId !== e.pointerId) return;
    if (!cand.armed) {
      if (
        cand.surface === "rail" &&
        Math.abs(e.clientY - cand.startY) > 10
      ) {
        window.clearTimeout(cand.timer);
        cand.armed = true;
        setLayerDragId(cand.id);
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Best-effort, as above.
        }
      } else {
        return;
      }
    }
    e.preventDefault();
    reorderDrawLayerTo(
      cand.id,
      layerDragOrderIndex(cand.surface, e.clientY),
    );
  }

  function onLayerDragPointerEnd(e: ReactPointerEvent<HTMLElement>) {
    const cand = layerDragRef.current;
    if (!cand || cand.pointerId !== e.pointerId) return;
    window.clearTimeout(cand.timer);
    if (cand.armed) layerDragSwallowRef.current = true;
    layerDragRef.current = null;
    setLayerDragId(null);
  }

  function deleteDrawLayer(id: number) {
    const order = drawLayerOrderRef.current;
    if (order.length <= 1) return;
    const i = order.indexOf(id);
    if (i < 0) return;
    const wasActive = id === drawActiveLayerRef.current;
    if (wasActive && drawDrawingRef.current) cancelDrawStrokeForPinch();
    markProcessModified();
    order.splice(i, 1);
    drawLayerDataRef.current.delete(id);
    drawThumbsRef.current.delete(id);
    invalidateOutline(id);
    if (wasActive) {
      // Prefer the layer below; fall back to the one above.
      const next =
        order[i - 1] ?? order[i] ?? (order[order.length - 1] as number);
      drawActiveLayerRef.current = next;
      loadDrawLayerToCanvas(next);
    }
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Show / hide a layer. Hidden layers drop out of the
  // composites, the eyedropper sample and the save flatten; the
  // active layer's canvases are hidden via their style instead.
  function toggleDrawLayerVisible(id: number) {
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    markProcessModified();
    data.visible = !data.visible;
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Set a layer's visibility outright (the filter confirm
  // path rewrites the source layer's state).
  // A layer's blend mode / opacity, edited from its row in
  // the layer panel (keim 2026-12-06). The record is written
  // directly and the UI mirror re-renders; the active canvas
  // follows through its style, inactive layers through the
  // composites.
  function setDrawLayerBlend(id: number, blend: string) {
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    data.blend = blend;
    markProcessModified();
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  function setDrawLayerAlpha(id: number, alpha: number) {
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    data.alpha = Math.max(0, Math.min(100, Math.round(alpha) || 0));
    markProcessModified();
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Composite every visible drawing layer, bottom to top, onto
  // a full-size context, each with its own blend mode and
  // opacity (the active layer from its live canvas, the others
  // from their stored images). Shared by the save export and the
  // eyedropper so the flattened result always matches.
  function compositeDrawLayers(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
  ) {
    for (const id of drawLayerOrderRef.current) {
      const d = drawLayerDataRef.current.get(id);
      if (!d || !d.visible) continue;
      paintLayerWithOutline(ctx, id, d, () => {
        ctx.globalAlpha = Math.max(0, Math.min(100, d.alpha)) / 100;
        ctx.globalCompositeOperation = d.blend as GlobalCompositeOperation;
        if (id === drawActiveLayerRef.current) {
          const c = drawCurrentRef.current;
          if (c) ctx.drawImage(c, 0, 0, w, h);
        } else {
          drawInactiveLayerData(ctx, d);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      });
    }
  }

  // Fill the single initial layer with a copy of the source
  // image. Runs from the pane-mount effect; resetDrawLayer arms
  // the one-shot flag so only a fresh entry's initial layer is
  // filled (never a layer the user added later), a layer that
  // already has content is left alone, and a load that finishes
  // after a newer reset finds its layer record gone and drops
  // out.
  function initDrawSourceLayer() {
    if (!drawSourceInitPendingRef.current) return;
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    const canvas = drawCurrentRef.current;
    const url = processSource?.imageUrl ?? processSource?.displayUrl;
    if (!data || data.stored || data.painted || !canvas || !url) return;
    drawSourceInitPendingRef.current = false;
    void (async () => {
      let img =
        pickImageRef.current?.url === url ? pickImageRef.current.img : null;
      if (!img) {
        img = new Image();
        img.src = url;
        try {
          await img.decode();
        } catch {
          return;
        }
        pickImageRef.current = { url, img };
      }
      const live = drawLayerDataRef.current.get(id);
      const target = drawCurrentRef.current;
      if (!live || live.stored || live.painted || !target) return;
      if (drawHasPaint()) return;
      const full = document.createElement("canvas");
      full.width = img.naturalWidth;
      full.height = img.naturalHeight;
      const fctx = full.getContext("2d");
      if (!fctx) return;
      fctx.drawImage(img, 0, 0, full.width, full.height);
      live.stored = {
        image: full,
        x: panelOriginRef.current.x,
        y: panelOriginRef.current.y,
        w: full.width,
        h: full.height,
      };
      live.bbox = {
        minX: panelOriginRef.current.x,
        minY: panelOriginRef.current.y,
        maxX: panelOriginRef.current.x + full.width - 1,
        maxY: panelOriginRef.current.y + full.height - 1,
      };
      live.painted = true;
      live.contentVersion++;
      // The init layer is the active one: its live bbox follows
      // (a later stash materializes from it).
      drawBBoxRef.current = live.bbox;
      const ctx = target.getContext("2d");
      if (ctx) {
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, target.width, target.height);
        ctx.drawImage(
          full,
          panelOriginRef.current.x,
          panelOriginRef.current.y,
        );
      }
      drawThumbsRef.current.set(id, makeDrawThumb());
      setDrawPainted(true);
      syncDrawLayerUI();
      if (processDrawEntryRef.current) {
        processDrawEntryRef.current = false;
        addDrawLayer();
      }
    })();
  }

  // Duplicate the active layer directly above itself; the copy
  // becomes the active layer.
  function duplicateDrawLayer() {
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    markProcessModified();
    stashActiveDrawLayer();
    const srcId = drawActiveLayerRef.current;
    const src = drawLayerDataRef.current.get(srcId);
    if (!src) return;
    let storedCopy: DrawStoredImage | null = null;
    if (src.stored) {
      const c = document.createElement("canvas");
      c.width = src.stored.w;
      c.height = src.stored.h;
      const cctx = c.getContext("2d");
      if (!cctx) return;
      cctx.drawImage(src.stored.image, 0, 0);
      storedCopy = { ...src.stored, image: c };
    }
    // A cutout copy stays a cutout: the bitmap is never mutated
    // while parametric, so sharing it is safe; the affine is
    // copied so the two layers transform independently.
    const cutoutCopy: DrawCutout | null = src.cutout
      ? {
          image: src.cutout.image,
          x: src.cutout.x,
          y: src.cutout.y,
          affine: { ...src.cutout.affine },
        }
      : null;
    const id = drawLayerSeqRef.current++;
    drawLayerDataRef.current.set(id, {
      stored: storedCopy,
      cutout: cutoutCopy,
      bbox: src.bbox ? { ...src.bbox } : null,
      painted: src.painted,
      visible: src.visible,
      blend: src.blend,
      alpha: src.alpha,
      outline: src.outline ? { ...src.outline } : null,
      contentVersion: src.contentVersion,
    });
    const srcOutlineEntry = drawOutlineCacheRef.current.get(srcId);
    if (srcOutlineEntry) {
      drawOutlineCacheRef.current.set(id, { ...srcOutlineEntry });
    }
    drawThumbsRef.current.set(id, drawThumbsRef.current.get(srcId) ?? null);
    const ai = order.indexOf(srcId);
    order.splice(ai + 1, 0, id);
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  // Merge the active layer into the layer below it: the two are
  // composited (below first, then the active layer's live
  // pixels) into a single stored image under the below layer's
  // id, which becomes the active layer.
  function mergeDrawLayerDown() {
    const order = drawLayerOrderRef.current;
    const ai = order.indexOf(drawActiveLayerRef.current);
    if (ai <= 0) return;
    const canvas = drawCurrentRef.current;
    if (!canvas) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    const activeId = order[ai] as number;
    const belowId = order[ai - 1] as number;
    const below = drawLayerDataRef.current.get(belowId);
    const activeData = drawLayerDataRef.current.get(activeId);
    if (!below || !activeData) return;
    const activePainted = drawHasPaint();
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const tctx = tmp.getContext("2d");
    if (!tctx) return;
    paintLayerWithOutline(
      tctx,
      belowId,
      below,
      () => drawInactiveLayerData(tctx, below),
      1,
    );
    // Merge reflects the layer's blend mode and alpha
    // (keim 2026-12-15).
    paintLayerWithOutline(tctx, activeId, activeData, () => {
      tctx.save();
      tctx.globalAlpha = Math.max(0, Math.min(100, activeData.alpha)) / 100;
      tctx.globalCompositeOperation =
        activeData.blend as GlobalCompositeOperation;
      tctx.drawImage(canvas, 0, 0);
      tctx.restore();
    });
    // The baked outline extends the merged bbox by its
    // width (outside / center positions).
    const outlinePad = (d: DrawLayerData) =>
      d.outline?.enabled
        ? d.outline.position === "outside"
          ? d.outline.width
          : d.outline.position === "center"
            ? d.outline.width / 2
            : 0
        : 0;
    const padBox = (b: DrawBBox | null, pad: number): DrawBBox | null =>
      b
        ? {
            minX: b.minX - pad,
            minY: b.minY - pad,
            maxX: b.maxX + pad,
            maxY: b.maxY + pad,
          }
        : null;
    let bbox: DrawBBox | null = null;
    for (const b of [
      padBox(below.bbox, outlinePad(below)),
      padBox(drawBBoxRef.current, outlinePad(activeData)),
    ]) {
      if (!b) continue;
      bbox = bbox
        ? {
            minX: Math.min(bbox.minX, b.minX),
            minY: Math.min(bbox.minY, b.minY),
            maxX: Math.max(bbox.maxX, b.maxX),
            maxY: Math.max(bbox.maxY, b.maxY),
          }
        : { ...b };
    }
    below.stored = cropLayerImage(tmp, bbox);
    below.cutout = null;
    below.bbox = bbox;
    below.painted = below.painted || activePainted;
    below.outline = null;
    below.contentVersion++;
    invalidateOutline(belowId);
    invalidateOutline(activeId);
    order.splice(ai, 1);
    drawLayerDataRef.current.delete(activeId);
    drawThumbsRef.current.delete(activeId);
    drawActiveLayerRef.current = belowId;
    loadDrawLayerToCanvas(belowId);
    drawThumbsRef.current.set(
      belowId,
      below.painted ? makeDrawThumb() : null,
    );
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

  function drawPointFromEvent(
    e: { clientX: number; clientY: number },
  ): { x: number; y: number; scale: number } | null {
    const disp = drawCurrentRef.current;
    if (!disp) return null;
    const rect = disp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * disp.width,
      y: ((e.clientY - rect.top) / rect.height) * disp.height,
      scale: disp.width / rect.width,
    };
  }

  // Draws a list of dabs with the stroke's stamp. The stamp
  // is drawn (solid + blur) * 2 px across — wider than the
  // nominal brush size, which measures the 50%-alpha core.
  // Erasing draws the raw mask with destination-out (only the
  // alpha shape matters); painting draws the tinted stamp
  // with source-over.
  function dabPlacements(
    ctx: CanvasRenderingContext2D,
    placements: { x: number; y: number; angle: number }[],
    style: { spec: DrawPenType; color: string; brush: number },
    composite: "source-over" | "destination-out",
  ) {
    const spec = style.spec;
    const geo = stampGeometry(spec, style.brush);
    if (geo.total <= 0 || placements.length === 0) return;
    const image =
      composite === "destination-out"
        ? getStampMask(spec)
        : getTintedStamp(spec, style.color);
    const d = geo.total * 2;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, spec.alpha));
    ctx.globalCompositeOperation = composite;
    for (const p of placements) {
      ctx.save();
      ctx.translate(p.x, p.y);
      if (p.angle) ctx.rotate(p.angle);
      ctx.drawImage(image, -d / 2, -d / 2, d, d);
      ctx.restore();
    }
    ctx.restore();
  }

  // Dabs the stroke's stamp bitmap along its whole path.
  // Shared by the pen preview render and the commit, so both
  // place the identical dabs (same seeded placements).
  function drawStampPlacements(
    ctx: CanvasRenderingContext2D,
    points: { x: number; y: number }[],
    style: {
      spec: DrawPenType;
      color: string;
      brush: number;
      seed: number;
    },
  ) {
    const placements = computeStampPlacements(
      points,
      Math.max(1, style.brush * style.spec.distanceRate),
      style.seed,
      style.spec.multiplePerlin,
    );
    dabPlacements(ctx, placements, style, "source-over");
  }

  // Applies the eraser stroke's not-yet-applied dabs to the
  // layer. A preview canvas cannot show destination-out
  // against the layer below, so the eraser works directly on
  // the layer (the stroke-start snapshot covers pinch
  // rollback, exactly as the old segment eraser did).
  function applyEraserDabs() {
    const canvas = drawCurrentRef.current;
    const style = drawStrokeStyleRef.current;
    if (!canvas || !style) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const placements = computeStampPlacements(
      drawPointsRef.current,
      Math.max(1, style.brush * style.spec.distanceRate),
      style.seed,
      false,
    );
    const from = drawEraserAppliedRef.current;
    if (placements.length <= from) return;
    dabPlacements(ctx, placements.slice(from), style, "destination-out");
    drawEraserAppliedRef.current = placements.length;
  }

  // Settles an eraser stroke (pointer-up, or a pointer-cancel
  // which has always settled like an up): flush any remaining
  // dabs, drop the stroke state, and settle the layer.
  function settleEraserStroke() {
    applyEraserDabs();
    drawPointsRef.current = [];
    drawStrokeStyleRef.current = null;
    drawEraserAppliedRef.current = 0;
    noteActiveDrawLayerPainted();
    markProcessModified();
  }

  function renderDrawPreview() {
    const disp = drawPreviewRef.current;
    if (!disp) return;
    const ctx = disp.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, disp.width, disp.height);
    const style = drawStrokeStyleRef.current;
    const points = drawPointsRef.current;
    if (!style || points.length === 0) return;
    drawStampPlacements(ctx, points, style);
  }

  // Drops the in-progress pen stroke without touching the layer
  // (pointer-cancel, pinch, pane/source changes).
  function discardDrawPreview() {
    drawPointsRef.current = [];
    drawStrokeStyleRef.current = null;
    const disp = drawPreviewRef.current;
    if (disp) {
      const ctx = disp.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, disp.width, disp.height);
    }
  }

  // --- Free-range selection （切り取り） ---
  // The polygon overlay lives on a dedicated full-area canvas
  // in SCREEN coordinates: points are stored in natural image
  // coordinates (they may sit outside the image — the effective
  // selection is the intersection with it) and projected at
  // draw time from the image canvas's bounding rect, so
  // markers outside the image stay visible in the margin. The
  // styling is screen-constant (2px black/white dashed
  // boundary, 5px square points); the overlay redraws on every
  // view change (see the effect by the zoom hooks), so the
  // screen size holds at any zoom.
  function renderCropOverlay() {
    const overlay = cropOverlayRef.current;
    const area = processBoxRef.current;
    const disp = drawCurrentRef.current;
    if (!overlay || !area || !disp) return;
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    const aw = area.clientWidth;
    const ah = area.clientHeight;
    if (aw <= 0 || ah <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(aw * dpr);
    const ph = Math.round(ah * dpr);
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, aw, ah);
    // Selection hidden in outpaint / face (keim 2026-12-15).
    if (inpaintFunc === "outpaint" || inpaintFunc === "face") return;
    const points = cropPointsRef.current;
    const maskSel = cropMaskRef.current;
    if ((points.length === 0 && !maskSel) || disp.width <= 0) return;
    const aRect = area.getBoundingClientRect();
    const cRect = disp.getBoundingClientRect();
    if (cRect.width <= 0) return;
    const kx = cRect.width / disp.width;
    const ky = cRect.height / disp.height;
    const ox = cRect.left - aRect.left;
    const oy = cRect.top - aRect.top;
    if (points.length === 0 && maskSel) {
      // Mask selection: the stored mask is white with the
      // mask as alpha, so drawing it tints the subject (soft
      // edges included); its bbox gets the same black/white
      // dashed boundary as a polygon.
      const mx = ox + maskSel.x * kx;
      const my = oy + maskSel.y * ky;
      const mw = maskSel.w * kx;
      const mh = maskSel.h * ky;
      // The mask shape shows as a black/white checkerboard
      // clipped by the mask (keim 2026-12-11): the old white
      // 55% fill whitened the preview, while a checkerboard
      // stays visible over bright and dark areas alike.
      // 8 display px squares at 33% alpha (keim 2026-12-11).
      // Hidden while a filter function is selected or an
      // inpaint generation result is showing (keim
      // 2026-12-13) — the dashed frame below stays.
      const hideChecker =
        (filterOpen && (dofOpen || (filterFunc !== null && filterFunc !== "inpaint"))) ||
        (inpaintOpen && inpaintHasResult);
      if (!hideChecker && mw > 0 && mh > 0) {
        const tmp = document.createElement("canvas");
        tmp.width = Math.ceil(mw);
        tmp.height = Math.ceil(mh);
        const tctx = tmp.getContext("2d");
        if (tctx) {
          const cell = 8;
          const pat = document.createElement("canvas");
          pat.width = cell * 2;
          pat.height = cell * 2;
          const pctx = pat.getContext("2d");
          if (pctx) {
            pctx.fillStyle = "#ffffff";
            pctx.fillRect(0, 0, cell * 2, cell * 2);
            pctx.fillStyle = "#000000";
            pctx.fillRect(cell, 0, cell, cell);
            pctx.fillRect(0, cell, cell, cell);
            const pattern = tctx.createPattern(pat, "repeat");
            if (pattern) {
              tctx.fillStyle = pattern;
              tctx.fillRect(0, 0, tmp.width, tmp.height);
              tctx.globalCompositeOperation = "destination-in";
              tctx.drawImage(maskSel.image, 0, 0, mw, mh);
              ctx.save();
              ctx.globalAlpha = 0.33;
              ctx.drawImage(tmp, mx, my);
              ctx.restore();
            }
          }
        }
      }
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "#000000";
      ctx.lineDashOffset = 0;
      ctx.strokeRect(mx, my, mw, mh);
      ctx.strokeStyle = "#ffffff";
      ctx.lineDashOffset = 4;
      ctx.strokeRect(mx, my, mw, mh);
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
      return;
    }
    const pts = points.map((p) => ({ x: ox + p.x * kx, y: oy + p.y * ky }));
    const closed = cropClosedRef.current;
    // While a rectangle drag is in flight the points ARE the
    // rectangle's corners: outline it closed.
    const rectActive = cropRectDragRef.current?.active ?? false;
    const firstPoint = pts[0];
    if (!firstPoint) return;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(firstPoint.x, firstPoint.y);
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i];
      if (p) ctx.lineTo(p.x, p.y);
    }
    if (closed || rectActive) ctx.closePath();
    // No semi-transparent fill inside the selection (keim
    // 2026-12-11): with the whole layer selected during a
    // filter session it whitened the entire preview. The
    // dashed boundary and vertex squares carry the display.
    // Black/white dashed boundary: 2 screen px wide, 4+4
    // screen px dash. Canvas has no two-tone dash, so the
    // white pass is offset by half a period over the black.
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "#000000";
    ctx.lineDashOffset = 0;
    ctx.stroke();
    ctx.strokeStyle = "#ffffff";
    ctx.lineDashOffset = 4;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
    // Points are squares with a white fill and a 1px black
    // frame: 5px side, 7px for the first point while it is
    // the close target.
    pts.forEach((p, i) => {
      const hint = i === 0 && !closed && pts.length >= 3;
      const size = hint ? 7 : 5;
      const x = p.x - size / 2;
      const y = p.y - size / 2;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x, y, size, size);
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, size, size);
    });
  }

  // --- Active layer frame overlay -------------------------
  // A full-area screen-space canvas like the crop overlay.
  // The dashed outline is the layer's FRAME: the
  // pre-rotation rectangle with rotation applied (keim
  // 2026-12-19), not its axis-aligned bounding box. For a
  // cutout (parametric) layer the frame is its bitmap rect
  // mapped through its affine; for a raster layer it is the
  // painted bbox. During a drag the live quad is shown.
  // 5px white squares (1px black frame) sit on the corners;
  // in the layer tool the edge midpoints and the rotation
  // point (out along the top edge's normal, rotating with
  // the layer) show too.
  function activeLayerFrameQuad(): LayerQuad | null {
    const drag = cropDragRef.current;
    if (drag?.active) return drag.quad;
    const data = drawLayerDataRef.current.get(
      drawActiveLayerRef.current,
    );
    if (data?.cutout) return cutoutFrameQuad(data.cutout);
    const bbox = drawBBoxRef.current;
    return bbox ? quadFromBBox(bbox) : null;
  }

  function renderDrawBBoxOverlay() {
    const overlay = drawBBoxOverlayRef.current;
    const area = processBoxRef.current;
    const disp = drawCurrentRef.current;
    if (!overlay || !area || !disp) return;
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    const aw = area.clientWidth;
    const ah = area.clientHeight;
    if (aw <= 0 || ah <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(aw * dpr);
    const ph = Math.round(ah * dpr);
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, aw, ah);
    const quad = activeLayerFrameQuad();
    if (!quad || disp.width <= 0) return;
    const aRect = area.getBoundingClientRect();
    const cRect = disp.getBoundingClientRect();
    if (cRect.width <= 0) return;
    const kx = cRect.width / disp.width;
    const ky = cRect.height / disp.height;
    const ox = cRect.left - aRect.left;
    const oy = cRect.top - aRect.top;
    const toScreen = (pt: QuadPoint) => ({
      x: ox + pt.x * kx,
      y: oy + pt.y * ky,
    });
    const pts = quad.map(toScreen);
    // 1px black/white dashed outline: two passes, the white
    // one offset by half a period (as on the crop overlay).
    const strokeQuad = () => {
      ctx.beginPath();
      pts.forEach((pt, i) => {
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();
      ctx.stroke();
    };
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "#000000";
    ctx.lineDashOffset = 0;
    strokeQuad();
    ctx.strokeStyle = "#ffffff";
    ctx.lineDashOffset = 4;
    strokeQuad();
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
    const drawHandle = (cx: number, cy: number) => {
      const x = cx - 2.5;
      const y = cy - 2.5;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x, y, 5, 5);
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, 5, 5);
    };
    for (const pt of pts) drawHandle(pt.x, pt.y);
    if (layerOpen) {
      // Rotation distance in natural px: display distance
      // divided by the display scale (kx = display/natural).
      const handles = layerFrameHandles(
        quad,
        ROT_HANDLE_DIST_PX / kx,
      );
      const topMid = handles.find((h) => h.kind === "n");
      const tip = handles.find((h) => h.kind === "rotate");
      if (topMid && tip) {
        const a = toScreen(topMid);
        const b = toScreen(tip);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        for (const [style, offset] of [
          ["#000000", 0],
          ["#ffffff", 4],
        ] as const) {
          ctx.strokeStyle = style;
          ctx.lineDashOffset = offset;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
      for (const h of handles) {
        if (
          h.kind === "nw" ||
          h.kind === "ne" ||
          h.kind === "se" ||
          h.kind === "sw"
        ) {
          continue;
        }
        const pt = toScreen(h);
        drawHandle(pt.x, pt.y);
      }
    }
  }

  function clearCropSelection() {
    cropPointsRef.current = [];
    cropMaskRef.current = null;
    cropClosedRef.current = false;
    cropTapRef.current = null;
    cropPointDragRef.current = null;
    cropRectDragRef.current = null;
    cropMoveDragRef.current = null;
    cropPointersRef.current.clear();
    setCropClosed(false);
    setCropUsable(false);
    const overlay = cropOverlayRef.current;
    if (overlay) {
      const ctx = overlay.getContext("2d");
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, overlay.width, overlay.height);
      }
    }
  }

  // The closed selection is usable when its polygon's bbox
  // (clamped to the image) has area — i.e. the polygon
  // intersects the image at all. A mask selection is usable
  // by construction (it was cropped to its non-empty bbox).
  function updateCropUsable() {
    if (cropMaskRef.current && cropPointsRef.current.length === 0) {
      setCropUsable(true);
      return;
    }
    // An unclosed polygon counts as NO selection (keim
    // 2026-12-13).
    if (!cropClosedRef.current || cropPointsRef.current.length < 3) {
      setCropUsable(false);
      return;
    }
    const bb = cropPolygonBBox(cropPointsRef.current);
    setCropUsable(bb.maxX - bb.minX > 0 && bb.maxY - bb.minY > 0);
  }

  // The four corners of the rectangle between two drag
  // endpoints, in polygon order.
  function rectSelectionPoints(
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): { x: number; y: number }[] {
    return [
      { x: a.x, y: a.y },
      { x: b.x, y: a.y },
      { x: b.x, y: b.y },
      { x: a.x, y: b.y },
    ];
  }

  // Ray-casting point-in-polygon over the crop selection
  // points (natural coordinates; points may sit outside the
  // image).
  function pointInCropPolygon(
    point: { x: number; y: number },
    pts: { x: number; y: number }[],
  ): boolean {
    // Boundary counts as inside (a press exactly on an
    // edge still arms the selection move).
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i] as { x: number; y: number };
      const b = pts[j] as { x: number; y: number };
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t =
        len2 === 0
          ? 0
          : Math.max(
              0,
              Math.min(
                1,
                ((point.x - a.x) * dx + (point.y - a.y) * dy) / len2,
              ),
            );
      if (Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy)) < 1e-6) {
        return true;
      }
    }
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i] as { x: number; y: number };
      const b = pts[j] as { x: number; y: number };
      if (
        (a.y > point.y) !== (b.y > point.y) &&
        point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
      ) {
        inside = !inside;
      }
    }
    return inside;
  }

  // Size-specified selection (keim 2026-12-09):
  // a rectangle of the chosen aspect ratio, sized
  // Contain-style (the largest rectangle of the
  // aspect that fits inside the image; keim
  // corrected an earlier Crop instruction) and
  // placed by the anchor (top-right / center /
  // bottom-left). The popup stays open: every
  // press applies at once.
  function applyCropAspectSelection(
    key: string,
    anchor: "topRight" | "center" | "bottomLeft",
  ) {
    const canvas = drawCurrentRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
    const [ws, hs] = key.split(":");
    const aw = parseAspectPart(ws ?? "");
    const ah = parseAspectPart(hs ?? "");
    if (!Number.isFinite(aw) || !Number.isFinite(ah) || aw <= 0 || ah <= 0) return;
    const W = canvas.width;
    const H = canvas.height;
    let w = W;
    let h = Math.floor((W * ah) / aw);
    if (h > H) {
      h = H;
      w = Math.floor((H * aw) / ah);
    }
    if (w <= 0 || h <= 0) return;
    let x0 = Math.floor((W - w) / 2);
    let y0 = Math.floor((H - h) / 2);
    if (anchor === "topRight") {
      x0 = W - w;
      y0 = 0;
    } else if (anchor === "bottomLeft") {
      x0 = 0;
      y0 = H - h;
    }
    cropMaskRef.current = null;
    cropRectDragRef.current = null;
    cropPointsRef.current = rectSelectionPoints(
      { x: x0, y: y0 },
      { x: x0 + w, y: y0 + h },
    );
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    renderCropOverlay();
  }

  function chooseCropAspect(key: string) {
    setCropAspectKey(key);
    applyCropAspectSelection(key, cropAnchor);
  }

  function chooseCropAnchor(anchor: "topRight" | "center" | "bottomLeft") {
    setCropAnchor(anchor);
    if (cropAspectKey) {
      applyCropAspectSelection(cropAspectKey, anchor);
    }
  }

  function registerCropTap(point: { x: number; y: number; scale: number }) {
    if (cropMaskRef.current) {
      // A tap replaces a mask selection with a polygon one
      // (the two are mutually exclusive); this tap becomes
      // the first point below.
      cropMaskRef.current = null;
      setCropUsable(false);
    }
    if (cropClosedRef.current) {
      // A tap with a closed selection starts over: the
      // selection is cleared and this tap becomes the first
      // point of a new selection.
      cropPointsRef.current = [];
      cropClosedRef.current = false;
      setCropClosed(false);
      setCropUsable(false);
    }
    const points = cropPointsRef.current;
    const first = points[0];
    // Tapping near the first point (within 24 display px) with
    // 3+ points closes the polygon into the selection.
    if (first && points.length >= 3) {
      const displayDist =
        Math.hypot(point.x - first.x, point.y - first.y) /
        (point.scale || 1);
      if (displayDist <= 24) {
        cropClosedRef.current = true;
        setCropClosed(true);
        updateCropUsable();
        renderCropOverlay();
        return;
      }
    }
    points.push({ x: point.x, y: point.y });
    renderCropOverlay();
  }

  // --- Move-mode bbox drags (move / scale the active layer) ---
  // Arm a drag. Starting a drag on a raster layer converts it
  // into a cutout layer on the spot (its bbox region becomes
  // the bitmap, identity affine), so the drag — and every
  // later one — is parametric: nothing to snapshot or cut
  // out, moves re-render the bitmap through the live affine,
  // and a cancel just re-renders through the start affine.
  // The snapshot / region path below remains only as a
  // fallback for a layer whose region cannot be taken.
  function armCropDrag(drag: CropDragState): boolean {
    const canvas = drawCurrentRef.current;
    if (!canvas) return false;
    if (!drag.affine0) {
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      if (data && !data.cutout) {
        const region = cropLayerImage(canvas, drag.bbox0);
        if (region) {
          data.cutout = {
            image: region.image,
            x: region.x,
            y: region.y,
            affine: affineIdentity(),
          };
          drag.affine0 = affineIdentity();
          drag.affine = drag.affine0;
          drag.quad0 = cutoutFrameQuad(data.cutout);
          drag.quad = drag.quad0;
        }
      }
    }
    if (drag.affine0) {
      drag.active = true;
      return true;
    }
    const snap = document.createElement("canvas");
    snap.width = canvas.width;
    snap.height = canvas.height;
    const sctx = snap.getContext("2d");
    if (!sctx) return false;
    sctx.drawImage(canvas, 0, 0);
    drag.snapshot = snap;
    drag.region = cropLayerImage(canvas, drag.bbox0);
    if (!drag.region) return false;
    drag.active = true;
    return true;
  }

  // Render the drag region onto the layer canvas under the
  // drag's affine transform: ONE setTransform + drawImage.
  // The matrix maps layer coordinates to their new positions
  // (quad0 -> quad); the region image is drawn in its own
  // local coordinates, so its origin offset (region.x/y in
  // layer coordinates) is folded into the translation.
  function drawRegionAffine(
    ctx: CanvasRenderingContext2D,
    region: DrawStoredImage,
    m: AffineMatrix,
  ) {
    drawBitmapAffine(ctx, region.image, region.x, region.y, m);
  }

  // Compute the drag's current quad from the pointer point:
  // a plain translation for move, a uniform scale around the
  // opposite corner for corner drags, a single-axis scale
  // around the opposite edge for edge drags, a rotation
  // around the quad's center for rotate. All affine — the
  // quad stays a parallelogram.
  // Edge detent for move drags (keim, 2026-12-04 — a catch,
  // not a snap: nothing is pulled in and nothing jumps). Per
  // axis, each bbox edge maps the translation through a
  // plateau at its image edge: up to the edge the layer
  // follows the pointer exactly; across the edge, the layer
  // parks ON the edge while the pointer's overshoot (up to
  // the band, 20 DISPLAY px) is absorbed by the grab point
  // sliding over the layer; past the band the layer follows
  // again, trailing by the absorbed band.
  //
  // Two edges of one axis are resolved by sequential
  // composition (keim's A, 2026-12-04): the max edge's
  // mapping is applied first and the min edge's second, so
  // the min edge (top / left) wins any conflict — the
  // composition of the two continuous mappings is itself
  // continuous, so nothing freezes and nothing jumps; the
  // losing edge simply sits off its line by the size
  // difference. A layer whose size is within the fit
  // tolerance (4 DISPLAY px) of the image size is treated
  // as an exact fit (keim's E): the max edge is modeled at
  // lo0 + size, so both mappings agree and the edges park
  // together, the real one off by less than the tolerance.
  //
  // An edge that STARTS beyond its line is not armed for
  // this drag (its mapping is the identity): the catch
  // engages on crossing, and a memoryless mapping cannot
  // know whether an already-outside edge crossed during
  // this drag. Without this guard, applying the plateau
  // mapping to an outside edge would shift the layer on
  // the very first move.
  function detentTranslation(
    raw: number,
    lo0: number,
    hi0: number,
    hiLine: number,
    band: number,
    fitTol: number,
    loLine = 0,
  ): number {
    const size = hiLine - loLine;
    const effHi0 =
      Math.abs(hi0 - lo0 - size) < fitTol ? lo0 + size : hi0;
    let t = raw;
    if (effHi0 <= hiLine + 1) {
      const rMax = effHi0 + raw;
      const mMax =
        rMax > hiLine + band
          ? rMax - band
          : rMax >= hiLine
            ? hiLine
            : rMax;
      t = mMax - effHi0;
    }
    if (lo0 >= loLine - 1) {
      const rMin = lo0 + t;
      const mMin =
        rMin < loLine - band
          ? rMin + band
          : rMin <= loLine
            ? loLine
            : rMin;
      t = mMin - lo0;
    }
    return t;
  }

  // The detent's single-coordinate plateaus, for drags
  // whose judged position is one coordinate against one
  // image edge (a selection vertex, a bbox handle):
  // crossing the line parks the coordinate ON it while
  // the pointer's overshoot (up to the band) is absorbed;
  // past the band it follows again, trailing by the band.
  function detentMaxCoord(v: number, line: number, band: number): number {
    return v > line + band ? v - band : v >= line ? line : v;
  }

  function detentMinCoord(v: number, line: number, band: number): number {
    return v < line - band ? v + band : v <= line ? line : v;
  }

  // A point coordinate against BOTH image edges of one
  // axis, each armed only when the point starts inside
  // that edge (the same start-beyond guard as
  // detentTranslation; the max edge resolves first and
  // the min edge wins a conflict).
  function detentPointAxis(
    v: number,
    v0: number,
    hiLine: number,
    band: number,
    loLine = 0,
  ): number {
    let r = v;
    if (v0 <= hiLine) r = detentMaxCoord(r, hiLine, band);
    if (v0 >= loLine) r = detentMinCoord(r, loLine, band);
    return r;
  }

  function cropDragQuad(
    drag: CropDragState,
    point: { x: number; y: number; scale?: number },
  ): LayerQuad {
    const q0 = drag.quad0;
    const b = drag.bbox0;
    // Detent lines are the PANEL FRAME bbox (keim
    // 2026-12-19), not the source image bbox.
    const detentBBox = drawNatural
      ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
      : {
          minX: panelOriginRef.current.x,
          minY: panelOriginRef.current.y,
          maxX: panelOriginRef.current.x + (drawCurrentRef.current?.width ?? 0),
          maxY: panelOriginRef.current.y + (drawCurrentRef.current?.height ?? 0),
        };
    if (drag.kind === "move") {
      const rawX = point.x - drag.start.x;
      const rawY = point.y - drag.start.y;
      const canvas = drawCurrentRef.current;
      if (!canvas) return translateQuad(q0, rawX, rawY);
      const band = 20 * (point.scale ?? 1);
      const fitTol = 4 * (point.scale ?? 1);
      const tx = detentTranslation(rawX, b.minX, b.maxX, detentBBox.maxX, band, fitTol, detentBBox.minX);
      const ty = detentTranslation(rawY, b.minY, b.maxY, detentBBox.maxY, band, fitTol, detentBBox.minY);
      return translateQuad(q0, tx, ty);
    }
    // Scale-then-rotate frame math (keim 2026-12-19): the
    // shared helper inverse-rotates the pointer delta into
    // the layer's local axes. The image-edge detent for
    // corner / edge drags (keim 2026-12-09) applies only
    // while unrotated — a rotated edge has no single image
    // edge to catch on — by mapping the dragged point /
    // edge coordinate through the detent plateau first.
    let px = point.x;
    let py = point.y;
    const axes = quadAxes(q0);
    const unrotated =
      axes != null &&
      Math.abs(axes.u.x - 1) < 1e-6 &&
      Math.abs(axes.u.y) < 1e-6 &&
      Math.abs(axes.v.x) < 1e-6 &&
      Math.abs(axes.v.y - 1) < 1e-6;
    const canvas = drawCurrentRef.current;
    if (unrotated && canvas && drag.kind !== "rotate") {
      const band = 20 * (point.scale ?? 1);
      const kind = drag.kind;
      if (kind === "nw" || kind === "ne" || kind === "sw" || kind === "se") {
        const corner =
          kind === "nw"
            ? q0[0]
            : kind === "ne"
              ? q0[1]
              : kind === "se"
                ? q0[2]
                : q0[3];
        const maxX = kind === "ne" || kind === "se";
        const maxY = kind === "sw" || kind === "se";
        // Judge by the corner's dragged position (grab
        // offset preserved), map it, and shift the point
        // by the same correction.
        const cx = corner.x + (px - drag.start.x);
        const cy = corner.y + (py - drag.start.y);
        if (maxX ? corner.x <= detentBBox.maxX : corner.x >= detentBBox.minX) {
          const mapped = maxX
            ? detentMaxCoord(cx, detentBBox.maxX, band)
            : detentMinCoord(cx, detentBBox.minX, band);
          px += mapped - cx;
        }
        if (maxY ? corner.y <= detentBBox.maxY : corner.y >= detentBBox.minY) {
          const mapped = maxY
            ? detentMaxCoord(cy, detentBBox.maxY, band)
            : detentMinCoord(cy, detentBBox.minY, band);
          py += mapped - cy;
        }
      } else if (kind === "e" || kind === "w") {
        const edgeX = kind === "e" ? q0[1].x : q0[0].x;
        const dragged = edgeX + (px - drag.start.x);
        if (kind === "e" && edgeX <= detentBBox.maxX) {
          px += detentMaxCoord(dragged, detentBBox.maxX, band) - dragged;
        } else if (kind === "w" && edgeX >= detentBBox.minX) {
          px += detentMinCoord(dragged, detentBBox.minX, band) - dragged;
        }
      } else {
        const edgeY = kind === "s" ? q0[2].y : q0[0].y;
        const dragged = edgeY + (py - drag.start.y);
        if (kind === "s" && edgeY <= detentBBox.maxY) {
          py += detentMaxCoord(dragged, detentBBox.maxY, band) - dragged;
        } else if (kind === "n" && edgeY >= detentBBox.minY) {
          py += detentMinCoord(dragged, detentBBox.minY, band) - dragged;
        }
      }
    }
    return layerHandleDragQuad(q0, drag.kind, drag.start, {
      x: px,
      y: py,
    });
  }

  // Re-draw the layer from the drag region under the current
  // quad and move the live bbox along (the bbox is the quad's
  // axis-aligned bounds).
  function applyCropDrag(
    drag: CropDragState,
    point: { x: number; y: number },
  ) {
    const canvas = drawCurrentRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const quad = cropDragQuad(drag, point);
    drag.quad = quad;
    // The whole drag is one affine transform (quad0 -> quad).
    const m = affineFromQuads(drag.quad0, quad);
    if (!m) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (drag.affine0) {
      // Cutout drag: compose the drag transform over the
      // layer's start affine and re-render the bitmap through
      // it — the source pixels are sampled fresh every move,
      // so nothing degrades.
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      if (!data?.cutout) return;
      const live = affineCompose(m, drag.affine0);
      drag.affine = live;
      drawBitmapAffine(ctx, data.cutout.image, data.cutout.x, data.cutout.y, live);
    } else {
      const region = drag.region;
      if (!region) return;
      drawRegionAffine(ctx, region, m);
    }
    drawBBoxRef.current = quadBBox(quad);
    renderDrawBBoxOverlay();
    paintActiveOutline(m);
  }

  // Move mode: the topmost layer at a natural point — scan
  // the stack top to bottom and take the first layer whose
  // pixel there is not fully transparent. Hidden layers are
  // skipped. Null when every layer is transparent there (or
  // the point is outside the image).
  function pickTopDrawLayerAt(point: { x: number; y: number }): number | null {
    const canvas = drawCurrentRef.current;
    if (!canvas) return null;
    const px = Math.floor(point.x);
    const py = Math.floor(point.y);
    if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) {
      return null;
    }
    const alphaAt = (c: HTMLCanvasElement, x: number, y: number): number => {
      if (x < 0 || y < 0 || x >= c.width || y >= c.height) return 0;
      const cctx = c.getContext("2d");
      if (!cctx) return 0;
      return cctx.getImageData(x, y, 1, 1).data[3] ?? 0;
    };
    const order = drawLayerOrderRef.current;
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i] as number;
      const data = drawLayerDataRef.current.get(id);
      if (!data || !data.visible) continue;
      let a = 0;
      if (id === drawActiveLayerRef.current) {
        a = alphaAt(canvas, px, py);
      } else if (data.cutout) {
        // Sample the cutout's bitmap through the inverse
        // affine: layer point -> base placement -> bitmap
        // local coordinates.
        const inv = affineInvert(data.cutout.affine);
        if (inv) {
          const bp = affineApply(inv, px, py);
          a = alphaAt(
            data.cutout.image,
            Math.floor(bp.x - data.cutout.x),
            Math.floor(bp.y - data.cutout.y),
          );
        }
      } else if (data.stored) {
        a = alphaAt(data.stored.image, px - data.stored.x, py - data.stored.y);
      }
      if (a > 0) return id;
    }
    return null;
  }

  // Cancel a drag (pinch / pointer cancel): put the snapshot
  // and the original bbox back.
  function cancelCropDrag() {
    const drag = cropDragRef.current;
    cropDragRef.current = null;
    if (!drag) return;
    const canvas = drawCurrentRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (drag.affine0) {
        const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
        if (data?.cutout) {
          drawBitmapAffine(
            ctx,
            data.cutout.image,
            data.cutout.x,
            data.cutout.y,
            drag.affine0,
          );
        }
      } else if (drag.snapshot) {
        ctx.drawImage(drag.snapshot, 0, 0);
      }
    }
    drawBBoxRef.current = drag.bbox0;
    renderDrawBBoxOverlay();
    paintActiveOutline();
  }

  // Restore the points snapshot taken when a selection-move
  // drag started (pinch / pointer cancel).
  function cancelCropMoveDrag() {
    const md = cropMoveDragRef.current;
    cropMoveDragRef.current = null;
    if (!md) return;
    cropPointsRef.current = md.snapshotPoints;
    renderCropOverlay();
  }

  // Restore the selection snapshot taken when a rectangle
  // drag started (pinch / pointer cancel).
  function cancelCropRectDrag() {
    const rd = cropRectDragRef.current;
    cropRectDragRef.current = null;
    if (!rd) return;
    cropPointsRef.current = rd.snapshotPoints;
    cropClosedRef.current = rd.snapshotClosed;
    setCropClosed(rd.snapshotClosed);
    cropMaskRef.current = rd.snapshotMask;
    if (rd.snapshotMask) setCropUsable(true);
    else if (rd.snapshotClosed) updateCropUsable();
    else setCropUsable(false);
    renderCropOverlay();
  }

  function onCropPointerDown(e: ReactPointerEvent<HTMLElement>) {
    // The selection gestures are shared: crop tool, layer
    // tool (transform branch), the filter tool while no
    // filter function is selected (keim 2026-12-10), and
    // the inpaint tool (keim 2026-12-13 — all selection
    // operations, same as crop/filter). During a filter
    // session the pointer belongs to the function (e.g.
    // focus depth's focal drag), never to the selection.
    if (!cropOpen && !layerOpen && !inpaintOpen && !(filterOpen && !filterFunc)) return;
    cropPointersRef.current.add(e.pointerId);
    // A second finger is a pinch, never a tap — and it
    // cancels any drag in progress (restoring what it held).
    if (cropPointersRef.current.size > 1) {
      cropTapRef.current = null;
      cropPointDragRef.current = null;
      if (cropMoveDragRef.current?.active) cancelCropMoveDrag();
      else cropMoveDragRef.current = null;
      if (cropRectDragRef.current?.active) cancelCropRectDrag();
      else cropRectDragRef.current = null;
      if (cropDragRef.current?.active) cancelCropDrag();
      else cropDragRef.current = null;
      return;
    }
    const point = drawPointFromEvent(e);
    if (!point) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or already-released pointer: taps still work.
    }
    if (layerOpen) {
      // Layer tool: move / transform. A grab on the ACTIVE
      // layer's frame handle comes first: handles sit on the
      // frame outline, where the layer's own pixels are
      // often transparent, and the pixel pick below must
      // not steal a handle drag. Handles are the 9 points
      // of the rotated frame (keim 2026-12-19).
      const handleAt = (
        quad: LayerQuad,
      ): CropDragState["kind"] | null => {
        const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
        const handles = layerFrameHandles(
          quad,
          ROT_HANDLE_DIST_PX * (point.scale || 1),
        );
        let best: (typeof handles)[number] | null = null;
        let bestDist = Infinity;
        for (const h of handles) {
          if (
            Math.abs(h.x - point.x) <= tol &&
            Math.abs(h.y - point.y) <= tol
          ) {
            const d = Math.hypot(h.x - point.x, h.y - point.y);
            if (d < bestDist) {
              bestDist = d;
              best = h;
            }
          }
        }
        return best ? best.kind : null;
      };
      const armScale = (
        kind: CropDragState["kind"],
        bbox: DrawBBox,
        quad0: LayerQuad,
      ) => {
        const activeData = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        );
        const affine0 = activeData?.cutout
          ? { ...activeData.cutout.affine }
          : null;
        const drag: CropDragState = {
          pointerId: e.pointerId,
          kind,
          start: { x: point.x, y: point.y },
          bbox0: { ...bbox },
          snapshot: null,
          region: null,
          active: false,
          quad0,
          quad: quad0,
          affine0,
          affine: affine0,
        };
        if (armCropDrag(drag)) {
          cropDragRef.current = drag;
          return true;
        }
        return false;
      };
      const bboxBefore = drawBBoxRef.current;
      const frameBefore = activeLayerFrameQuad();
      if (bboxBefore && frameBefore) {
        const kind = handleAt(frameBefore);
        if (kind && armScale(kind, bboxBefore, frameBefore)) return;
      }
      // Otherwise the press activates the topmost layer at
      // that pixel (the first layer, scanned from the top,
      // whose pixel there is not transparent).
      const picked = pickTopDrawLayerAt(point);
      if (picked != null && picked !== drawActiveLayerRef.current) {
        selectDrawLayer(picked);
      }
      // The (possibly newly) active layer's handles and
      // interior drive the drag: a handle grab starts a scale
      // drag at once; a press inside the frame becomes a move
      // drag once it moves. No polygon points here.
      const bbox = drawBBoxRef.current;
      const frame = activeLayerFrameQuad();
      if (bbox && frame) {
        const kind = handleAt(frame);
        if (kind && armScale(kind, bbox, frame)) return;
        if (pointInQuad(frame, point)) {
          const activeData = drawLayerDataRef.current.get(
            drawActiveLayerRef.current,
          );
          const quad0 = frame;
          const affine0 = activeData?.cutout
            ? { ...activeData.cutout.affine }
            : null;
          cropDragRef.current = {
            pointerId: e.pointerId,
            kind: "move",
            start: { x: point.x, y: point.y },
            bbox0: { ...bbox },
            snapshot: null,
            region: null,
            active: false,
            quad0,
            quad: quad0,
            affine0,
            affine: affine0,
          };
        }
      }
      return;
    }
    // Selection mode: a press near an existing point arms a
    // point drag (a clean release is still a tap there); a
    // press inside a closed selection arms a selection move;
    // any other press arms a tap that turns into a rectangle
    // selection once it moves.
    // A mask selection is NOT discarded by the press itself
    // (bug fix, keim report 2026-12-04): every pinch starts
    // as a single-finger press, and discarding here ate the
    // mask before the second finger landed. The mask is
    // snapshotted into the rectangle candidate instead and
    // is only replaced when the press settles — a tap
    // (registerCropTap) or an activated rectangle drag —
    // while a pinch / cancel restores it untouched.
    const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
    let nearIdx = -1;
    let nearDist = Infinity;
    cropPointsRef.current.forEach((p, i) => {
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (d <= tol && d < nearDist) {
        nearDist = d;
        nearIdx = i;
      }
    });
    if (nearIdx >= 0) {
      cropPointDragRef.current = {
        pointerId: e.pointerId,
        index: nearIdx,
        start: { x: point.x, y: point.y },
        grab: { ...(cropPointsRef.current[nearIdx] as { x: number; y: number }) },
        active: false,
      };
    } else if (
      cropClosedRef.current &&
      cropPointsRef.current.length >= 3 &&
      pointInCropPolygon(point, cropPointsRef.current)
    ) {
      // A press inside a closed selection (away from every
      // point) arms a selection move: past the tap threshold
      // the whole selection follows, shape unchanged.
      cropMoveDragRef.current = {
        pointerId: e.pointerId,
        start: { x: point.x, y: point.y },
        snapshotPoints: cropPointsRef.current.map((p) => ({ ...p })),
        active: false,
      };
    } else {
      cropRectDragRef.current = {
        pointerId: e.pointerId,
        start: { x: point.x, y: point.y },
        snapshotPoints: [...cropPointsRef.current],
        snapshotClosed: cropClosedRef.current,
        snapshotMask: cropMaskRef.current,
        active: false,
      };
    }
    cropTapRef.current = { pointerId: e.pointerId, point };
  }

  function onCropPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const point = drawPointFromEvent(e);
    if (!point) return;
    // Move mode: a bbox drag in progress.
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (!drag.active) {
        // A move drag arms only past the tap threshold.
        const moved =
          Math.hypot(point.x - drag.start.x, point.y - drag.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        if (!armCropDrag(drag)) {
          cropDragRef.current = null;
          return;
        }
      }
      applyCropDrag(drag, point);
      return;
    }
    // Selection mode: a point drag in progress.
    const pd = cropPointDragRef.current;
    if (pd && pd.pointerId === e.pointerId) {
      if (!pd.active) {
        const moved =
          Math.hypot(point.x - pd.start.x, point.y - pd.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        pd.active = true;
        cropTapRef.current = null;
        // Dragging a point reopens a closed selection's shape
        // editing in place: it stays closed, its usable flag
        // follows the new shape.
        cropRectDragRef.current = null;
      }
      const pts = cropPointsRef.current;
      if (pd.index < pts.length) {
        const rawPt = {
          x: point.x + (pd.grab.x - pd.start.x),
          y: point.y + (pd.grab.y - pd.start.y),
        };
        // The dragged vertex itself catches on the image
        // edges (keim, 2026-12-09), judged by the vertex.
        const cvsP = drawCurrentRef.current;
        if (cvsP) {
          const band = 20 * (point.scale || 1);
          rawPt.x = detentPointAxis(rawPt.x, pd.grab.x, panelOriginRef.current.x + (drawNatural?.w ?? cvsP.width), band, panelOriginRef.current.x);
          rawPt.y = detentPointAxis(rawPt.y, pd.grab.y, panelOriginRef.current.y + (drawNatural?.h ?? cvsP.height), band, panelOriginRef.current.y);
        }
        pts[pd.index] = rawPt;
        if (cropClosedRef.current) updateCropUsable();
        renderCropOverlay();
      }
      return;
    }
    // Selection mode: a selection-move drag in progress (the
    // whole closed selection translates with the pointer).
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      if (!md.active) {
        const moved =
          Math.hypot(point.x - md.start.x, point.y - md.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        md.active = true;
        cropTapRef.current = null;
        cropRectDragRef.current = null;
      }
      let dx = point.x - md.start.x;
      let dy = point.y - md.start.y;
      // The whole selection catches on the image edges,
      // judged by its bounding box — the same mapping as
      // a layer move drag (keim, 2026-12-09).
      const cvsM = drawCurrentRef.current;
      if (cvsM && md.snapshotPoints.length > 0) {
        const band = 20 * (point.scale || 1);
        const fitTol = 4 * (point.scale || 1);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of md.snapshotPoints) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        dx = detentTranslation(dx, minX, maxX, panelOriginRef.current.x + (drawNatural?.w ?? cvsM.width), band, fitTol, panelOriginRef.current.x);
        dy = detentTranslation(dy, minY, maxY, panelOriginRef.current.y + (drawNatural?.h ?? cvsM.height), band, fitTol, panelOriginRef.current.y);
      }
      cropPointsRef.current = md.snapshotPoints.map((p) => ({
        x: p.x + dx,
        y: p.y + dy,
      }));
      renderCropOverlay();
      return;
    }
    // Selection mode: a rectangle drag in progress.
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      if (!rd.active) {
        const moved =
          Math.hypot(point.x - rd.start.x, point.y - rd.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        rd.active = true;
        cropTapRef.current = null;
        // Starting the rectangle resets the points in place
        // — and replaces a mask selection (the two are
        // mutually exclusive; the mask survives in the
        // snapshot until the drag settles).
        cropMaskRef.current = null;
        cropClosedRef.current = false;
        setCropClosed(false);
        setCropUsable(false);
      }
      cropPointsRef.current = rectSelectionPoints(rd.start, point);
      renderCropOverlay();
      return;
    }
    // A tap candidate dies on real movement (the cases above
    // have already claimed every drag this press can become).
    const tap = cropTapRef.current;
    if (!tap || tap.pointerId !== e.pointerId) return;
    if (
      Math.hypot(point.x - tap.point.x, point.y - tap.point.y) /
        (tap.point.scale || 1) >
        12
    ) {
      cropTapRef.current = null;
    }
  }

  function onCropPointerUp(e: ReactPointerEvent<HTMLElement>) {
    cropPointersRef.current.delete(e.pointerId);
    const release = () => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    };
    // Move mode: settle a bbox drag.
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      cropDragRef.current = null;
      release();
      if (drag.active) {
        markProcessModified();
        // The transformed pixels and the live bbox are
        // already in place; settle the layer bookkeeping.
        // A cutout drag also writes its final affine back to
        // the layer record (the layer stays parametric).
        if (drag.affine0 && drag.affine) {
          const data = drawLayerDataRef.current.get(
            drawActiveLayerRef.current,
          );
          if (data?.cutout) data.cutout.affine = drag.affine;
        }
        noteActiveDrawLayerPainted();
        renderDrawBBoxOverlay();
      }
      return;
    }
    // Selection mode: settle a point drag (the point already
    // sits at its new position; a closed selection stays
    // closed and usable follows its shape).
    const pd = cropPointDragRef.current;
    if (pd && pd.pointerId === e.pointerId) {
      cropPointDragRef.current = null;
      release();
      if (pd.active) {
        cropTapRef.current = null;
        return;
      }
      // An unarmed point candidate was just a tap near that
      // point: fall through to the tap registration.
    }
    // Selection mode: settle a selection-move drag (the
    // points already sit at their moved positions; the
    // selection stays closed and usable follows its shape).
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      cropMoveDragRef.current = null;
      release();
      if (md.active) {
        cropTapRef.current = null;
        updateCropUsable();
        renderCropOverlay();
        return;
      }
      // An unarmed move candidate was just a tap inside the
      // selection: fall through to the tap registration.
    }
    // Selection mode: dropping a rectangle drag confirms the
    // rectangle as the selection.
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      cropRectDragRef.current = null;
      release();
      if (rd.active) {
        cropTapRef.current = null;
        cropClosedRef.current = true;
        setCropClosed(true);
        updateCropUsable();
        renderCropOverlay();
        return;
      }
      // An unarmed rectangle candidate was just a tap: fall
      // through to the tap registration.
    }
    const tap = cropTapRef.current;
    cropTapRef.current = null;
    release();
    if (tap && tap.pointerId === e.pointerId) registerCropTap(tap.point);
  }

  function onCropPointerCancel(e: ReactPointerEvent<HTMLElement>) {
    cropPointersRef.current.delete(e.pointerId);
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (drag.active) cancelCropDrag();
      else cropDragRef.current = null;
    }
    if (cropPointDragRef.current?.pointerId === e.pointerId) {
      // A cancelled point drag leaves the point where the
      // drag had taken it (only layer pixels roll back).
      cropPointDragRef.current = null;
    }
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      if (md.active) cancelCropMoveDrag();
      else cropMoveDragRef.current = null;
    }
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      if (rd.active) cancelCropRectDrag();
      else cropRectDragRef.current = null;
    }
    if (cropTapRef.current?.pointerId === e.pointerId) {
      cropTapRef.current = null;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  // Tap-to-exit (keim 2026-12-04): with no process tool
  // selected — the pane's initial state, since the entry
  // hook closes every tool — a tap on the image area
  // returns to the Editor. The tap is tracked here, at the
  // area level, because canvas events bubble through it: a
  // single primary pointer that comes up near where it went
  // down, with no second pointer in between, is a tap.
  // Pinches and drags never qualify, and any open tool
  // disables the gesture entirely (the tools own the image
  // then).
  //
  // The navigation itself waits for the CLICK that follows
  // the pointer-up, never the pointer-up: navigating on the
  // up lets that click land on whatever the Editor renders
  // under the finger — its image-area button — which
  // navigates straight back into this pane (keim's report:
  // on the image the tap "returned for an instant" and
  // bounced back; the margin and long-presses escaped
  // because their clicks missed the button / never fired).
  // A click dispatched to this pane's own DOM cannot
  // retarget, so consuming the tap here is final.
  const processTapRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
  } | null>(null);
  // A tap that completed (pointer-up) and is waiting for
  // its click to carry out the navigation.
  const processTapDoneRef = useRef<{
    x: number;
    y: number;
    at: number;
  } | null>(null);
  const processTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const anyProcessToolOpen = () =>
    drawOpen ||
    toneOpen ||
    filterOpen ||
    layerOpen ||
    cropOpen ||
    inpaintOpen ||
    downloadOpen;

  const clearProcessTapWait = () => {
    if (processTapTimerRef.current != null) {
      clearTimeout(processTapTimerRef.current);
      processTapTimerRef.current = null;
    }
    processTapDoneRef.current = null;
  };
  const finishProcessTap = () => {
    clearProcessTapWait();
    if (anyProcessToolOpen()) return;
    // Same save guard as the back button (keim 2026-12-10):
    // a modifying visit asks first instead of leaving.
    if (processModifiedRef.current) {
      setExitConfirmOpen(true);
    } else {
      window.history.back();
    }
  };

  function onProcessAreaClick(e: React.MouseEvent<HTMLDivElement>) {
    const done = processTapDoneRef.current;
    if (!done) return;
    if (Date.now() - done.at > 1000) {
      clearProcessTapWait();
      return;
    }
    if (Math.hypot(e.clientX - done.x, e.clientY - done.y) > 24) return;
    finishProcessTap();
  }

  // Pointer input for the process pane is captured on the
  // whole zoom area, not just the image canvas: pen strokes
  // and crop points may start in the margin around the image
  // (the handlers below are the area-level copies; the canvas
  // keeps its own). An event that lands on the canvas stack
  // bubbles through the area with the canvas as its target and
  // is handled there, so the area copies only take events
  // whose target is the area itself — no double handling, and
  // a stroke captured by one element is never seen by the
  // other. The zoom hook's handlers run first either way
  // (pinch bookkeeping / stroke cancellation).
  function onProcessAreaPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerDown(e);
    // A new press supersedes any tap still waiting for its
    // click.
    clearProcessTapWait();
    if (!anyProcessToolOpen() && e.isPrimary && e.button === 0 && processTapRef.current == null) {
      processTapRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
      };
    } else {
      // A second pointer (pinch) or a press while a tool is
      // open is never a tap.
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerDown(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc)) onCropPointerDown(e);
    else onDrawPointerDown(e);
  }

  function onProcessAreaPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerMove(e);
    const tap = processTapRef.current;
    if (
      tap &&
      e.pointerId === tap.pointerId &&
      Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 12
    ) {
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerMove(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc)) onCropPointerMove(e);
    else onDrawPointerMove(e);
  }

  function onProcessAreaPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerUp(e);
    const tap = processTapRef.current;
    if (tap && e.pointerId === tap.pointerId) {
      processTapRef.current = null;
      if (!anyProcessToolOpen()) {
        // The tap completed; its click (handled by
        // onProcessAreaClick) carries out the navigation.
        // The timer is a fallback for environments where
        // the click never arrives (a canceled pointer-down
        // can suppress the compatibility mouse events).
        processTapDoneRef.current = {
          x: e.clientX,
          y: e.clientY,
          at: Date.now(),
        };
        if (processTapTimerRef.current != null) {
          clearTimeout(processTapTimerRef.current);
        }
        processTapTimerRef.current = setTimeout(finishProcessTap, 350);
      }
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerUp(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc)) onCropPointerUp(e);
    else onDrawPointerUp(e);
  }

  function onProcessAreaPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerCancel(e);
    if (processTapRef.current?.pointerId === e.pointerId) {
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerCancel();
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc)) onCropPointerCancel(e);
    else onDrawPointerCancel(e);
  }

  function cropPolygonBBox(points: { x: number; y: number }[]): DrawBBox {
    const canvas = drawCurrentRef.current;
    const w = canvas?.width ?? 0;
    const h = canvas?.height ?? 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    return {
      minX: Math.max(0, Math.floor(minX)),
      minY: Math.max(0, Math.floor(minY)),
      maxX: Math.min(w, Math.ceil(maxX)),
      maxY: Math.min(h, Math.ceil(maxY)),
    };
  }

  function traceCropPath(
    ctx: CanvasRenderingContext2D,
    points: { x: number; y: number }[],
    dx: number,
    dy: number,
  ) {
    const firstPoint = points[0];
    if (!firstPoint) return;
    ctx.beginPath();
    ctx.moveTo(firstPoint.x + dx, firstPoint.y + dy);
    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      if (p) ctx.lineTo(p.x + dx, p.y + dy);
    }
    ctx.closePath();
  }

  // The cutout image: the active layer's pixels inside the
  // selection, cropped to the selection's bounding box with
  // the selection applied as alpha — exactly a stored layer
  // image. The selection is the polygon, or the auto-select
  // mask when one is set.
  function extractCropStored(): DrawStoredImage | null {
    const src = drawCurrentRef.current;
    if (!src) return null;
    const maskSel = cropMaskRef.current;
    if (maskSel && cropPointsRef.current.length === 0) {
      const out = document.createElement("canvas");
      out.width = maskSel.w;
      out.height = maskSel.h;
      const octx = out.getContext("2d");
      if (!octx) return null;
      octx.drawImage(src, -maskSel.x, -maskSel.y);
      octx.globalCompositeOperation = "destination-in";
      octx.drawImage(maskSel.image, 0, 0);
      octx.globalCompositeOperation = "source-over";
      return {
        image: out,
        x: maskSel.x,
        y: maskSel.y,
        w: maskSel.w,
        h: maskSel.h,
      };
    }
    const points = cropPointsRef.current;
    if (points.length < 3) return null;
    const bb = cropPolygonBBox(points);
    const w = bb.maxX - bb.minX;
    const h = bb.maxY - bb.minY;
    if (w <= 0 || h <= 0) return null;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(src, -bb.minX, -bb.minY);
    const mask = document.createElement("canvas");
    mask.width = w;
    mask.height = h;
    const mctx = mask.getContext("2d");
    if (!mctx) return null;
    traceCropPath(mctx, points, -bb.minX, -bb.minY);
    mctx.fillStyle = "#ffffff";
    mctx.fill();
    octx.globalCompositeOperation = "destination-in";
    octx.drawImage(mask, 0, 0);
    octx.globalCompositeOperation = "source-over";
    return { image: out, x: bb.minX, y: bb.minY, w, h };
  }

  // Make the selected region of the active layer transparent.
  function eraseCropRegion() {
    const canvas = drawCurrentRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const maskSel = cropMaskRef.current;
    if (maskSel && cropPointsRef.current.length === 0) {
      // destination-out erases in proportion to the mask's
      // alpha, so a soft mask erases softly.
      ctx.globalCompositeOperation = "destination-out";
      ctx.drawImage(maskSel.image, maskSel.x, maskSel.y);
      ctx.globalCompositeOperation = "source-over";
      noteActiveDrawLayerPainted();
      return;
    }
    if (cropPointsRef.current.length < 3) return;
    traceCropPath(ctx, cropPointsRef.current, 0, 0);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000000";
    ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    noteActiveDrawLayerPainted();
  }

  // Cut / copy park the extracted region on the clipboard
  // — no layer is created. The clipboard outlives the pane
  // visit (see drawClipboardRef), so the region can be
  // pasted into another image later in the session. Paste
  // duplicates the clipboard into a NEW layer directly
  // above the active one and makes it active (the
  // clipboard itself is kept, so paste can repeat). Cut
  // also erases the region from the source layer. The
  // selection is cleared either way.
  function doCropCut() {
    if (!cropClosedRef.current) return;
    const stored = extractCropStored();
    if (!stored) return;
    drawClipboardRef.current = {
      stored,
      sourceIdentity: drawSourceRef.current ?? "none",
    };
    setHasDrawClipboard(true);
    // Erasing pixels from the active layer rasterizes it
    // first if it is a cutout layer.
    rasterizeActiveCutout();
    eraseCropRegion();
    markProcessModified();
    clearCropSelection();
  }

  function doCropCopy() {
    if (!cropClosedRef.current) return;
    const stored = extractCropStored();
    if (!stored) return;
    drawClipboardRef.current = {
      stored,
      sourceIdentity: drawSourceRef.current ?? "none",
    };
    setHasDrawClipboard(true);
    clearCropSelection();
  }

  // The current selection as a WHITE stored image whose
  // alpha is the selection itself (mask or polygon) — the
  // mask-separation building block. Mirrors
  // extractCropStored's two branches with a white base
  // instead of the active layer's pixels, so it works
  // whatever the active layer holds.
  function extractSelectionMaskStored(): DrawStoredImage | null {
    const maskSel = cropMaskRef.current;
    if (maskSel && cropPointsRef.current.length === 0) {
      const out = document.createElement("canvas");
      out.width = maskSel.w;
      out.height = maskSel.h;
      const octx = out.getContext("2d");
      if (!octx) return null;
      octx.fillStyle = "#ffffff";
      octx.fillRect(0, 0, out.width, out.height);
      octx.globalCompositeOperation = "destination-in";
      octx.drawImage(maskSel.image, 0, 0);
      octx.globalCompositeOperation = "source-over";
      return {
        image: out,
        x: maskSel.x,
        y: maskSel.y,
        w: maskSel.w,
        h: maskSel.h,
      };
    }
    const points = cropPointsRef.current;
    if (points.length < 3) return null;
    const bb = cropPolygonBBox(points);
    const w = bb.maxX - bb.minX;
    const h = bb.maxY - bb.minY;
    if (w <= 0 || h <= 0) return null;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, w, h);
    const mask = document.createElement("canvas");
    mask.width = w;
    mask.height = h;
    const mctx = mask.getContext("2d");
    if (!mctx) return null;
    traceCropPath(mctx, points, -bb.minX, -bb.minY);
    mctx.fillStyle = "#ffffff";
    mctx.fill();
    octx.globalCompositeOperation = "destination-in";
    octx.drawImage(mask, 0, 0);
    octx.globalCompositeOperation = "source-over";
    return { image: out, x: bb.minX, y: bb.minY, w, h };
  }

  // マスク分離 (keim 2026-12-06): turn the current selection
  // into an ordinary white layer directly above the active
  // one, so the mask itself can be edited with the layer
  // tools (move / transform / draw). The selection is
  // cleared (like cut / copy) and the tool switches to the
  // layer tool, following the paste pattern.
  function doMaskSeparate() {
    if (!cropClosedRef.current) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) return;
    const stored = extractSelectionMaskStored();
    if (!stored) return;
    // The separated mask layer starts at 55% alpha (keim
    // 2026-12-13) so the image stays visible through it.
    if (!insertStoredLayerAboveActive(stored, 55)) return;
    markProcessModified();
    clearCropSelection();
    selectProcessTool("layer");
  }

  // マスク統合 (keim 2026-12-06): the reverse trip — take
  // the active layer's alpha as the crop selection mask,
  // delete the layer (the one below becomes active) and
  // switch to the crop tool, where the selection applies
  // to that layer below.
  function doMaskMerge() {
    const order = drawLayerOrderRef.current;
    const idx = order.indexOf(drawActiveLayerRef.current);
    if (idx <= 0) return;
    const rendered = renderActiveLayerCanvas();
    if (!rendered) return;
    const white = document.createElement("canvas");
    white.width = rendered.width;
    white.height = rendered.height;
    const wctx = white.getContext("2d");
    if (!wctx) return;
    wctx.drawImage(rendered, 0, 0);
    wctx.globalCompositeOperation = "source-in";
    wctx.fillStyle = "#ffffff";
    wctx.fillRect(0, 0, white.width, white.height);
    wctx.globalCompositeOperation = "source-over";
    const stored = storedFromAlphaCanvas(white);
    if (!stored) return;
    deleteDrawLayer(drawActiveLayerRef.current);
    cropPointsRef.current = [];
    cropMaskRef.current = stored;
    cropClosedRef.current = true;
    setCropClosed(true);
    setCropUsable(true);
    selectProcessTool("crop");
    renderCropOverlay();
  }

  function doCropPaste(): boolean {
    const clip = drawClipboardRef.current;
    if (!clip) return false;
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return false;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const image = document.createElement("canvas");
    image.width = clip.stored.w;
    image.height = clip.stored.h;
    const ictx = image.getContext("2d");
    if (!ictx) return false;
    ictx.drawImage(clip.stored.image, 0, 0);
    // Paste creates a CUTOUT layer holding the clipboard
    // bitmap whole (keim 2026-12-12): pasting from another
    // image can overflow the frame, and a raster layer
    // would clip the overflow away on stash. Position: the
    // original spot when the clipboard came from THIS
    // image; centered on the current canvas when it came
    // from a different image (keim, 2026-12-04).
    const canvas = drawCurrentRef.current;
    const sameImage =
      clip.sourceIdentity === (drawSourceRef.current ?? "none");
    const cutout: DrawCutout = {
      image,
      x:
        sameImage || !canvas
          ? clip.stored.x
          : panelOriginRef.current.x +
            Math.round(((drawNatural?.w ?? canvas.width) - clip.stored.w) / 2),
      y:
        sameImage || !canvas
          ? clip.stored.y
          : Math.round((canvas.height - clip.stored.h) / 2),
      affine: affineIdentity(),
    };
    if (!insertCutoutLayerAboveActive(cutout)) return false;
    markProcessModified();
    return true;
  }

  // --- Auto-select （自動選択， 2026-12-02) ---
  // The crop row's leftmost button opens a model popup; the
  // chosen model runs on the CURRENT layer's rendered image
  // through the backend's removeBackground action (the rembg
  // library, run in the backend), and the returned mask
  // becomes the crop SELECTION (cropMaskRef) — cut / copy /
  // move then work on it like a polygon selection. While the
  // request runs, a 処理中 overlay blocks the pane. When rembg
  // is unavailable in the WebUI venv the backend says so and
  // the pane shows the unavailable notice instead.
  const AUTO_SELECT_MODELS: { id: string; label: string }[] = [
    { id: "birefnet-general", label: "最高品質" },
    { id: "birefnet-general-lite", label: "高品質高速" },
    { id: "u2net", label: "標準" },
    { id: "isnet-general-use", label: "標準" },
    { id: "silueta", label: "軽量高速" },
    { id: "u2net_human_seg", label: "人物特化" },
    { id: "isnet-anime", label: "アニメ特化" },
  ];
  const [autoSelectOpen, setAutoSelectOpen] = useState(false);
  const [cropSizeOpen, setCropSizeOpen] = useState(false);
  // Size-spec display area (keim 2026-12-09): like
  // the filter popups, opening the size popup makes
  // the region up to its top edge the display area
  // and refits the view; closing restores the full
  // area and refits again.
  const sizeFitPrevRef = useRef(false);
  useEffect(() => {
    if (tab !== "process") return;
    const open = cropOpen && cropSizeOpen;
    const changed = sizeFitPrevRef.current !== open;
    sizeFitPrevRef.current = open;
    if (!open) {
      setSizeAreaInsetPx(null);
      if (changed) processZoom.resetView();
      return;
    }
    const area = processBoxRef.current;
    const popup = document.querySelector<HTMLElement>("[data-size-spec-popup]");
    if (!area || !popup || !area.offsetParent) return;
    const parent = area.offsetParent as HTMLElement;
    const update = () => {
      const px = Math.max(
        0,
        Math.round(
          parent.getBoundingClientRect().bottom -
            popup.getBoundingClientRect().top,
        ),
      );
      setSizeAreaInsetPx(px);
    };
    update();
    if (changed) processZoom.resetView();
    const observer = new ResizeObserver(update);
    observer.observe(popup);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, cropOpen, cropSizeOpen]);
  const [cropAnchor, setCropAnchor] = useState<"topRight" | "center" | "bottomLeft">("center");
  const [cropAspectKey, setCropAspectKey] = useState<string | null>(null);
  const [sizeAreaInsetPx, setSizeAreaInsetPx] = useState<number | null>(null);
  const [cropNotice, setCropNotice] = useState<string | null>(null);
  const cropNoticeTimerRef = useRef<number | undefined>(undefined);
  const showCropNotice = (text: string) => {
    setCropNotice(text);
    window.clearTimeout(cropNoticeTimerRef.current);
    cropNoticeTimerRef.current = window.setTimeout(
      () => setCropNotice(null),
      5000,
    );
  };

  // Crop a full-size canvas to its non-transparent bounding
  // box — the stored form of a raster layer.
  function storedFromAlphaCanvas(
    full: HTMLCanvasElement,
  ): DrawStoredImage | null {
    const ctx = full.getContext("2d");
    if (!ctx) return null;
    const w = full.width;
    const h = full.height;
    if (w <= 0 || h <= 0) return null;
    const data = ctx.getImageData(0, 0, w, h).data;
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if ((data[(y * w + x) * 4 + 3] ?? 0) > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    const out = document.createElement("canvas");
    out.width = cw;
    out.height = ch;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(full, -minX, -minY);
    return { image: out, x: minX, y: minY, w: cw, h: ch };
  }

  const removeBg = useMutation({
    mutationFn: (args: { imageBase64: string; model: string }) =>
      api.removeBackground(args),
    onSuccess: (res) => {
      if (!res.ok || !res.imageBase64) {
        if (res.error === "rembg_unavailable") {
          showCropNotice("rembg が利用できません（WebUI を再起動すると自動インストールされます）");
        } else {
          showCropNotice("自動選択に失敗しました");
        }
        return;
      }
      const img = new Image();
      img.onload = () => {
        const src = drawCurrentRef.current;
        if (!src) return;
        const full = document.createElement("canvas");
        full.width = src.width;
        full.height = src.height;
        const fctx = full.getContext("2d");
        if (!fctx) return;
        fctx.drawImage(img, 0, 0, full.width, full.height);
        // The response is a grayscale mask: turn it into a
        // white-with-alpha canvas (faint noise under 8 is cut)
        // and crop it to its bbox — the stored selection form.
        const idata = fctx.getImageData(0, 0, full.width, full.height);
        const px = idata.data;
        for (let i = 0; i < px.length; i += 4) {
          let a = px[i] ?? 0;
          if (a < 8) a = 0;
          px[i] = 255;
          px[i + 1] = 255;
          px[i + 2] = 255;
          px[i + 3] = a;
        }
        fctx.putImageData(idata, 0, 0);
        const stored = storedFromAlphaCanvas(full);
        if (!stored) {
          showCropNotice("自動選択の結果が空でした");
          return;
        }
        // The mask becomes the selection: the polygon is
        // cleared.
        cropPointsRef.current = [];
        cropMaskRef.current = stored;
        cropClosedRef.current = true;
        setCropClosed(true);
        setCropUsable(true);
        renderCropOverlay();
      };
      img.onerror = () => showCropNotice("自動選択に失敗しました");
      img.src = `data:image/png;base64,${res.imageBase64}`;
    },
    onError: (e) =>
      showCropNotice(
        e instanceof Error && e.message === "timeout"
          ? "自動選択がタイムアウトしました（30秒）"
          : "自動選択に失敗しました",
      ),
  });

  function doAutoSelect(model: string) {
    const src = drawCurrentRef.current;
    if (!src || removeBg.isPending) return;
    setAutoSelectOpen(false);
    // Send a downscaled JPEG copy, not the full-size PNG
    // (same fix as estimateDepth, 2026-12-02): the PNG of a
    // photo is several MB of base64 and the phone-to-host
    // tunnel leg dominated the wait. Every rembg model
    // internally works at 1024 px or less (u2net family
    // 320, birefnet/isnet 1024), so capping the send at
    // 1024 px on the long edge loses nothing; JPEG goes
    // over a white background because the layer canvas can
    // carry alpha. The returned mask is stretched back to
    // the full source size on arrival.
    const sendScale = Math.min(1, 1024 / Math.max(src.width, src.height));
    const send = document.createElement("canvas");
    send.width = Math.max(1, Math.round(src.width * sendScale));
    send.height = Math.max(1, Math.round(src.height * sendScale));
    const sendCtx = send.getContext("2d");
    if (!sendCtx) return;
    sendCtx.fillStyle = "#ffffff";
    sendCtx.fillRect(0, 0, send.width, send.height);
    sendCtx.drawImage(src, 0, 0, send.width, send.height);
    const url = send.toDataURL("image/jpeg", 0.85);
    removeBg.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
      model,
    });
  }

  // --- Focus depth （焦点深度， 2026-12-02) ---
  // The filter panel's 焦点深度 button flattens the visible
  // layer stack, sends it to the backend's estimateDepth
  // action (Depth Anything V2 Small) and keeps the returned
  // grayscale depth map. A double (white/black) circle on the
  // image marks the focal point: it is DRAGGABLE — a press
  // sets it, moves follow the finger, and the depth there is
  // sampled as the focal depth. The control popup above the
  // filter panel holds an 11-step blur-strength slider
  // (s = 0..10, coefficient 6 / (11 − s), s = 0 is blur
  // off; the diameter cap is 10% of (W + H) / 2 at
  // coefficient 10, so the effective maximum at s = 10 is
  // 60% of the cap, for a pixel at the farthest depth from
  // the focal value) and a 確定 button. A full-resolution
  // preview of the blur (built by the same compositor) is
  // recomputed ONLY on the focal target's pointer-up and the
  // strength slider's pointer-up. Confirming composites the
  // blur at full resolution and registers the result as a
  // NEW layer at the top of the stack, then closes the popup.
  function sampleDofDepth(x: number, y: number): number {
    const depth = dofDepthRef.current;
    if (!depth) return 0;
    const ctx = depth.getContext("2d");
    if (!ctx) return 0;
    const sx = Math.max(0, Math.min(depth.width - 1, Math.round(x)));
    const sy = Math.max(0, Math.min(depth.height - 1, Math.round(y)));
    return ctx.getImageData(sx, sy, 1, 1).data[0] ?? 0;
  }

  function setDofFocalBoth(f: { x: number; y: number; depth: number } | null) {
    dofFocalRef.current = f;
    setDofFocal(f);
  }

  function renderDofOverlay() {
    const overlay = dofOverlayRef.current;
    const area = processBoxRef.current;
    const disp = drawCurrentRef.current;
    if (!overlay || !area || !disp) return;
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    const aw = area.clientWidth;
    const ah = area.clientHeight;
    if (aw <= 0 || ah <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(aw * dpr);
    const ph = Math.round(ah * dpr);
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, aw, ah);
    const focal = dofFocalRef.current;
    if (!focal || disp.width <= 0) return;
    const aRect = area.getBoundingClientRect();
    const cRect = disp.getBoundingClientRect();
    if (cRect.width <= 0) return;
    const cx = cRect.left - aRect.left + (focal.x / disp.width) * cRect.width;
    const cy = cRect.top - aRect.top + (focal.y / disp.height) * cRect.height;
    // The focal marker: a double circle, each ring a white
    // line flanked by black (drawn as a thick black stroke
    // with a thinner white stroke centered on it), so it
    // stays visible on any image content.
    for (const r of [18, 11]) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "#000000";
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(cx, cy, 1.8, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#000000";
    ctx.stroke();
  }

  // The focal target is draggable: a press sets the focal
  // point and starts a drag, moves follow the finger (the
  // circle and the sampled depth update live), and the
  // preview is recomputed only when the press is RELEASED
  // (keim spec 2026-12-02). A second finger (pinch) cancels
  // the drag without recomputing.
  function moveDofFocalTo(e: { clientX: number; clientY: number }) {
    const point = drawPointFromEvent(e);
    const disp = drawCurrentRef.current;
    if (!point || !disp) return;
    if (point.x < 0 || point.y < 0 || point.x >= disp.width || point.y >= disp.height) return;
    setDofFocalBoth({
      x: point.x,
      y: point.y,
      depth: sampleDofDepth(point.x, point.y),
    });
    renderDofOverlay();
  }

  function onDofPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (!dofOpen || !e.isPrimary) return;
    if (dofDragRef.current) {
      // A second finger arrived: this is a pinch, not a drag.
      dofDragRef.current = null;
      return;
    }
    dofDragRef.current = { pointerId: e.pointerId };
    moveDofFocalTo(e);
  }

  function onDofPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const drag = dofDragRef.current;
    if (!dofOpen || !drag || drag.pointerId !== e.pointerId || !e.isPrimary) return;
    moveDofFocalTo(e);
  }

  function onDofPointerUp(e: ReactPointerEvent<HTMLElement>) {
    const drag = dofDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dofDragRef.current = null;
    moveDofFocalTo(e);
    updateDofPreview();
  }

  function onDofPointerCancel() {
    dofDragRef.current = null;
  }

  // The blur composite, shared by the preview (scaled) and
  // the confirm (scale 1). Works on scaled copies of the
  // source snapshot and the depth map: the maximum blur
  // diameter is 10% of (W + H) / 2 of the ORIGINAL image,
  // scaled by the strength (10 steps) and by the working
  // scale; per pixel the wanted diameter is that maximum
  // times |depth − focal depth| / 255, composited from a
  // 4-level blur pyramid (diameters 0 / D/4 / D/2 / D; canvas
  // blur's radius is a standard deviation, sigma = D / 2).
  function buildDofResultCanvas(scale: number): HTMLCanvasElement | null {
    const src = dofSourceRef.current;
    const depthCanvas = dofDepthRef.current;
    const focal = dofFocalRef.current;
    if (!src || !depthCanvas || !focal) return null;
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const sCan = document.createElement("canvas");
    sCan.width = w;
    sCan.height = h;
    const sctx = sCan.getContext("2d");
    if (!sctx) return null;
    sctx.drawImage(src, 0, 0, w, h);
    const dCan = document.createElement("canvas");
    dCan.width = w;
    dCan.height = h;
    const dctx0 = dCan.getContext("2d");
    if (!dctx0) return null;
    dctx0.drawImage(depthCanvas, 0, 0, w, h);
    const maxDiameter = ((src.width + src.height) / 2) * 0.1 * scale;
    // Strength scale (keim, 2026-12-02): the slider runs
    // s = 0..10 in 0.5 steps, and the blur coefficient is
    // 6 / (11 − s) in the units of the original linear
    // strength (diameter factor = coefficient / 10), with
    // s = 0 = blur off. The curve follows the F-number's
    // 1/N response: the maximum (s = 10, coefficient 6) is
    // calibrated to about F1.4 in the 50 mm reference
    // conditions computed when the scale was designed.
    const coef = dofStrength <= 0 ? 0 : 6 / (11 - dofStrength);
    const diameter = maxDiameter * (coef / 10);
    const sigmas = [0, diameter / 8, diameter / 4, diameter / 2];
    const levels: ImageData[] = [];
    for (const sigma of sigmas) {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const cctx = c.getContext("2d");
      if (!cctx) return null;
      if (sigma > 0) cctx.filter = `blur(${sigma}px)`;
      cctx.drawImage(sCan, 0, 0);
      cctx.filter = "none";
      levels.push(cctx.getImageData(0, 0, w, h));
    }
    const depthData = dctx0.getImageData(0, 0, w, h).data;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");
    if (!octx) return null;
    const outData = octx.createImageData(w, h);
    const od = outData.data;
    const levelData = levels.map((l) => l.data);
    for (let i = 0; i < od.length; i += 4) {
      const t = Math.abs((depthData[i] ?? 0) - focal.depth) / 255;
      const pos = t * 3;
      const li = Math.min(2, Math.floor(pos));
      const frac = pos - li;
      const a = levelData[li];
      const b = levelData[li + 1];
      if (!a || !b) continue;
      od[i] = (a[i] ?? 0) * (1 - frac) + (b[i] ?? 0) * frac;
      od[i + 1] = (a[i + 1] ?? 0) * (1 - frac) + (b[i + 1] ?? 0) * frac;
      od[i + 2] = (a[i + 2] ?? 0) * (1 - frac) + (b[i + 2] ?? 0) * frac;
      od[i + 3] = (a[i + 3] ?? 0) * (1 - frac) + (b[i + 3] ?? 0) * frac;
    }
    // Vignetting (keim, 2026-12-04): a natural-vignetting
    // gain over the finished composite, applied in LINEAR
    // space (it is a light falloff, not a tone tweak). The
    // slider runs 0..10 in 1 steps and maps to a corner
    // falloff of 0..2 EV (0.2 EV per step); with
    // u = r / r_corner and k = 2^(EV/2) - 1 the gain
    // G(u) = (1 + k u^2)^-2 is exactly the cos^4-family
    // form 1 / (1 + (r/f)^2)^2 for every strength, 1 at
    // the center and 2^-EV at the corners. Alpha is
    // untouched.
    if (dofVignette > 0) {
      const ev = dofVignette * 0.2;
      const k = Math.pow(2, ev / 2) - 1;
      const cx = w / 2;
      const cy = h / 2;
      const rc2 = cx * cx + cy * cy;
      for (let y = 0; y < h; y++) {
        const dy = y - cy;
        for (let x = 0; x < w; x++) {
          const dx = x - cx;
          const denom = 1 + (k * (dx * dx + dy * dy)) / rc2;
          const g = 1 / (denom * denom);
          if (g >= 0.999) continue;
          const idx = (y * w + x) * 4;
          od[idx] = linearToSrgbByte((SRGB_TO_LINEAR[od[idx] ?? 0] ?? 0) * g);
          od[idx + 1] = linearToSrgbByte((SRGB_TO_LINEAR[od[idx + 1] ?? 0] ?? 0) * g);
          od[idx + 2] = linearToSrgbByte((SRGB_TO_LINEAR[od[idx + 2] ?? 0] ?? 0) * g);
        }
      }
    }
    octx.putImageData(outData, 0, 0);
    return out;
  }

  // Recompute the preview and publish it to the preview
  // canvas. Called when the session opens and on the
  // pointer-up timings (focal target, strength slider,
  // vignette slider).
  function updateDofPreview() {
    const src = dofSourceRef.current;
    if (!src || !dofDepthRef.current || !dofFocalRef.current) return;

    // Preview resolution (keim, 2026-12-02): full size up
    // to a 2048 px long edge, capped there for larger
    // images. (It started as a 512 px display-resolution
    // copy; the full-size experiment felt fine on the real
    // device, so the cap was widened to 2048.) The
    // recompute TIMING is the pointer-up one (focal target,
    // strength slider, session start).
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildDofResultCanvas(scale);
    if (!result) return;
    // Depth is computed on the whole layer; the preview is
    // masked by the selection (keim 2026-12-10).
    applySelectionMask(result, src.width, src.height);
    dofPreviewResultRef.current = result;
    setDofPreviewDims({ w: result.width, h: result.height });
    setDofPreviewVersion((v) => v + 1);
  }

  const estimateDepth = useMutation({
    mutationFn: (args: { imageBase64: string }) => api.estimateDepth(args),
    onSuccess: (res) => {
      if (!res.ok || !res.imageBase64) {
        if (res.error === "depth_unavailable") {
          showCropNotice("深度推定が利用できません");
        } else {
          showCropNotice("深度推定に失敗しました");
        }
        return;
      }
      const img = new Image();
      img.onload = () => {
        const src = dofSourceRef.current;
        if (!src) return;
        const depth = document.createElement("canvas");
        depth.width = src.width;
        depth.height = src.height;
        const dctx = depth.getContext("2d");
        if (!dctx) return;
        dctx.drawImage(img, 0, 0, depth.width, depth.height);
        dofDepthRef.current = depth;
        const cx = depth.width / 2;
        const cy = depth.height / 2;
        setDofFocalBoth({ x: cx, y: cy, depth: sampleDofDepth(cx, cy) });
        setDofOpen(true);
        setFilterFunc("dof");
        updateDofPreview();
      };
      img.onerror = () => showCropNotice("深度推定に失敗しました");
      img.src = `data:image/png;base64,${res.imageBase64}`;
    },
    onError: (e) =>
      showCropNotice(
        e instanceof Error && e.message === "timeout"
          ? "深度推定がタイムアウトしました（30秒）"
          : "深度推定に失敗しました",
      ),
  });

  // LaMa inpainting （消しゴム， keim 2026-12-06): the
  // ACTIVE layer's alpha is the mask and the layer BELOW it
  // is the target image; the backend's lamaInpaint action
  // (simple-lama-inpainting in the aux worker) returns the
  // target with the masked region filled in. The result
  // follows the shared filter-confirm flow: a new layer
  // directly above the active one, made active, and the
  // tool switches to the layer tool.
  const lamaInpaint = useMutation({
    mutationFn: (args: { imageBase64: string; maskBase64: string }) =>
      api.lamaInpaint(args),
    onSuccess: (res) => {
      if (!res.ok || !res.imageBase64) {
        if (res.error === "lama_unavailable") {
          showCropNotice("消しゴムが利用できません（simple-lama-inpainting がインストールされていません）");
        } else {
          showCropNotice("消しゴムに失敗しました");
        }
        return;
      }
      const img = new Image();
      img.onload = () => {
        const cur = drawCurrentRef.current;
        if (!cur) return;
        const out = document.createElement("canvas");
        out.width = cur.width;
        out.height = cur.height;
        const octx = out.getContext("2d");
        if (!octx) return;
        octx.drawImage(img, 0, 0, out.width, out.height);
        applySelectionMask(out, cur.width, cur.height);
        if (eraserPreviewRef.current) {
          eraserPreviewRef.current = false;
          inpaintResultRef.current = out;
          const disp = drawPreviewRef.current;
          if (disp) {
            const dctx = disp.getContext("2d");
            if (dctx) {
              dctx.clearRect(0, 0, disp.width, disp.height);
              dctx.drawImage(out, 0, 0, disp.width, disp.height);
            }
          }
          setInpaintHasResult(true);
          return;
        }
        if (!insertResultLayerAboveActive(out)) {
          showCropNotice("消しゴムの結果が空でした");
          return;
        }
        markProcessModified();
        closeFilterSession();
        selectProcessTool("layer");
      };
      img.onerror = () => showCropNotice("消しゴムに失敗しました");
      img.src = `data:image/png;base64,${res.imageBase64}`;
    },
    onError: (e) =>
      showCropNotice(
        e instanceof Error && e.message === "timeout"
          ? "消しゴムがタイムアウトしました（120秒）"
          : "消しゴムに失敗しました",
      ),
  });

  // Render ONLY the active layer at natural size — what a
  // filter function operates on (keim rework 2026-12-03:
  // filters target the current layer, not the flattened
  // stack). An in-progress stroke is settled first and the
  // layer's canvas content is stashed, so the render
  // includes the latest edits.
  function renderActiveLayerCanvas(): HTMLCanvasElement | null {
    const cur = drawCurrentRef.current;
    if (!cur) return null;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    if (!data) return null;
    const out = document.createElement("canvas");
    out.width = cur.width;
    out.height = cur.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    drawInactiveLayerData(ctx, data);
    return out;
  }

  // Register an already bbox-cropped stored image as a NEW
  // layer directly above the active one (normal blend, fully
  // opaque) and make it active.
  function insertStoredLayerAboveActive(
    stored: DrawStoredImage,
    alpha = 100,
  ): boolean {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const order = drawLayerOrderRef.current;
    const activeIdx = order.indexOf(drawActiveLayerRef.current);
    const id = drawLayerSeqRef.current++;
    drawLayerDataRef.current.set(id, {
      stored,
      cutout: null,
      bbox: {
        minX: stored.x,
        minY: stored.y,
        maxX: stored.x + stored.w,
        maxY: stored.y + stored.h,
      },
      painted: true,
      visible: true,
      blend: "source-over",
      alpha,
      outline: null,
      contentVersion: 0,
    });
    order.splice(activeIdx + 1, 0, id);
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    drawThumbsRef.current.set(id, makeDrawThumb());
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
    return true;
  }

  // Paste's insert: same as insertStoredLayerAboveActive
  // but the new layer is a cutout (bitmap + identity
  // affine), so out-of-frame content survives.
  function insertCutoutLayerAboveActive(cutout: DrawCutout): boolean {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const order = drawLayerOrderRef.current;
    const activeIdx = order.indexOf(drawActiveLayerRef.current);
    const id = drawLayerSeqRef.current++;
    drawLayerDataRef.current.set(id, {
      stored: null,
      cutout,
      bbox: {
        minX: cutout.x,
        minY: cutout.y,
        maxX: cutout.x + cutout.image.width,
        maxY: cutout.y + cutout.image.height,
      },
      painted: true,
      visible: true,
      blend: "source-over",
      alpha: 100,
      outline: null,
      contentVersion: 0,
    });
    order.splice(activeIdx + 1, 0, id);
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    drawThumbsRef.current.set(id, makeDrawThumb());
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
    return true;
  }

  // Register a filter result as a NEW layer directly above
  // the active one (normal blend, fully opaque) and make it
  // active. Returns false when the result is empty.
  function insertResultLayerAboveActive(
    result: HTMLCanvasElement,
  ): boolean {
    const stored = storedFromAlphaCanvas(result);
    if (!stored) return false;
    return insertStoredLayerAboveActive(stored);
  }

  // End whichever filter session is live (focus depth's own
  // state included) and deselect the function.
  // インペイント (keim 2026-12-10): SD img2img inpainting
  // as a filter. The text area starts from the current
  // positive prompt （リセット returns it there); 生成 runs
  // the pass and previews the result on the input-preview
  // canvas; 確定 inserts the result as a new layer through
  // the shared filter-confirm tail.
  const inpaintResultRef = useRef<HTMLCanvasElement | null>(null);
  // Where the running inpaint's payload was cropped from,
  // and whether it targets the outside of the selection:
  // the result is placed back at the rect and masked
  // accordingly.
  const inpaintRunRef = useRef<{
    rect: { x: number; y: number; w: number; h: number };
    invert: boolean;
    blur: number;
    // Outpaint: the result is the expanded canvas; confirm
    // grows the working size by (dx, dy) shift.
    outpaint?: { dx: number; dy: number; w: number; h: number; expanded?: boolean };
  } | null>(null);
  // Eraser-from-inpaint-panel previews its result for 確定
  // instead of inserting immediately (keim 2026-12-14).
  const eraserPreviewRef = useRef(false);
  // The preview canvas bitmap resizes when the outpaint
  // preview display starts (clearing it); redraw the result
  // after that render (keim 2026-12-14).
  useEffect(() => {
    if (!outpaintPreview) return;
    const out = inpaintResultRef.current;
    const disp = drawPreviewRef.current;
    if (!out || !disp) return;
    const dctx = disp.getContext("2d");
    if (!dctx) return;
    dctx.clearRect(0, 0, disp.width, disp.height);
    dctx.drawImage(out, 0, 0, disp.width, disp.height);
  }, [outpaintPreview]);
  const sdInpaint = useMutation({
    mutationFn: (args: ApiRequest<"sdInpaint">) => api.sdInpaint(args),
    onSuccess: (res) => {
      if (!res.ok || !res.imageBase64) {
        showCropNotice("インペイントに失敗しました");
        return;
      }
      const img = new Image();
      img.onload = () => {
        const cur = drawCurrentRef.current;
        if (!cur) return;
        const run = inpaintRunRef.current;
        if (run?.outpaint) {
          const out = document.createElement("canvas");
          out.width = run.outpaint.w;
          out.height = run.outpaint.h;
          const octx = out.getContext("2d");
          if (!octx) return;
          octx.drawImage(img, 0, 0, out.width, out.height);
          inpaintResultRef.current = out;
          // Show the whole expanded image (keim
          // 2026-12-14) without growing the working size
          // yet — that happens at 確定.
          setOutpaintPreview({ ...run.outpaint });
          const drawPreview = () => {
            const disp = drawPreviewRef.current;
            if (!disp) return;
            const dctx = disp.getContext("2d");
            if (!dctx) return;
            dctx.clearRect(0, 0, disp.width, disp.height);
            dctx.drawImage(out, 0, 0, disp.width, disp.height);
          };
          drawPreview();
          // The preview canvas resizes for the expanded display on
          // the next render; redraw once it has.
          requestAnimationFrame(drawPreview);
          setInpaintHasResult(true);
          return;
        }
        const out = document.createElement("canvas");
        out.width = cur.width;
        out.height = cur.height;
        const octx = out.getContext("2d");
        if (!octx) return;
        if (run) {
          octx.drawImage(
            img,
            run.rect.x,
            run.rect.y,
            run.rect.w,
            run.rect.h,
          );
          applySelectionMask(out, cur.width, cur.height, run.invert, run.blur);
        } else {
          octx.drawImage(img, 0, 0, out.width, out.height);
        }
        inpaintResultRef.current = out;
        const disp = drawPreviewRef.current;
        if (disp) {
          const dctx = disp.getContext("2d");
          if (dctx) {
            dctx.clearRect(0, 0, disp.width, disp.height);
            dctx.drawImage(out, 0, 0, disp.width, disp.height);
          }
        }
        setInpaintHasResult(true);
      };
      img.onerror = () => showCropNotice("インペイントに失敗しました");
      img.src = `data:image/png;base64,${res.imageBase64}`;
    },
    onError: () => showCropNotice("インペイントに失敗しました"),
  });

  function closeFilterSession() {
    closeDof();
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    filterSourceRef.current = null;
    filterPreviewResultRef.current = null;
    setFilterPreviewDims(null);
    setFilterFunc(null);
    setFilterBypass(false);
    setInpaintDenoisePopupOpen(false);
  }

  // 色補正： the suspended 色調 panel's four sliders
  // (brightness / saturation / contrast / temperature, each
  // -100..+100 percent) applied to a canvas per pixel —
  // brightness, then contrast, then the W3C saturate matrix,
  // then the shared temperature channel gains. Alpha is left
  // untouched.
  function buildToneResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    tv: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
  ): HTMLCanvasElement | null {
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(src, 0, 0, w, h);
    if (
      tv.brightness === 0 &&
      tv.saturation === 0 &&
      tv.contrast === 0 &&
      tv.temperature === 0
    ) {
      return out;
    }
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const fb = 1 + tv.brightness / 100;
    const fc = 1 + tv.contrast / 100;
    const s = 1 + tv.saturation / 100;
    const gains = temperatureGains(tv.temperature);
    const m00 = 0.213 + 0.787 * s;
    const m01 = 0.715 - 0.715 * s;
    const m02 = 0.072 - 0.072 * s;
    const m10 = 0.213 - 0.213 * s;
    const m11 = 0.715 + 0.285 * s;
    const m12 = 0.072 - 0.072 * s;
    const m20 = 0.213 - 0.213 * s;
    const m21 = 0.715 - 0.715 * s;
    const m22 = 0.072 + 0.928 * s;
    for (let i = 0; i < d.length; i += 4) {
      let r = (d[i] ?? 0) * fb;
      let g = (d[i + 1] ?? 0) * fb;
      let b = (d[i + 2] ?? 0) * fb;
      r = (r - 127.5) * fc + 127.5;
      g = (g - 127.5) * fc + 127.5;
      b = (b - 127.5) * fc + 127.5;
      const nr = r * m00 + g * m01 + b * m02;
      const ng = r * m10 + g * m11 + b * m12;
      const nb = r * m20 + g * m21 + b * m22;
      d[i] = nr * gains.r;
      d[i + 1] = ng * gains.g;
      d[i + 2] = nb * gains.b;
    }
    ctx.putImageData(img, 0, 0);
    return out;
  }

  // One separable box-blur pass along one axis, computed on
  // premultiplied values so transparent pixels do not bleed
  // their (invisible) colors into the result. The kernel is
  // the full blur length in px (sliding window, O(1) per
  // pixel regardless of length); <= 1 is a no-op.
  function boxBlurAxis(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    kernel: number,
    horizontal: boolean,
  ) {
    const k = Math.round(kernel);
    if (k <= 1) return;
    const img = ctx.getImageData(0, 0, w, h);
    const srcData = img.data;
    const out = new Uint8ClampedArray(srcData.length);
    const half = Math.floor(k / 2);
    const lines = horizontal ? h : w;
    const len = horizontal ? w : h;
    const idx = (line: number, pos: number) =>
      (horizontal ? line * w + pos : pos * w + line) * 4;
    for (let line = 0; line < lines; line++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let j = -half; j < k - half; j++) {
        const p = Math.min(len - 1, Math.max(0, j));
        const i = idx(line, p);
        const a = srcData[i + 3] ?? 0;
        sr += (srcData[i] ?? 0) * a;
        sg += (srcData[i + 1] ?? 0) * a;
        sb += (srcData[i + 2] ?? 0) * a;
        sa += a;
      }
      for (let pos = 0; pos < len; pos++) {
        const i = idx(line, pos);
        if (sa > 0) {
          out[i] = sr / sa;
          out[i + 1] = sg / sa;
          out[i + 2] = sb / sa;
        }
        out[i + 3] = sa / k;
        const dropI = idx(line, Math.min(len - 1, Math.max(0, pos - half)));
        const addI = idx(
          line,
          Math.min(len - 1, Math.max(0, pos - half + k)),
        );
        const da = srcData[dropI + 3] ?? 0;
        sr -= (srcData[dropI] ?? 0) * da;
        sg -= (srcData[dropI + 1] ?? 0) * da;
        sb -= (srcData[dropI + 2] ?? 0) * da;
        sa -= da;
        const aa = srcData[addI + 3] ?? 0;
        sr += (srcData[addI] ?? 0) * aa;
        sg += (srcData[addI + 1] ?? 0) * aa;
        sb += (srcData[addI + 2] ?? 0) * aa;
        sa += aa;
      }
    }
    img.data.set(out);
    ctx.putImageData(img, 0, 0);
  }

  // ブラー: a directional box blur. The source is padded by
  // edge extension (so a full-bleed layer keeps its alpha at
  // the borders), rotated so the base axis — horizontal
  // turned counterclockwise by the angle — aligns with the
  // canvas x axis, box-blurred along x by the horizontal
  // length and along y by the vertical length, then rotated
  // back and cropped to the source size.
  function buildBlurResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    angleDeg: number,
    lenH: number,
    lenV: number,
  ): HTMLCanvasElement | null {
    const sw = Math.max(1, Math.round(src.width * scale));
    const sh = Math.max(1, Math.round(src.height * scale));
    const kh = lenH * scale;
    const kv = lenV * scale;
    const base = document.createElement("canvas");
    base.width = sw;
    base.height = sh;
    const bctx = base.getContext("2d");
    if (!bctx) return null;
    bctx.drawImage(src, 0, 0, sw, sh);
    if (Math.round(kh) <= 1 && Math.round(kv) <= 1) return base;
    const pad = Math.ceil(Math.max(kh, kv) / 2) + 2;
    const pw = sw + pad * 2;
    const ph = sh + pad * 2;
    const padded = document.createElement("canvas");
    padded.width = pw;
    padded.height = ph;
    const pctx = padded.getContext("2d");
    if (!pctx) return null;
    pctx.drawImage(base, pad, pad);
    // Edge strips and corners, stretched into the pad.
    pctx.drawImage(base, 0, 0, sw, 1, pad, 0, sw, pad);
    pctx.drawImage(base, 0, sh - 1, sw, 1, pad, pad + sh, sw, pad);
    pctx.drawImage(base, 0, 0, 1, sh, 0, pad, pad, sh);
    pctx.drawImage(base, sw - 1, 0, 1, sh, pad + sw, pad, pad, sh);
    pctx.drawImage(base, 0, 0, 1, 1, 0, 0, pad, pad);
    pctx.drawImage(base, sw - 1, 0, 1, 1, pad + sw, 0, pad, pad);
    pctx.drawImage(base, 0, sh - 1, 1, 1, 0, pad + sh, pad, pad);
    pctx.drawImage(base, sw - 1, sh - 1, 1, 1, pad + sw, pad + sh, pad, pad);
    const theta = (angleDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(theta));
    const sin = Math.abs(Math.sin(theta));
    const rw = Math.max(1, Math.ceil(pw * cos + ph * sin));
    const rh = Math.max(1, Math.ceil(pw * sin + ph * cos));
    const rot = document.createElement("canvas");
    rot.width = rw;
    rot.height = rh;
    const rctx = rot.getContext("2d");
    if (!rctx) return null;
    rctx.translate(rw / 2, rh / 2);
    rctx.rotate(theta);
    rctx.drawImage(padded, -pw / 2, -ph / 2);
    boxBlurAxis(rctx, rw, rh, kh, true);
    boxBlurAxis(rctx, rw, rh, kv, false);
    const unrot = document.createElement("canvas");
    unrot.width = pw;
    unrot.height = ph;
    const uctx = unrot.getContext("2d");
    if (!uctx) return null;
    uctx.translate(pw / 2, ph / 2);
    uctx.rotate(-theta);
    uctx.drawImage(rot, -rw / 2, -rh / 2);
    const out = document.createElement("canvas");
    out.width = sw;
    out.height = sh;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(unrot, pad, pad, sw, sh, 0, 0, sw, sh);
    return out;
  }

  // Recompute the tone/blur preview from the session's
  // source snapshot and publish it. Tone rebuilds on every
  // slider change (its preview caps at a 1024 px long edge
  // so drags stay responsive); blur rebuilds only on the
  // controls' pointer-up, like focus depth.
  // モザイク: average the source down to one cell per
  // block, then scale back up with smoothing off so each
  // block is a flat square. The block size is in source
  // px and scales with the result.
  // Mosaic: each block is filled with the exact arithmetic mean of
  // the source pixels inside it (alpha-weighted / premultiplied, the
  // same convention as the box blur). NOT a resampling downscale --
  // the browser's smoothing filter is not a true block average
  // (keim 2026-12-06). Two passes over the pixels: per-block-row
  // column sums, then per-block totals, so memory stays O(width).
  function buildMosaicResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    blockPx: number,
  ): HTMLCanvasElement | null {
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const block = Math.max(1, Math.round(blockPx * scale));
    const work = document.createElement("canvas");
    work.width = w;
    work.height = h;
    const wctx = work.getContext("2d");
    if (!wctx) return null;
    wctx.drawImage(src, 0, 0, w, h);
    let img: ImageData;
    try {
      img = wctx.getImageData(0, 0, w, h);
    } catch {
      return null;
    }
    const px = img.data;
    const colSum = new Float64Array(w * 4);
    for (let by = 0; by < h; by += block) {
      colSum.fill(0);
      const yEnd = Math.min(h, by + block);
      for (let y = by; y < yEnd; y++) {
        let i = y * w * 4;
        for (let x = 0; x < w; x++, i += 4) {
          const a = px[i + 3]!;
          const o = x * 4;
          colSum[o] = colSum[o]! + px[i]! * a;
          colSum[o + 1] = colSum[o + 1]! + px[i + 1]! * a;
          colSum[o + 2] = colSum[o + 2]! + px[i + 2]! * a;
          colSum[o + 3] = colSum[o + 3]! + a;
        }
      }
      for (let bx = 0; bx < w; bx += block) {
        const xEnd = Math.min(w, bx + block);
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sa = 0;
        for (let x = bx; x < xEnd; x++) {
          const o = x * 4;
          sr += colSum[o]!;
          sg += colSum[o + 1]!;
          sb += colSum[o + 2]!;
          sa += colSum[o + 3]!;
        }
        const count = (xEnd - bx) * (yEnd - by);
        const A = Math.round(sa / count);
        let R = 0;
        let G = 0;
        let B = 0;
        if (sa > 0) {
          R = Math.round(sr / sa);
          G = Math.round(sg / sa);
          B = Math.round(sb / sa);
        }
        for (let y = by; y < yEnd; y++) {
          let i = (y * w + bx) * 4;
          for (let x = bx; x < xEnd; x++, i += 4) {
            px[i] = R;
            px[i + 1] = G;
            px[i + 2] = B;
            px[i + 3] = A;
          }
        }
      }
    }
    wctx.putImageData(img, 0, 0);
    return work;
  }

  // A usable selection exists: a closed polygon with area
  // inside the frame, or a mask selection.
  function hasUsableSelection(): boolean {
    if (cropMaskRef.current && cropPointsRef.current.length === 0) {
      return true;
    }
    if (!cropClosedRef.current || cropPointsRef.current.length < 3) {
      return false;
    }
    const bb = cropPolygonBBox(cropPointsRef.current);
    return bb.maxX - bb.minX > 0 && bb.maxY - bb.minY > 0;
  }

  // Selecting a filter function with no selection (an
  // unclosed polygon counts as none) selects the whole
  // layer as a POLYGON selection (keim 2026-12-13).
  // Merely entering the filter tool changes nothing, and
  // inpaint never auto-selects.
  function ensureFilterSelection() {
    if (hasUsableSelection()) return;
    const cur = drawCurrentRef.current;
    if (!cur) return;
    cropMaskRef.current = null;
    cropPointsRef.current = rectSelectionPoints(
      { x: panelOriginRef.current.x, y: panelOriginRef.current.y },
      {
        x: panelOriginRef.current.x + (drawNatural?.w ?? cur.width),
        y: panelOriginRef.current.y + (drawNatural?.h ?? cur.height),
      },
    );
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    renderCropOverlay();
  }

  // Apply the selection as an alpha mask to a full-frame
  // canvas (the canvas may be a scaled copy of the frame).
  // invert=true keeps the OUTSIDE of the selection.
  function applySelectionMask(
    canvas: HTMLCanvasElement,
    frameW: number,
    frameH: number,
    invert = false,
    featherPx = 0,
  ): boolean {
    const stored = extractSelectionMaskStored();
    if (!stored) return false;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    const kx = canvas.width / frameW;
    const ky = canvas.height / frameH;
    const mask = document.createElement("canvas");
    mask.width = canvas.width;
    mask.height = canvas.height;
    const mctx = mask.getContext("2d");
    if (!mctx) return false;
    if (invert) {
      mctx.fillStyle = "#ffffff";
      mctx.fillRect(0, 0, mask.width, mask.height);
      mctx.globalCompositeOperation = "destination-out";
    }
    if (featherPx > 0) {
      // Feather the patch edge by the mask blur so the
      // generated area blends into the source instead of
      // ending at the hard selection boundary.
      mctx.filter = `blur(${featherPx * kx}px)`;
    }
    mctx.drawImage(
      stored.image,
      stored.x * kx,
      stored.y * ky,
      stored.w * kx,
      stored.h * ky,
    );
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mask, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    return true;
  }

  // Selection-scoped tone / blur / mosaic (keim
  // 2026-12-10): crop the session source to the selection
  // bbox — expanded by the filter's influence range for
  // blur (the blur length, all directions) and mosaic (the
  // block size; the grid is box-based) — filter the crop,
  // place it back into a full-frame canvas, and mask it by
  // the selection. The result is a patch: transparent
  // outside the selection.
  function buildSelectionFilterCanvas(
    fn: "tone" | "blur" | "mosaic",
    scale: number,
    toneValues?: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
    blurParams?: { hIdx: number; vIdx: number; angle: number },
    mosaicIdx?: number,
  ): HTMLCanvasElement | null {
    const src = filterSourceRef.current;
    if (!src) return null;
    const stored = extractSelectionMaskStored();
    if (!stored) return null;
    const expand =
      fn === "tone"
        ? 0
        : fn === "blur"
          ? Math.max(
              BLUR_PX_LIST[blurParams?.hIdx ?? blurHIdx] ?? 0,
              BLUR_PX_LIST[blurParams?.vIdx ?? blurVIdx] ?? 0,
            )
          : (MOSAIC_BLOCK_LIST[mosaicIdx ?? mosaicBlockIdx] ?? 16);
    const rx = Math.max(0, Math.floor(stored.x - expand));
    const ry = Math.max(0, Math.floor(stored.y - expand));
    const rx2 = Math.min(
      src.width,
      Math.ceil(stored.x + stored.w + expand),
    );
    const ry2 = Math.min(
      src.height,
      Math.ceil(stored.y + stored.h + expand),
    );
    if (rx2 <= rx || ry2 <= ry) return null;
    const crop = document.createElement("canvas");
    crop.width = rx2 - rx;
    crop.height = ry2 - ry;
    const cctx = crop.getContext("2d");
    if (!cctx) return null;
    cctx.drawImage(
      src,
      rx,
      ry,
      crop.width,
      crop.height,
      0,
      0,
      crop.width,
      crop.height,
    );
    const filtered =
      fn === "tone"
        ? buildToneResultCanvas(crop, scale, toneValues ?? filterTone)
        : fn === "blur"
          ? buildBlurResultCanvas(
              crop,
              scale,
              blurParams?.angle ?? blurAngle,
              BLUR_PX_LIST[blurParams?.hIdx ?? blurHIdx] ?? 0,
              BLUR_PX_LIST[blurParams?.vIdx ?? blurVIdx] ?? 0,
            )
          : buildMosaicResultCanvas(
              crop,
              scale,
              MOSAIC_BLOCK_LIST[mosaicIdx ?? mosaicBlockIdx] ?? 16,
            );
    if (!filtered) return null;
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(src.width * scale));
    out.height = Math.max(1, Math.round(src.height * scale));
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(
      filtered,
      Math.round(rx * scale),
      Math.round(ry * scale),
    );
    if (!applySelectionMask(out, src.width, src.height)) return null;
    return out;
  }

  function updateFilterPreview(
    fn: "tone" | "blur" | "mosaic",
    tv?: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
  ) {
    const src = filterSourceRef.current;
    if (!src) return;
    let result: HTMLCanvasElement | null;
    if (fn === "tone") {
      const scale = Math.min(1, 1024 / Math.max(src.width, src.height));
      result = buildSelectionFilterCanvas("tone", scale, tv);
    } else if (fn === "blur") {
      publishBlurPreview(blurHIdx, blurVIdx, blurAngle);
      return;
    } else {
      publishMosaicPreview(mosaicBlockIdx);
      return;
    }
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

  // Publish a blur preview for explicit parameter values
  // (the pointer-up handlers read the state through
  // updateFilterPreview; the link toggle passes the values
  // it just set, before the state flush lands).
  function publishBlurPreview(hIdx: number, vIdx: number, angle: number) {
    const src = filterSourceRef.current;
    if (!src) return;
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildSelectionFilterCanvas("blur", scale, undefined, {
      hIdx,
      vIdx,
      angle,
    });
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

  // Publish a mosaic preview for an explicit block-size
  // index (the slider's pointer-up path reads the state
  // through updateFilterPreview, like the blur preview).
  function publishMosaicPreview(idx: number) {
    const src = filterSourceRef.current;
    if (!src) return;
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildSelectionFilterCanvas(
      "mosaic",
      scale,
      undefined,
      undefined,
      idx,
    );
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

  // 色補正 reset: all four sliders back to 0.
  function resetFilterTone() {
    const zero = { brightness: 0, saturation: 0, contrast: 0, temperature: 0 };
    setFilterTone(zero);
    updateFilterPreview("tone", zero);
  }

  // Blur link toggle: turning it on snaps the vertical
  // length to the horizontal one immediately.
  function toggleBlurLink() {
    const next = !blurLinked;
    setBlurLinked(next);
    if (next) {
      setBlurVIdx(blurHIdx);
      publishBlurPreview(blurHIdx, blurHIdx, blurAngle);
    }
  }

  // Select (or toggle off) a filter function. Selecting
  // snapshots the active layer as the session source;
  // switching functions discards the previous session.
  function selectFilterFunc(fn: "tone" | "blur" | "mosaic") {
    if (filterFunc === fn) {
      closeFilterSession();
      return;
    }
    closeFilterSession();
    ensureFilterSelection();
    const src = renderActiveLayerCanvas();
    if (!src) return;
    filterSourceRef.current = src;
    setFilterFunc(fn);
    updateFilterPreview(fn);
  }

  function confirmFilter(fn: "tone" | "blur" | "mosaic") {
    const src = filterSourceRef.current;
    if (!src) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const out = buildSelectionFilterCanvas(fn, 1);
    if (!out || !insertResultLayerAboveActive(out)) {
      showCropNotice("フィルターの結果が空でした");
      return;
    }
    // The result is a selection-masked patch layer; the
    // source layer stays visible underneath (keim
    // 2026-12-10 — the old hide-on-confirm rule is gone).
    markProcessModified();
    closeFilterSession();
    selectProcessTool("layer");
  }

  function startDof() {
    const cur = drawCurrentRef.current;
    if (!cur || estimateDepth.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) return;
    ensureFilterSelection();
    // Selecting focus depth discards any tone/blur session.
    filterSourceRef.current = null;
    filterPreviewResultRef.current = null;
    setFilterPreviewDims(null);
    setFilterFunc(null);
    // The depth is estimated on — and the blur applied to —
    // the ACTIVE layer only.
    const flat = renderActiveLayerCanvas();
    if (!flat) return;
    dofSourceRef.current = flat;
    // What is SENT is a downscaled JPEG copy, not the PNG:
    // a full-size photo PNG is several MB of base64 and the
    // phone-to-host tunnel leg made the initial call take
    // over a minute (measured 2026-12-02: the backend itself
    // needs ~8 s cold including the model load and ~0.1 s
    // warm at 1500x700). The estimator internally works at
    // ~1106 px on the long edge, so capping the send at
    // 1024 px loses nothing; JPEG over a white background
    // (the flattened stack can carry alpha) keeps the
    // payload in the hundreds of KB. The returned depth map
    // is stretched back to the full source size on arrival.
    const sendScale = Math.min(1, 1024 / Math.max(flat.width, flat.height));
    const send = document.createElement("canvas");
    send.width = Math.max(1, Math.round(flat.width * sendScale));
    send.height = Math.max(1, Math.round(flat.height * sendScale));
    const sendCtx = send.getContext("2d");
    if (!sendCtx) return;
    sendCtx.fillStyle = "#ffffff";
    sendCtx.fillRect(0, 0, send.width, send.height);
    sendCtx.drawImage(flat, 0, 0, send.width, send.height);
    const url = send.toDataURL("image/jpeg", 0.85);
    estimateDepth.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
    });
  }

  function closeDof() {
    dofDepthRef.current = null;
    dofSourceRef.current = null;
    dofPreviewResultRef.current = null;
    dofDragRef.current = null;
    setDofPreviewDims(null);
    setDofFocalBoth(null);
    setDofBypass(false);
    setDofOpen(false);
  }

  function confirmDof() {
    const src = dofSourceRef.current;
    const depthCanvas = dofDepthRef.current;
    const focal = dofFocalRef.current;
    if (!src || !depthCanvas || !focal || dofOpen === false) return;
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    // Full-resolution composite (the preview uses the same
    // builder at a reduced scale), masked by the selection.
    // The result becomes a new layer directly above the
    // active one.
    const out = buildDofResultCanvas(1);
    if (!out) return;
    applySelectionMask(out, src.width, src.height);
    if (!insertResultLayerAboveActive(out)) {
      showCropNotice("焦点深度の結果が空でした");
      return;
    }
    markProcessModified();
    closeFilterSession();
    selectProcessTool("layer");
  }

  // Selecting 消しゴム only marks the function: there is no
  // snapshot or live preview (the model runs on confirm),
  // so the session is just the function flag — the shared
  // display-area refit still applies via the popup.
  // Composite of the visible layers up to and including the
  // active one (blend / alpha honored): the eraser and
  // inpaint target under the selection-mask model (keim
  // 2026-12-10).
  function renderCompositeThroughActive(): HTMLCanvasElement | null {
    const cur = drawCurrentRef.current;
    if (!cur) return null;
    const order = drawLayerOrderRef.current;
    const ai = order.indexOf(drawActiveLayerRef.current);
    if (ai < 0) return null;
    const out = document.createElement("canvas");
    out.width = cur.width;
    out.height = cur.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    for (let i = 0; i <= ai; i++) {
      const id = order[i] as number;
      const d = drawLayerDataRef.current.get(id);
      if (!d || !d.visible) continue;
      paintLayerWithOutline(ctx, id, d, () => {
        ctx.globalAlpha = Math.max(0, Math.min(100, d.alpha)) / 100;
        ctx.globalCompositeOperation =
          d.blend as GlobalCompositeOperation;
        if (i === ai) ctx.drawImage(cur, 0, 0);
        else drawInactiveLayerData(ctx, d);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      });
    }
    return out;
  }

  // The selection as a grayscale mask canvas over a rect of
  // the frame, scaled to (sw, sh): white = selected.
  function buildSelectionMaskCanvas(
    rect: { x: number; y: number; w: number; h: number },
    sw: number,
    sh: number,
  ): HTMLCanvasElement | null {
    const stored = extractSelectionMaskStored();
    if (!stored) return null;
    const out = document.createElement("canvas");
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, sw, sh);
    const kx = sw / rect.w;
    const ky = sh / rect.h;
    ctx.drawImage(
      stored.image,
      (stored.x - rect.x) * kx,
      (stored.y - rect.y) * ky,
      stored.w * kx,
      stored.h * ky,
    );
    return out;
  }

  // 消しゴムの確定： build the payloads — the composite
  // through the active layer over white as JPEG, the
  // selection as a grayscale mask PNG, both capped at a
  // 2048px long edge — and run LaMa. The result lands
  // through the mutation's onSuccess, masked by the
  // selection into a patch layer.
  function confirmEraser() {
    if (lamaInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    const target = renderCompositeThroughActive();
    if (!cur || !target) return;
    const scale = Math.min(1, 2048 / Math.max(cur.width, cur.height));
    const sw = Math.max(1, Math.round(cur.width * scale));
    const sh = Math.max(1, Math.round(cur.height * scale));
    const sendImage = document.createElement("canvas");
    sendImage.width = sw;
    sendImage.height = sh;
    const ictx = sendImage.getContext("2d");
    if (!ictx) return;
    ictx.fillStyle = "#ffffff";
    ictx.fillRect(0, 0, sw, sh);
    ictx.drawImage(target, 0, 0, sw, sh);
    const imageUrl = sendImage.toDataURL("image/jpeg", 0.85);
    const sendMask = buildSelectionMaskCanvas(
      { x: 0, y: 0, w: cur.width, h: cur.height },
      sw,
      sh,
    );
    if (!sendMask) return;
    const maskUrl = sendMask.toDataURL("image/png");
    lamaInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
    });
  }

  function startInpaint() {
    closeFilterSession();
    // No auto-selection in inpaint (keim 2026-12-13): with
    // no selection it stays unselected; an unclosed polygon
    // is reset, a closed polygon / mask selection carries
    // over as-is.
    if (!hasUsableSelection() && cropPointsRef.current.length > 0) {
      cropPointsRef.current = [];
      cropClosedRef.current = false;
      setCropClosed(false);
      updateCropUsable();
      renderCropOverlay();
    }
    // The inpaint prompt is remembered independently of the
    // main prompt (keim 2026-12-11); it is not reset here.
    // Panel shows, popup stays hidden until a function is
    // selected (keim 2026-12-14).
    setInpaintFunc(null);
    setFilterFunc("inpaint");
    normalizeProcessPreview();
  }

  // Inpaint generation size from the crop (keim 2026-12-14):
  // keep the crop aspect, long edge into 768..1472 (upscale
  // at most 3x), short edge at least 384, rounded to 64.
  function inpaintGenSize(cropW: number, cropH: number) {
    const round64 = (v: number) => Math.max(64, Math.round(v / 64) * 64);
    const long = Math.max(cropW, cropH);
    let scale = 1;
    if (long < 768) scale = Math.min(768 / long, 3);
    else if (long > 1472) scale = 1472 / long;
    let w = cropW * scale;
    let h = cropH * scale;
    const short = Math.min(w, h);
    if (short < 384) {
      const up = 384 / short;
      w *= up;
      h *= up;
    }
    return { genWidth: round64(w), genHeight: round64(h) };
  }

  // Normalize every preview display (keim 2026-12-15): each
  // AI function may change how the image is displayed
  // (outpaint margin/outline, face ranges, hidden
  // selection), so on function initialization all canvas
  // composites and screen-sized overlays are redrawn from
  // the current state after the render settles.
  function normalizeProcessPreview() {
    requestAnimationFrame(() => {
      rebuildDrawComposites();
      paintUpperDrawLayers();
      renderCropOverlay();
      renderDrawBBoxOverlay();
    });
  }

  function selectInpaintFunc(f: InpaintFunc) {
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    inpaintRunRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    setInpaintDenoisePopupOpen(false);
    setOutpaintDirPopupOpen(false);
    setFaceBoxes([]);
    setMaskBlurPopupOpen(false);
    setMaskBlurChanging(false);
    setInpaintFunc((prev) => (prev === f ? null : f));
    normalizeProcessPreview();
  }

  // Outpaint （アウトペイント, keim 2026-12-14): own
  // implementation, one direction, 128px band filled by
  // edge stretch, mask = band + 2x blur bite into the
  // image, mask-neighborhood processing (full_res, padding
  // 32), strip generation size (width = image width rounded
  // to 64, height = clamp(4x128, 384, 512) = 512; swapped
  // for left/right).
  function runOutpaint() {
    if (sdInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const composite = renderCompositeThroughActive();
    if (!composite) return;
    const band = outpaintBand;
    const blur = Number(maskBlur) || 0;
    const dx = outpaintDir === "left" ? band : 0;
    const dy = outpaintDir === "up" ? band : 0;
    const W = cur.width + (outpaintDir === "left" || outpaintDir === "right" ? band : 0);
    const H = cur.height + (outpaintDir === "up" || outpaintDir === "down" ? band : 0);
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(composite, dx, dy);
    // Edge stretch into the band.
    if (outpaintDir === "up") {
      ctx.drawImage(composite, 0, 0, cur.width, 1, 0, 0, cur.width, band);
    } else if (outpaintDir === "down") {
      ctx.drawImage(composite, 0, cur.height - 1, cur.width, 1, 0, cur.height, cur.width, band);
    } else if (outpaintDir === "left") {
      ctx.drawImage(composite, 0, 0, 1, cur.height, 0, 0, band, cur.height);
    } else {
      ctx.drawImage(composite, cur.width - 1, 0, 1, cur.height, cur.width, 0, band, cur.height);
    }
    const mask = document.createElement("canvas");
    mask.width = W;
    mask.height = H;
    const mctx = mask.getContext("2d");
    if (!mctx) return;
    mctx.fillStyle = "#000000";
    mctx.fillRect(0, 0, W, H);
    mctx.fillStyle = "#ffffff";
    const bite = blur * 2;
    if (outpaintDir === "up") mctx.fillRect(0, 0, W, band + bite);
    else if (outpaintDir === "down") mctx.fillRect(0, cur.height - bite, W, band + bite);
    else if (outpaintDir === "left") mctx.fillRect(0, 0, band + bite, H);
    else mctx.fillRect(cur.width - bite, 0, band + bite, H);
    const round64 = (v: number) => Math.max(64, Math.round(v / 64) * 64);
    const vertical = outpaintDir === "up" || outpaintDir === "down";
    inpaintRunRef.current = {
      rect: { x: 0, y: 0, w: W, h: H },
      invert: false,
      blur,
      outpaint: { dx, dy, w: W, h: H },
    };
    const imageUrl = canvas.toDataURL("image/jpeg", 0.9);
    const maskUrl = mask.toDataURL("image/png");
    sdInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
      prompt: resolveRandomChoices(
        appendStyleTemplate(
          substituteTemplateParams(inpaintPrompt ?? prompt, templateValues),
          substituteTemplateParams(stylePromptTemplate, templateValues),
        ),
      ),
      negativePrompt: composedNegative,
      maskBlur: blur,
      invert: 0,
      inpaintingFill,
      inpaintFullRes: true,
      inpaintFullResPadding: 32,
      genWidth: vertical ? round64(cur.width) : 512,
      genHeight: vertical ? 512 : round64(cur.height),
      steps: Number(steps) || 20,
      cfg: Number(cfg) || 7,
      sampler,
      scheduler,
      checkpoint: activeTemplate.model,
      denoisingStrength: Number.isNaN(Number(inpaintDenoise))
        ? 0.5
        : Number(inpaintDenoise),
    });
  }

  // 確定 for outpaint: grow the working size, shift every
  // layer (and the selection) by the band offset, and put
  // the expanded result in as a new layer above the active.
  function expandWorkingSizeForOutpaint(
    out: { dx: number; dy: number; w: number; h: number },
  ): boolean {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const shift: AffineMatrix = {
      a: 1, b: 0, c: 0, d: 1, e: out.dx, f: out.dy,
    };
    for (const data of drawLayerDataRef.current.values()) {
      if (data.cutout) {
        data.cutout = {
          ...data.cutout,
          affine: affineCompose(shift, data.cutout.affine),
        };
      } else if (data.stored) {
        data.cutout = {
          image: data.stored.image,
          x: data.stored.x,
          y: data.stored.y,
          affine: shift,
        };
        data.stored = null;
      }
      if (data.bbox) {
        data.bbox = {
          minX: data.bbox.minX + out.dx,
          minY: data.bbox.minY + out.dy,
          maxX: data.bbox.maxX + out.dx,
          maxY: data.bbox.maxY + out.dy,
        };
      }
    }
    drawOutlineCacheRef.current.clear();
    cropPointsRef.current = cropPointsRef.current.map((pt) => ({
      x: pt.x + out.dx,
      y: pt.y + out.dy,
    }));
    if (cropMaskRef.current) {
      cropMaskRef.current = {
        ...cropMaskRef.current,
        x: cropMaskRef.current.x + out.dx,
        y: cropMaskRef.current.y + out.dy,
      };
    }
    drawReloadPendingRef.current = true;
    setDrawNatural({ w: out.w, h: out.h });
    processZoom.resetView();
    return true;
  }

  // 顔認識 範囲生成 (keim 2026-12-14): face boxes from the
  // backend become the mask selection (union of ellipses).
  const detectFaces = useMutation({
    mutationFn: (args: ApiRequest<"detectFaces">) => api.detectFaces(args),
    onSuccess: (res) => {
      const cur = drawCurrentRef.current;
      if (!cur) return;
      if (!res.ok || !res.faces) {
        showCropNotice(
          res.error === "imgutils_unavailable"
            ? "顔認識が利用できません（dghs-imgutils がインストールされていません）"
            : "顔認識に失敗しました",
        );
        return;
      }
      if (res.faces.length === 0) {
        showCropNotice("顔が見つかりませんでした");
        return;
      }
      setFaceBoxes(
        res.faces.map((f) => ({
          x: f.x * cur.width,
          y: f.y * cur.height,
          w: f.w * cur.width,
          h: f.h * cur.height,
          selected: true,
        })),
      );
      showCropNotice(`顔を${res.faces.length}件検出しました`);
    },
    onError: () => showCropNotice("顔認識に失敗しました"),
  });

  function runFaceDetect() {
    if (detectFaces.isPending) return;
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const composite = renderCompositeThroughActive();
    if (!composite) return;
    const scale = Math.min(1, 1024 / Math.max(cur.width, cur.height));
    const sw = Math.max(1, Math.round(cur.width * scale));
    const sh = Math.max(1, Math.round(cur.height * scale));
    const send = document.createElement("canvas");
    send.width = sw;
    send.height = sh;
    const sctx = send.getContext("2d");
    if (!sctx) return;
    sctx.fillStyle = "#ffffff";
    sctx.fillRect(0, 0, sw, sh);
    sctx.drawImage(composite, 0, 0, sw, sh);
    const url = send.toDataURL("image/jpeg", 0.85);
    detectFaces.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
    });
  }

  // 生成： build the payloads — the composite through the
  // active layer over white as JPEG, the selection as a
  // grayscale mask PNG — and run SD inpainting. Inside
  // mode crops the payload to the selection bbox expanded
  // by the mask blur (so the blurred mask edge and its
  // context fit); outside mode targets the rest of the
  // frame and sends it whole. 選択範囲/ブラー are the
  // Inpaint pane's shared values; the negative prompt is
  // the common one.
  // Face generate (keim 2026-12-15): only the checked face
  // ranges become the selection for inpainting.
  function runFaceInpaint() {
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const selected = faceBoxes.filter((b) => b.selected);
    if (selected.length === 0) return;
    const mask = document.createElement("canvas");
    mask.width = cur.width;
    mask.height = cur.height;
    const mctx = mask.getContext("2d");
    if (!mctx) return;
    mctx.fillStyle = "#ffffff";
    for (const b of selected) {
      mctx.beginPath();
      mctx.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
      mctx.fill();
    }
    cropMaskRef.current = { image: mask, x: 0, y: 0, w: cur.width, h: cur.height };
    cropPointsRef.current = [];
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    runInpaint();
  }

  function runInpaint() {
    if (sdInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    if (!cur) return;
    let composite = renderCompositeThroughActive();
    if (!composite) return;
    // Eraser inpaint (keim 2026-12-14): the base includes
    // the layer produced by 消去 (its preview result).
    if (inpaintFunc === "eraser" && inpaintResultRef.current) {
      const merged = document.createElement("canvas");
      merged.width = composite.width;
      merged.height = composite.height;
      const mctx = merged.getContext("2d");
      if (!mctx) return;
      mctx.drawImage(composite, 0, 0);
      mctx.drawImage(inpaintResultRef.current, 0, 0);
      composite = merged;
    }
    const stored = extractSelectionMaskStored();
    if (!stored) return;
    const invert = maskMode === "not masked";
    const blur = Number(maskBlur) || 0;
    // Crop margin is 3x the blur, at least 32px (keim
    // 2026-12-11 / 2026-12-14).
    const margin = Math.max(blur * 3, 32);
    const rect = invert
      ? { x: 0, y: 0, w: cur.width, h: cur.height }
      : (() => {
          const x = Math.max(0, Math.floor(stored.x - margin));
          const y = Math.max(0, Math.floor(stored.y - margin));
          const x2 = Math.min(
            cur.width,
            Math.ceil(stored.x + stored.w + margin),
          );
          const y2 = Math.min(
            cur.height,
            Math.ceil(stored.y + stored.h + margin),
          );
          return { x, y, w: x2 - x, h: y2 - y };
        })();
    if (rect.w <= 0 || rect.h <= 0) return;
    const scale = Math.min(1, 2048 / Math.max(rect.w, rect.h));
    const sw = Math.max(1, Math.round(rect.w * scale));
    const sh = Math.max(1, Math.round(rect.h * scale));
    const sendImage = document.createElement("canvas");
    sendImage.width = sw;
    sendImage.height = sh;
    const ictx = sendImage.getContext("2d");
    if (!ictx) return;
    ictx.fillStyle = "#ffffff";
    ictx.fillRect(0, 0, sw, sh);
    ictx.drawImage(
      composite,
      rect.x,
      rect.y,
      rect.w,
      rect.h,
      0,
      0,
      sw,
      sh,
    );
    const imageUrl = sendImage.toDataURL("image/jpeg", 0.85);
    const sendMask = buildSelectionMaskCanvas(rect, sw, sh);
    if (!sendMask) return;
    const maskUrl = sendMask.toDataURL("image/png");
    inpaintRunRef.current = { rect, invert, blur };
    sdInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
      // Inpaint does not use the positive template; the
      // art-style template is appended after the inpaint
      // prompt (keim 2026-12-12). %...% parameters and {...}
      // random choices are valid in both the inpaint prompt
      // and the art-style template.
      prompt: resolveRandomChoices(
        appendStyleTemplate(
          substituteTemplateParams(inpaintPrompt ?? prompt, templateValues),
          substituteTemplateParams(stylePromptTemplate, templateValues),
        ),
      ),
      negativePrompt: composedNegative,
      maskBlur: blur,
      invert: invert ? 1 : 0,
      inpaintingFill,
      // The payload is already the mask-neighborhood crop;
      // generation size follows the crop (keim 2026-12-14).
      inpaintFullRes: false,
      inpaintFullResPadding: 32,
      ...inpaintGenSize(rect.w, rect.h),
      steps: Number(steps) || 20,
      cfg: Number(cfg) || 7,
      sampler,
      scheduler,
      checkpoint: activeTemplate.model,
      denoisingStrength: Number.isNaN(Number(inpaintDenoise))
        ? 0.5
        : Number(inpaintDenoise),
    });
  }

  // 確定： the generated result becomes a new layer above
  // the current one (the shared filter-confirm tail).
  function confirmInpaint() {
    const out = inpaintResultRef.current;
    if (!out) return;
    const run = inpaintRunRef.current;
    if (run?.outpaint) {
      expandWorkingSizeForOutpaint(run.outpaint);
      if (
        !insertStoredLayerAboveActive({
          image: out,
          x: 0,
          y: 0,
          w: run.outpaint.w,
          h: run.outpaint.h,
        })
      ) {
        showCropNotice("レイヤーが上限に達しています");
        return;
      }
    } else if (!insertResultLayerAboveActive(out)) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    markProcessModified();
    // 確定 creates the layer and hides the popup; the panel
    // stays (keim 2026-12-14).
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    inpaintRunRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    setInpaintFunc(null);
    setFilterFunc("inpaint");
  }

  // Pointer-up for a pen stroke: the accumulated path is stroked
  // onto the layer canvas in ONE call — uniform alpha along the
  // stroke, no build-up at segment joints or self-crossings —
  // then the preview is cleared and the painted bounding box
  // grows by the committed path.
  function commitDrawStroke() {
    const canvas = drawCurrentRef.current;
    const style = drawStrokeStyleRef.current;
    const points = drawPointsRef.current;
    let committed = false;
    if (canvas && style && points.length > 0) {
      // A stroke whose brush never touches the image (it ran
      // entirely in the margin) is discarded: it must not mark
      // the layer painted or grow its bounding box. The stamp
      // reaches stampGeometry's total radius from the path.
      const geo = stampGeometry(style.spec, style.brush);
      const r = geo.total;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const touches =
        maxX + r >= 0 &&
        minX - r <= canvas.width &&
        maxY + r >= 0 &&
        minY - r <= canvas.height;
      if (touches) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          drawStampPlacements(ctx, points, style);
          expandDrawBBox(points, geo.total * 2);
          committed = true;
        }
      }
    }
    discardDrawPreview();
    if (committed) {
      noteActiveDrawLayerPainted();
      markProcessModified();
    }
  }

  function clearDrawLongPress() {
    const lp = drawLongPressRef.current;
    if (lp.timer != null) {
      clearTimeout(lp.timer);
      lp.timer = null;
    }
  }

  // Eyedropper: sample what the user actually sees — the
  // visible layer stack flattened (the source image lives in
  // the initial layer, so the flatten IS the whole picture).
  // The flatten is built ONCE when the eyedropper activates
  // and reused while it drags (keim 2026-12-07: the picker
  // stays live during the drag, following the pointer).
  function sampledColorHex(
    flat: HTMLCanvasElement,
    clientX: number,
    clientY: number,
  ): string | null {
    const point = drawPointFromEvent({ clientX, clientY });
    if (!point) return null;
    // Never sample outside the image.
    if (
      point.x < 0 ||
      point.y < 0 ||
      point.x >= flat.width ||
      point.y >= flat.height
    ) {
      return null;
    }
    const ctx = flat.getContext("2d");
    if (!ctx) return null;
    const sx = Math.min(flat.width - 1, Math.max(0, Math.round(point.x)));
    const sy = Math.min(flat.height - 1, Math.max(0, Math.round(point.y)));
    const d = ctx.getImageData(sx, sy, 1, 1).data;
    return (
      "#" +
      [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0]
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")
    );
  }

  const eyedropperRef = useRef<{
    active: boolean;
    flat: HTMLCanvasElement | null;
    color: string;
  }>({ active: false, flat: null, color: "#000000" });
  const [eyedropperUi, setEyedropperUi] = useState<{
    x: number;
    y: number;
    color: string;
  } | null>(null);

  function endEyedropper() {
    eyedropperRef.current = { active: false, flat: null, color: "#000000" };
    setEyedropperUi(null);
  }

  // Long-press fired: abandon the stroke, flatten once, adopt
  // the color under the finger and show the donut there. The
  // session then continues in onDrawPointerMove until the
  // pointer goes up.
  function activateEyedropper(clientX: number, clientY: number) {
    cancelDrawStrokeForPinch();
    const disp = drawCurrentRef.current;
    if (!disp || disp.width <= 0 || disp.height <= 0) return;
    const flat = document.createElement("canvas");
    flat.width = disp.width;
    flat.height = disp.height;
    const fctx = flat.getContext("2d");
    if (!fctx) return;
    compositeDrawLayers(fctx, flat.width, flat.height);
    const hex = sampledColorHex(flat, clientX, clientY);
    if (!hex) return;
    eyedropperRef.current = { active: true, flat, color: hex };
    setDrawColor(hex);
    switchDrawTool("pen");
    setEyedropperUi({ x: clientX, y: clientY, color: hex });
  }

  function onDrawPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (!drawOpen) return;
    // Only the primary pointer starts a stroke. On the zoom
    // area the zoom handler runs BEFORE this one: the second
    // finger's pointer-down registers the pinch, whose start
    // callback cancels the first finger's stroke — after
    // which the "already drawing" guard below no longer
    // holds, and without the primary check that same event
    // would start a new stroke for the second finger, with
    // both fingers' moves feeding it (a line drawn between
    // the fingers). Over the canvas the draw handler runs
    // first, which is why the bug only showed in the margin.
    if (!e.isPrimary) return;
    // A second finger is the start of a pinch, never a stroke.
    if (drawDrawingRef.current) return;
    const point = drawPointFromEvent(e);
    if (!point) return;
    // A pen / eraser stroke is a pixel edit: a cutout layer
    // rasterizes at this moment (its canvas already shows the
    // rendered appearance, so nothing visibly changes).
    rasterizeActiveCutout();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic or already-released pointer: painting still
      // works without capture.
    }
    drawDrawingRef.current = true;
    drawLastPointRef.current = point;
    if (drawTool === "eraser") {
      // The eraser applies its dabs immediately: snapshot the
      // layer so a pinch can roll this stroke back. The tool
      // settings are fixed at stroke start.
      const src = drawCurrentRef.current;
      if (src) {
        if (!drawSnapshotRef.current) {
          drawSnapshotRef.current = document.createElement("canvas");
        }
        const snap = drawSnapshotRef.current;
        snap.width = src.width;
        snap.height = src.height;
        snap.getContext("2d")?.drawImage(src, 0, 0);
      }
      drawPointsRef.current = [{ x: point.x, y: point.y }];
      drawStrokeStyleRef.current = {
        color: drawColor,
        spec: drawEraserType,
        brush: drawBrush,
        scale: point.scale,
        seed: (Math.random() * 0xffffffff) >>> 0,
      };
      drawEraserAppliedRef.current = 0;
      applyEraserDabs();
    } else {
      // Pen: accumulate the path on the preview canvas; the
      // layer itself is touched only on pointer-up. The tool
      // settings are fixed at stroke start.
      drawPointsRef.current = [{ x: point.x, y: point.y }];
      drawStrokeStyleRef.current = {
        color: drawColor,
        spec: drawPenType,
        brush: drawBrush,
        scale: point.scale,
        seed: (Math.random() * 0xffffffff) >>> 0,
      };
      renderDrawPreview();
    }
    // Arm the long-press eyedropper. If it fires, the stroke in
    // progress is abandoned (pinch-cancel path) and the color
    // under the finger is adopted instead of painting. Outside
    // the image there is nothing to sample, so the timer is
    // only armed for points inside it.
    const bounds = drawCurrentRef.current;
    if (
      !bounds ||
      point.x < 0 ||
      point.y < 0 ||
      point.x >= bounds.width ||
      point.y >= bounds.height
    ) {
      return;
    }
    const lp = drawLongPressRef.current;
    clearDrawLongPress();
    lp.x = e.clientX;
    lp.y = e.clientY;
    lp.fired = false;
    lp.timer = setTimeout(() => {
      lp.timer = null;
      lp.fired = true;
      activateEyedropper(lp.x, lp.y);
    }, 500);
  }

  function onDrawPointerMove(e: ReactPointerEvent<HTMLElement>) {
    // Eyedropper drag (keim 2026-12-07): keep sampling at the
    // drag point; the donut follows with the adopted color.
    if (eyedropperRef.current.active) {
      if (!e.isPrimary) return;
      const flat = eyedropperRef.current.flat;
      const hex = flat
        ? sampledColorHex(flat, e.clientX, e.clientY)
        : null;
      if (hex) {
        eyedropperRef.current.color = hex;
        setDrawColor(hex);
      }
      setEyedropperUi({
        x: e.clientX,
        y: e.clientY,
        color: eyedropperRef.current.color,
      });
      return;
    }
    if (!drawDrawingRef.current) return;
    // A stroke belongs to the primary pointer; moves from any
    // other pointer (the second finger of a pinch) never feed
    // it.
    if (!e.isPrimary) return;
    // Moving more than a few px is a stroke, not a long-press.
    const lp = drawLongPressRef.current;
    if (
      lp.timer != null &&
      Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10
    ) {
      clearDrawLongPress();
    }
    // Append this event's coalesced points (an empty list —
    // synthetic events — falls back to the event itself). The
    // pen re-renders the whole path on the preview canvas; the
    // eraser applies the newly placed dabs to the layer.
    const native = e.nativeEvent;
    const coalesced =
      typeof native.getCoalescedEvents === "function"
        ? native.getCoalescedEvents()
        : [];
    const sources = coalesced.length > 0 ? coalesced : [native];
    let appended = false;
    for (const srcEvent of sources) {
      const p = drawPointFromEvent(srcEvent);
      if (!p) continue;
      if (drawTool === "line") {
        // A line is start -> current: keep only the first
        // point and the latest one (keim 2026-12-07).
        const start = drawPointsRef.current[0];
        drawPointsRef.current = start ? [start, { x: p.x, y: p.y }] : [{ x: p.x, y: p.y }];
      } else {
        drawPointsRef.current.push({ x: p.x, y: p.y });
      }
      if (drawStrokeStyleRef.current) {
        drawStrokeStyleRef.current.scale = p.scale;
      }
      drawLastPointRef.current = p;
      appended = true;
    }
    if (appended) {
      if (drawTool === "eraser") {
        applyEraserDabs();
      } else {
        renderDrawPreview();
      }
    }
  }

  function onDrawPointerUp(e: ReactPointerEvent<HTMLElement>) {
    if (eyedropperRef.current.active) endEyedropper();
    clearDrawLongPress();
    drawLongPressRef.current.fired = false;
    const wasDrawing = drawDrawingRef.current;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasDrawing) return;
    if (drawTool === "eraser") {
      settleEraserStroke();
    } else {
      commitDrawStroke();
    }
  }

  function onDrawPointerCancel(e: ReactPointerEvent<HTMLElement>) {
    if (eyedropperRef.current.active) endEyedropper();
    clearDrawLongPress();
    drawLongPressRef.current.fired = false;
    const wasDrawing = drawDrawingRef.current;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasDrawing) return;
    if (drawTool === "eraser") {
      // Unchanged: a cancel settles an eraser stroke like an up.
      settleEraserStroke();
    } else {
      // A cancelled pen stroke is discarded, never committed.
      discardDrawPreview();
    }
  }

  // A pinch starting mid-stroke cancels the stroke: a pen stroke
  // is simply discarded (the layer was never touched); an eraser
  // stroke rolls back to the snapshot taken when it began.
  function cancelDrawStrokeForPinch() {
    clearDrawLongPress();
    if (eyedropperRef.current.active) endEyedropper();
    if (!drawDrawingRef.current) return;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    if (drawTool !== "eraser") {
      discardDrawPreview();
      return;
    }
    const canvas = drawCurrentRef.current;
    const snap = drawSnapshotRef.current;
    if (canvas && snap && canvas.width === snap.width && canvas.height === snap.height) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(snap, 0, 0);
      }
    }
    drawPointsRef.current = [];
    drawStrokeStyleRef.current = null;
    drawEraserAppliedRef.current = 0;
    noteActiveDrawLayerPainted();
  }

  // Wipe the whole drawing layer stack (pane entry / a
  // successful save): back to a single fresh empty layer. The
  // canvas elements may not be mounted (the entry button sits in
  // the Preview pane); the state reset applies regardless, and
  // unmounted canvases take their pixels with them.
  function resetDrawLayer() {
    discardDrawPreview();
    clearCropSelection();
    const clear = (canvas: HTMLCanvasElement | null) => {
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    };
    clear(drawCurrentRef.current);
    clear(drawLowerRef.current);
    clear(drawOutlineBelowRef.current);
    clear(drawOutlineAboveRef.current);
    for (const c of drawUpperRefs.current.values()) clear(c);
    for (const c of drawUpperOutlineRefs.current.values()) clear(c);
    drawOutlineCacheRef.current.clear();
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    drawBBoxRef.current = null;
    const id = drawLayerSeqRef.current++;
    drawLayerOrderRef.current = [id];
    drawActiveLayerRef.current = id;
    drawLayerDataRef.current = new Map([
      [id, { stored: null, cutout: null, bbox: null, painted: false, visible: true, blend: "source-over", alpha: 100, outline: null, contentVersion: 0 }],
    ]);
    drawThumbsRef.current = new Map([[id, null]]);
    setDrawPainted(false);
    // The clipboard is NOT cleared here (keim, 2026-12-04):
    // it outlives the pane visit and the layer stack.
    drawSourceInitPendingRef.current = true;
    syncDrawLayerUI();
  }

  function drawHasPaint(): boolean {
    const canvas = drawCurrentRef.current;
    if (!canvas) return false;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 0) return true;
    }
    return false;
  }

  // Flatten into the pooled capacity bitmap, cut out by the
  // panel mask, and crop to the logical size (mask bbox,
  // min 512). The pooled bitmap is the 512-unit allocation;
  // it only grows here if a drop/transition missed it.
  function exportPanelComposite(): HTMLCanvasElement | null {
    const canvas = drawCurrentRef.current;
    if (!canvas || !drawNatural) return null;
    const logical = panelLogicalSize(panelMask, drawNatural, panelOrigin);
    const bb = panelMaskBBox(panelMask, drawNatural, panelOrigin);
    const needed = panelCapacityNeeded(logical);
    let pool = panelCompositeRef.current;
    if (!pool || pool.width < needed.w || pool.height < needed.h) {
      pool = document.createElement("canvas");
      pool.width = Math.max(pool?.width ?? 0, needed.w);
      pool.height = Math.max(pool?.height ?? 0, needed.h);
      panelCompositeRef.current = pool;
      setPanelCapacity({ w: pool.width, h: pool.height });
    }
    const pctx = pool.getContext("2d");
    if (!pctx) return null;
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.globalAlpha = 1;
    pctx.globalCompositeOperation = "source-over";
    pctx.clearRect(0, 0, pool.width, pool.height);
    pctx.save();
    // Compositing range = the whole mask bbox rectangle
    // (keim 2026-12-19), not the panel polygon.
    pctx.beginPath();
    pctx.rect(0, 0, bb.maxX - bb.minX, bb.maxY - bb.minY);
    pctx.clip();
    pctx.translate(-bb.minX, -bb.minY);
    compositeDrawLayers(pctx, canvas.width, canvas.height);
    pctx.restore();
    const out = document.createElement("canvas");
    out.width = logical.w;
    out.height = logical.h;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(pool, 0, 0);
    return out;
  }

  // The drawing layers as a raw base64 PNG (natural size, real
  // colors + alpha over transparency) for createEditedJob: the
  // whole visible stack flattened bottom to top, each layer
  // with its own blend mode and opacity.
  function exportDrawBase64(): string | null {
    const out = exportPanelComposite();
    if (!out) return null;
    const url = out.toDataURL("image/png");
    return url.split(",")[1] ?? null;
  }

  // Download the flattened layer stack straight from the
  // process pane (keim 2026-12-06): PNG keeps the alpha;
  // JPG is encoded at quality 0.95 over a white background
  // (JPEG has no alpha — the same convention as the app's
  // other JPEG conversions). The file name comes from the
  // download panel's name input; the format buttons append
  // the extension. The temporary-anchor pattern mirrors
  // fetchBlobDownload (the page itself never navigates).
  function downloadProcessImage(format: "png" | "jpg") {
    const flat = exportPanelComposite();
    if (!flat) return;
    const out = document.createElement("canvas");
    out.width = flat.width;
    out.height = flat.height;
    const ctx = out.getContext("2d");
    if (!ctx) return;
    if (format === "jpg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, out.width, out.height);
    }
    ctx.drawImage(flat, 0, 0);
    const base =
      downloadName
        .trim()
        .replace(/[/\\]/g, "_")
        .replace(/\.(png|jpe?g)$/i, "") || "s-image";
    out.toBlob(
      (blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${base}.${format}`;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
        void blob
          .arrayBuffer()
          .then((buf) =>
            api.recordDownload({
              dataBase64: bytesToBase64(new Uint8Array(buf)),
              fileName: `${base}.${format}`,
            }),
          )
          .then(() =>
            queryClient.invalidateQueries({ queryKey: ["downloaded"] }),
          )
          .catch(() => undefined);
      },
      format === "jpg" ? "image/jpeg" : "image/png",
      format === "jpg" ? 0.95 : undefined,
    );
  }

  // Pane switching with the prompt-flush rule: switching panes from
  // any pane saves any pending prompt change immediately (the
  // negative prompt now lives in the Parameter pane but still
  // belongs to the prompt snapshot).
  // --- Pane lifecycle -------------------------------------------------
  // Convention: a pane's entry / exit processing lives ONLY in
  // its onEnter<Pane> / onExit<Pane> functions below, and
  // switchTab — the single pane-switch path — always calls
  // them when the pane actually changes. Launch buttons and
  // other callers just call switchTab; they never run a pane's
  // initialization themselves. (App-startup initialization is
  // the mount effects' job and stays there.) Panes without a
  // hook below currently need no entry / exit processing.
  function onExitEditorPane() {
    // Leaving the Editor flushes the debounced prompt save.
    flushPromptSave();
  }

  function onEnterProcessPane() {
    processModifiedRef.current = false;
    setExitConfirmOpen(false);
    // A fresh visit: tone / popup / tool state resets and the
    // drawing layers are rebuilt (resetDrawLayer arms the
    // source-image fill for the new initial layer). Skipping
    // this leaves the remounted canvases empty on a repeat
    // visit — nothing else repaints the active layer.
    setTone({ brightness: 0, saturation: 0, contrast: 0, temperature: 0 });
    setToneOpen(false);
    setDrawOpen(false);
    setFilterOpen(false);
    setInpaintOpen(false);
    setLayerOpen(false);
    setCropOpen(false);
    setDownloadOpen(false);
    setPanelMask(null);
    panelOriginRef.current = { x: 0, y: 0 };
    setPanelOrigin({ x: 0, y: 0 });
    setColorPickerOpen(false);
    setDrawTypeOpen(false);
    setBlendPopupOpen(false);
    setOutlinePopupOpen(false);
    setOutlineColorPickerOpen(false);
    setAlphaPopupOpen(false);
    setLayerTypePopupOpen(false);
    setAutoSelectOpen(false);
    setCropSizeOpen(false);
    setMaskBlurPopupOpen(false);
    switchDrawTool("pen");
    resetDrawLayer();
    if (processDrawEntryRef.current) {
      // The blank layer is added above the image layer once
      // the source image has loaded into it (keim
      // 2026-12-15); adding now would make the blank layer
      // the image layer.
      setDrawOpen(true);
    }
    // Re-measure the working size from the source even when
    // the same image is reopened: outpaint / layer cutout
    // may have resized it during the previous visit, and
    // the identity check in the sizing effect would
    // otherwise keep the old size (keim 2026-12-14).
    {
      const sizingUrl = processSource?.imageUrl ?? processSource?.displayUrl;
      if (sizingUrl) {
        const img = new Image();
        img.onload = () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            setDrawNatural({ w: img.naturalWidth, h: img.naturalHeight });
          }
        };
        img.src = sizingUrl;
      }
    }
    setEditError(null);
  }

  function onExitProcessPane() {
    // Leaving the process pane closes its panels and resets
    // the drawing layers, so no visit state leaks into the
    // next one (the entry hook rebuilds them anyway). It
    // also releases the backend's auxiliary inference worker
    // (auto-select / depth / face models): the worker lives
    // for the pane visit and its VRAM is freed here, before
    // any generation runs.
    void api.releaseAuxWorker({}).catch(() => {});
    setToneOpen(false);
    setDrawOpen(false);
    setFilterOpen(false);
    setInpaintOpen(false);
    setLayerOpen(false);
    setCropOpen(false);
    setDownloadOpen(false);
    setColorPickerOpen(false);
    setDrawTypeOpen(false);
    setBlendPopupOpen(false);
    setOutlinePopupOpen(false);
    setOutlineColorPickerOpen(false);
    setAlphaPopupOpen(false);
    setLayerTypePopupOpen(false);
    setMaskBlurPopupOpen(false);
    // Leaving the pane skips the tool-switch exit hooks, so
    // run the crop / layer drag cleanup here too (popups,
    // in-flight drags).
    onExitCropTool();
    if (cropDragRef.current?.active) cancelCropDrag();
    cropDragRef.current = null;
    closeFilterSession();
    resetDrawLayer();
  }

  function onEnterInpaintPane() {
    // A fresh Inpaint visit always starts with the pen (the
    // eraser never carries over). The switch goes through
    // switchPenTool, so the brush size follows the pen's
    // remembered value; 変更範囲 / ブラー and the painted
    // mask itself are left exactly as they were.
    markSettingsImmediate();
    switchPenTool("pen");
    setMaskBlurPopupOpen(false);
    setMaskBlurChanging(false);
  }

  // The text pane restores the prompt cursor/selection from
  // the previous visit (keim 2026-12-11).
  const promptSelRef = useRef<{ start: number; end: number } | null>(null);
  const inpaintSelRef = useRef<{ start: number; end: number } | null>(null);

  function onExitPane(key: PaneKey) {
    if (key === "text") {
      const el = promptRef.current;
      if (el) {
        const ref = textTarget === "inpaint" ? inpaintSelRef : promptSelRef;
        ref.current = {
          start: el.selectionStart ?? 0,
          end: el.selectionEnd ?? 0,
        };
      }
    }
    if (key === "editor" || key === "text") onExitEditorPane();
    else if (key === "process") onExitProcessPane();
  }

  function onEnterPane(key: PaneKey) {
    if (key === "process") onEnterProcessPane();
    else if (key === "inpaint") onEnterInpaintPane();
    else if (key === "text") {
      // Focus the prompt textarea on entry so the software
      // keyboard comes up with the pane (keim 2026-12-11),
      // restoring the previous visit's cursor position.
      window.requestAnimationFrame(() => {
        const el = promptRef.current;
        if (!el) return;
        el.focus();
        const sel =
          textTarget === "inpaint"
            ? inpaintSelRef.current
            : promptSelRef.current;
        if (sel) {
          const len = el.value.length;
          el.setSelectionRange(
            Math.min(sel.start, len),
            Math.min(sel.end, len),
          );
        }
      });
    }
  }

  function switchTab(key: PaneKey) {
    // Leaving the settings pane with uncommitted template
    // changes asks first (keim 2026-12-17).
    if (
      tab === "parameters" &&
      key !== "parameters" &&
      templateDirty &&
      !leaveBypassRef.current
    ) {
      pendingLeaveRef.current = key;
      setShowTemplateLeaveConfirm(true);
      return;
    }
    if (key !== tab) {
      // Process <-> text is a detour to edit the inpaint
      // prompt (keim 2026-12-11): the process visit (layers,
      // session, aux worker) must survive it, so the process
      // exit/enter hooks are skipped on that pair.
      const processTextDetour =
        (tab === "process" && key === "text") ||
        (tab === "text" && key === "process");
      if (!processTextDetour) onExitPane(tab);
      else if (tab === "text") onExitPane(tab);
      // The detour unmounts the process canvases; park the
      // active layer first so its bitmap survives the trip
      // (reloaded on return by the remount effect).
      if (tab === "process" && key === "text") stashActiveDrawLayer();
      if (!processTextDetour) onEnterPane(key);
      else if (key === "text") onEnterPane(key);
    }
    // The size popup is anchored to the footer generate row, which
    // the History pane hides; never carry it across panes.
    setSizePopupOpen(false);
    setEditorPopup(null);
    setTab(key);
    // Mirror the move into the history stack (unless this
    // switch IS the popstate restore).
    if (key !== tab && !historyPopRef.current) {
      const state: {
        mpPane: PaneKey;
        detail?: { kind: "job" | "upload" | "saved"; id: number };
      } = { mpPane: key };
      if (key === "detail" && detailSelRef.current) {
        state.detail = detailSelRef.current;
      }
      window.history.pushState(state, "");
    }
  }

  // popstate: the Android back button (and browser
  // back/forward) restores the pane stored in the entry.
  const switchTabRef = useRef(switchTab);
  switchTabRef.current = switchTab;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Set when the exit-confirm popup (or a process save) is
  // about to leave the process pane on purpose: the popstate
  // guard below must let that one navigation through.
  const exitBypassRef = useRef(false);
  useEffect(() => {
    window.history.replaceState({ mpPane: "editor" }, "");
    const onPopState = (e: PopStateEvent) => {
      const st = e.state as {
        mpPane?: PaneKey;
        detail?: { kind: "job" | "upload" | "saved"; id: number } | null;
      } | null;
      // Process-pane save guard for the Android back button
      // (keim 2026-12-10): leaving a modified process visit
      // via popstate asks first — the pop is undone by
      // re-pushing the process entry and the confirm popup
      // opens; the popup's own leave actions set the bypass.
      if (
        tabRef.current === "process" &&
        st?.mpPane !== "process" &&
        processModifiedRef.current &&
        !exitBypassRef.current
      ) {
        window.history.pushState({ mpPane: "process" }, "");
        setExitConfirmOpen(true);
        return;
      }
      exitBypassRef.current = false;
      historyPopRef.current = true;
      if (st?.mpPane === "detail" && st.detail) {
        detailSelRef.current = st.detail;
        setDetailSel(st.detail);
      }
      switchTabRef.current(st?.mpPane ?? "editor");
      historyPopRef.current = false;
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // --- word prediction candidates for the prompt textarea ---
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const aspectCanvasRef = useRef<HTMLCanvasElement | null>(null);


  // Aspect preview canvas (size popup): redrawn whenever the popup
  // is open and the selection or the dimensions change — aspect,
  // pixel-count and block-size changes all funnel into the
  // sizeKey / width / height state, mirroring the original's
  // _renderAspectPreview call sites. With no aspect selection the
  // ratio comes from the hand-entered width/height and no ratio
  // label is drawn.
  useEffect(() => {
    if (!sizePopupOpen) return;
    const canvas = aspectCanvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const w = Number(width);
      const h = Number(height);
      const dimsValid =
        Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
      if (sizeKey == null) {
        drawAspectPreview(
          canvas,
          dimsValid ? w : Number.NaN,
          dimsValid ? h : Number.NaN,
          "",
          dimsValid ? w : null,
          dimsValid ? h : null,
        );
        return;
      }
      const parts = sizeKey.split(":");
      drawAspectPreview(
        canvas,
        parseAspectPart(parts[0] ?? ""),
        parseAspectPart(parts[1] ?? ""),
        sizeKey,
        dimsValid ? w : null,
        dimsValid ? h : null,
      );
    };
    draw();
    // The popup can be opened while the software keyboard is up
    // (from the prompt-focused layout); when the keyboard then
    // closes, the viewport height — and with it the dvh-based grid
    // width and this canvas's CSS size — changes AFTER the first
    // draw, leaving the bitmap sized for the old box and the
    // preview stretched / misplaced. Redraw whenever the canvas's
    // laid-out size changes so the preview follows the viewport
    // before and after the keyboard transition. (Setting the
    // bitmap size inside drawAspectPreview does not change the
    // CSS size, so this cannot loop.)
    const observer = new ResizeObserver(() => draw());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [sizePopupOpen, sizeKey, width, height]);
  const [cursorPos, setCursorPos] = useState(0);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  // Bundled tag dictionary (Danbooru Lite): loaded lazily on
  // the first prompt focus; once built, its prefix matches
  // fill the candidate slots the history dictionary leaves
  // empty (keim 2026-12-05).
  const [tagDict, setTagDict] = useState<TagDictIndex | null>(null);
  const tagDictLoadRef = useRef(false);
  useEffect(() => {
    if (!promptFocused || tagDictLoadRef.current) return;
    tagDictLoadRef.current = true;
    loadTagDict()
      .then((idx) => setTagDict(idx))
      .catch(() => {
        tagDictLoadRef.current = false;
      });
  }, [promptFocused]);
  // Port of CandidateOperations._candidateList / _currentWord: the
  // sorted candidate pool of the last context word that was found in
  // the dictionary, kept so a partially typed word can filter it by
  // prefix. The cache is dropped whenever the dictionary is reloaded.
  const candidateCacheRef = useRef<Record<string, Candidate[] | null>>({});
  const currentContextRef = useRef<string>("__first__");
  useEffect(() => {
    candidateCacheRef.current = {};
    currentContextRef.current = "__first__";
  }, [dictionary]);

  // Port of CandidateOperations.getCandidates.
  function getCandidates(targetText: string): Candidate[] {
    const scores = dictionary[targetText];
    if (!scores) {
      // Not in the dictionary (word being typed): filter the retained
      // current list by prefix.
      const current = currentContextRef.current;
      let list = candidateCacheRef.current[current];
      if (list == null) {
        const currentScores = dictionary[current];
        if (!currentScores) return [];
        list = Object.keys(currentScores)
          .map((word) => ({ word, score: currentScores[word] ?? 0 }))
          .sort((a, b) => b.score - a.score);
        candidateCacheRef.current[current] = list;
      }
      return list.filter((item) => item.word.startsWith(targetText));
    }
    currentContextRef.current = targetText;
    if (!candidateCacheRef.current[targetText]) {
      candidateCacheRef.current[targetText] = Object.keys(scores)
        .map((word) => ({ word, score: scores[word] ?? 0 }))
        .sort((a, b) => b.score - a.score);
    }
    return candidateCacheRef.current[targetText] ?? [];
  }

  // Port of CandidateOperations.show: derive the current word from the
  // cursor position and refresh the candidate buttons. The previous
  // prompt + cursor are remembered (keim 2026-12-18): when the same
  // prompt comes again, the score calculation is skipped.
  const lastCandidateInputRef = useRef<{
    text: string;
    cursor: number;
    dictionary: unknown;
    tagDict: unknown;
    snippets: unknown;
  } | null>(null);
  useEffect(() => {
    const last = lastCandidateInputRef.current;
    if (
      last &&
      last.text === activeText &&
      last.cursor === cursorPos &&
      last.dictionary === dictionary &&
      last.tagDict === tagDict &&
      last.snippets === snippets
    ) {
      return;
    }
    lastCandidateInputRef.current = {
      text: activeText,
      cursor: cursorPos,
      dictionary,
      tagDict,
      snippets,
    };
    const cursor = matchWordAtPosition(activeText, cursorPos, -1);
    if (!cursor) {
      setCandidates([]);
      return;
    }
    let targetText = activeText.substring(cursor.start, cursor.end).trim().toLowerCase();
    if (targetText === "") targetText = "__first__";
    // Registered snippets matching the partial word come
    // first (keim 2026-12-20), ahead of history / tag-dict
    // candidates; the remaining slots fill as before.
    const snippetHits: Candidate[] =
      targetText === "__first__"
        ? []
        : snippets
            .filter((entry) =>
              entry.text.toLowerCase().startsWith(targetText),
            )
            .map((entry) => ({ word: entry.text, score: 0, snippet: true }));
    const base = [
      ...snippetHits,
      ...getCandidates(targetText).filter(
        (c) =>
          !snippetHits.some(
            (h) => h.word.toLowerCase() === c.word.toLowerCase(),
          ),
      ),
    ].slice(0, 6);
    if (base.length < 6 && tagDict) {
      // History candidates keep priority; the remaining
      // slots are filled with tag-dictionary prefix matches
      // of the word before the cursor (an empty word fills
      // with the global top ranks).
      const exclude = new Set(base.map((c) => c.word.toLowerCase()));
      const fills = searchTagDict(
        tagDict,
        targetText === "__first__" ? "" : targetText,
        6 - base.length,
        exclude,
      );
      for (const hit of fills) {
        base.push({ word: hit.name, score: 0, tagDict: true, via: hit.via });
      }
    }
    setCandidates(base);
    // getCandidates reads refs + dictionary; prompt/cursorPos drive it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeText, cursorPos, dictionary, tagDict, snippets]);

  // --- word operations (port of SD WebUI Mobile Plus WordOperations,
  // wired like responsive_design.js's sspp-prevword / sspp-currword /
  // sspp-nextword / sspp-parentheses / sspp-ratedown / sspp-rateup) ---
  // Selection of the prompt textarea, mirrored in state because the
  // toolbar buttons take focus on click. wordSelectMode is the panel's
  // "word-select" class: while ON, prev/next extend the selection
  // instead of moving it.
  const [selStart, setSelStart] = useState(0);
  const [selEnd, setSelEnd] = useState(0);
  const [wordSelectMode, setWordSelectMode] = useState(false);

  // Sets the textarea selection (after any pending re-render), keeps
  // focus in the textarea like the original's textArea.focus() calls,
  // and points cursorPos at the selection start so the candidate row
  // refreshes for the new context (the original's candOps.show()).
  function focusPrompt(start: number, end: number) {
    setSelStart(start);
    setSelEnd(end);
    setCursorPos(start);
    requestAnimationFrame(() => {
      const el = promptRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(start, end);
      }
    });
  }

  // Undo: when the current text carries unrecorded changes, record
  // the current value first so Redo can return to it, then step one
  // entry back. Redo steps one entry forward. Restoring goes through
  // focusPrompt, so the selection / cursorPos state (and with it the
  // candidate row) follows the restored text; the caret lands at the
  // end of the restored text.
  function onUndo() {
    const undo = textTarget === "inpaint" ? inpaintUndoState : undoState;
    const setUndo =
      textTarget === "inpaint" ? setInpaintUndoState : setUndoState;
    let { entries, index } = undo;
    if (index >= 0 && activeText !== entries[index]) {
      entries = [...entries.slice(0, index + 1), activeText];
      while (entries.length > 10) entries.shift();
      index = entries.length - 1;
    }
    if (index <= 0) return;
    index -= 1;
    const value = entries[index] ?? "";
    setUndo({ entries, index });
    setActiveText(value);
    focusPrompt(value.length, value.length);
  }

  function onRedo() {
    const undo = textTarget === "inpaint" ? inpaintUndoState : undoState;
    const setUndo =
      textTarget === "inpaint" ? setInpaintUndoState : setUndoState;
    const { entries, index } = undo;
    if (index >= entries.length - 1) return;
    const value = entries[index + 1] ?? "";
    setUndo({ entries, index: index + 1 });
    setActiveText(value);
    focusPrompt(value.length, value.length);
  }

  const activeUndo =
    textTarget === "inpaint" ? inpaintUndoState : undoState;
  const canUndo =
    activeUndo.index > 0 ||
    (activeUndo.index >= 0 &&
      activeText !== activeUndo.entries[activeUndo.index]);
  const canRedo = activeUndo.index < activeUndo.entries.length - 1;

  // Select all (the auxiliary panel's 全選択 button, bottom-right
  // cell): selects the whole prompt text through focusPrompt, so
  // the selection state and the candidate row follow like any
  // other panel operation.
  function onSelectAllPrompt() {
    focusPrompt(0, activeText.length);
  }

  // Port of WordOperations._selectCurrentWord.
  function selectCurrentWordRange(): { start: number; end: number } {
    const cursor = matchWordAtPosition(activeText, selStart);
    return cursor ?? { start: selStart, end: selEnd };
  }

  // sspp-currword: selectWord(panel has "word-select"), then toggle the
  // class. OFF→ON selects the word at the cursor; ON→OFF collapses the
  // selection to its start (WordOperations._unselectWord).
  function onToggleSelectWord() {
    if (wordSelectMode) {
      focusPrompt(selStart, selStart);
    } else {
      const range = selectCurrentWordRange();
      focusPrompt(range.start, range.end);
    }
    setWordSelectMode(!wordSelectMode);
  }

  // sspp-prevword: selectPrevWord(hold) — hold extends the selection
  // start to the previous word's start; otherwise the selection moves
  // to the previous word.
  function onSelectPrevWord() {
    const cursor = matchWordAtPosition(activeText, selStart, -1);
    if (cursor) {
      focusPrompt(cursor.start, wordSelectMode ? selEnd : cursor.end);
    } else {
      focusPrompt(selStart, selEnd);
    }
  }

  // sspp-nextword: selectNextWord(hold) — hold extends the selection
  // end to the next word's end; otherwise the selection moves to the
  // next word.
  function onSelectNextWord() {
    const cursor = matchWordAtPosition(activeText, selEnd, 1);
    if (cursor) {
      focusPrompt(wordSelectMode ? selStart : cursor.start, cursor.end);
    } else {
      focusPrompt(selStart, selEnd);
    }
  }

  // sspp-parentheses: WordOperations.emphasize — toggles () around the
  // selection (selecting the current word first when nothing is
  // selected), stripping existing emphasis marks inside and cleaning
  // up parenthesis fragments around it with the original regexes.
  function onEmphasize() {
    let s = selStart;
    let e = selEnd;
    if (s === e) {
      const range = selectCurrentWordRange();
      s = range.start;
      e = range.end;
    }
    const before = activeText.substring(0, s);
    const content = activeText.substring(s, e);
    const after = activeText.substring(e);
    const contentR = content.replace(/[<>()]|:\s*[\d.]+/g, "");
    const newBefore = before.replace(/^(.*)\((?!.*[)>])([^(]*)$/s, "$1$2");
    const newContent = /^\([^<>()]*\)$/s.test(content) ? contentR : `(${contentR})`;
    const newAfter = after.replace(/^([^<(]*?)[:.\d\s]*\)(.*)$/s, "$1$2");
    const next = newBefore + newContent + newAfter;
    setActiveText(next);
    recordHistory(next);
    focusPrompt(newBefore.length, newBefore.length + newContent.length);
  }

  // Brace wrap (keim 2026-12-06): the {...} counterpart of
  // onEmphasize, for the random choice syntax — toggles {}
  // around the selection (selecting the current word first
  // when nothing is selected). Braces inside the content
  // are stripped so a group never nests.
  function onBraceWrap() {
    let s = selStart;
    let e = selEnd;
    if (s === e) {
      const range = selectCurrentWordRange();
      s = range.start;
      e = range.end;
    }
    const before = activeText.substring(0, s);
    const content = activeText.substring(s, e);
    const after = activeText.substring(e);
    const wrapped =
      content.length >= 2 && content.startsWith("{") && content.endsWith("}");
    const inner = (wrapped ? content.slice(1, -1) : content).replace(/[{}]/g, "");
    const newContent = wrapped ? inner : `{${inner}}`;
    const next = before + newContent + after;
    setActiveText(next);
    recordHistory(next);
    focusPrompt(before.length, before.length + newContent.length);
  }

  // Slash insert (keim 2026-12-06): inserts "/" at the
  // cursor, replacing any selection — "/" is awkward to
  // reach on a smartphone software keyboard.
  function onInsertSlash() {
    const next = activeText.substring(0, selStart) + "/" + activeText.substring(selEnd);
    setActiveText(next);
    recordHistory(next);
    focusPrompt(selStart + 1, selStart + 1);
  }

  // sspp-ratedown / sspp-rateup: WordOperations.changeRate — selects
  // the current word, then adjusts the number of the first ":n)" match
  // after the selection start by ±0.1 (floor 0, one decimal; a missing
  // number counts as 1.1 before the gain). The rewritten ":n" part
  // ends up selected.
  function onChangeRate(rateGain: number) {
    const range = selectCurrentWordRange();
    const before = activeText.substring(0, range.start);
    const after = activeText.substring(range.start);
    const match = after.match(/:?(\s*)([\d.]+)?(\s*[)\]>])/);
    if (!match) {
      // No ":n)" ahead: nothing changes, but the original's
      // _selectCurrentWord has already applied, so keep that selection.
      focusPrompt(range.start, range.end);
      return;
    }
    const idx = match.index ?? 0;
    const numPart = match[2];
    const rate = (numPart ? parseFloat(numPart) || 0 : 1.1) + rateGain;
    const rateText = `:${match[1] ?? ""}${rate < 0 ? 0 : rate.toFixed(1)}`;
    const newAfter =
      after.slice(0, idx) +
      rateText +
      (match[3] ?? "") +
      after.slice(idx + (match[0]?.length ?? 0));
    const next = before + newAfter;
    setActiveText(next);
    recordHistory(next);
    const start = before.length + idx;
    focusPrompt(start, start + rateText.length);
  }

  // Port of CandidateOperations.onClickCandidate.
  function onClickCandidate(
    word: string,
    replaceToken = false,
    keepUnderscore = false,
  ) {
    const textArea = promptRef.current;
    if (!textArea) return;
    const selEnd = textArea.selectionEnd ?? cursorPos;
    const cursor = matchWordAtPosition(activeText, selEnd, -1) ?? {
      start: selEnd,
      end: selEnd,
    };
    const targetText = activeText.substring(cursor.start, cursor.end).trim().toLowerCase();
    const before = activeText.substring(
      0,
      cursor.end -
        (word.startsWith(targetText) || replaceToken
          ? targetText.length
          : 0),
    );
    const after = activeText.substring(cursor.end);
    let insertWord = keepUnderscore ? word : word.replace(/_/g, " ");
    if (before && !/\s$/.test(before)) insertWord = ` ${insertWord}`;
    if (after && !/^\s/.test(after)) insertWord = `${insertWord} `;
    const pos = before.length + insertWord.length;
    const next = before + insertWord + after;
    setActiveText(next);
    recordHistory(next);
    setCursorPos(pos);
    setSelStart(pos);
    setSelEnd(pos);
    requestAnimationFrame(() => {
      const el = promptRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  }

  const isDeletable = (j: Job) => j.status === "completed" || j.status === "failed";
  const deletableJobs = useMemo(
    () => history.filter((j) => isDeletable(j)),
    [history, sourceImage],
  );
  const allDeletableSelected =
    deletableJobs.length > 0 && deletableJobs.every((j) => checkedIds.includes(j.id));

  // Prune selections that are no longer present or no longer deletable.
  useEffect(() => {
    setCheckedIds((prev) => {
      const allowed = new Set(deletableJobs.map((j) => j.id));
      const next = prev.filter((id) => allowed.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [deletableJobs]);

  function toggleChecked(id: number, checked: boolean) {
    setCheckedIds((prev) =>
      checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id),
    );
  }

  function toggleSelectAll() {
    if (allDeletableSelected) {
      setCheckedIds([]);
    } else {
      setCheckedIds(deletableJobs.map((j) => j.id));
    }
  }

  function renderJobRow(j: Job) {
                  const deletable = isDeletable(j);
                  const locked = isSourceJob(j.id);
                  const isChecked = checkedIds.includes(j.id);
                  const previewing =
                    editorSel?.kind === "job" && editorSel.id === j.id;
                  const title = j.generationPrompt ?? j.prompt ?? "";
                  return (
                  <li key={j.id} className="border-b border-[var(--border)]">
                    <div className="flex w-full items-center gap-2 px-3" data-preview-row={previewing || undefined} style={previewing ? { backgroundColor: "var(--surface-alt)" } : undefined}>
                      {/* The thumbnail is part of the
                          checkbox's tap target (keim
                          2026-12-06): it lives inside the
                          label, so tapping it toggles the
                          checkbox like the box itself. */}
                      <label
                        className={`flex shrink-0 items-center gap-2 px-1 ${deletable ? "cursor-pointer" : ""}`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={!deletable}
                          onChange={(e) => toggleChecked(j.id, e.target.checked)}
                          className={`h-5 w-5 ${deletable ? "" : "opacity-40"}`}
                          style={{ accentColor: "var(--accent)" }}
                          aria-label={`履歴 ${j.id} を選択`}
                        />
                        {j.displayUrl ? (
                          <span className="relative shrink-0">
                            <img src={j.thumbUrl ?? j.displayUrl} loading="lazy" alt="" className="block h-16 w-16 object-cover" />
                            {locked && <SourceLockBadge />}
                          </span>
                        ) : (
                          <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                            {statusLabel(j)}
                          </span>
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => j.status === "completed" && setEditorFromJobId(j.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        aria-label={`履歴 ${j.id}: ${title}（${statusLabel(j)}）`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-base font-bold leading-tight">{title}</span>
                          <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                            {[
                              // 3-line item info (keim
                              // 2026-12-21): template name
                              // (generation mode) / size /
                              // generated at. j.model holds
                              // the template title.
                              `${jobModelLabel(j.model)} (${j.hasMask ? "inpaint" : (j.mode ?? "txt2img")})`,
                              j.width != null && j.height != null
                                ? `${j.width}×${j.height}`
                                : "-",
                              fmtTime(j.createdAt),
                            ].map((t, i) => (
                              <span key={i} className="block truncate">{t}</span>
                            ))}
                          </span>
                          {j.status === "failed" && (
                            <span className="mt-0.5 block text-xs" style={{ color: "var(--err)" }}>{j.error}</span>
                          )}
                          {isActive(j) && (
                            <span className="mt-0.5 block text-xs text-[var(--dim)]">
                              {phaseLabel(j) ?? statusLabel(j)} ・ このフェーズ {fmtElapsed(phaseSince(j), now)} ・ 全体 {fmtElapsed(j.createdAt, now)}
                            </span>
                          )}
                        </span>
                        <span
                          className="shrink-0 px-2.5 py-1 text-xs font-semibold"
                          style={{
                            color:
                              j.status === "completed"
                                ? "var(--ok)"
                                : j.status === "failed"
                                  ? "var(--err)"
                                  : "var(--accent2)",
                          }}
                        >
                          {statusLabel(j)}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`履歴 ${j.id} の詳細情報`}
                        onClick={() => openDetail("job", j.id)}
                        className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-full"
                        style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10" />
                          <path d="M12 16v-4" />
                          <path d="M12 8h.01" />
                        </svg>
                      </button>
                    </div>
                  </li>
                  );
  }

  // --- output-tab grouping: folder rows, breadcrumb label,
  // and the folder-scoped select-all (check scope is the
  // folder run only, per keim 2026-12-05). ---
  const groupJobs = listGroup
    ? history.filter((j) => listGroup.memberIds.includes(j.id))
    : [];
  const activeGroup = listGroup && groupJobs.length > 0 ? listGroup : null;
  const groupDeletable = activeGroup
    ? groupJobs.filter((j) => isDeletable(j))
    : null;
  const allGroupSelected =
    groupDeletable != null &&
    groupDeletable.length > 0 &&
    groupDeletable.every((j) => checkedIds.includes(j.id));
  const groupRootLabel = (() => {
    if (!activeGroup) return "";
    const parsed = /^(job|upload):(\d+)$/.exec(activeGroup.rootRef);
    if (!parsed) return activeGroup.rootRef;
    return parsed[1] === "job" ? `履歴 ${parsed[2]}` : `アップロード ${parsed[2]}`;
  })();

  function toggleSelectAllScoped() {
    if (groupDeletable) {
      if (allGroupSelected) {
        const ids = new Set(groupDeletable.map((j) => j.id));
        setCheckedIds((prev) => prev.filter((id) => !ids.has(id)));
      } else {
        setCheckedIds((prev) => [
          ...new Set([...prev, ...groupDeletable.map((j) => j.id)]),
        ]);
      }
    } else {
      toggleSelectAll();
    }
  }

  type OutputItem =
    | { type: "job"; job: Job }
    | { type: "folder"; rootRef: string; members: Job[] };
  const outputItems: OutputItem[] = [];
  if (!activeGroup) {
    for (let i = 0; i < history.length; ) {
      const j = history[i];
      if (!j) break;
      const root = j.rootRef;
      if (root) {
        let k = i + 1;
        while (k < history.length && history[k]?.rootRef === root) k++;
        if (k - i >= 2) {
          outputItems.push({
            type: "folder",
            rootRef: root,
            members: history.slice(i, k),
          });
          i = k;
          continue;
        }
      }
      outputItems.push({ type: "job", job: j });
      i++;
    }
  }

  function renderFolderRow(item: { rootRef: string; members: Job[] }) {
    const members = item.members;
    const parsed = /^(job|upload):(\d+)$/.exec(item.rootRef);
    const rootKind = parsed?.[1] ?? "job";
    const rootId = Number(parsed?.[2] ?? 0);
    const rootJob =
      rootKind === "job" ? history.find((j) => j.id === rootId) : undefined;
    const rootUpload =
      rootKind === "upload"
        ? uploadImages.find((u) => u.id === rootId)
        : undefined;
    const rootLabel =
      rootKind === "job" ? `履歴 ${rootId}` : `アップロード ${rootId}`;
    const title =
      rootJob?.prompt ??
      rootUpload?.prompt ??
      rootUpload?.fileName ??
      members[0]?.prompt ??
      "";
    const cover =
      rootJob?.thumbUrl ??
      rootJob?.displayUrl ??
      rootUpload?.thumbUrl ??
      rootUpload?.displayUrl ??
      members[0]?.thumbUrl ??
      members[0]?.displayUrl ??
      null;
    const checkable = members.filter(
      (j) => isDeletable(j),
    );
    const previewing =
      editorSel?.kind === "job" &&
      members.some((j) => j.id === editorSel.id);
    const allChecked =
      checkable.length > 0 && checkable.every((j) => checkedIds.includes(j.id));
    const someChecked = checkable.some((j) => checkedIds.includes(j.id));
    return (
      <li
        key={`folder-${item.rootRef}-${members[0]?.id ?? 0}`}
        className="border-b border-[var(--border)]"
      >
        <div className="flex w-full items-center gap-2 px-3" data-preview-row={previewing || undefined} style={previewing ? { backgroundColor: "var(--surface-alt)" } : undefined}>
          <label
            className={`flex shrink-0 items-center gap-2 px-1 ${checkable.length > 0 ? "cursor-pointer" : ""}`}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="checkbox"
              checked={allChecked}
              disabled={checkable.length === 0}
              ref={(el) => {
                if (el) el.indeterminate = someChecked && !allChecked;
              }}
              onChange={(e) => {
                if (e.target.checked) {
                  setCheckedIds((prev) => [
                    ...new Set([...prev, ...checkable.map((j) => j.id)]),
                  ]);
                } else {
                  const ids = new Set(members.map((j) => j.id));
                  setCheckedIds((prev) => prev.filter((id) => !ids.has(id)));
                }
              }}
              className={`h-5 w-5 ${checkable.length > 0 ? "" : "opacity-40"}`}
              style={{ accentColor: "var(--accent)" }}
              aria-label={`グループ（${rootLabel}）を選択`}
            />
            {cover ? (
              <img
                src={cover}
                loading="lazy"
                alt=""
                className="block h-16 w-16 shrink-0 object-cover"
              />
            ) : (
              <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                グループ
              </span>
            )}
          </label>
          <button
            type="button"
            onClick={() =>
              setListGroup({
                rootRef: item.rootRef,
                memberIds: members.map((j) => j.id),
              })
            }
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            aria-label={`グループを開く（${rootLabel}・${members.length}件）`}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-base font-bold leading-tight">{title}</span>
              <span className="block text-[10px] leading-tight text-[var(--dim)]">
                {["グループ", `${members.length} 件`, `元画像 ${rootLabel}`].map((t, i) => (
                  <span key={i} className="block truncate">{t}</span>
                ))}
              </span>
            </span>
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="shrink-0 text-[var(--dim)]"
            >
              <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
            </svg>
          </button>
        </div>
      </li>
    );
  }


  // Applies one template's parameter record to the live form
  // (the startup restore, template switching, and the reset
  // button all go through here). The image size (sizeKey /
  // width / height / pixelSize / blockSize), the generation mode
  // (img2imgChecked), the resize mode, and the seed method
  // (the seed value and its pin) are NOT template
  // parameters (2026-11-23): with skipGlobal they are
  // left as-is, so switching templates or resetting one never
  // moves them. Only the startup restore applies them (from
  // the last-active template's record, which the save flow
  // keeps current).
  function applySettingsRecord(
    nextSettings: SettingsSnapshot,
    opts?: { skipGlobal?: boolean },
  ) {
    setPromptTemplate(nextSettings.promptTemplate);
    setStylePromptTemplate(nextSettings.stylePromptTemplate);
    setTemplateValues(nextSettings.templateValues);
    if (!opts?.skipGlobal) {
      setSizeKey(nextSettings.sizeKey);
      setWidth(nextSettings.width);
      setHeight(nextSettings.height);
      setPixelSize(nextSettings.pixelSize);
      setBlockSize(nextSettings.blockSize);
      setImg2imgChecked(nextSettings.img2imgChecked);
      setSeedText(nextSettings.seed);
      setSeedPinned(nextSettings.seedPinned);
    }
    // Per-template since keim 2026-12-18: applied on every
    // template switch, not only at startup.
    setEditorDenoise(nextSettings.denoisingStrength);
    setResizeMode(nextSettings.resizeMode);
    setSteps(nextSettings.steps);
    setCfg(nextSettings.cfg);
    setSampler(nextSettings.sampler);
    setScheduler(nextSettings.scheduler);
    // Everything else is NOT a template parameter (keim
    // 2026-12-17): denoise / mask / brush / pen / restore /
    // inpaint trio join size / mode / resize / seed as global
    // values that template switches never move. Only the
    // startup restore applies them.
    if (!opts?.skipGlobal) {
      setMaskMode(nextSettings.maskMode);
      setMaskBlur(nextSettings.maskBlur);
      setBrushSize(nextSettings.brushSize);
      setPenTool(nextSettings.penTool === "eraser" ? "eraser" : "pen");
      setRestoreAfterwards(nextSettings.restoreAfterwards);
      setInpaintingFill(nextSettings.inpaintingFill);
      setInpaintFullRes(nextSettings.inpaintFullRes);
      setInpaintFullResPadding(nextSettings.inpaintFullResPadding);
    }
  }

  // Sync the Parameter pane's template fields to a record
  // (template switches, commits, resets, startup restore): any
  // uncommitted field edits are discarded, as the old template
  // editor's draft was on a model switch.
  function syncTemplateFields(record: TemplateRecord) {
    setTitleDraft(record.title);
    // Normalize a bare-stem model to the canonical model_name
    // when the live list is already known (see modelListRef); a
    // record with no model yet (a fresh install's default) adopts
    // the list's first checkpoint. Doing this here, not only in
    // the draft effect, matters: if the restore's sync and the
    // effect's adoption land in the same commit, the intermediate
    // draft value never commits and the effect does not re-fire.
    const fetched = modelListRef.current;
    const byStem = fetched.find(
      (m) => m.stem === record.model && m.name !== record.model,
    );
    setModelDraft(
      record.model === "" && fetched.length > 0
        ? fetched[0]!.name
        : byStem
          ? byStem.name
          : record.model,
    );
    setTemplateTextDraft(record.settings.promptTemplate);
    setStyleTemplateTextDraft(record.settings.stylePromptTemplate);
    setTemplateFieldsError(null);
  }

  function applyTemplate(title: string) {
    markSettingsImmediate();
    if (title === activeTemplate.title) return;
    const next = templates.find((t) => t.title === title);
    if (!next) return;
    // Templates remember their parameters: stash the live form
    // as the outgoing template's record, then restore the
    // incoming template's. The image size, the generation mode,
    // the resize mode, and the seed method are NOT template
    // parameters: they stay exactly as they are across the
    // switch.
    setTemplates((prev) =>
      prev.map((t) =>
        t.title === activeTemplate.title
          ? {
              ...activeTemplate,
              settings: settingsSnapshotOf({
                ...activeTemplate.settings,
                ...globalLive,
                templateValues: liveSnapshot.templateValues,
                denoisingStrength: liveSnapshot.denoisingStrength,
                resizeMode: liveSnapshot.resizeMode,
              }),
            }
          : t,
      ),
    );
    setActiveTitle(next.title);
    setNegativePrompt(next.negativePrompt);
    applySettingsRecord(next.settings, { skipGlobal: true });
    syncTemplateFields(next);
  }

  // The Parameter pane's reset button: the active template's
  // parameters and negative back to the common defaults (// 2026-11-24). The template's title, model, and additional
  // modules — its identity — are kept.
  function resetTemplateSettings() {
    markSettingsImmediate();
    const def = defaultTemplate();
    const rec: TemplateRecord = {
      ...activeTemplate,
      negativePrompt: def.negativePrompt,
      settings: def.settings,
    };
    setTemplates((prev) =>
      prev.map((t) => (t.title === activeTemplate.title ? rec : t)),
    );
    setNegativePrompt(rec.negativePrompt);
    applySettingsRecord(rec.settings, { skipGlobal: true });
    syncTemplateFields(rec);
  }

  // The template fields' 更新 button: commit the title / model /
  // positive template text drafts into the active template. The
  // template stays a JSON record internally; these fields update
  // its entries, and everything else (parameters edited through
  // the controls, additional modules) is preserved. A changed
  // template text keeps the numeric values it already has;
  // parameters the new text declares but has no value for fall
  // back to their declared defaults.
  function commitTemplateFields() {
    const title = titleDraft.trim();
    if (!title) {
      setTemplateFieldsError("タイトルが空です。");
      return;
    }
    if (
      title !== activeTemplate.title &&
      templates.some((t) => t.title === title)
    ) {
      setTemplateFieldsError("同じタイトルのテンプレートが既にあります。");
      return;
    }
    if (!modelDraft) {
      setTemplateFieldsError("モデルが選択されていません。");
      return;
    }
    markSettingsImmediate();
    const rec: TemplateRecord = {
      ...liveTemplateRecord,
      title,
      model: modelDraft,
      settings: settingsSnapshotOf({
        ...liveSnapshot,
        promptTemplate: templateTextDraft,
        stylePromptTemplate: styleTemplateTextDraft,
        templateValues: {
          ...templateParamDefaults(templateTextDraft),
          ...templateParamDefaults(styleTemplateTextDraft),
          ...liveSnapshot.templateValues,
        },
      }),
    };
    setTemplates((prev) =>
      prev.map((t) => (t.title === activeTemplate.title ? rec : t)),
    );
    setActiveTitle(title);
    applySettingsRecord(rec.settings, { skipGlobal: true });
    syncTemplateFields(rec);
  }

  // Duplicate the active template (the pane's 複製): the copy —
  // carrying the live form's current values — is inserted after
  // the original and becomes active, ready to edit.
  function duplicateTemplate() {
    markSettingsImmediate();
    const base = liveTemplateRecord;
    let title = `${base.title} のコピー`;
    let n = 2;
    while (templates.some((t) => t.title === title)) {
      title = `${base.title} のコピー ${n}`;
      n += 1;
    }
    const copy: TemplateRecord = { ...base, title };
    setTemplates((prev) => {
      const stashed = prev.map((t) =>
        t.title === activeTemplate.title ? base : t,
      );
      const idx = stashed.findIndex((t) => t.title === activeTemplate.title);
      const arr = [...stashed];
      arr.splice(idx + 1, 0, copy);
      return arr;
    });
    setActiveTitle(title);
    syncTemplateFields(copy);
  }

  // Delete the active template (after the confirmation dialog).
  function deleteTemplate() {
    if (templates.length <= 1) return;
    markSettingsImmediate();
    const idx = templates.findIndex(
      (t) => t.title === activeTemplate.title,
    );
    const remaining = templates.filter(
      (t) => t.title !== activeTemplate.title,
    );
    // The template above the deleted one becomes active, or
    // the one below when there is none above (keim 2026-12-18).
    const next = templates[idx - 1] ?? templates[idx + 1]!;
    setTemplates(remaining);
    setActiveTitle(next.title);
    setNegativePrompt(next.negativePrompt);
    applySettingsRecord(next.settings, { skipGlobal: true });
    syncTemplateFields(next);
    setShowTemplateDeleteConfirm(false);
  }

  // Recalculates width/height from (aspect ratio × pixel size ×
  // block size) for a preset size key, using the current pixel/block
  // values unless overridden. An invalid block size leaves the
  // dimensions untouched (the original's guard).
  function recalcSize(
    key: string,
    pixel: number = pixelSize ?? DEFAULT_PIXEL_SIZE,
    block: string = blockSize,
  ) {
    const result = calculateAspectSize(key, pixel, block);
    if (!result) return;
    setWidth(String(result.w));
    setHeight(String(result.h));
  }

  function applySize(key: string) {
    markSettingsImmediate();
    setSizeKey(key);
    // When both selections were cleared by a hand edit, an aspect
    // click also selects the default pixel count (1280p) so the
    // dimensions can be recalculated.
    const pixel = pixelSize ?? DEFAULT_PIXEL_SIZE;
    if (pixelSize == null) setPixelSize(pixel);
    recalcSize(key, pixel, blockSize);
  }

  function applyPixelSize(pixel: number) {
    markSettingsImmediate();
    setPixelSize(pixel);
    // When both selections were cleared by a hand edit, a
    // pixel-count click also selects 1:1 so the dimensions can be
    // recalculated.
    const key = sizeKey ?? "1:1";
    if (sizeKey == null) setSizeKey(key);
    recalcSize(key, pixel, blockSize);
  }

  // 「画像サイズをあわせる」 (bottom row of the size popup): sets
  // the form's width/height to the SOURCE image's own pixel
  // size (maskNatural), verbatim — the size an img2img run
  // starts from. Like a hand edit of the dimension inputs, both
  // the aspect-ratio and pixel-count selections are cleared.
  // The button is enabled only while sizeMismatch holds, so
  // maskNatural is always set here.
  function applyImageSize() {
    if (maskNatural == null) return;
    markSettingsImmediate();
    setWidth(String(maskNatural.w));
    setHeight(String(maskNatural.h));
    setSizeKey(null);
    setPixelSize(null);
  }

  // Block size edits only update the text while typing; the
  // width/height recalculation happens when the value is committed
  // (the input loses focus), not on every keystroke.
  function onBlockSizeChange(value: string) {
    setBlockSize(value);
  }

  function onBlockSizeBlur() {
    flushSettingsSave();
    if (sizeKey != null && pixelSize != null) {
      recalcSize(sizeKey, pixelSize, blockSize);
    }
  }

  const createJob = useMutation({
    // Hard response timeout, same discipline as deleteJobs: if the
    // create request never settles (lost response / wedged
    // connection), the mutation must still settle as an error.
    // Without this the Generate button — disabled purely by
    // isPending — stayed disabled forever with the idle 「生成」
    // label (the label only reflects jobs in the list), so a lost
    // request looked exactly like "generation never started".
    // The limit is per path: 30s for the normal path (far beyond
    // its ~1s round trip: insert + the detached startSdJob spawn),
    // and 90s for inpaint, whose legitimate server-side work is
    // the mask upload plus the privileged writeMaskImage call
    // (60s contract) before the job can start. A job that actually
    // landed server-side despite the lost response is reconciled
    // by the onSettled list refetches: it appears as an active job
    // and the label switches to 「生成中...」 on its own.
    mutationFn: async (args: GenerationArgs) => {
      const isInpaint =
        typeof args.payload.mask === "string" && args.payload.mask !== "";
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("create-timeout")),
          isInpaint ? 90000 : 30000,
        );
      });
      try {
        return await Promise.race([api.createJob(args), timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res) => {
      // The server learned this prompt into the dictionary; reload it so
      // the new scores are reflected in the candidates.
      void queryClient.invalidateQueries({ queryKey: ["wordDictionary"] });
      if (!res.ok) {
        setFormError(res.error ?? "ジョブを開始できませんでした。");
      }
    },
    onError: (error) => {
      setFormError(
        error instanceof Error && error.message === "create-timeout"
          ? "生成開始の応答がタイムアウトしました。開始されている場合は、表示が「生成中...」に変わります。"
          : "ジョブを開始できませんでした。通信状態を確認してください。",
      );
    },
    // Success, failure, or timeout: always refetch the job list, so
    // a job whose response was lost still shows up (and takes over
    // the button label) instead of leaving the screen wedged. On a
    // timeout, refetch again at 15s, 30s and 60s: an inpaint
    // request still uploading its mask (or waiting on the mask
    // write) when the timer fired lands on the server afterwards,
    // and the immediate refetch alone would miss it (no active job
    // in the list means no polling loop runs). As soon as one of
    // these refetches lists the job as active (queued/running),
    // the normal polling takes over on its own — the list poll and
    // pollGenerationJob both key off the active jobs in the list —
    // so the run is followed through 生成中表示 to completion.
    onSettled: (_data, error) => {
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      if (error instanceof Error && error.message === "create-timeout") {
        for (const delay of [15000, 30000, 60000]) {
          window.setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: ["jobs"] });
          }, delay);
        }
      }
    },
  });

  const deleteJobs = useMutation({
    // Hard response timeout: if the delete request never settles
    // (wedged connection / server), the mutation must still settle
    // as an error so the confirmation dialog closes and the user
    // returns to the list instead of being stuck on 「削除中…」
    // forever. A delete that actually landed server-side despite
    // the timeout is reconciled by the onSettled list refetch.
    mutationFn: async (jobIds: number[]) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          20000,
        );
      });
      try {
        return await Promise.race([api.deleteJobs({ jobIds }), timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res, variables) => {
      setDeleteError(null);
      setCheckedIds([]);
      if (
        res.ok &&
        sourceImage.kind === "job" &&
        sourceImage.jobId != null &&
        variables.includes(sourceImage.jobId)
      ) {
        setSourceSel(null);
      }
      if (
        res.ok &&
        editorSource.kind === "job" &&
        editorSource.jobId != null &&
        variables.includes(editorSource.jobId)
      ) {
        // The job the Editor was showing is gone: the image is
        // unset. The mode toggle is left as the user set it.
      }
      if (!res.ok) {
        setDeleteError("削除できませんでした。");
      }
    },
    onError: (error) => {
      setDeleteError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。一覧を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    // Success, failure, or timeout: the dialog ALWAYS closes and
    // the list ALWAYS refetches, so the UI can never wedge on the
    // confirmation popup.
    onSettled: () => {
      setShowDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      // If the deleted set included the job the Editor is
      // showing, the slot must re-read as unset.
      // Same for the img2img source slot: deleting the locked
      // (source) image releases the selection server-side, and
      // the client must re-read it (2026-11-27).
    },
  });

  // Editor image-area delete: deletes the ONE generated job whose
  // image the Editor currently shows, through the same deleteJobs
  // action (and the same 20s response-timeout discipline) as the
  // history selection delete — job row + image blobs are removed
  // server-side, generation_stats rows are kept. Afterwards the
  // Editor loads the NEXT image from the MERGED preview list
  // (outputs + uploads interleaved by time, newest first — the
  // list the Editor's side column shows): the image that slid
  // into the deleted job's position — the one immediately after
  // it in the merged list — or, when the deleted job was the
  // list's last image, the new last one (the one immediately
  // before it). The next image may be an upload; it is set
  // through the upload route just the same. Loading it goes
  // through the same source-setting routes (setEditorSourceFromJob /
  // setEditorSourceFromUpload) but WITHOUT the user-selection
  // mode switch: it is an automatic load, not an image-list tap,
  // so the generation mode is NOT changed and the usual
  // source-replacement side effects (mask reset on a size
  // change; a same-size replacement keeps the mask) apply. Only
  // when no image remains does
  // the Editor return to the unset state and the mode toggle to
  // the txt2img side. Any history selection pointing at the
  // deleted job is dropped either way.
  // (The × clear button and the History pane's selection delete
  // do NOT load a next image: they leave the Editor unset.)
  // The next image is resolved from the merged list as it stands
  // BEFORE the delete: the first loadable image after the given
  // job — it slides into the deleted job's position — else the
  // nearest loadable one before it (the new last image when the
  // deleted job was the list's last). Jobs that cannot be set as
  // the Editor image at all (canSendToEditor false) are skipped;
  // uploads are always settable; null when no image remains.
  type NextEditorImage =
    | { kind: "job"; jobId: number }
    | { kind: "upload"; uploadId: number }
    | null;

  function nextEditorImage(jobId: number): NextEditorImage {
    const idx = mergedPreview.findIndex(
      (item) => item.kind === "job" && item.job.id === jobId,
    );
    if (idx < 0) return null;
    const candidates = [
      ...mergedPreview.slice(idx + 1),
      ...mergedPreview.slice(0, idx).reverse(),
    ];
    for (const item of candidates) {
      if (item.kind === "upload") {
        return { kind: "upload", uploadId: item.upload.id };
      }
      if (item.job.canSendToEditor) {
        return { kind: "job", jobId: item.job.id };
      }
    }
    return null;
  }

  // The same next-image resolution for the Editor image-area
  // delete of an UPLOAD: the deleted upload's position in the
  // merged list is the anchor, and the next image may be a job
  // just as well as another upload.
  function nextEditorImageForUpload(uploadId: number): NextEditorImage {
    const idx = mergedPreview.findIndex(
      (item) => item.kind === "upload" && item.upload.id === uploadId,
    );
    if (idx < 0) return null;
    const candidates = [
      ...mergedPreview.slice(idx + 1),
      ...mergedPreview.slice(0, idx).reverse(),
    ];
    for (const item of candidates) {
      if (item.kind === "upload") {
        return { kind: "upload", uploadId: item.upload.id };
      }
      if (item.job.canSendToEditor) {
        return { kind: "job", jobId: item.job.id };
      }
    }
    return null;
  }

  const deleteEditorJob = useMutation({
    mutationFn: async (vars: { jobId: number; next: NextEditorImage }) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          20000,
        );
      });
      try {
        return await Promise.race([api.deleteJobs({ jobIds: [vars.jobId] }), timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res, vars) => {
      const jobId = vars.jobId;
      if (!res.ok || res.deleted === 0) {
        setUploadError("削除できませんでした。");
        return;
      }
      setUploadError(null);
      setCheckedIds((prev) => prev.filter((id) => id !== jobId));
      if (vars.next != null) {
        // Automatic load: the mode toggle keeps its side, as
        // always. The next image in the merged list may be an
        // upload — it is set through the upload route just the
        // same.
        if (vars.next.kind === "job") {
          setEditorFromJobId(vars.next.jobId);
        } else {
          setEditorFromUploadId(vars.next.uploadId);
        }
      }
      // No image remains: the Editor simply shows nothing; the
      // mode toggle is left as the user set it.
    },
    onError: (error) => {
      setUploadError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。履歴を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      setShowEditorDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
    },
  });

  // Editor image-area delete of an UPLOAD image: the upload
  // record is removed as a set (record + blobs + host file) via
  // deleteUploadImage — the server also clears the Editor slot,
  // which points at it — and afterwards the Editor loads the
  // NEXT image from the merged preview list, exactly like the
  // job delete above (an automatic load: the generation mode is
  // NOT changed; only when no image remains does the mode
  // toggle return to the txt2img side). This differs from the
  // History pane's upload delete, which simply unsets the
  // Editor. Same 20s response-timeout discipline.
  const deleteEditorUpload = useMutation({
    mutationFn: async (vars: { uploadId: number; next: NextEditorImage }) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          20000,
        );
      });
      try {
        return await Promise.race([
          api.deleteUploadImage({ uploadId: vars.uploadId }),
          timeout,
        ]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res, vars) => {
      if (!res.ok || res.deleted === 0) {
        setUploadError("削除できませんでした。");
        return;
      }
      setUploadError(null);
      if (vars.next != null) {
        // Automatic load (no mode switch), same as the job
        // delete: the next image in the merged list may be a
        // job — it is set through the job route just the same.
        if (vars.next.kind === "job") {
          setEditorFromJobId(vars.next.jobId);
        } else {
          setEditorFromUploadId(vars.next.uploadId);
        }
      }
      // No image remains: the Editor simply shows nothing; the
      // mode toggle is left as the user set it.
    },
    onError: (error) => {
      setUploadError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。履歴を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      setShowEditorDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
    },
  });

  // Save a generation job's image into the saved-image area
  // (saveJobImage): the browser increments the save index and
  // passes it along; the server copies the original PNG under
  // "{index}-{seed}" and records it. Used by both save buttons — the
  // Editor image area's bottom-right button and the History
  // detail's button next to the PNG download. Same response-timeout
  // discipline as the deletes (the server re-reads a multi-megabyte
  // PNG from the host, so the budget is longer: 60s); a save that
  // landed despite a timeout shows up in the saved list on the
  // onSettled refetch.
  const saveImage = useMutation({
    mutationFn: async (jobId: number) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("save-timeout")),
          60000,
        );
      });
      try {
        return await Promise.race([
          api.saveJobImage({ jobId, index: nextSaveIndex() }),
          timeout,
        ]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res) => {
      if (res.ok && res.name != null) {
        setSaveError(null);
        setSaveNotice(`保存しました：${res.name}`);
      } else {
        setSaveNotice(null);
        setSaveError(res.error ?? "保存できませんでした。");
      }
    },
    onError: (error) => {
      setSaveNotice(null);
      setSaveError(
        error instanceof Error && error.message === "save-timeout"
          ? "保存の応答がタイムアウトしました。保存タブの一覧を再読み込みして、保存されたか確認してください。"
          : "保存できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["savedImages"] });
    },
  });

  // Saved-image selection delete: the same shape as deleteJobs
  // (20s response timeout, dialog always closes, list always
  // refetches) against deleteSavedImages. Only the saved copies
  // are removed; the source jobs are never touched.
  const deleteSaved = useMutation({
    mutationFn: async (ids: number[]) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          20000,
        );
      });
      try {
        return await Promise.race([api.deleteSavedImages({ ids }), timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res) => {
      setSavedDeleteError(null);
      setCheckedSavedIds([]);
      if (!res.ok) {
        setSavedDeleteError("削除できませんでした。");
      }
    },
    onError: (error) => {
      setSavedDeleteError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。一覧を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      setShowSavedDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["savedImages"] });
    },
  });

  // Save an upload-library image into the saved-image area
  // (saveUploadImage): the same save-index mechanism as
  // saveJobImage, with the seed fixed at 0 — the assigned name
  // is "{index}-0". Shares the save feedback state with saveImage.
  const saveUpload = useMutation({
    mutationFn: async (uploadId: number) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("save-timeout")),
          60000,
        );
      });
      try {
        return await Promise.race([
          api.saveUploadImage({ uploadId, index: nextSaveIndex() }),
          timeout,
        ]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res) => {
      if (res.ok && res.name != null) {
        setSaveError(null);
        setSaveNotice(`保存しました：${res.name}`);
      } else {
        setSaveNotice(null);
        setSaveError(res.error ?? "保存できませんでした。");
      }
    },
    onError: (error) => {
      setSaveNotice(null);
      setSaveError(
        error instanceof Error && error.message === "save-timeout"
          ? "保存の応答がタイムアウトしました。保存タブの一覧を再読み込みして、保存されたか確認してください。"
          : "保存できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["savedImages"] });
    },
  });

  // Bulk save from the list pane （選択保存， keim 2026-12-13):
  // the checked generation jobs (completed ones) or uploads are
  // saved into the saved-image area one by one, each with its
  // own save index. Enabled only on the 生成 / アップロード
  // tabs. Selection clears on completion.
  const saveSelected = useMutation({
    mutationFn: async (kind: "output" | "uploads") => {
      const ids =
        kind === "output"
          ? checkedIds.filter(
              (id) => history.find((j) => j.id === id)?.status === "completed",
            )
          : [...checkedUploadIds];
      let saved = 0;
      let failed = 0;
      for (const id of ids) {
        try {
          const res =
            kind === "output"
              ? await api.saveJobImage({ jobId: id, index: nextSaveIndex() })
              : await api.saveUploadImage({
                  uploadId: id,
                  index: nextSaveIndex(),
                });
          if (res.ok) saved++;
          else failed++;
        } catch {
          failed++;
        }
      }
      return { kind, saved, failed };
    },
    onSuccess: ({ kind, saved, failed }) => {
      if (kind === "output") setCheckedIds([]);
      else setCheckedUploadIds([]);
      if (failed === 0) {
        setSaveError(null);
        setSaveNotice(`保存しました：${saved}件`);
      } else {
        setSaveNotice(null);
        setSaveError(
          saved > 0
            ? `${saved}件を保存しましたが、${failed}件は保存できませんでした。`
            : "保存できませんでした。通信状態を確認してください。",
        );
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["savedImages"] });
    },
  });

  // Upload-library delete (History 「アップロード」 tab detail):
  // one action removes the record, its blobs and its host file
  // server-side, and clears the Editor slot when the deleted
  // upload was the current source. Same 20s response-timeout
  // discipline as the other deletes; the dialog always closes
  // and the lists always refetch on settle.

  // Upload-library bulk delete (History 「アップロード」 tab):
  // deleteUploadImage is a single-record action, so the bulk
  // delete calls it once per checked record, sequentially; the
  // server removes each record + blobs + host file and clears
  // any slot pointing at it. Same timeout discipline as the
  // other deletes (one 60s budget for the whole batch); the
  // dialog always closes and the lists always refetch on settle.
  const deleteUploads = useMutation({
    mutationFn: async (ids: number[]) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          60000,
        );
      });
      const run = (async () => {
        let failed = 0;
        for (const uploadId of ids) {
          try {
            const res = await api.deleteUploadImage({ uploadId });
            if (!res.ok || res.deleted === 0) failed++;
          } catch {
            failed++;
          }
        }
        return { failed };
      })();
      try {
        return await Promise.race([run, timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res, variables) => {
      setCheckedUploadIds([]);
      if (
        sourceImage.kind === "upload" &&
        sourceImage.uploadId != null &&
        variables.includes(sourceImage.uploadId)
      ) {
        setSourceSel(null);
      }
      setUploadDeleteError(
        res.failed > 0
          ? `一部の画像（${res.failed}件）を削除できませんでした。`
          : null,
      );
    },
    onError: (error) => {
      setUploadDeleteError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。一覧を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      setShowUploadBulkDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
    },
  });

  const deleteDownloaded = useMutation({
    mutationFn: async (ids: number[]) => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("delete-timeout")),
          20000,
        );
      });
      try {
        return await Promise.race([api.deleteDownloaded({ ids }), timeout]);
      } finally {
        window.clearTimeout(timer);
      }
    },
    onSuccess: (res) => {
      setDownloadedDeleteError(null);
      setCheckedDownloadedIds([]);
      if (!res.ok) {
        setDownloadedDeleteError("削除できませんでした。");
      }
    },
    onError: (error) => {
      setDownloadedDeleteError(
        error instanceof Error && error.message === "delete-timeout"
          ? "削除の応答がタイムアウトしました。一覧を再読み込みして、削除されたか確認してください。"
          : "削除できませんでした。通信状態を確認してください。",
      );
    },
    onSettled: () => {
      setShowDownloadedDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ["downloaded"] });
    },
  });

  const allDownloadedSelected =
    downloadedItems.length > 0 &&
    downloadedItems.every((d) => checkedDownloadedIds.includes(d.id));
  function toggleCheckedDownloaded(id: number, checked: boolean) {
    setCheckedDownloadedIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  }
  function toggleSelectAllDownloaded() {
    setCheckedDownloadedIds(
      allDownloadedSelected ? [] : downloadedItems.map((d) => d.id),
    );
  }

  const restoreTrash = useMutation({
    mutationFn: (ids: number[]) => api.restoreTrash({ ids }),
    onSuccess: () => {
      setCheckedTrashIds([]);
      // Refresh the destination lists and the main pane's
      // side thumbnails (keim 2026-12-15): refetch, not just
      // invalidate, so restored items appear immediately.
      void queryClient.refetchQueries({ queryKey: ["trash"] });
      void queryClient.refetchQueries({ queryKey: ["jobs"] });
      void queryClient.refetchQueries({ queryKey: ["uploadImages"] });
      void queryClient.refetchQueries({ queryKey: ["savedImages"] });
    },
  });
  const deleteTrash = useMutation({
    mutationFn: (ids: number[]) => api.deleteTrash({ ids }),
    onSuccess: () => {
      setCheckedTrashIds([]);
      void queryClient.invalidateQueries({ queryKey: ["trash"] });
    },
  });
  const deletePromptHistory = useMutation({
    mutationFn: (ids: number[]) => api.deletePromptHistory({ ids }),
    onSuccess: () => {
      setCheckedPromptHistoryIds([]);
      void queryClient.invalidateQueries({ queryKey: ["promptHistory"] });
    },
  });
  const filteredPromptHistory = useMemo(() => {
    const q = promptHistorySearch.trim().toLowerCase();
    if (!q) return promptHistoryItems;
    return promptHistoryItems.filter((item) =>
      item.prompt.toLowerCase().includes(q),
    );
  }, [promptHistoryItems, promptHistorySearch]);
  const allPromptHistorySelected =
    filteredPromptHistory.length > 0 &&
    filteredPromptHistory.every((item) =>
      checkedPromptHistoryIds.includes(item.id),
    );
  function toggleCheckedPromptHistory(id: number, checked: boolean) {
    setCheckedPromptHistoryIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  }
  function toggleSelectAllPromptHistory() {
    setCheckedPromptHistoryIds(
      allPromptHistorySelected
        ? []
        : filteredPromptHistory.map((item) => item.id),
    );
  }
  const allTrashSelected =
    trashItems.length > 0 &&
    trashItems.every((t) => checkedTrashIds.includes(t.id));
  function toggleCheckedTrash(id: number, checked: boolean) {
    setCheckedTrashIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  }
  function toggleSelectAllTrash() {
    setCheckedTrashIds(allTrashSelected ? [] : trashItems.map((t) => t.id));
  }

  const allSavedSelected =
    savedImages.length > 0 &&
    savedImages.every((s) => checkedSavedIds.includes(s.id));
  function toggleCheckedSaved(id: number, checked: boolean) {
    setCheckedSavedIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  }
  function toggleSelectAllSaved() {
    setCheckedSavedIds(allSavedSelected ? [] : savedImages.map((s) => s.id));
  }

  // The upload adopted as the img2img source is excluded
  // from bulk deletion (2026-11-27), like the source job.
  const selectableUploads = useMemo(
    () => uploadImages,
    [uploadImages, sourceImage],
  );
  const allUploadsSelected =
    selectableUploads.length > 0 &&
    selectableUploads.every((u) => checkedUploadIds.includes(u.id));
  useEffect(() => {
    setCheckedUploadIds((prev) => {
      const allowed = new Set(selectableUploads.map((u) => u.id));
      const next = prev.filter((id) => allowed.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [selectableUploads]);
  function toggleCheckedUpload(id: number, checked: boolean) {
    setCheckedUploadIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  }
  function toggleSelectAllUploads() {
    setCheckedUploadIds(
      allUploadsSelected ? [] : selectableUploads.map((u) => u.id),
    );
  }

  // Validates the form and builds the generation arguments for
  // createJob. Returns null after setting the form error when
  // validation fails.
  async function buildJobArgs(): Promise<GenerationArgs | null> {
    // Generate is a prompt-save flush point: back up the current
    // prompt (and extra negative) before the job is created.
    flushPromptSave();
    setFormError(null);
    const w = Number(width);
    const h = Number(height);
    if (!Number.isInteger(w) || w < 64 || w > 4096 || !Number.isInteger(h) || h < 64 || h > 4096) {
      setFormError("幅と高さは 64〜4096 の整数で入力してください。");
      return null;
    }
    const st = Number(steps);
    if (!Number.isInteger(st) || st < 1 || st > 150) {
      setFormError("Steps は 1〜150 の整数で入力してください。");
      return null;
    }
    const cf = Number(cfg);
    if (!Number.isFinite(cf) || cf < 0 || cf > 30) {
      setFormError("CFG は 0〜30 の数値で入力してください。");
      return null;
    }
    let seedArg: { seedMode: "random" | "fixed"; seed: number | null };
    if (!seedPinned) {
      // Unpinned: -1 (random) goes into the payload.
      seedArg = { seedMode: "random", seed: null };
    } else {
      // Pinned: the field's current value is adopted.
      const s = Number(seedText);
      if (!Number.isInteger(s) || s < -1 || s > 4294967295) {
        setFormError("seed は -1〜4294967295 の整数で入力してください。");
        return null;
      }
      seedArg = { seedMode: "fixed", seed: s };
    }
    // Generation mode is decided by the mode toggle
    // (img2imgChecked), the source image, and the mask:
    // - no source image: the txt2img side generates txt2img,
    //   but with the i2i/inpaint side selected (or from the
    //   Inpaint pane, which has nothing to paint on) it is a
    //   form error — no silent txt2img fallback (//   2026-11-23).
    // - source image + toggle on the txt2img side → txt2img,
    //   even though an image is set (Editor). The Inpaint pane is
    //   the exception: it keeps its "generate with the target
    //   image" context and always uses the image (below).
    // - source image + toggle on the i2i/inpaint side (or any
    //   generation from the Inpaint pane): the mask alone splits
    //   the two — at least one painted mask pixel → inpaint
    //   (mode "img2img" + the exported mask and the fixed inpaint
    //   parameters); no mask paint → plain img2img. Generating
    //   from the Inpaint pane with an unpainted mask is img2img,
    //   NOT an error (the old "マスクが塗られていません" error
    //   stays abolished).
    // The init image is whatever the SOURCE slot holds — a job
    // image adopted from the image area (id only) or an image
    // uploaded into the source area (initSource "upload"). The
    // Editor slot's image plays no part here.
    let i2i: {
      mode: "txt2img" | "img2img";
      sourceJobId: number | null;
      sourceUploadId: number | null;
      initSource: "job" | "upload" | null;
      denoisingStrength: number | null;
      resizeMode: number | null;
    } = { mode: "txt2img", sourceJobId: null, sourceUploadId: null, initSource: null, denoisingStrength: null, resizeMode: null };
    // The painted mask, when this run is an inpaint: carried into
    // the payload below, no longer a record field of its own.
    let mask: { data: string; blur: number; invert: number } | null = null;
    // Whether this run uses the source image at all. The Inpaint
    // pane always does (its whole context is the target image);
    // the Editor follows the toggle.
    const useSourceImage =
      sourceImage.kind !== "none" && (img2imgChecked || tab === "inpaint");
    if (sourceImage.kind === "none") {
      if (tab === "inpaint" || img2imgChecked) {
        setFormError(
          "元画像がセットされていません。元画像エリアで画像をアップロードするか、画像エリアの「元画像に採用」で表示中の画像を元画像にしてください。",
        );
        return null;
      }
      // No source image and the txt2img side selected: txt2img
      // — i2i stays the default above.
    } else if (!useSourceImage) {
      // Image set but the toggle is on the txt2img side (Editor):
      // txt2img — i2i stays the default above, and the denoise
      // value is not consulted.
    } else {
      const dn = Number(editorDenoise);
      if (
        editorDenoise.trim() === "" ||
        !Number.isFinite(dn) ||
        dn < 0 ||
        dn > 1
      ) {
        setFormError("denoise は 0〜1 の数値で入力してください。");
        return null;
      }
      i2i = {
        mode: "img2img",
        sourceJobId: sourceImage.kind === "job" ? sourceImage.jobId : null,
        sourceUploadId: sourceImage.kind === "upload" ? sourceImage.uploadId : null,
        initSource: sourceImage.kind === "job" ? "job" : "upload",
        denoisingStrength: dn,
        resizeMode,
      };
      if (maskHasPaint()) {
        const maskDataBase64 = exportMaskBase64();
        if (!maskDataBase64) {
          setFormError("マスクを書き出せませんでした。");
          return null;
        }
        const blurRaw = Number(maskBlur);
        const blur =
          Number.isInteger(blurRaw) && blurRaw >= 0 && blurRaw <= 16 ? blurRaw : 0;
        mask = {
          data: maskDataBase64,
          blur,
          // inside (塗った範囲を変更, the former "masked") → 0,
          // outside (the former "not masked") → 1.
          invert: maskMode === "not masked" ? 1 : 0,
        };
        // The record mirrors the payload: inpaint's resize is
        // Crop regardless of the panel selection.
        if (i2i) i2i.resizeMode = 1;
      }
    }
    // Compose the complete sdapi payload here in the client (the
    // payload-passthrough rework): the worker manages no
    // parameters at all and hands this object to the WebUI API
    // verbatim. The positive prompt is the active template's
    // positive_prompt_template with %prompt% and its numeric
    // parameters replaced by their values, the negative is the
    // form's text (the template's negative_prompt, editable),
    // steps / cfg / sampler / scheduler are the form's values,
    // and the checkpoint is the template's model. A template
    // with additional_modules also names Forge Neo's additional
    // modules (VAE / text encoder) for this request.
    const content = prompt.trim();
    // txt2img / img2img: the art-style template is composed
    // after the positive template's result. Inpaint (a mask is
    // painted) does not use the positive template; the
    // art-style template is appended after the prompt itself
    // (keim 2026-12-12).
    const styleText = substituteTemplateParams(
      stylePromptTemplate,
      templateValues,
    );
    const fullPrompt = mask
      ? appendStyleTemplate(
          substituteTemplateParams(content, templateValues),
          styleText,
        )
      : appendStyleTemplate(
          applyPromptTemplate(promptTemplate, content, templateValues),
          styleText,
        );
    const overrideSettings: Record<string, unknown> = {
      sd_model_checkpoint: activeTemplate.model,
    };
    if (
      activeTemplate.additionalModules &&
      activeTemplate.additionalModules.length > 0
    ) {
      overrideSettings.forge_additional_modules = [
        ...activeTemplate.additionalModules,
      ];
    }
    const payload: Record<string, unknown> = {
      prompt: resolveRandomChoices(fullPrompt),
      negative_prompt: composedNegative,
      width: w,
      height: h,
      steps: st,
      cfg_scale: cf,
      sampler_name: sampler,
      scheduler,
      seed: seedArg.seed ?? -1,
      override_settings: overrideSettings,
      override_settings_restore_afterwards: restoreAfterwards,
    };
    if (i2i.mode === "img2img") {
      const srcUrl = sourceImage.imageUrl ?? sourceImage.displayUrl;
      if (!srcUrl) {
        setFormError("元画像を読み込めませんでした。");
        return null;
      }
      let initB64: string;
      try {
        initB64 = await fetchImageAsBase64(srcUrl);
      } catch {
        setFormError("元画像を読み込めませんでした。通信状態を確認してください。");
        return null;
      }
      payload.init_images = [initB64];
      payload.denoising_strength = i2i.denoisingStrength;
      // Inpaint always resizes with Crop (resize_mode 1) — the
      // panel's resize cell shows Crop and is disabled while the
      // mode is inpaint (2026-11-23). Plain img2img uses
      // the panel's selection.
      payload.resize_mode = mask ? 1 : resizeMode;
      payload.include_init_images = false;
      if (mask) {
        payload.mask = mask.data;
        payload.mask_blur = mask.blur;
        payload.inpainting_mask_invert = mask.invert;
        // The inpaint trio comes from the 詳細設定 values.
        payload.inpainting_fill = inpaintingFill;
        payload.inpaint_full_res = inpaintFullRes;
        const frp = Number(inpaintFullResPadding);
        payload.inpaint_full_res_padding =
          Number.isInteger(frp) && frp >= 0 && frp <= 256 ? frp : 32;
      }
    }
    return {
      // Four prompt kinds (keim 2026-12-17).
      prompt: String(payload.prompt ?? ""),
      generationPrompt: prompt.trim(),
      extraNegativePrompt: extraNegativePrompt.trim(),
      model: activeTemplate.title,
      negativePrompt: composedNegative,
      width: w,
      height: h,
      steps: st,
      cfg: cf,
      sampler,
      scheduler,
      ...seedArg,
      ...i2i,
      payload,
    };
  }

  async function submit() {
    const args = await buildJobArgs();
    if (args) createJob.mutate(args);
  }

  const inputCls =
    "w-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] rounded-[var(--radius)]";
  const labelCls = "block text-sm font-medium text-[var(--text)] mb-1";

  const snippetEditor = snippetEdit ? (
    <div aria-label="スニペット編集">
    <div className="flex items-center gap-1.5">
      <input
        {...FIELD_PROPS.saveTextSnippets.snippets}
        aria-label="スニペットのテキスト"
        value={snippetEdit.value}
        onChange={(e) => {
          setSnippetEdit({ ...snippetEdit, value: e.target.value });
          setSnippetEditError(null);
        }}
        placeholder="定型文を入力"
        className={`${inputCls} min-w-0 flex-1`}
        autoFocus
      />
      <button
        type="button"
        onClick={saveSnippetEdit}
        className="shrink-0 border border-transparent px-3 py-1.5 text-sm font-medium rounded-[var(--radius)]"
        style={{ backgroundColor: "var(--accent)", color: "var(--accent-text)", minHeight: "2rem" }}
      >
        保存
      </button>
    </div>
    {snippetEditError && (
      <p className="mt-1 text-sm" style={{ color: "var(--err)" }} role="alert">{snippetEditError}</p>
    )}
    </div>
  ) : null;

  // One aspect-ratio button of the size grid (Mobile Plus layout):
  // a square cell holding the ratio label and, where the original
  // has one, a smaller sub-caption line (Standard / Film / Full HD /
  // Cinema / Instagram / SmartPhone).
  const aspectButton = (
    item: { key: string; sub?: string },
    col: number,
    row: number,
  ) => {
    const selected = sizeKey === item.key;
    return (
      <button
        key={item.key}
        type="button"
        aria-pressed={selected}
        onClick={() => applySize(item.key)}
        className={`flex aspect-square flex-col items-center justify-center overflow-hidden px-0.5 py-1 text-center ${
          selected ? "" : "bg-[var(--surface)]"
        }`}
        style={{
          gridColumn: col,
          gridRow: row,
          // Seamless grid: cells share edges — separation comes only
          // from each cell's right / bottom border, never a gap.
          borderRight: col < 7 ? "1px solid var(--border)" : undefined,
          borderBottom: "1px solid var(--border)",
          ...(selected
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : {}),
        }}
      >
        <span className={`text-sm font-semibold leading-tight ${MONO}`}>{item.key}</span>
        {item.sub && (
          <span className="text-[10px] leading-tight opacity-80">{item.sub}</span>
        )}
      </button>
    );
  };

  // Aspect-ratio buttons of the size-spec modal
  // (keim 2026-12-09): two rows mirroring the size
  // popup's grid order, plus a mode row. Choosing a
  // ratio applies the selection immediately.
  const cropRatioButton = (item: { key: string; sub?: string }) => {
    const selected = cropAspectKey === item.key;
    return (
      <button
        key={item.key}
        type="button"
        aria-pressed={selected}
        onClick={() => chooseCropAspect(item.key)}
        className="flex flex-col items-center justify-center px-0.5 py-1"
        style={
          selected
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : { backgroundColor: "var(--surface)" }
        }
      >
        <span className="font-mono text-xs leading-tight">{item.key}</span>
        {item.sub ? <span className="text-[8px] leading-tight opacity-70">{item.sub}</span> : null}
      </button>
    );
  };

  const cropAnchorButton = (
    anchor: "topRight" | "center" | "bottomLeft",
    label: string,
  ) => {
    const selected = cropAnchor === anchor;
    return (
      <button
        key={anchor}
        type="button"
        aria-pressed={selected}
        onClick={() => chooseCropAnchor(anchor)}
        className="px-0.5 py-1 text-xs font-semibold"
        style={
          selected
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : { backgroundColor: "var(--surface)" }
        }
      >
        {label}
      </button>
    );
  };

  // Step for the width/height inputs: aligned with the block size,
  // so the number-input steppers move in block units.
  const blockStepValue = Number.parseInt(blockSize, 10);
  const dimensionStep =
    Number.isFinite(blockStepValue) && blockStepValue > 0 ? blockStepValue : 1;

  // Size settings (aspect-ratio grid with preview canvas /
  // pixel-count row / width-height inputs), rendered inside the size
  // popup launched from the Prompt pane's bottom row. The grid
  // layout and the canvas preview follow SD WebUI Mobile Plus's
  // size selector; all state, calculation and settings-backup
  // behaviour is unchanged from when this lived in the Parameters
  // pane.
  const sizeSettings = (
    <div>
      <div
        className="grid border border-[var(--border)]"
        style={{
          gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
          // The cells are square and the grid is 7 rows tall, so
          // its height equals its width. Cap the width at the
          // viewport height − 22.7rem of shell header / footer
          // generate row (3.2rem) + popup header / pixel row /
          // dimension inputs / panel padding / safe-area — the
          // figure still includes the removed tab bar's 2rem as
          // slack — written as 100dvh − 22.7rem — so on shorter
          // screens the grid itself shrinks and the whole popup
          // fits without vertical scrolling; on tall screens the
          // panel width is the binding constraint, as before.
          width: "min(100%, calc(100dvh - 22.7rem))",
          marginInline: "auto",
        }}
        role="group"
        aria-label="サイズプリセット"
      >
        {SIZE_LANDSCAPE_ROW.map((item, i) => aspectButton(item, i + 1, 1))}
        {SIZE_PORTRAIT_COL.map((item, i) => aspectButton(item, 1, i + 2))}
        <div
          className="relative min-h-0 min-w-0 overflow-hidden"
          style={{ gridColumn: "2 / 8", gridRow: "2 / 8" }}
        >
          <canvas
            ref={aspectCanvasRef}
            aria-label="選択中の比率プレビュー"
            className="absolute inset-0 block h-full w-full"
          />
        </div>
      </div>
      <div className="mt-1 flex items-center gap-1.5">
        <div className="flex flex-1 border border-[var(--border)]" role="group" aria-label="画素数選択">
          {PIXEL_SIZES.map((pixel, i) => {
            const selected = pixelSize === pixel;
            return (
              <button
                key={pixel}
                type="button"
                aria-pressed={selected}
                onClick={() => applyPixelSize(pixel)}
                className={`flex-1 px-1 py-2 text-center text-sm ${MONO} ${
                  selected ? "" : "bg-[var(--surface)]"
                }`}
                style={{
                  borderLeft: i > 0 ? "1px solid var(--border)" : undefined,
                  ...(selected
                    ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                    : {}),
                }}
              >
                {pixel}p
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <label htmlFor="block-size" className="whitespace-nowrap text-xs text-[var(--dim)]">ブロック</label>
          <input
            id="block-size"
            aria-label="ブロックサイズ"
            inputMode="numeric"
            value={blockSize}
            onChange={(e) => onBlockSizeChange(e.target.value)}
            onBlur={onBlockSizeBlur}
            className={`${MONO} w-16 shrink-0 border border-[var(--border)] bg-[var(--surface)] px-1 py-2 text-center text-base text-[var(--text)] rounded-[var(--radius)]`}
          />
        </div>
      </div>
      <div className="mt-1 flex items-end gap-1.5">
        <div className="flex-1">
          <label htmlFor="width" className="block text-xs text-[var(--dim)] mb-1">幅</label>
          <input
            {...FIELD_PROPS.createJob.width}
            id="width"
            inputMode="numeric"
            value={width}
            step={dimensionStep}
            onChange={(e) => { setWidth(e.target.value); setSizeKey(null); setPixelSize(null); }}
            onBlur={flushSettingsSave}
            className={`${inputCls} ${MONO}`}
          />
        </div>
        <span className="pb-2 text-[var(--dim)]">×</span>
        <div className="flex-1">
          <label htmlFor="height" className="block text-xs text-[var(--dim)] mb-1">高さ</label>
          <input
            {...FIELD_PROPS.createJob.height}
            id="height"
            inputMode="numeric"
            value={height}
            step={dimensionStep}
            onChange={(e) => { setHeight(e.target.value); setSizeKey(null); setPixelSize(null); }}
            onBlur={flushSettingsSave}
            className={`${inputCls} ${MONO}`}
          />
        </div>
      </div>
    </div>
  );

  // Third line of the status display area = generation
  // status (the old progress banner is gone). Running: the
  // current phase name and the total elapsed time, ticking
  // every second via `now` — the 「生成中...」 wording itself
  // is not shown (keim 2026-12-08). During the generating
  // phase, once the live-progress state machine has observed
  // sampling start, the phase name carries the counts as
  // 「画像生成中(step/total)」 — step counts only, no
  // percentage or ETA. The total is the one fixed at sampling
  // start (falling back to the job's own steps setting when
  // no total was captured), and once sampling is treated as
  // complete the count reads (total/total). Until sampling
  // starts (model loading, init-image encoding) the plain
  // phase name shows. Idle: blank. Failed: 「失敗：フェーズ名」
  // naming the phase the job died in, until the next
  // generation starts.
  const activeJob = activeJobs[0] ?? null;
  // The generate capsule's two-line label (keim 2026-12-09):
  // main = the phase — during sampling, 画像生成中（step/total)
  // in exactly that form; sub (xs) = the whole elapsed time
  // as a bare seconds count in parentheses.
  let statusMain = "";
  let statusSub = "";
  if (activeJob) {
    let phaseName =
      (activeJob.phase ? BUTTON_PHASE_LABELS[activeJob.phase] : undefined) ??
      "待機中";
    const live = liveProgress[activeJob.id];
    if (activeJob.phase === "generating" && live?.started) {
      const total = live.total ?? activeJob.steps ?? 0;
      if (total > 0) {
        const step = live.done
          ? total
          : Math.min(Math.max(live.step, 0), total);
        phaseName = `生成中 ${step}/${total}`;
      }
    }
    statusMain = phaseName;
    const sec = Math.max(
      0,
      Math.floor((now - new Date(activeJob.createdAt).getTime()) / 1000),
    );
    statusSub = ` (${sec})`;
  } else if (latestGen?.status === "failed") {
    const short = latestGen.phase ? PHASE_SHORT[latestGen.phase] : undefined;
    statusMain = short ? `失敗：${short}` : "失敗";
  }

  // The status area's second line: aspect ratio (the
  // selected preset's key, or the reduced ratio of the raw
  // size) with the pixel count in parentheses. The pixel
  // count is sqrt(total pixels) rounded at the ones digit
  // (to the nearest ten), shown with a "p" suffix.

  // Round 「<」 back button: the return route to the Editor hub,
  // placed at the top-right of the Inpaint image area and at the
  // top-left of the Parameter / History panes' first row. The
  // Instances render at the disc size passed in: standard
  // 2.25rem (Parameter / History), 3.375rem (Inpaint),
  // 3.2rem (the list pane's bottom bar).
  const renderBackToEditorButton = (sizeRem: number) => {
    const size = `${sizeRem}rem`;
    const glyph = sizeRem * 8;
    return (
      <button
        type="button"
        aria-label="Editorに戻る"
        onClick={() => window.history.back()}
        className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
        style={{ width: size, height: size, minHeight: size }}
      >
        <svg
          width={glyph}
          height={glyph}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
    );
  };
  // The Inpaint pane's parameter row (選択範囲 / ブラー /
  // 太さ / モード), shared with the process pane's inpaint
  // panel lower row (keim 2026-12-11).
  const renderInpaintParamPanel = () => (
          <div
              className="relative grid shrink-0 border-t border-[var(--border)] bg-[var(--surface)]"
              role="group"
              aria-label="Inpaintパラメータ"
              style={{
                gridTemplateColumns: "2fr 2fr 4fr 2fr",
                zIndex: maskBlurPopupOpen ? 40 : undefined,
              }}
            >
              {maskBlurPopupOpen && (
                <div
                  className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
                  role="group"
                  aria-label="ブラーの選択"
                  style={{ bottom: "4rem" }}
                >
                  {MASK_BLUR_SIZES.map((v) => {
                    const selected = (Number(maskBlur) || 0) === v;
                    return (
                      <button
                        key={v}
                        type="button"
                        aria-label={`ブラー ${v}`}
                        aria-pressed={selected}
                        onClick={() => {
                          markSettingsImmediate();
                          setMaskBlur(String(v));
                          setMaskBlurPopupOpen(false);
                          setMaskBlurChanging(false);
                        }}
                        className="flex w-full items-center justify-center px-1 py-0 text-center"
                        style={{
                          minHeight: "2.5rem",
                          fontWeight: selected ? 700 : 400,
                          backgroundColor: selected
                            ? "var(--surface-alt)"
                            : undefined,
                        }}
                      >
                        <span className="text-xs">{v}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                aria-label="選択範囲の切り替え"
                aria-pressed={maskMode === "not masked"}
                onClick={() => {
                  markSettingsImmediate();
                  setMaskMode((prev) => (prev === "masked" ? "not masked" : "masked"));
                }}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                style={{ minHeight: "3.25rem" }}
              >
                <span className="text-xs font-semibold leading-none">選択範囲</span>
                <span className={`text-sm font-semibold leading-tight ${MONO}`}>
                  {maskMode === "not masked" ? "outside" : "inside"}
                </span>
              </button>
              <button
                type="button"
                aria-label="ブラー"
                aria-pressed={maskBlurPopupOpen}
                onClick={() => {
                  setMaskBlurChanging(!maskBlurPopupOpen);
                  setMaskBlurPopupOpen((v) => !v);
                }}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                style={{ minHeight: "3.25rem" }}
              >
                <span className="text-xs font-semibold leading-none">ブラー</span>
                <span className="text-sm font-semibold leading-tight">
                  {maskBlur}
                </span>
              </button>
              <label
                className="flex flex-col items-center justify-center gap-0.5 px-2 py-0"
                style={{ minHeight: "3.25rem" }}
              >
                <span className="text-xs font-semibold leading-none">
                  太さ {brushSize}
                </span>
                <input
                  type="range"
                  min={0}
                  max={DRAW_BRUSH_SIZES.length - 1}
                  step={1}
                  aria-label="マスクの太さ"
                  value={nearestStepIndex(DRAW_BRUSH_SIZES, Number(brushSize) || 20)}
                  onChange={(e) => {
                    markSettingsImmediate();
                    const s = DRAW_BRUSH_SIZES[Number(e.target.value)];
                    if (s != null) setBrushSize(String(s));
                  }}
                  onPointerDown={() => setMaskBrushChanging(true)}
                  onPointerUp={() => setMaskBrushChanging(false)}
                  onLostPointerCapture={() => setMaskBrushChanging(false)}
                  onFocus={() => setMaskBrushChanging(true)}
                  onBlur={() => setMaskBrushChanging(false)}
                  className="w-full min-w-0"
                  style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                />
              </label>
              <button
                type="button"
                aria-label="ペンと消しゴムの切り替え"
                aria-pressed={penTool === "eraser"}
                onClick={() => {
                  markSettingsImmediate();
                  switchPenTool(penTool === "pen" ? "eraser" : "pen");
                }}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                style={{ minHeight: "3.25rem" }}
              >
                <span className="text-xs font-semibold leading-none">モード</span>
                <span className="text-sm font-semibold leading-tight">
                  {penTool === "eraser" ? "消しゴム" : "ペン"}
                </span>
              </button>
          </div>
  );


  // Inpaint popup lower row (keim 2026-12-14): 5 columns,
  // per function, 確定 (red) at the right end.
  const renderInpaintPopupLower = () => {
    const cellCls =
      "flex flex-col items-center justify-center gap-0.5 px-1 py-0";
    const labelCls = "text-[10px] font-semibold leading-none";
    const valueCls = "text-xs font-semibold leading-tight whitespace-nowrap";
    const blank = <span aria-hidden="true" />;
    const confirmBtn = (
      <button
        type="button"
        aria-label="インペイントを確定"
        disabled={!inpaintHasResult}
        onClick={() => confirmInpaint()}
        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
        style={{
          minHeight: "2rem",
          margin: "0.25rem",
          borderRadius: "var(--radius)",
          background: "var(--accent2)",
          color: "var(--on-accent2)",
        }}
      >
        確定
      </button>
    );
    const dirIcons: Record<string, ReactNode> = {
      up: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>,
      down: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>,
      left: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>,
      right: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>,
    };
    let cells: ReactNode[] = [];
    if (inpaintFunc === "inpaint") {
      cells = [
        <button
          key="sel"
          type="button"
          aria-label="選択範囲の切り替え"
          aria-pressed={maskMode === "not masked"}
          onClick={() => {
            markSettingsImmediate();
            setMaskMode((prev) =>
              prev === "masked" ? "not masked" : "masked",
            );
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>選択範囲</span>
          <span className={`${valueCls} ${MONO}`}>
            {maskMode === "not masked" ? "outside" : "inside"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    } else if (inpaintFunc === "outpaint") {
      const dirLabels = { up: "上", down: "下", left: "左", right: "右" } as const;
      cells = [
        <button
          key="dir"
          type="button"
          aria-label="伸張方向"
          aria-expanded={outpaintDirPopupOpen}
          onClick={() => setOutpaintDirPopupOpen((v) => !v)}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>伸張方向</span>
          <span aria-label={dirLabels[outpaintDir]}>
            {dirIcons[outpaintDir]}
          </span>
        </button>,
        <button
          key="band"
          type="button"
          aria-label="伸張幅"
          onClick={() =>
            setOutpaintBand((v) => (v === 32 ? 64 : v === 64 ? 128 : 32))
          }
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>伸張幅</span>
          <span className={`${valueCls} ${MONO}`}>{outpaintBand}px</span>
        </button>,
        blank, blank,
      ];
    } else if (inpaintFunc === "face") {
      cells = [
        <button
          key="face"
          type="button"
          aria-label="範囲生成"
          disabled={detectFaces.isPending || !activePainted || !activeVisible}
          onClick={() => runFaceDetect()}
          className={`${cellCls} disabled:opacity-50`}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>
            {detectFaces.isPending ? "検出中" : "範囲生成"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    } else if (inpaintFunc === "eraser") {
      cells = [
        <button
          key="erase"
          type="button"
          aria-label="消去"
          disabled={lamaInpaint.isPending || !activePainted || !activeVisible || !cropUsable}
          onClick={() => {
            eraserPreviewRef.current = true;
            confirmEraser();
          }}
          className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
          style={{
            minHeight: "2rem",
            margin: "0.25rem",
            borderRadius: "var(--radius)",
            backgroundColor: "#000000",
            color: "#ffffff",
          }}
        >
          <span className="text-xs font-semibold leading-none">
            {lamaInpaint.isPending ? "消去中" : "消去"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    }
    return (
      <div className="relative shrink-0">
        {inpaintFunc === "outpaint" && outpaintDirPopupOpen && (
          <div
            className="absolute inset-x-0 z-40 grid border-t border-[var(--border)] bg-[var(--surface)]"
            role="group"
            aria-label="伸張方向の選択"
            style={{
              bottom: "100%",
              gridTemplateColumns: "1fr 1fr 1fr 1fr",
            }}
          >
            {(["up", "down", "left", "right"] as const).map((d) => (
              <button
                key={d}
                type="button"
                aria-label={`アウトペイント方向 ${{ up: "上", down: "下", left: "左", right: "右" }[d]}`}
                aria-pressed={outpaintDir === d}
                onClick={() => {
                  setOutpaintDir(d);
                  setOutpaintDirPopupOpen(false);
                }}
                className={cellCls}
                style={{
                  minHeight: "2.5rem",
                  backgroundColor:
                    outpaintDir === d ? "var(--surface-alt)" : undefined,
                  fontWeight: outpaintDir === d ? 700 : 400,
                }}
              >
                {dirIcons[d]}
                <span className="text-[10px] font-semibold leading-none">
                  {{ up: "上", down: "下", left: "左", right: "右" }[d]}
                </span>
              </button>
            ))}
          </div>
        )}
        <div
          className="relative grid border-t border-[var(--border)] bg-[var(--surface)]"
          role="group"
          aria-label="Inpaintパラメータ"
          style={{ gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr" }}
        >
          {cells}
          {confirmBtn}
        </div>
      </div>
    );
  };

  // Blur / denoise cells of the popup upper row, with their
  // sub-popups (frontmost, above the popup).
  const renderInpaintBlurDenoiseCells = () => {
    const cellCls =
      "flex flex-col items-center justify-center gap-0.5 px-1 py-0";
    const labelCls = "text-[10px] font-semibold leading-none";
    const valueCls = "text-xs font-semibold leading-tight whitespace-nowrap";
    return (
      <>
        {maskBlurPopupOpen && (
          <div
            className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
            role="group"
            aria-label="ブラーの選択"
            style={{ bottom: "calc(100% + 0.25rem)" }}
          >
            {MASK_BLUR_SIZES.map((v) => {
              const selected = (Number(maskBlur) || 0) === v;
              return (
                <button
                  key={v}
                  type="button"
                  aria-label={`ブラー ${v}`}
                  aria-pressed={selected}
                  onClick={() => {
                    markSettingsImmediate();
                    setMaskBlur(String(v));
                    setMaskBlurPopupOpen(false);
                    setMaskBlurChanging(false);
                  }}
                  className="flex w-full items-center justify-center px-1 py-0 text-center"
                  style={{
                    minHeight: "2.5rem",
                    fontWeight: selected ? 700 : 400,
                    backgroundColor: selected
                      ? "var(--surface-alt)"
                      : undefined,
                  }}
                >
                  <span className="text-xs">{v}</span>
                </button>
              );
            })}
          </div>
        )}
        {inpaintDenoisePopupOpen && (
          <div
            className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
            role="dialog"
            aria-label="インペイント デノイズ設定"
            style={{ bottom: "calc(100% + 0.25rem)" }}
          >
            <label
              htmlFor="inpaint-denoise-slider"
              className="flex items-center justify-between text-sm"
            >
              <span>denoise（inpaint）</span>
              <span className={MONO}>{inpaintDenoise}</span>
            </label>
            <div className="relative">
              {DENOISE_TICKS.map((tick) => {
                const frac =
                  denoiseStepIndex(String(tick)) /
                  (DENOISE_STEPS.length - 1);
                return (
                  <span
                    key={tick}
                    aria-hidden="true"
                    data-denoise-tick={tick}
                    className="pointer-events-none absolute top-1/2"
                    style={{
                      left: `calc(8px + (100% - 16px) * ${frac})`,
                      width: 2,
                      height: 12,
                      backgroundColor: "#c9c9c9",
                      transform: "translate(-50%, -50%)",
                    }}
                  />
                );
              })}
              <input
                id="inpaint-denoise-slider"
                aria-label="インペイント デノイズ値"
                type="range"
                min={0}
                max={DENOISE_STEPS.length - 1}
                step={1}
                value={denoiseStepIndex(inpaintDenoise)}
                onChange={(e) =>
                  setInpaintDenoise(
                    String(DENOISE_STEPS[Number(e.target.value)] ?? 0.5),
                  )
                }
                className="relative w-full"
              />
            </div>
          </div>
        )}
        <button
          type="button"
          aria-label="ブラー"
          aria-pressed={maskBlurPopupOpen}
          onClick={() => {
            setInpaintDenoisePopupOpen(false);
            setMaskBlurChanging(!maskBlurPopupOpen);
            setMaskBlurPopupOpen((v) => !v);
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>ブラー</span>
          <span className={valueCls}>{maskBlur}</span>
        </button>
        <button
          type="button"
          aria-label="デノイズ"
          aria-pressed={inpaintDenoisePopupOpen}
          onClick={() => {
            setMaskBlurPopupOpen(false);
            setMaskBlurChanging(false);
            setInpaintDenoisePopupOpen((v) => !v);
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>デノイズ</span>
          <span className={`${valueCls} ${MONO}`}>{inpaintDenoise}</span>
        </button>
      </>
    );
  };

  // The inpaint panel (keim 2026-12-14): 1 row x 4,
  // インペイント / アウトペイント / 顔認識 / 消しゴム,
  // icon + label. Selecting one shows the popup.
  const renderInpaintToolPanel = () => {
    const tools: { id: InpaintFunc; label: string; icon: ReactNode }[] = [
      {
        id: "inpaint",
        label: "インペイント",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 4 5 5L8 21H3v-5Z"/><path d="m13 6 5 5"/></svg>
        ),
      },
      {
        id: "outpaint",
        label: "アウトペイント",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="M9 21H3v-6"/><path d="m3 21 7-7"/></svg>
        ),
      },
      {
        id: "face",
        label: "顔認識",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="10" r="3"/><path d="M7 21c.6-2.4 2.6-4 5-4s4.4 1.6 5 4"/></svg>
        ),
      },
      {
        id: "eraser",
        label: "消しゴム",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>
        ),
      },
    ];
    return (
      <div
        className="grid shrink-0 border-t border-[var(--border)] bg-[var(--surface)]"
        role="group"
        aria-label="AIパネル"
        style={{ gridTemplateColumns: "1fr 1fr 1fr 1fr" }}
      >
        {tools.map((t) => {
          const on = inpaintFunc === t.id;
          return (
            <button
              key={t.id}
              type="button"
              aria-label={`${t.label}機能`}
              aria-pressed={on}
              onClick={() => selectInpaintFunc(t.id)}
              className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
              style={{
                minHeight: "3.25rem",
                backgroundColor: on ? "var(--surface-alt)" : undefined,
                fontWeight: on ? 700 : 400,
              }}
            >
              {t.icon}
              <span className="text-[10px] font-semibold leading-none">
                {t.label}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  const backToEditorButton = renderBackToEditorButton(2.25);
  const inpaintBackToEditorButton = renderBackToEditorButton(3.375);
  // The list pane's back button matches the main pane's
  // size button disc (3.2rem).
  const listBackButton = renderBackToEditorButton(3.2);

  // --- Editor image display ---
  // The Editor pane's image area IS the control surface for the
  // editor_source slot image:
  // - no image set: tapping the area (placeholder included) opens
  //   the file picker (the hidden file input beside this display);
  // - image set: tapping the image body switches to the Inpaint
  //   pane. The mask layer is composited over the image here too
  //   (display only — painting stays in the Inpaint pane), laid
  //   over the image's drawn rectangle exactly like Inpaint's.
  //   While the mode toggle is on the i2i/inpaint side and an
  //   image is set, the whole area is framed with a thick
  //   border (the img2img-family active signal); on the txt2img
  //   side — even with an image set — there is no frame. The
  //   area carries NO clear (×) button and NO upload tap:
  //   detaching and uploading live on the prompt row's source
  //   image area. A tap here only opens the Preview pane.
  // - the image's name plate sits FLUSH against the area's
  //   TOP-LEFT corner (no gap), on a 70%-white translucent
  //   background, in an xxs font, on TWO lines: line 1 is the
  //   file name — "{jobId}-{resultSeed}" (index - seed) for a
  //   generated job image, the original file name for an
  //   upload — and line 2 is the displayed image's own pixel
  //   dimensions as "（{width} x {height}）" — full-width
  //   parentheses, width × height order, half-width spaces
  //   around the x (editorNatural: the displayed image's own
  //   measured size, independent of the img2img source slot).
  //   Display only (pointer-events none), so it never
  //   blocks the area tap.
  // - while an image is shown — a generated job's OR an
  //   upload's — three bordered, rounded square buttons overlap
  //   the image's BOTTOM-RIGHT corner (with gaps between them —
  //   an explicit exception to the seamless-grid look):
  //   download (a DownloadButton fetching the original image
  //   behind the scenes — see the Downloads note at the top of
  //   this file; for a job the original PNG under
  //   "{jobId}-{resultSeed}.png", for an upload the original
  //   blob under its original file name), save (copies the
  //   image into the saved-image area:
  //   via saveJobImage under a "{index}-{seed}" name for a
  //   job, via saveUploadImage under "{index}-0" for an
  //   upload; the assigned name is shown briefly as save
  //   feedback overlaid at the area's bottom-left), and delete
  //   (opens the editor-delete confirmation; a job is deleted
  //   via deleteJobs, an upload record is removed as a set —
  //   record + blobs + host file — via deleteUploadImage, and
  //   either way the next merged-list image loads afterwards).
  //   All stop propagation so their taps never fall through to
  //   the Preview route. (A legacy single-slot upload with no
  //   library record gets the download button only — it has no
  //   record to save from or delete.)
  const editorHasImage = editorSource.kind !== "none" && !!editorSource.displayUrl;
  // The upload-library record behind an upload source, when the
  // slot points at one: the plate / download fall back to its
  // stored name when the view carries no original file name.
  const editorUploadRecord =
    editorSource.kind === "upload" && editorSource.uploadId != null
      ? (uploadImages.find((u) => u.id === editorSource.uploadId) ?? null)
      : null;
  // Line 1 of the name plate (and the upload download's file
  // name): "{jobId}-{resultSeed}" for a job image, the original
  // file name for an upload.
  const editorImageName =
    editorSource.kind === "job"
      ? `${editorSource.jobId}-${editorSource.resultSeed ?? "x"}`
      : editorSource.kind === "upload"
        ? (editorSource.fileName ??
          editorUploadRecord?.fileName ??
          editorUploadRecord?.storedName ??
          "アップロード画像")
        : editorSource.kind === "saved"
          ? (editorSource.fileName ?? "保存画像")
          : "";
  // Size-mismatch dot for the footer size button: the form's
  // selected generation size (width × height) differs from the
  // SOURCE image's own pixel size (maskNatural — the img2img
  // init image sitting in the source area). The generation size
  // matters against the source, so the dot and
  // 「画像サイズをあわせる」 follow the source — NOT the
  // displayed Editor image, whose own size is what the name
  // plate shows (2026-11-23). No source image (or its
  // size not measured yet) — no dot.
  const sizeMismatch =
    sourceImage.kind !== "none" &&
    maskNatural != null &&
    (Number(width) !== maskNatural.w || Number(height) !== maskNatural.h);
  // The two-line name plate (file name on line 1, the image's
  // own "（{width} x {height}）" pixel size on line 2). Shown by
  // the Editor image display only, flush in its top-left corner —
  // the Inpaint pane shows NO name plate (neither the file name
  // nor the size), so its painting surface stays unobstructed.
  const imageNamePlate = (positionCls: string, hideName = false) => {
    // In the process pane (hideName) the plate shows the
    // working size, so outpaint expansion updates it.
    const plateNatural = hideName
      ? drawNatural
        ? panelLogicalSize(panelMask, drawNatural, panelOrigin)
        : null
      : editorNatural;
    if (hideName && !plateNatural) return null;
    // One line (keim 2026-12-16):
    // "file_name [1000x1500 (2:3, 1280p)]" — nearest selectable
    // aspect, pixel value = sqrt(w*h) rounded to the nearest 10.
    let sizeText = "";
    if (plateNatural) {
      const { w, h } = plateNatural;
      const candidates: Array<[string, number]> = [
        ["1:1", 1],
        ["4:5", 4 / 5],
        ["3:4", 3 / 4],
        ["1:√2", 1 / Math.SQRT2],
        ["2:3", 2 / 3],
        ["9:16", 9 / 16],
        ["9:21", 9 / 21],
        ["5:4", 5 / 4],
        ["4:3", 4 / 3],
        ["√2:1", Math.SQRT2],
        ["3:2", 3 / 2],
        ["16:9", 16 / 9],
        ["21:9", 21 / 9],
      ];
      const ratio = w / h;
      const nearest = candidates.reduce((best, c) =>
        Math.abs(Math.log(ratio / c[1])) < Math.abs(Math.log(ratio / best[1])) ? c : best,
      );
      const pixels = Math.round(Math.sqrt(w * h) / 10) * 10;
      sizeText = `[${w}x${h} (${nearest[0]}, ${pixels}p)]`;
    }
    return (
      <div
        className={`pointer-events-none absolute top-0 z-[19] max-w-[90%] px-1.5 py-1 ${positionCls}`}
        style={{ backgroundColor: "rgba(255, 255, 255, 0.7)" }}
      >
        <span className={`block truncate text-[10px] leading-tight ${MONO}`}>
          {hideName ? sizeText : `${editorImageName} ${sizeText}`.trim()}
        </span>
      </div>
    );
  };
  // The Editor mask mirror's drawn rectangle (object-contain
  // letterbox of the mask's natural size inside the measured
  // Editor image area) — same math as the Inpaint pane's maskRect.
  let editorMaskRect: { left: number; top: number; w: number; h: number } | null = null;
  if (editorBox && maskNatural && editorBox.w > 0 && editorBox.h > 0) {
    const aspect = maskNatural.w / maskNatural.h;
    let w = editorBox.w;
    let h = w / aspect;
    if (h > editorBox.h) {
      h = editorBox.h;
      w = h * aspect;
    }
    editorMaskRect = {
      left: (editorBox.w - w) / 2,
      top: (editorBox.h - h) / 2,
      w,
      h,
    };
  }
  // Image-area context menu (keim 2026-12-04): the five
  // function buttons that used to sit on the Editor image
  // area （読み込み / 採用 / ダウンロード / 保存 / 削除）
  // moved into a menu opened by long-pressing the image
  // area (or right-clicking it). The menu position is the
  // press point, in image-area coordinates.
  const [editorImageMenu, setEditorImageMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const editorPressRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    pointerId: number;
    x: number;
    y: number;
  }>({ timer: null, pointerId: -1, x: 0, y: 0 });
  // The click that follows a long-press (the pointer release
  // still produces one) is swallowed once, so it neither
  // navigates nor dismisses the just-opened menu.
  const editorSuppressTapRef = useRef(false);
  // The swallow flag is armed for the click that follows
  // the long-press release — but some browsers never deliver
  // that click at all (on keim's device the first tap after
  // opening, on an item or outside, was dead). The flag
  // therefore expires shortly after the release (see
  // onEditorAreaPointerEnd); a click that IS delivered
  // arrives well within the window.
  const editorReleaseTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const clearMenuReleaseTimer = () => {
    if (editorReleaseTimerRef.current != null) {
      clearTimeout(editorReleaseTimerRef.current);
      editorReleaseTimerRef.current = null;
    }
  };
  // Closing the menu also clears the swallow flag: choosing
  // a menu item must not leave the flag behind to eat the
  // next genuine area tap.
  const closeEditorImageMenu = () => {
    editorSuppressTapRef.current = false;
    clearMenuReleaseTimer();
    setEditorImageMenu(null);
  };
  // True when a click is the release of the long-press that
  // opened the menu. That click must do nothing at all: the
  // menu opened under the still-pressed finger, and after
  // position clamping the finger can be over a menu item —
  // letting the release reach it would fire the item.
  const isMenuOpeningRelease = () => {
    if (!editorSuppressTapRef.current) return false;
    editorSuppressTapRef.current = false;
    clearMenuReleaseTimer();
    return true;
  };
  const cancelEditorPress = () => {
    if (editorPressRef.current.timer != null) {
      clearTimeout(editorPressRef.current.timer);
      editorPressRef.current.timer = null;
    }
  };
  const onEditorAreaPointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (!e.isPrimary) {
      cancelEditorPress();
      return;
    }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    cancelEditorPress();
    editorPressRef.current.pointerId = e.pointerId;
    editorPressRef.current.x = x;
    editorPressRef.current.y = y;
    editorPressRef.current.timer = setTimeout(() => {
      editorPressRef.current.timer = null;
      editorSuppressTapRef.current = true;
      setEditorImageMenu({ x, y });
    }, 500);
  };
  const onEditorAreaPointerMove = (
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    const p = editorPressRef.current;
    if (p.timer == null || e.pointerId !== p.pointerId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - rect.left - p.x;
    const dy = e.clientY - rect.top - p.y;
    if (Math.hypot(dx, dy) > 10) cancelEditorPress();
  };
  const onEditorAreaContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    cancelEditorPress();
    const rect = e.currentTarget.getBoundingClientRect();
    setEditorImageMenu({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    });
  };
  const onEditorAreaPointerEnd = () => {
    cancelEditorPress();
    if (editorSuppressTapRef.current) {
      // The long-press that opened the menu just ended.
      // Arm the swallow flag's expiry: if the release click
      // is delivered it lands within this window and the
      // guards eat it; if it never comes, the flag must not
      // outlive the window and deaden the next real tap.
      clearMenuReleaseTimer();
      editorReleaseTimerRef.current = setTimeout(() => {
        editorReleaseTimerRef.current = null;
        editorSuppressTapRef.current = false;
      }, 120);
    }
  };
  useEffect(() => {
    if (tab !== "editor") closeEditorImageMenu();
  }, [tab]);
  // The area tap target: a transparent full-area button under the
  // overlay buttons. A tap while a parameter popup is open only
  // dismisses it (the general outside-tap rule), never navigates /
  // opens the picker underneath it. The same dismissal applies
  // to the image menu.
  const onEditorAreaTap = () => {
    if (editorSuppressTapRef.current) {
      editorSuppressTapRef.current = false;
      return;
    }
    if (editorImageMenu) {
      closeEditorImageMenu();
      return;
    }
    if (editorPopup != null) {
      setEditorPopup(null);
      return;
    }
    if (editorHasImage) {
      setProcessSource(editorSource);
      switchTab("process");
    }
  };
  // ポジティブプロンプトの読み込み (2026-12-01; the image
  // context menu since 2026-12-04). Loads the selected image's
  // positive prompt into the prompt area as-is — the recorded
  // prompt includes template-derived words, and that is fine.
  // A prompt area that already holds text asks first.
  const [promptLoadConfirm, setPromptLoadConfirm] = useState(false);
  const loadSelectedPrompt = () => {
    const p = editorSource.generationPrompt ?? editorSource.prompt;
    if (!p) return;
    if (prompt.trim() !== "") {
      setPromptLoadConfirm(true);
      return;
    }
    setPrompt(p);
  };
  // The Preview pane's leading button: the image area adopt
  // button's icon and dress, but its click adopts AND moves to
  // the Inpaint pane (see adoptForInpaint).
  const previewAdoptButton = (
    <button
      type="button"
      aria-label="元画像に設定してInpaintへ移動"
      disabled={!editorSel || editorSel.kind === "saved"}
      onClick={(e) => {
        e.stopPropagation();
        adoptForInpaint();
      }}
      className="flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)] disabled:opacity-50"
      style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
        <circle cx="9" cy="9" r="2" />
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
      </svg>
    </button>
  );

  // Save / delete for the image the Editor area shows, shared
  // by the Preview pane's overlay buttons and the Editor's
  // image context menu.
  const saveEditorImage = () => {
    setSaveNotice(null);
    setSaveError(null);
    if (editorSource.kind === "job" && editorSource.jobId != null) {
      saveImage.mutate(editorSource.jobId);
    } else if (editorSource.kind === "upload" && editorSource.uploadId != null) {
      saveUpload.mutate(editorSource.uploadId);
    }
  };
  const askDeleteEditorImage = () => {
    setUploadError(null);
    setShowEditorDeleteConfirm(true);
  };

  // The image area's bottom-right button trio (download / save /
  // delete), shared by the Editor image area and the Preview
  // pane. The Editor passes its adopt button （元画像に採用） as
  // the leading element, left of download; the Preview passes
  // nothing. Self-gating: renders only for a job image or an
  // upload source (a legacy single-slot upload gets the
  // download button only, having no record to save or delete).
  const renderEditorImageButtons = (leading?: ReactNode) => (
  ((editorSource.kind === "job" && editorSource.jobId != null) ||
    editorSource.kind === "upload") && (
    <div className="absolute bottom-2 right-2 z-10 flex gap-2">
      {leading}
      {editorSource.imageUrl && (
        <DownloadButton
          url={editorSource.imageUrl}
          fileName={
            editorSource.kind === "job"
              ? `${editorSource.jobId}-${editorSource.resultSeed ?? "x"}.png`
              : editorImageName
          }
          ariaLabel="画像をダウンロード"
          stopPropagation
          onSettled={reconcileAfterDownload}
          className="flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)] disabled:opacity-50"
          style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 4v11" />
            <path d="M7 11l5 5 5-5" />
            <path d="M4 20h16" />
          </svg>
        </DownloadButton>
      )}
      {((editorSource.kind === "job" && editorSource.jobId != null) ||
        (editorSource.kind === "upload" &&
          editorSource.uploadId != null)) && (
        <>
          <button
            type="button"
            aria-label="画像を保存"
            disabled={saveImage.isPending || saveUpload.isPending}
            onClick={(e) => {
              e.stopPropagation();
              saveEditorImage();
            }}
            className="flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)] disabled:opacity-50"
            style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="この画像を削除"
            onClick={(e) => {
              e.stopPropagation();
              askDeleteEditorImage();
            }}
            className="flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)]"
            style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M4 7h16" />
              <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              <path d="M6.5 7l.8 12.2A1 1 0 0 0 8.3 20h7.4a1 1 0 0 0 1-0.8L17.5 7" />
              <path d="M10 11v5" />
              <path d="M14 11v5" />
            </svg>
          </button>
        </>
      )}
    </div>
  )
  );

  // --- Preview pane ---
  // The Preview pane shows the same editor-source image as the
  // Editor, full-screen like the Inpaint pane. The position of
  // the shown image within the merged list (newest first — the
  // Editor side column's order, and the pane's own thumbnail
  // strip's: left = newest) drives the left/right eighth-tap
  // navigation: a tap in the image's left eighth moves to the
  // item on its left in the list, the right eighth to its right.
  const previewIndex = mergedPreview.findIndex((item) =>
    item.kind === "job"
      ? editorSource.kind === "job" && editorSource.jobId === item.job.id
      : editorSource.kind === "upload" &&
        editorSource.uploadId != null &&
        editorSource.uploadId === item.upload.id,
  );
  // Preview navigation is a plain Editor-slot change: like
  // every image selection it never switches the generation
  // mode toggle (the pane is a viewer; the mode stays the
  // Editor's concern), so it calls the bare mutations.
  function goToPreviewItem(item: MergedPreviewItem) {
    setUploadError(null);
    if (item.kind === "job") {
      setEditorFromJobId(item.job.id);
    } else {
      setEditorFromUploadId(item.upload.id);
    }
  }
  const previewStripRef = useRef<HTMLDivElement | null>(null);
  // Keep the strip's current thumbnail in view as the preview
  // moves (eighth-tap navigation, thumbnail taps, delete-next
  // loads).
  useEffect(() => {
    if (tab !== "preview") return;
    previewStripRef.current
      ?.querySelector('[data-current="true"]')
      ?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [tab, previewIndex, editorSourceIdentity]);
  // The pane has nothing to show once the source is gone (the
  // last image deleted, or the slot cleared elsewhere): fall
  // back to the Editor hub.
  useEffect(() => {
    if (tab === "preview" && editorSource.kind === "none") {
      setTab("editor");
    }
  }, [tab, editorSource.kind]);

  // --- Source image area (Editor, img2img side only) ---
  // The right half of the prompt row while the mode toggle is on
  // the img2img(inpaint) side: shows the conversion source (the
  // shared editor slot image) with the painted mask laid over
  // it. The mask canvas is a replaced element, so object-fit:
  // contain letterboxes its bitmap exactly like the image under
  // it (the mask bitmap shares the image's natural size) — no
  // measured rect needed here. Tapping the image opens the
  // Inpaint pane; with no image set, tapping opens the file
  // picker (this area is the Editor's only upload entry point).
  // The round × at the top-right detaches the source image and
  // returns the mode to txt2img (switchToTxt2imgSide), so this
  // area closes with the detach.
  // Resize-mode preview (keim 2026-12-16): when the source and
  // generation aspects differ, Cover/Latent show the source
  // distorted to the generation aspect, Crop dashes the region
  // that survives the crop, Contain dashes the letterbox frame
  // that will contain the source.
  const sourcePreview = (() => {
    if (!sourceAreaSize || !maskNatural || sourceImage.kind === "none") return null;
    const gw = Number(width);
    const gh = Number(height);
    if (!(gw > 0) || !(gh > 0)) return null;
    const ga = gw / gh;
    const sa = maskNatural.w / maskNatural.h;
    if (Math.abs(ga - sa) < 0.001) return null;
    const { w: cw, h: ch } = sourceAreaSize;
    const fit = (aspect: number, bw: number, bh: number) => {
      const w = Math.min(bw, bh * aspect);
      const h = w / aspect;
      return { x: (bw - w) / 2, y: (bh - h) / 2, w, h };
    };
    const frame = fit(ga, cw, ch);
    if (resizeMode === 0 || resizeMode === 3) {
      return { img: frame, dash: null, fill: true };
    }
    if (resizeMode === 1) {
      const img = fit(sa, cw, ch);
      const dash =
        ga > sa
          ? { x: img.x, y: img.y + (img.h - img.w / ga) / 2, w: img.w, h: img.w / ga }
          : { x: img.x + (img.w - img.h * ga) / 2, y: img.y, w: img.h * ga, h: img.h };
      return { img, dash, fill: false };
    }
    const inner = fit(sa, frame.w, frame.h);
    return {
      img: { x: frame.x + inner.x, y: frame.y + inner.y, w: inner.w, h: inner.h },
      dash: frame,
      fill: false,
    };
  })();
  const sourceImageArea = (
    <div
      ref={sourceAreaRef}
      className="relative min-h-0 min-w-0 border bg-[var(--surface-alt)]"
      style={{
        borderColor: sourceDragOver
          ? "var(--accent)"
          : "var(--border)",
        borderWidth: sourceDragOver ? 2 : 1,
      }}
      aria-label="元画像エリア"
      data-source-drag-over={sourceDragOver || undefined}
      onDragOver={(e) => {
        // Accept a file drop while the area is in its empty
        // upload-accepting state (keim 2026-12-11). Always
        // preventDefault so a stray drop never navigates
        // the page to the file.
        e.preventDefault();
        if (sourceImage.kind === "none") setSourceDragOver(true);
      }}
      onDragLeave={() => setSourceDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setSourceDragOver(false);
        if (sourceImage.kind !== "none") return;
        const file = e.dataTransfer.files?.[0] ?? null;
        if (file) void onEditorImageChange(file);
      }}
    >
      {sourceImage.kind !== "none" && sourceImage.displayUrl ? (
        <>
          <img
            src={sourceImage.displayUrl}
            alt="変換元画像"
            className="absolute"
            style={
              sourcePreview
                ? {
                    left: sourcePreview.img.x,
                    top: sourcePreview.img.y,
                    width: sourcePreview.img.w,
                    height: sourcePreview.img.h,
                    objectFit: "fill",
                  }
                : { inset: 0, width: "100%", height: "100%", objectFit: "contain" }
            }
          />
          {maskNatural && (
            <canvas
              ref={sourceMaskDisplayRef}
              aria-hidden="true"
              width={maskNatural.w}
              height={maskNatural.h}
              className="pointer-events-none absolute"
              style={
                sourcePreview
                  ? {
                      left: sourcePreview.img.x,
                      top: sourcePreview.img.y,
                      width: sourcePreview.img.w,
                      height: sourcePreview.img.h,
                      objectFit: "fill",
                      opacity: 0.5,
                    }
                  : { inset: 0, width: "100%", height: "100%", objectFit: "contain", opacity: 0.5 }
              }
            />
          )}
          {sourcePreview?.dash && (
            <svg
              aria-hidden="true"
              data-source-resize-dash="true"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <rect
                x={sourcePreview.dash.x}
                y={sourcePreview.dash.y}
                width={sourcePreview.dash.w}
                height={sourcePreview.dash.h}
                fill="none"
                stroke="#fff"
                strokeWidth="2"
                strokeDasharray="6 6"
              />
              <rect
                x={sourcePreview.dash.x}
                y={sourcePreview.dash.y}
                width={sourcePreview.dash.w}
                height={sourcePreview.dash.h}
                fill="none"
                stroke="#000"
                strokeWidth="1"
                strokeDasharray="6 6"
                strokeDashoffset="6"
              />
            </svg>
          )}
          <button
            type="button"
            aria-label="Inpaintペインへ移動"
            onClick={() => switchTab("inpaint")}
            className="absolute inset-0 cursor-pointer bg-transparent"
            style={{ minHeight: 0 }}
          />
        </>
      ) : (
        <>
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
            {/* While the area accepts an upload (its empty
                state — the Editor's only upload entry point)
                the upload icon shows big, so the affordance
                reads at a glance (keim 2026-12-04). */}
            <svg
              data-source-upload-icon="true"
              width="48"
              height="48"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="text-[var(--dim)]"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <path d="m17 8-5-5-5 5" />
              <path d="M12 3v12" />
            </svg>
            <span className="px-2 text-center text-xs text-[var(--dim)]">
              {uploadImage.isPending
                ? "アップロード中…"
                : "元画像がありません。タップでアップロードできます。"}
            </span>
          </div>
          <button
            type="button"
            aria-label="元画像をアップロード"
            onClick={() => editorFileInputRef.current?.click()}
            className="absolute inset-0 cursor-pointer bg-transparent"
            style={{ minHeight: 0 }}
          />
        </>
      )}
      {uploadError && (
        <p
          role="alert"
          className="absolute bottom-1 left-1 right-1 border border-[var(--err)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--err)]"
        >
          {uploadError}
        </p>
      )}
    </div>
  );

  const editorImgLoading =
    !!editorSource.displayUrl && editorImgLoadedUrl !== editorSource.displayUrl;

  const sharedImageDisplay = (
    <div
      ref={editorBoxRef}
      onClick={() => {
        // The click that follows a long-press is addressed
        // to the common ancestor of its pointer-down target
        // (the area button) and its pointer-up target (the
        // just-opened menu) — this container. Consume the
        // menu's swallow flag here, in the bubble phase:
        // item clicks pass through earlier (they are deeper)
        // and are never eaten, while the release click
        // itself ends here.
        isMenuOpeningRelease();
      }}
      className="relative min-h-0 min-w-0 flex-1"
      style={{
        border:
          editorHasImage &&
          img2imgChecked &&
          editorSourceIdentity === sourceIdentity
            ? "4px solid var(--accent)"
            : "4px solid transparent",
      }}
    >
      {editorSource.kind !== "none" && editorSource.displayUrl ? (
        <>
          <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
            <img
              src={editorSource.displayUrl}
              alt="現在の画像"
              className="h-full w-full object-contain"
              onLoad={() => setEditorImgLoadedUrl(editorSource.displayUrl)}
              onError={() => setEditorImgLoadedUrl(editorSource.displayUrl)}
            />
          </div>
          <button
            type="button"
            aria-label="画像加工を開く"
            onClick={onEditorAreaTap}
            onPointerDown={onEditorAreaPointerDown}
            onPointerMove={onEditorAreaPointerMove}
            onPointerUp={onEditorAreaPointerEnd}
            onPointerCancel={onEditorAreaPointerEnd}
            onContextMenu={onEditorAreaContextMenu}
            className="absolute inset-0 cursor-pointer bg-transparent"
            style={{ minHeight: 0, WebkitTouchCallout: "none" }}
          />
          {editorImgLoading && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
              <span
                role="status"
                aria-label="画像を読み込み中"
                className="flex items-center justify-center rounded-full bg-[var(--surface)] text-[var(--text)] shadow-md"
                style={{ width: "3rem", height: "3rem" }}
              >
                <svg
                  className="animate-spin"
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-6.22-8.56" />
                </svg>
              </span>
            </div>
          )}
          {editorMaskRect &&
            maskNatural &&
            editorSourceIdentity === sourceIdentity && (
            <canvas
              ref={editorMaskDisplayRef}
              data-editor-mask-canvas="true"
              aria-hidden="true"
              width={maskNatural.w}
              height={maskNatural.h}
              className="pointer-events-none absolute"
              style={{
                left: editorMaskRect.left,
                top: editorMaskRect.top,
                width: editorMaskRect.w,
                height: editorMaskRect.h,
                opacity: 0.5,
              }}
            />
          )}
          {imageNamePlate("left-0")}
          {editorImageMenu &&
            ((editorSource.kind === "job" && editorSource.jobId != null) ||
              editorSource.kind === "upload") &&
            (() => {
              const canSaveDelete =
                (editorSource.kind === "job" && editorSource.jobId != null) ||
                (editorSource.kind === "upload" &&
                  editorSource.uploadId != null);
              const itemCount =
                4 + (editorSource.imageUrl ? 1 : 0) + (canSaveDelete ? 2 : 0);
              const menuRowClass =
                "flex w-full items-center gap-3 px-3 py-0 text-left text-sm disabled:opacity-50";
              const menuRowStyle = { minHeight: "2.75rem" } as const;
              return (
                <>
                {/* The menu is modal (keim 2026-12-04): a
                    full-screen backdrop takes every tap while
                    it is open, and a tap anywhere closes it
                    (and does nothing else). Closing runs on
                    the click, not the pointer-down, so the
                    click cannot retarget to whatever renders
                    underneath once the menu unmounts. */}
                <div
                  data-editor-image-menu-backdrop="true"
                  aria-hidden="true"
                  className="fixed inset-0 z-20"
                  onClick={() => {
                    if (isMenuOpeningRelease()) return;
                    closeEditorImageMenu();
                  }}
                  onContextMenu={(e) => e.preventDefault()}
                />
                <div
                  data-editor-image-menu="true"
                  role="menu"
                  aria-label="画像メニュー"
                  onClickCapture={(e) => {
                    // The long-press release click stops
                    // here, before it can reach a menu item.
                    if (isMenuOpeningRelease()) {
                      e.stopPropagation();
                      e.preventDefault();
                    }
                  }}
                  onClick={(e) => {
                    // A tap on the card itself (padding /
                    // gaps between items) also just closes.
                    if (e.target === e.currentTarget) {
                      closeEditorImageMenu();
                    }
                  }}
                  className="absolute z-30 flex flex-col border border-[var(--border)] bg-[var(--surface)] py-1 shadow-lg"
                  style={{
                    width: "13rem",
                    // The menu opens under the still-pressed
                    // finger; without this the long-press goes
                    // on to select the menu's text (keim
                    // 2026-12-04).
                    userSelect: "none",
                    WebkitUserSelect: "none",
                    WebkitTouchCallout: "none",
                    left: `max(0.25rem, min(${editorImageMenu.x}px, calc(100% - 13.25rem)))`,
                    top: `max(0.25rem, min(${editorImageMenu.y}px, calc(100% - ${itemCount * 44 + 16}px)))`,
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="ポジティブプロンプトを読み込む"
                    disabled={!(editorSource.generationPrompt ?? editorSource.prompt)}
                    onClick={() => {
                      closeEditorImageMenu();
                      loadSelectedPrompt();
                    }}
                    className={menuRowClass}
                    style={menuRowStyle}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                      <path d="M4 6h16" />
                      <path d="M4 12h16" />
                      <path d="M4 18h10" />
                    </svg>
                    <span>プロンプトを読み込む</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="元画像に採用"
                    disabled={!editorSel || editorSel.kind === "saved"}
                    onClick={() => {
                      closeEditorImageMenu();
                      adoptSource();
                    }}
                    className={menuRowClass}
                    style={menuRowStyle}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                    </svg>
                    <span>元画像に採用</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="詳細情報"
                    disabled={!editorSel}
                    onClick={() => {
                      closeEditorImageMenu();
                      if (editorSel) openDetail(editorSel.kind, editorSel.id);
                    }}
                    className={menuRowClass}
                    style={menuRowStyle}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                      <circle cx="12" cy="12" r="10" />
                      <path d="M12 16v-4" />
                      <path d="M12 8h.01" />
                    </svg>
                    <span>詳細情報</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="加工"
                    onClick={() => {
                      closeEditorImageMenu();
                      openProcessForDraw();
                    }}
                    className={menuRowClass}
                    style={menuRowStyle}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                      <path d="m15 5 4 4" />
                    </svg>
                    <span>加工</span>
                  </button>
                  {editorSource.imageUrl && (
                    <DownloadButton
                      url={editorSource.imageUrl}
                      fileName={
                        editorSource.kind === "job"
                          ? `${editorSource.jobId}-${editorSource.resultSeed ?? "x"}.png`
                          : editorImageName
                      }
                      ariaLabel="画像をダウンロード"
                      onSettled={() => {
                        reconcileAfterDownload();
                        closeEditorImageMenu();
                      }}
                      className={menuRowClass}
                      style={{ minHeight: "2.75rem", width: "100%" }}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                        <path d="M12 4v11" />
                        <path d="M7 11l5 5 5-5" />
                        <path d="M4 20h16" />
                      </svg>
                      <span>ダウンロード</span>
                    </DownloadButton>
                  )}
                  {canSaveDelete && (
                    <button
                      type="button"
                      role="menuitem"
                      aria-label="画像を保存"
                      disabled={saveImage.isPending || saveUpload.isPending}
                      onClick={() => {
                        closeEditorImageMenu();
                        saveEditorImage();
                      }}
                      className={menuRowClass}
                      style={menuRowStyle}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                      </svg>
                      <span>アーカイブ</span>
                    </button>
                  )}
                  {canSaveDelete && (
                    <button
                      type="button"
                      role="menuitem"
                      aria-label="この画像を削除"
                      onClick={() => {
                        closeEditorImageMenu();
                        askDeleteEditorImage();
                      }}
                      className={menuRowClass}
                      style={menuRowStyle}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                        <path d="M4 7h16" />
                        <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                        <path d="M6.5 7l.8 12.2A1 1 0 0 0 8.3 20h7.4a1 1 0 0 0 1-0.8L17.5 7" />
                        <path d="M10 11v5" />
                        <path d="M14 11v5" />
                      </svg>
                      <span>削除</span>
                    </button>
                  )}
                </div>
                </>
              );
            })()}
          {/* Float buttons, restored by keim (2026-12-04):
              adopt at the bottom-left, save / delete at the
              bottom-right (the context menu keeps all five
              functions as well). While the displayed image
              is the img2img source — the same condition as
              the image area's frame — the adopt button is
              inverted, and tapping it then detaches the
              source instead of adopting. */}
          {((editorSource.kind === "job" && editorSource.jobId != null) ||
            editorSource.kind === "upload") &&
            (() => {
              const adopted =
                img2imgChecked &&
                editorSourceIdentity === sourceIdentity;
              const canSaveDelete =
                (editorSource.kind === "job" && editorSource.jobId != null) ||
                (editorSource.kind === "upload" &&
                  editorSource.uploadId != null);
              const floatBtnClass =
                "flex items-center justify-center border rounded-[var(--radius)] disabled:opacity-50";
              const floatBtnStyle = {
                width: "2.7rem",
                height: "2.7rem",
                minHeight: "2.7rem",
              } as const;
              return (
                <>
                  <button
                    type="button"
                    aria-label={adopted ? "元画像の採用を解除" : "元画像に採用"}
                    aria-pressed={adopted}
                    data-editor-adopt-button="true"
                    data-adopted={adopted ? "true" : "false"}
                    disabled={
                      !adopted && (!editorSel || editorSel.kind === "saved")
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      if (adopted) switchToTxt2imgSide();
                      else adoptSource();
                    }}
                    className={`absolute bottom-2 left-2 z-10 ${floatBtnClass}`}
                    style={{
                      ...floatBtnStyle,
                      ...(adopted
                        ? {
                            backgroundColor: "var(--text)",
                            color: "var(--surface)",
                            borderColor: "var(--text)",
                          }
                        : {
                            backgroundColor: "var(--surface)",
                            color: "var(--text)",
                            borderColor: "var(--border)",
                          }),
                    }}
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
                      <circle cx="9" cy="9" r="2" />
                      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                    </svg>
                  </button>
                  {canSaveDelete && (
                    <div className="absolute bottom-2 right-2 z-10 flex gap-2">
                      <button
                        type="button"
                        aria-label="加工"
                        onClick={(e) => {
                          e.stopPropagation();
                          openProcessForDraw();
                        }}
                        className={`${floatBtnClass} border-[var(--border)] bg-[var(--surface)] text-[var(--text)]`}
                        style={floatBtnStyle}
                      >
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                          <path d="m15 5 4 4" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        aria-label="画像を保存"
                        disabled={saveImage.isPending || saveUpload.isPending}
                        onClick={(e) => {
                          e.stopPropagation();
                          saveEditorImage();
                        }}
                        className={`${floatBtnClass} border-[var(--border)] bg-[var(--surface)] text-[var(--text)]`}
                        style={floatBtnStyle}
                      >
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        aria-label="この画像を削除"
                        onClick={(e) => {
                          e.stopPropagation();
                          askDeleteEditorImage();
                        }}
                        className={`${floatBtnClass} border-[var(--border)] bg-[var(--surface)] text-[var(--text)]`}
                        style={floatBtnStyle}
                      >
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4 7h16" />
                          <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                          <path d="M6.5 7l.8 12.2A1 1 0 0 0 8.3 20h7.4a1 1 0 0 0 1-0.8L17.5 7" />
                          <path d="M10 11v5" />
                          <path d="M14 11v5" />
                        </svg>
                      </button>
                    </div>
                  )}
                </>
              );
            })()}
          {/* A saved image on display (keim 2026-12-08): an
              inverted save button at the bottom-right that
              does nothing when tapped — it only signals
              "already saved". */}
          {editorSource.kind === "saved" && (
            <div className="absolute bottom-2 right-2 z-10 flex gap-2">
              <button
                type="button"
                aria-label="加工"
                onClick={(e) => {
                  e.stopPropagation();
                  openProcessForDraw();
                }}
                className="flex items-center justify-center border rounded-[var(--radius)] border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                style={{ width: "2.7rem", height: "2.7rem", minHeight: "2.7rem" }}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  <path d="m15 5 4 4" />
                </svg>
              </button>
              <button
                type="button"
                aria-label="画像を保存"
                data-save-inert="true"
                onClick={(e) => e.stopPropagation()}
                className="flex items-center justify-center border rounded-[var(--radius)]"
                style={{
                  width: "2.7rem",
                  height: "2.7rem",
                  minHeight: "2.7rem",
                  backgroundColor: "var(--text)",
                  color: "var(--surface)",
                  borderColor: "var(--text)",
                }}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
          <span className="px-4 text-center text-sm text-[var(--dim)]">
            画像はまだありません。生成結果や履歴からの転送で表示されます。
          </span>
        </div>
      )}
      {(saveNotice || saveError) && tab === "editor" && (
        <p
          role={saveError ? "alert" : "status"}
          className="absolute bottom-2 left-2 max-w-[calc(100%-12rem)] border bg-[var(--surface)] px-3 py-2 text-sm"
          style={{
            borderColor: saveError ? "var(--err)" : "var(--ok)",
            color: saveError ? "var(--err)" : "var(--ok)",
          }}
        >
          {saveError ?? saveNotice}
        </p>
      )}
    </div>
  );

  // --- Editor generation mode ---
  // The operation panel's mode cell is a TOGGLE between the
  // txt2img side and the img2img(inpaint) side (img2imgChecked).
  // Its label names the selected side: "txt2img", or on the i2i
  // side "inpaint" while the mask has paint and "img2img"
  // otherwise — the mask alone splits those two (see
  // buildJobArgs). The toggle is enabled with no image set:
  // switching to the i2i side reveals the source image area in
  // the prompt row, whose tap uploads the source. Generation
  // with the i2i side selected but no source image set is a
  // form error, not a silent txt2img fallback (// 2026-11-23). The i2i side is shown in the accent fill (the
  // active-family signal, matching the image area's thick frame
  // while a source image is set); the txt2img side stays plain.
  // Automatic switches to the i2i side: uploading, and a user
  // image-list selection (preview-column tap / History pane
  // set). A completed generation's auto-set and the delete-next
  // load never move this. The one automatic switch back to the
  // txt2img side: detaching the source image （元画像を外す）.
  const modeSideLabel = img2imgChecked
    ? maskPainted
      ? "inpaint"
      : "img2img"
    : "txt2img";

  function toggleEditorPopup(name: "model" | "style" | "denoise" | "resize") {
    setEditorPopup((prev) => (prev === name ? null : name));
  }

  // --- Inpaint image display: the SOURCE slot's image (the
  // img2img source), independent of the Editor slot's image.
  // pane, with the mask canvas laid exactly over the image's drawn
  // rectangle (the object-contain letterbox area). Unlike the
  // Editor display it carries NO clear (×) button, NO mode
  // toggle row and NO name plate (the file name and size stay
  // hidden here); it carries the round
  // 「<」 back button at the top-left instead, plus a round trash
  // button at the bottom-right that clears the whole mask. Taps /
  // drags here never navigate panes — the canvas is for mask
  // painting only.
  // The canvas
  // bitmap is the mask's natural size; it renders at 50% opacity
  // so painted areas read as 50% white over the image. While the
  // brush size or blur is being changed, a sample circle is shown
  // at the preview's centre; both values are specified in image
  // pixels, so the circle's on-screen size follows the displayed
  // image size and the pinch zoom.
  const brushDiameter = Number(brushSize) || 100;
  let maskRect: { left: number; top: number; w: number; h: number } | null = null;
  if (inpaintBox && maskNatural && inpaintBox.w > 0 && inpaintBox.h > 0) {
    const aspect = maskNatural.w / maskNatural.h;
    let w = inpaintBox.w;
    let h = w / aspect;
    if (h > inpaintBox.h) {
      h = inpaintBox.h;
      w = h * aspect;
    }
    maskRect = {
      left: (inpaintBox.w - w) / 2,
      top: (inpaintBox.h - h) / 2,
      w,
      h,
    };
  }
  const maskSampleDiameter =
    maskRect && maskNatural
      ? brushDiameter * (maskRect.w / maskNatural.w) * inpaintZoom.scale
      : brushDiameter;
  const blurSampleDiameter =
    maskRect && maskNatural
      ? (Number(maskBlur) || 0) * (maskRect.w / maskNatural.w) * inpaintZoom.scale
      : Number(maskBlur) || 0;
  // The 画像加工 drawing canvas's rectangle: the Editor image's
  // drawn (object-contain) area inside the process image area,
  // computed with the same letterbox math as maskRect.
  let drawRect: { left: number; top: number; w: number; h: number } | null = null;
  // Outpaint centering (keim 2026-12-14): reserve 128px of
  // space on every side for the expansion.
  const outpaintMargin =
    inpaintOpen && inpaintFunc === "outpaint" ? 128 : 0;
  // Logical image size = panel mask bbox (min 512, process
  // pane only); the layer canvases keep source coordinates,
  // mapped into the logical frame by contentRect below.
  const panelBBox = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOrigin)
    : null;
  const panelLogical = drawNatural
    ? panelLogicalSize(panelMask, drawNatural, panelOrigin)
    : null;
  const displayBase = outpaintPreview ?? panelLogical;
  const displayNatural = displayBase
    ? {
        w: displayBase.w + outpaintMargin * 2,
        h: displayBase.h + outpaintMargin * 2,
      }
    : null;
  if (
    panelDisplayAnchor &&
    panelBBox &&
    panelLogical &&
    !outpaintPreview &&
    !outpaintMargin
  ) {
    drawRect = {
      left: panelDisplayAnchor.ox + panelBBox.minX * panelDisplayAnchor.scale,
      top: panelDisplayAnchor.oy + panelBBox.minY * panelDisplayAnchor.scale,
      w: panelLogical.w * panelDisplayAnchor.scale,
      h: panelLogical.h * panelDisplayAnchor.scale,
    };
  } else if (processBox && displayNatural && processBox.w > 0 && processBox.h > 0) {
    const aspect = displayNatural.w / displayNatural.h;
    let w = processBox.w;
    let h = w / aspect;
    if (h > processBox.h) {
      h = processBox.h;
      w = h * aspect;
    }
    drawRect = {
      left: (processBox.w - w) / 2,
      top: (processBox.h - h) / 2,
      w,
      h,
    };
  }
  // Where the current working-size content sits inside
  // drawRect (offset by the outpaint band while its result
  // preview is showing; identical otherwise).
  const contentRect =
    drawRect && drawNatural && displayNatural && (outpaintPreview || outpaintMargin)
      ? {
          left:
            drawRect.left +
            (((outpaintPreview?.dx ?? 0) + outpaintMargin) / displayNatural.w) *
              drawRect.w,
          top:
            drawRect.top +
            (((outpaintPreview?.dy ?? 0) + outpaintMargin) / displayNatural.h) *
              drawRect.h,
          w: (drawNatural.w / displayNatural.w) * drawRect.w,
          h: (drawNatural.h / displayNatural.h) * drawRect.h,
        }
      : panelDisplayAnchor && drawNatural && !outpaintPreview && !outpaintMargin
        ? {
            left: panelDisplayAnchor.ox,
            top: panelDisplayAnchor.oy,
            w: panelCapacity.w * panelDisplayAnchor.scale,
            h: panelCapacity.h * panelDisplayAnchor.scale,
          }
        : drawRect && drawNatural && panelBBox && panelLogical
          ? {
              left:
                drawRect.left -
                (panelBBox.minX / panelLogical.w) * drawRect.w,
              top:
                drawRect.top -
                (panelBBox.minY / panelLogical.h) * drawRect.h,
              w: (panelCapacity.w / panelLogical.w) * drawRect.w,
              h: (panelCapacity.h / panelLogical.h) * drawRect.h,
            }
        : (drawRect ?? { left: 0, top: 0, w: 0, h: 0 });
  // Zoom transform origin: the AREA center for every
  // stacked element (keim bug 2026-12-19). The zoom math
  // is focal-around-area-center; with the CSS default
  // (each element's own center), elements whose geometry
  // differs (backdrop vs capacity canvases) scale around
  // different points and drift apart, and a capacity
  // change on mask drop shifted the image on screen.
  const zoomOrigin = (left: number, top: number) =>
    processBox
      ? `${processBox.w / 2 - left}px ${processBox.h / 2 - top}px`
      : undefined;
  const previewRect =
    drawRect && displayNatural && outpaintMargin
      ? {
          left: drawRect.left + (outpaintMargin / displayNatural.w) * drawRect.w,
          top: drawRect.top + (outpaintMargin / displayNatural.h) * drawRect.h,
          w: ((displayNatural.w - outpaintMargin * 2) / displayNatural.w) * drawRect.w,
          h: ((displayNatural.h - outpaintMargin * 2) / displayNatural.h) * drawRect.h,
        }
      : drawRect;
  // The draw brush diameter is specified in image pixels; the
  // sample circle's on-screen size follows the displayed image
  // size and the pinch zoom.
  const drawSampleDiameter =
    drawRect && drawNatural
      ? drawBrush * (drawRect.w / drawNatural.w) * processZoom.scale
      : drawBrush;
  // Whether the active drawing layer is currently shown; its
  // canvases (current + input surface) follow this, while the
  // composites bake hidden inactive layers out at rebuild time.
  const activeLayerVisible =
    drawLayers.find((l) => l.id === activeDrawLayerId)?.visible ?? true;
  // The active layer's blend mode / opacity: the current and
  // input canvases carry them as style (opacity + mix-blend-mode,
  // whose "normal" is canvas's "source-over").
  const activeLayerEntry = drawLayers.find(
    (l) => l.id === activeDrawLayerId,
  );
  const activeBlend = activeLayerEntry?.blend ?? "source-over";
  const activeAlpha = activeLayerEntry?.alpha ?? 100;
  const activeVisible = activeLayerEntry?.visible ?? true;
  const activePainted = activeLayerEntry?.painted ?? false;
  const activeOutline: LayerOutlineEffect = activeLayerEntry?.outline ?? {
    ...DEFAULT_OUTLINE_EFFECT,
    enabled: false,
  };
  const activeBlendStyle = {
    opacity: activeAlpha / 100,
    mixBlendMode: (activeBlend === "source-over"
      ? "normal"
      : activeBlend) as React.CSSProperties["mixBlendMode"],
  };

  // Color-temperature preview: an SVG feColorMatrix with the
  // shared channel gains, referenced from the image's CSS filter
  // while the temperature is non-zero.
  const toneTempGains = temperatureGains(tone.temperature);
  const toneTempMatrix =
    `${toneTempGains.r} 0 0 0 0 0 ${toneTempGains.g} 0 0 0 ` +
    `0 0 ${toneTempGains.b} 0 0 0 0 0 1 0`;

  const inpaintImageDisplay = (
    <div
      ref={(el) => {
        inpaintBoxRef.current = el;
        inpaintZoom.areaRef.current = el;
      }}
      className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {sourceImage.kind !== "none" && sourceImage.displayUrl ? (
        <>
          <div
            {...inpaintZoom.handlers}
            className="absolute inset-0"
            style={{ transform: inpaintZoom.transform, touchAction: "none" }}
          >
          <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
            <img
              src={sourceImage.displayUrl}
              alt="元画像"
              draggable={false}
              className="h-full w-full object-contain"
            />
          </div>
          {maskRect && maskNatural && (
            <canvas
              ref={maskDisplayRef}
              data-mask-canvas="true"
              aria-label="マスク描画エリア"
              width={maskNatural.w}
              height={maskNatural.h}
              onPointerDown={onMaskPointerDown}
              onPointerMove={onMaskPointerMove}
              onPointerUp={onMaskPointerEnd}
              onPointerCancel={onMaskPointerEnd}
              className="absolute"
              style={{
                left: maskRect.left,
                top: maskRect.top,
                width: maskRect.w,
                height: maskRect.h,
                opacity: 0.5,
                touchAction: "none",
                cursor: "crosshair",
              }}
            />
          )}
          </div>
          {(maskBrushChanging || maskBlurChanging) && (
            <div
              aria-hidden="true"
              data-brush-sample="true"
              className="pointer-events-none absolute rounded-full"
              style={{
                left: "50%",
                top: "50%",
                width: maskBlurChanging ? blurSampleDiameter : maskSampleDiameter,
                height: maskBlurChanging ? blurSampleDiameter : maskSampleDiameter,
                transform: "translate(-50%, -50%)",
                backgroundColor: "rgba(255, 255, 255, 0.5)",
                border: "2px solid var(--accent2)",
              }}
            />
          )}
        </>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
          <span className="px-4 text-center text-sm text-[var(--dim)]">
            画像はまだありません。Editor で画像を設定してください。
          </span>
        </div>
      )}
      {/* Round 「<」 back button (top-right, like the process
          pane): returns to the Editor hub. Shown whether or
          not an image is set, and painted above the mask
          canvas. */}
      <div className="absolute right-2 top-2 z-10">{inpaintBackToEditorButton}</div>
      {/* Round trash button (bottom-right): clears the whole mask
          back to fully transparent in one tap, with no
          confirmation. Shown only while an image is set (there is
          no mask without one), painted above the mask canvas.
          Rendered at 1.5× the standard round-button size (disc
          and glyph), like this pane's back button. */}
      {sourceImage.kind !== "none" && sourceImage.displayUrl && (
        <button
          type="button"
          aria-label="マスクを全削除"
          onClick={clearMask}
          className="absolute bottom-2 right-2 z-10 flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
          style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
        >
          <svg
            width="27"
            height="27"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 7h16" />
            <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            <path d="M6.5 7l.8 12.2A1 1 0 0 0 8.3 20h7.4a1 1 0 0 0 1-0.8L17.5 7" />
            <path d="M10 11v5" />
            <path d="M14 11v5" />
          </svg>
        </button>
      )}
      {uploadError && tab === "inpaint" && (
        <p
          role="alert"
          className="absolute bottom-2 left-2 right-2 border border-[var(--err)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--err)]"
        >
          {uploadError}
        </p>
      )}
    </div>
  );

  const popupPanelCls =
    "border border-b-0 border-[var(--border)] bg-[var(--surface)] p-3";
  // Vertically compressed variant for the style / denoise slider
  // popups: same panel, tighter padding. These two popups carry no
  // explanation text, no prompt preview and no close button —
  // dismissal is the general outside-tap rule only.
  const popupPanelCompactCls =
    "border border-b-0 border-[var(--border)] bg-[var(--surface)] px-3 py-2";

  // Editor parameter panel popups (open upward from the panel).
  const editorPopupContent = editorPopup === "model" ? (
    <div className={popupPanelCls} role="dialog" aria-label="テンプレート選択">
      <div className="grid gap-1" role="group" aria-label="テンプレート選択">
        {templates.map((t) => (
          <button
            key={t.title}
            type="button"
            aria-pressed={t.title === activeTemplate.title}
            onClick={() => { applyTemplate(t.title); setEditorPopup(null); }}
            className="flex items-baseline justify-between gap-2 border px-2.5 py-2 text-left"
            style={{
              borderColor: "var(--border)",
              ...(t.title === activeTemplate.title
                ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                : { backgroundColor: "var(--surface)" }),
            }}
          >
            <span className="truncate text-sm font-semibold leading-tight">{t.title}</span>
          </button>
        ))}
      </div>
      <p className={`mt-1 truncate text-xs text-[var(--dim)] ${MONO}`}>
        {activeTemplate.model}
      </p>
    </div>
  ) : editorPopup === "style" ? (
    <div className={popupPanelCompactCls} role="dialog" aria-label="調整設定">
      {styleParams.length === 0 ? (
        <p className="text-xs text-[var(--dim)]">
          テンプレートにパラメータがありません。
        </p>
      ) : (
        styleParams.map((p, i) => {
          if (p.kind === "choice") {
            const v = templateValues[p.key];
            return (
              <div key={p.key} className={i > 0 ? "mt-1" : undefined}>
                <div
                  className="flex flex-wrap gap-1"
                  role="group"
                  aria-label={`${p.key} の選択`}
                >
                  {p.options.map((opt) => {
                    const selected = p.multi
                      ? Array.isArray(v) && v.includes(opt)
                      : v === opt;
                    return (
                      <button
                        key={opt}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          markSettingsImmediate();
                          setTemplateValues((prev) => {
                            const cur = prev[p.key];
                            if (p.multi) {
                              const next = new Set(
                                Array.isArray(cur) ? cur : [],
                              );
                              if (next.has(opt)) next.delete(opt);
                              else next.add(opt);
                              return {
                                ...prev,
                                [p.key]: p.options.filter((o) => next.has(o)),
                              };
                            }
                            return { ...prev, [p.key]: cur === opt ? "" : opt };
                          });
                        }}
                        className="px-1.5 py-0.5 text-xs"
                        style={{
                          border: "1px solid var(--border)",
                          ...(selected
                            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                            : { backgroundColor: "var(--surface)" }),
                        }}
                      >
                        {opt}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }
          const rawVal = templateValues[p.label];
          const sliderVal = typeof rawVal === "number" ? rawVal : p.def;
          return (
            <div key={p.label} className={i > 0 ? "mt-1" : undefined}>
              <label
                htmlFor={`style-param-${i}`}
                className="flex items-center justify-between text-xs"
              >
                <span>{p.label}</span>
                <span className={MONO}>
                  {formatTemplateValue(sliderVal, p.step)}
                </span>
              </label>
              <input
                id={`style-param-${i}`}
                aria-label={`${p.label} の値`}
                type="range"
                min={p.min}
                max={p.max}
                step={p.step}
                value={sliderVal}
                onChange={(e) =>
                  setTemplateValues((prev) => ({
                    ...prev,
                    [p.label]: Number(e.target.value),
                  }))
                }
                onBlur={flushSettingsSave}
                className="block h-4 w-full"
              />
            </div>
          );
        })
      )}
    </div>
  ) : editorPopup === "denoise" ? (
    <div className={popupPanelCompactCls} role="dialog" aria-label="デノイズ設定">
      <label htmlFor="denoise-slider" className="flex items-center justify-between text-sm">
        <span>denoise（img2img）</span>
        <span className={MONO}>{editorDenoise}</span>
      </label>
      <div className="relative">
        {DENOISE_TICKS.map((tick) => {
          const frac =
            denoiseStepIndex(String(tick)) / (DENOISE_STEPS.length - 1);
          return (
            <span
              key={tick}
              aria-hidden="true"
              data-denoise-tick={tick}
              className="pointer-events-none absolute top-1/2"
              style={{
                // Thumb center travels inset by its radius (8px)
                // at both ends of the track.
                left: `calc(8px + (100% - 16px) * ${frac})`,
                width: 2,
                height: 12,
                backgroundColor: "#c9c9c9",
                transform: "translate(-50%, -50%)",
              }}
            />
          );
        })}
        <input
          {...FIELD_PROPS.createJob.denoisingStrength}
          id="denoise-slider"
          aria-label="img2img デノイズ値"
          type="range"
          min={0}
          max={DENOISE_STEPS.length - 1}
          step={1}
          value={denoiseStepIndex(editorDenoise)}
          onChange={(e) =>
            setEditorDenoise(String(DENOISE_STEPS[Number(e.target.value)] ?? 0.5))
          }
          onBlur={flushSettingsSave}
          className="relative w-full"
        />
      </div>
    </div>
  ) : editorPopup === "resize" ? (
    <div className={popupPanelCls} role="dialog" aria-label="リサイズ方法選択">
      <div className="flex border border-[var(--border)]" role="group" aria-label="リサイズ方法選択">
        {RESIZE_MODES.map((r, i) => (
          <button
            key={r.value}
            type="button"
            aria-pressed={resizeMode === r.value}
            onClick={() => {
              markSettingsImmediate();
              setResizeMode(r.value);
              setEditorPopup(null);
            }}
            className={`flex-1 px-2 py-2 text-sm font-medium ${resizeMode === r.value ? "" : "bg-[var(--surface)]"}`}
            style={{
              borderLeft: i > 0 ? "1px solid var(--border)" : undefined,
              ...(resizeMode === r.value
                ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                : {}),
            }}
          >
            {r.label}
          </button>
        ))}
      </div>
    </div>
  ) : null;

  // --- detail pane (keim 2026-12-08): one pane for every
  // image kind, the same fields in the same format under a
  // preview image. Reached from the list rows' detail
  // buttons and the Editor context menu; the back button
  // (top-right, the process pane's form) returns to the
  // pane it was opened from. ---
  const formatDetailRef = (ref: string | null | undefined): string | null => {
    if (!ref) return null;
    const m = /^(job|upload|saved):(\d+)$/.exec(ref);
    if (!m) return ref;
    return `${m[1] === "job" ? "履歴" : m[1] === "upload" ? "アップロード" : "保存"} ${m[2]}`;
  };
  type DetailInfo = {
    imageUrl: string | null;
    displayUrl: string | null;
    alt: string;
    fileName: string;
    sizeText: string | null;
    createdAt: string | null;
    idText: string;
    seed: number | null;
    model: string | null;
    mode: string;
    parentText: string | null;
    rootText: string | null;
    prompt: string | null;
    negativePrompt: string | null;
    generationPrompt: string | null;
    extraNegativePrompt: string | null;
  };
  const detailInfo: DetailInfo | null = (() => {
    if (!detailSel) return null;
    if (detailSel.kind === "job") {
      const j = history.find((x) => x.id === detailSel.id);
      if (!j) return null;
      return {
        imageUrl: j.imageUrl,
        displayUrl: j.displayUrl,
        alt: `生成画像 seed ${j.resultSeed ?? ""}`,
        fileName: `${j.id}.png`,
        sizeText: j.width != null && j.height != null ? `${j.width}×${j.height}` : null,
        createdAt: j.createdAt,
        idText: String(j.id),
        seed: j.resultSeed,
        model: j.model,
        mode: j.edited ? "edited" : j.mode === "img2img" && j.hasMask ? "inpaint" : (j.mode ?? "txt2img"),
        parentText: formatDetailRef(j.parentRef),
        rootText: formatDetailRef(j.rootRef),
        prompt: j.prompt,
        negativePrompt: j.negativePrompt,
        generationPrompt: j.generationPrompt,
        extraNegativePrompt: j.extraNegativePrompt,
      };
    }
    if (detailSel.kind === "upload") {
      const u = uploadImages.find((x) => x.id === detailSel.id);
      if (!u) return null;
      return {
        imageUrl: u.imageUrl,
        displayUrl: u.displayUrl,
        alt: `アップロード画像 ${u.fileName ?? u.storedName}`,
        fileName: u.fileName ?? u.storedName,
        sizeText: u.width != null && u.height != null ? `${u.width}×${u.height}` : null,
        createdAt: u.createdAt,
        idText: String(u.id),
        seed: u.resultSeed,
        model: u.model,
        mode: "uploaded",
        parentText: null,
        rootText: `アップロード ${u.id}`,
        prompt: u.prompt,
        negativePrompt: u.negativePrompt,
        generationPrompt: null,
        extraNegativePrompt: null,
      };
    }
    const s = savedImages.find((x) => x.id === detailSel.id);
    if (!s) return null;
    const originJob =
      s.sourceKind === "job" && s.sourceJobId != null
        ? history.find((x) => x.id === s.sourceJobId) ?? null
        : null;
    const originUpload =
      s.sourceKind === "upload" && s.sourceUploadId != null
        ? uploadImages.find((x) => x.id === s.sourceUploadId) ?? null
        : null;
    return {
      imageUrl: s.imageUrl,
      displayUrl: s.displayUrl,
      alt: `保存画像 ${s.name}`,
      fileName: `${s.name}.${s.fileExt}`,
      sizeText:
        s.width != null && s.height != null
          ? `${s.width}×${s.height}`
          : originJob?.width != null && originJob?.height != null
            ? `${originJob.width}×${originJob.height}`
            : originUpload?.width != null && originUpload?.height != null
              ? `${originUpload.width}×${originUpload.height}`
              : null,
      createdAt: s.createdAt,
      idText: String(s.id),
      seed: s.seed,
      model: s.model ?? (originJob ? originJob.model : (originUpload?.model ?? null)),
      mode: originJob
        ? originJob.edited
          ? "edited"
          : originJob.mode === "img2img" && originJob.hasMask
            ? "inpaint"
            : (originJob.mode ?? "txt2img")
        : originUpload
          ? "uploaded"
          : s.sourceKind === "upload"
            ? "uploaded"
            : s.mode
              ? s.edited
                ? "edited"
                : s.mode === "img2img" && s.hasMask
                  ? "inpaint"
                  : s.mode
              : "—",
      parentText:
        s.sourceKind === "job" && s.sourceJobId != null
          ? `履歴 ${s.sourceJobId}`
          : s.sourceKind === "upload" && s.sourceUploadId != null
            ? `アップロード ${s.sourceUploadId}`
            : null,
      rootText: originJob
        ? formatDetailRef(originJob.rootRef)
        : originUpload
          ? `アップロード ${originUpload.id}`
          : `保存 ${s.id}`,
      prompt: s.prompt ?? originJob?.prompt ?? originUpload?.prompt ?? null,
      negativePrompt: s.negativePrompt ?? originJob?.negativePrompt ?? originUpload?.negativePrompt ?? null,
      generationPrompt: s.generationPrompt ?? originJob?.generationPrompt ?? null,
      extraNegativePrompt: s.extraNegativePrompt ?? originJob?.extraNegativePrompt ?? null,
    };
  })();
  const openDetail = (kind: "job" | "upload" | "saved", id: number) => {
    detailSelRef.current = { kind, id };
    setDetailSel({ kind, id });
    switchTab("detail");
  };
  // Clipboard copy for the detail pane's prompt fields:
  // the async clipboard API where available, with a
  // temporary-textarea fallback for plain-http origins.
  const copyDetailText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to the legacy path
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  };
  const detailPromptField = (
    label: string,
    copyLabel: string,
    value: string | null,
  ) => (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-sm text-[var(--dim)]">{label}</span>
        <button
          type="button"
          aria-label={copyLabel}
          disabled={!value}
          onClick={() => void copyDetailText(value ?? "")}
          className="flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] disabled:opacity-50"
          style={{ width: "2rem", height: "2rem", minHeight: "2rem" }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="12" height="12" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </button>
      </div>
      <textarea
        readOnly
        aria-label={label}
        value={value || "—"}
        className={`mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm ${MONO}`}
        style={{ height: "6rem" }}
      />
    </div>
  );
  const detailPane = detailInfo && (
    <section aria-label="画像の詳細" className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <div className="relative">
          {detailInfo.displayUrl ?? detailInfo.imageUrl ? (
            <img
              src={detailInfo.displayUrl ?? detailInfo.imageUrl ?? undefined}
              alt={detailInfo.alt}
              className="block w-full"
            />
          ) : (
            <div className="flex h-48 items-center justify-center bg-[var(--surface-alt)] text-sm text-[var(--dim)]">
              画像なし
            </div>
          )}
          <button
            type="button"
            aria-label="戻る"
            onClick={() => window.history.back()}
            className="absolute right-2 top-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
            style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </div>
        <dl className={`space-y-0.5 px-3 pt-3 pb-1 text-sm ${MONO}`}>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">ファイル名</dt><dd className="break-all">{detailInfo.fileName}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">サイズ</dt><dd>{detailInfo.sizeText ?? "—"}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">登録時刻</dt><dd>{detailInfo.createdAt ? fmtTime(detailInfo.createdAt) : "—"}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">jobid</dt><dd>{detailInfo.idText}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">seed</dt><dd>{detailInfo.seed ?? "—"}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">モデル</dt><dd className="break-all">{detailInfo.model ?? "—"}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">モード</dt><dd>{detailInfo.mode}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">元データ</dt><dd>{detailInfo.parentText ?? "—"}</dd></div>
          <div className="flex gap-2"><dt className="w-24 shrink-0 text-[var(--dim)]">ルート</dt><dd>{detailInfo.rootText ?? "—"}</dd></div>
        </dl>
        <div className="space-y-3 px-3 pb-3">
          {detailPromptField("生成プロンプト", "生成プロンプトをコピー", detailInfo.generationPrompt)}
          {detailPromptField("ポジティブプロンプト", "ポジティブプロンプトをコピー", detailInfo.prompt)}
          {detailPromptField("ネガティブプロンプト", "ネガティブプロンプトをコピー", detailInfo.negativePrompt)}
          {detailPromptField("追加ネガティブプロンプト", "追加ネガティブプロンプトをコピー", detailInfo.extraNegativePrompt)}
        </div>
      </div>
    </section>
  );

  return (
    <div
      className="grid overflow-hidden bg-[var(--bg)] text-[var(--text)]"
      style={{
        overflow: "hidden",
        gridTemplateRows: "1fr auto",
        // Pin the single column to the container width: without this,
        // a row whose min-content is wider than the viewport (e.g. the
        // active-job banner's long prompt text) stretches the column
        // past the screen edge and pushes right-side controls off it.
        gridTemplateColumns: "minmax(0, 1fr)",
        // Pin the root to the viewport with position: fixed so it is
        // fully detached from the host page's document flow: earlier
        // fixes (height compensation against the shell wrapper's
        // padding, overflow: hidden on this root) still left the page
        // scrollable on phones with the host shell's background
        // (#f4f7fb) visible outside the pane area, which points at
        // the scroll happening on the host side. A fixed root
        // cannot be scrolled by the host document, and
        // overscroll-behavior: none breaks scroll chaining so
        // gestures at the edge of an internal scroll region
        // (history list, parameters pane) do not propagate
        // outward. Top stays at the shell's header reserve; bottom
        // reaches the very bottom of the viewport so the footer
        // generate row paints to the screen edge — the footer
        // keeps its own env(safe-area-inset-bottom) padding so
        // the buttons stay clear of the home indicator.
        position: "fixed",
        top: "var(--header-height, 0px)",
        right: 0,
        bottom: 0,
        left: 0,
        overscrollBehavior: "none",
      }}
    >
      {IS_MOCK_BUILD && MOCK_BADGE_LABEL && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed left-1/2 top-1 z-[100] -translate-x-1/2 whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-bold"
          style={{ backgroundColor: "var(--err)", color: "#fff" }}
        >
          {MOCK_BADGE_LABEL}
        </div>
      )}
      <main className="min-h-0 min-w-0">
        {/* ============ Editor pane (formerly Prompt): rows =
            text area / image area / parameter panel. The text
            area and the image area share the height 3:7 in the
            default view. The text area is a single cell (1x1):
            the prompt textarea fills it entirely (the former
            left operation panel is abolished). While the
            prompt is focused, the image area and the parameter
            panel are hidden and the prompt auxiliary panel
            (3 rows x 6 cols: word candidates / word operations /
            定型文・Undo・Redo・全選択 + 2 blank cells) shows instead;
            defocus — or the software keyboard closing while the
            textarea is still focused (viewport-height detection,
            see the keyboard-close watcher near promptRef) —
            returns to the default view.
            Auxiliary-panel buttons preventDefault on mousedown
            so operating them never blurs the prompt (see the
            panel markup). ============ */}
        {tab === "editor" && (
          <section
            aria-label="Editor"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows: "calc(100vw / 3) 1fr auto",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            {/* --- text area: prompt textarea (1x1). On the
                img2img(inpaint) side (and not while the prompt
                is focused) the row splits in half: the right
                half is the source image area. --- */}
            <div
              className="grid min-h-0 px-3 py-1.5"
              style={{
                gridTemplateColumns: img2imgChecked
                  ? "minmax(0, 1fr) minmax(0, 2fr)"
                  : "minmax(0, 1fr)",
                gap: img2imgChecked ? "0.5rem" : undefined,
              }}
            >
              {img2imgChecked && sourceImageArea}
              {/* The prompt itself is edited in the text pane
                  (keim 2026-12-11); here it is a button showing
                  the prompt in a small font, as much as fits. */}
              <button
                type="button"
                aria-label="プロンプトを編集"
                onClick={() => {
                  setTextTarget("main");
                  switchTab("text");
                }}
                className="h-full w-full min-w-0 overflow-hidden whitespace-pre-wrap border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-left align-top text-xs leading-snug text-[var(--text)]"
                style={{ borderRadius: "var(--radius)" }}
              >
                {prompt.trim() !== "" ? (
                  prompt
                ) : (
                  <span className="text-[var(--dim)]">
                    例: Mizuki Seira, adult woman, street dance, stage, smile
                  </span>
                )}
              </button>
            </div>

            {/* --- auxiliary panel (focused only): 3 rows x 6 cols
                (word candidates / word operations / 定型文・
                Undo・Redo・全選択 + 2 blank cells). --- */}

            {/* --- image row (default view only): split 5:1 into
                the image display area and the history panel. The
                display area itself is the control surface (see
                sharedImageDisplay) — a tap switches to the
                Preview pane while an image is set and does
                nothing otherwise (uploading lives on the prompt
                row's source image area). The file input carries
                type="file" ONLY and deliberately NO accept
                attribute: an accept filter changes which picker
                UI mobile browsers present.
                The history panel (right, width ratio 1) stacks
                the merged preview list vertically, newest first:
                past generations' previews and upload-library
                thumbnails interleaved by time (saved images are
                not mixed in), each square with cover fit; only
                that preview column scrolls. Upload thumbnails
                carry a small 「↑ UP」 chip in their corner so
                they can be told apart from outputs. Tapping a
                preview of either kind sets that image as the
                Editor's current image (the same editor_source
                setting as 「Editorへ転送」, no pane move) and
                switches the generation mode to the i2i/inpaint
                side. The History button pinned at the panel's
                bottom opens the History pane. --- */}
            <div
              className="grid min-h-0 min-w-0 border-t border-[var(--border)]"
              style={{ gridTemplateColumns: "5fr 1fr" }}
            >
              <div className="flex min-h-0 min-w-0 flex-col">
                {sharedImageDisplay}
                <input
                  ref={editorFileInputRef}
                  id="editor-image"
                  type="file"
                  aria-label="画像をアップロード"
                  className="sr-only"
                  style={{ minHeight: 0, height: "1px", width: "1px", margin: 0, padding: 0 }}
                  onChange={(e) => {
                    void onEditorImageChange(e.target.files?.[0] ?? null);
                    e.target.value = "";
                  }}
                />
              </div>
              <div
                className="flex min-h-0 min-w-0 flex-col border-l border-[var(--border)] bg-[var(--surface)]"
                role="group"
                aria-label="履歴パネル"
              >
                <div
                  className="min-h-0 flex-1 overflow-y-auto"
                  style={{ userSelect: "none", WebkitTouchCallout: "none" }}
                  onPointerDown={(e) => {
                    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
                    cancelSideLongPress();
                    sideLongPressStartRef.current = { x: e.clientX, y: e.clientY };
                    const pressLabel = (e.target as HTMLElement)
                      .closest("button")
                      ?.getAttribute("aria-label");
                    sideLongPressKindRef.current =
                      pressLabel?.startsWith("履歴 ")
                        ? "job"
                        : pressLabel?.startsWith("アップロード")
                          ? "upload"
                          : null;
                    sideLongPressTimerRef.current = window.setTimeout(() => {
                      sideLongPressTimerRef.current = null;
                      sideLongPressFiredRef.current = true;
                      window.setTimeout(() => {
                        sideLongPressFiredRef.current = false;
                      }, 800);
                      suppressPointerUpRef.current = true;
                      window.setTimeout(() => {
                        suppressPointerUpRef.current = false;
                      }, 1500);
                      if (sideLongPressKindRef.current === "job") {
                        setListGroup(null);
                        setHistoryTab("output");
                      } else if (sideLongPressKindRef.current === "upload") {
                        setListGroup(null);
                        setHistoryTab("uploads");
                      }
                      switchTab("history");
                    }, 500);
                  }}
                  onPointerMove={(e) => {
                    const st = sideLongPressStartRef.current;
                    if (st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 10) {
                      cancelSideLongPress();
                    }
                  }}
                  onPointerUp={cancelSideLongPress}
                  onPointerCancel={cancelSideLongPress}
                  onClickCapture={(e) => {
                    if (sideLongPressFiredRef.current) {
                      e.preventDefault();
                      e.stopPropagation();
                      sideLongPressFiredRef.current = false;
                    }
                  }}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  {mergedPreview.map((item) => {
                    if (item.kind === "upload") {
                      const u = item.upload;
                      const selectedUploadThumb =
                        editorSource.kind === "upload" &&
                        editorSource.uploadId === u.id;
                      return (
                        <button
                          key={`upload-${u.id}`}
                          type="button"
                          aria-label={`アップロード画像 ${u.fileName ?? u.storedName} を Editor に設定`}
                          onClick={() => setSourceFromUploadPreview(u)}
                          className="relative block aspect-square w-full overflow-hidden p-0"
                          style={{
                            minHeight: 0,
                            borderBottom: "1px solid var(--border)",
                            ...(selectedUploadThumb
                              ? { outline: "2px solid var(--accent2)", outlineOffset: "-2px" }
                              : {}),
                          }}
                        >
                          {isSourceUpload(u.id) && <SourceLockBadge />}
                        <img
                            src={(u.thumbUrl ?? u.displayUrl ?? u.imageUrl) ?? undefined}
                            loading="lazy"
                            alt=""
                            className="block h-full w-full object-cover"
                          />
                          <span
                            aria-hidden="true"
                            className="absolute bottom-1 left-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[10px] font-semibold leading-tight text-[var(--text)]"
                            style={{ minHeight: "1rem" }}
                          >
                            <svg
                              width="10"
                              height="10"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M12 19V5" />
                              <path d="M5 12l7-7 7 7" />
                            </svg>
                            UP
                          </span>
                        </button>
                      );
                    }
                    const j = item.job;
                    return j.canSendToEditor ? (
                      <button
                        key={`job-${j.id}`}
                        type="button"
                        aria-label={`履歴 ${j.id} の画像を Editor に設定`}
                        onClick={() => setSourceFromPreview(j)}
                        className="relative block aspect-square w-full overflow-hidden p-0"
                        style={{
                          minHeight: 0,
                          borderBottom: "1px solid var(--border)",
                          ...(editorSource.kind === "job" && editorSource.jobId === j.id
                            ? { outline: "2px solid var(--accent2)", outlineOffset: "-2px" }
                            : {}),
                        }}
                      >
                        {isSourceJob(j.id) && <SourceLockBadge />}
                        <img
                          src={(j.thumbUrl ?? j.displayUrl) ?? undefined}
                          loading="lazy"
                          alt=""
                          className="block h-full w-full object-cover"
                        />
                      </button>
                    ) : (
                      <div
                        key={`job-${j.id}`}
                        className="relative aspect-square w-full overflow-hidden"
                        style={{ borderBottom: "1px solid var(--border)" }}
                      >
                        {isSourceJob(j.id) && <SourceLockBadge />}
                        <img
                          src={(j.thumbUrl ?? j.displayUrl) ?? undefined}
                          loading="lazy"
                          alt=""
                          className="block h-full w-full object-cover"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* --- operation panel (default view only): 2 rows x
                4 columns directly above the footer generate row.
                Top row: mode (txt2img / img2img(inpaint) toggle)
                / denoise / resize (Cover / Crop / Contain /
                Latent popup; plain img2img only — inpaint keeps
                its fixed crop) / list (routes to the History
                pane). Bottom row: model / style / blank /
                parameter (routes to the Parameter pane). Popups
                open upward over the image row, as before. --- */}
            <div data-popup-area="true" className="relative shrink-0 border-t border-[var(--border)] bg-[var(--surface)]">
              {editorPopup != null && (
                <div className="absolute inset-x-0 bottom-full z-20">{editorPopupContent}</div>
              )}
              {img2imgChecked && (
                <div
                  className="grid"
                  style={{ gridTemplateColumns: "1fr 4fr 1fr" }}
                >
                  <label
                    htmlFor="denoise-slider"
                    className="flex flex-col items-center justify-center bg-[var(--surface)] px-1"
                    style={{ minHeight: "2.5rem" }}
                  >
                    <span className="text-[10px] leading-tight text-[var(--dim)]">デノイズ</span>
                    <span className={`text-sm font-semibold leading-tight ${MONO}`}>{editorDenoise}</span>
                  </label>
                  <div
                    className="flex flex-col justify-center bg-[var(--surface)] px-3"
                    style={{ minHeight: "2.5rem", borderLeft: "1px solid var(--border)" }}
                  >
                    <div className="relative">
                      {DENOISE_TICKS.map((tick) => {
                        const frac =
                          denoiseStepIndex(String(tick)) / (DENOISE_STEPS.length - 1);
                        return (
                          <span
                            key={tick}
                            aria-hidden="true"
                            data-denoise-tick={tick}
                            className="pointer-events-none absolute top-1/2"
                            style={{
                              left: `calc(8px + (100% - 16px) * ${frac})`,
                              width: 2,
                              height: 12,
                              backgroundColor: "#c9c9c9",
                              transform: "translate(-50%, -50%)",
                            }}
                          />
                        );
                      })}
                      <input
                        {...FIELD_PROPS.createJob.denoisingStrength}
                        id="denoise-slider"
                        aria-label="img2img デノイズ値"
                        type="range"
                        min={0}
                        max={DENOISE_STEPS.length - 1}
                        step={1}
                        value={denoiseStepIndex(editorDenoise)}
                        onChange={(e) =>
                          setEditorDenoise(String(DENOISE_STEPS[Number(e.target.value)] ?? 0.5))
                        }
                        onBlur={flushSettingsSave}
                        className="relative w-full"
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="リサイズ方法選択"
                    aria-haspopup="dialog"
                    aria-expanded={editorPopup === "resize"}
                    onClick={() => toggleEditorPopup("resize")}
                    disabled={maskPainted}
                    className="flex flex-col items-center justify-center bg-[var(--surface)] px-1 py-0 disabled:opacity-40"
                    style={{ minHeight: "2.5rem", borderLeft: "1px solid var(--border)" }}
                  >
                    <span className="text-[10px] leading-tight text-[var(--dim)]">リサイズ</span>
                    <span className="text-sm font-semibold leading-tight">{maskPainted ? "Crop" : RESIZE_MODES[resizeMode]?.label}</span>
                  </button>
                </div>
              )}
              <div
                className="grid"
                role="group"
                aria-label="操作パネル"
                style={{
                  gridTemplateColumns: "2fr 3fr 1fr",
                  borderTop: img2imgChecked ? "1px solid var(--border)" : undefined,
                }}
              >
                <button
                  type="button"
                  aria-label="テンプレート選択"
                  aria-haspopup="dialog"
                  aria-expanded={editorPopup === "model"}
                  onClick={() => toggleEditorPopup("model")}
                  className="flex min-w-0 flex-col items-center justify-center bg-[var(--surface)] px-1 py-0"
                  style={{ minHeight: "2.5rem" }}
                >
                  <span className="text-[10px] leading-tight text-[var(--dim)]">テンプレート</span>
                  <span className="max-w-full truncate text-sm font-semibold leading-tight">{activeTemplate.title}</span>
                </button>
                <button
                  type="button"
                  aria-label="調整設定"
                  aria-haspopup="dialog"
                  aria-expanded={editorPopup === "style"}
                  onClick={() => toggleEditorPopup("style")}
                  className="flex min-w-0 flex-col items-center justify-center bg-[var(--surface)] px-1 py-0"
                  style={{ minHeight: "2.5rem", borderLeft: "1px solid var(--border)" }}
                >
                  <span className="text-[10px] leading-tight text-[var(--dim)]">調整</span>
                  <span className={`max-w-full truncate text-sm font-semibold leading-tight ${MONO}`}>{styleSummary(styleParams, templateValues) || "なし"}</span>
                </button>
                <button
                  type="button"
                  aria-label="パラメータペインへ移動"
                  onClick={() => switchTab("parameters")}
                  className="flex min-w-0 flex-col items-center justify-center bg-[var(--surface)] px-1 py-0"
                  style={{ minHeight: "2.5rem", borderLeft: "1px solid var(--border)" }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                  <span className="text-[10px] leading-tight text-[var(--dim)]">設定</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* ============ Inpaint pane: rows = image (with the mask
            canvas overlaid) / parameter panel (1 row x 4:
            変更範囲 / ブラー / 線幅 / ペン, 2.5rem — the same height
            as the Editor's parameter panel, no description text).
            Generating from here always uses the target image —
            an inpaint job when the mask has paint, plain img2img
            when it does not — regardless of the Editor mode
            toggle (see buildJobArgs). The image area shows the
            the img2img source image. */}
        {/* ============ Text pane (keim 2026-12-11): prompt
            editing as its own pane — the former keyboard-up
            layout (textarea + auxiliary panel), plus the
            one-line extra-negative field and a back/status
            row. Same on PC (no keyboard detection). ============ */}
        {tab === "text" && (
          <section
            aria-label="テキスト入力"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows:
                textTarget === "inpaint"
                  ? "1fr auto auto"
                  : "1fr auto auto auto",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            <div className="grid min-h-0 px-3 py-1.5">
              <textarea
                {...FIELD_PROPS.createJob.prompt}
                id="prompt"
                lang="en"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-label="プロンプト"
                ref={promptRef}
                value={activeText}
                onFocus={() => setPromptFocused(true)}
                onBlur={(e) => {
                  // Stay in focused layout while focus moves into
                  // the auxiliary panel itself (its buttons mostly
                  // preventDefault, but the snippet launcher and
                  // range inputs do take focus).
                  const next = e.relatedTarget as Node | null;
                  if (next && e.currentTarget.closest("section")?.contains(next)) {
                    return;
                  }
                  setPromptFocused(false);
                }}
                onChange={(e) => {
                  const value = e.target.value;
                  setActiveText(value);
                  setCursorPos(e.target.selectionStart ?? value.length);
                  setSelStart(e.target.selectionStart ?? value.length);
                  setSelEnd(e.target.selectionEnd ?? value.length);
                  const ne = e.nativeEvent as InputEvent;
                  if (
                    ne.inputType === "insertFromPaste" ||
                    ne.inputType === "insertLineBreak" ||
                    (ne.inputType === "insertText" &&
                      ne.data != null &&
                      /[ \n]/.test(ne.data))
                  ) {
                    recordHistory(value);
                  }
                }}
                onPaste={() => {
                  window.setTimeout(() => {
                    const v = promptRef.current?.value;
                    if (v != null) recordHistory(v);
                  }, 0);
                }}
                onSelect={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? 0);
                  setSelStart(e.currentTarget.selectionStart ?? 0);
                  setSelEnd(e.currentTarget.selectionEnd ?? 0);
                }}
                placeholder="例: Mizuki Seira, adult woman, street dance, stage, smile"
                // Same field styling as inputCls but with narrower
                // inner padding, so more of the fixed area shows
                // prompt text (font size and layout are unchanged).
                className="h-full w-full min-w-0 resize-none border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-base text-[var(--text)]"
                style={{ borderRadius: "var(--radius)" }}
              />
            </div>
            {textTarget === "main" && (
            <div className="px-3 pb-1.5">
              {/* One-line textarea, not an input: Android
                  Chrome shows its autofill accessory bar
                  (passwords / cards / addresses) over input
                  fields, shifting the layout; a textarea is
                  not an autofill target (verified on device
                  2026-12-11). */}
              <textarea
                rows={1}
                lang="en"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-label="追加ネガティブプロンプト"
                placeholder="追加ネガティブプロンプト"
                value={extraNegativePrompt}
                onChange={(e) =>
                  setExtraNegativePrompt(e.target.value.replace(/\n/g, ""))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.preventDefault();
                }}
                className="w-full resize-none border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-sm text-[var(--text)]"
                style={{ borderRadius: "var(--radius)", minHeight: "2rem" }}
              />
            </div>
            )}
            <div
              className="grid grid-cols-6 border-t border-[var(--border)] bg-[var(--surface)]"
              role="group"
              aria-label="プロンプト操作パネル"
              onMouseDown={(e) => {
                // Keep the textarea focused while operating the
                // panel, except for controls that need focus
                // themselves (the snippet dialog handles its own).
                if ((e.target as HTMLElement).closest("input, textarea, select")) return;
                e.preventDefault();
              }}
            >
              {Array.from({ length: 6 }, (_, i) => {
                const c = candidates[i];
                const cellStyle = {
                  minHeight: "2.5rem",
                  borderRight: i < 5 ? "1px solid var(--border)" : undefined,
                  borderBottom: "1px solid var(--border)",
                } as const;
                // An alias / Japanese-term hit shows the matched
                // surface above the tag it inserts (keim
                // 2026-12-05); a name hit stays one line.
                const aliasHit =
                  c?.tagDict === true &&
                  c.via !== undefined &&
                  c.via !== c.word.toLowerCase().replace(/_/g, " ");
                return c ? (
                  <button
                    key={`cand-${i}`}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() =>
                      onClickCandidate(
                        c.word,
                        c.tagDict === true || c.snippet === true,
                        c.snippet === true,
                      )
                    }
                    title={c.word}
                    aria-label={
                      c.snippet ? `定型文候補「${c.word}」` : undefined
                    }
                    className="min-w-0 overflow-hidden whitespace-nowrap bg-[var(--surface)] px-0 py-1"
                    style={{
                      ...cellStyle,
                      fontSize: "0.6rem",
                      // Snippets sit on light gray so they read
                      // apart from prediction candidates
                      // (keim 2026-12-20).
                      ...(c.snippet
                        ? { backgroundColor: "rgba(128,128,128,0.22)" }
                        : {}),
                    }}
                  >
                    {aliasHit ? (
                      <span className="flex min-w-0 flex-col" style={{ lineHeight: 1.25 }}>
                        <span className="min-w-0 overflow-hidden whitespace-nowrap">{c.via}</span>
                        <span className="min-w-0 overflow-hidden whitespace-nowrap">{c.word}</span>
                      </span>
                    ) : (
                      c.word
                    )}
                  </button>
                ) : (
                  <span key={`cand-empty-${i}`} aria-hidden="true" style={cellStyle} />
                );
              })}
              <button
                type="button"
                aria-label="前の単語"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onSelectPrevWord}
                className="bg-[var(--surface)] px-1 py-1.5 text-xs"
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)" }}
              >
                ◀
              </button>
              <button
                type="button"
                aria-label="単語選択"
                aria-pressed={wordSelectMode}
                onMouseDown={(e) => e.preventDefault()}
                onClick={onToggleSelectWord}
                className="px-1 py-1.5 text-xs font-medium"
                style={{
                  minHeight: "2.5rem",
                  borderRight: "1px solid var(--border)",
                  ...(wordSelectMode
                    ? { backgroundColor: "var(--accent2)", color: "var(--on-accent2)" }
                    : { backgroundColor: "var(--surface)" }),
                }}
              >
                ■
              </button>
              <button
                type="button"
                aria-label="次の単語"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onSelectNextWord}
                className="bg-[var(--surface)] px-1 py-1.5 text-xs"
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)" }}
              >
                ▶
              </button>
              <button
                type="button"
                aria-label="括弧で囲う"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onEmphasize}
                className={`bg-[var(--surface)] px-1 py-1.5 text-sm ${MONO}`}
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)" }}
              >
                (...)
              </button>
              <button
                type="button"
                aria-label="重みを 0.1 下げる"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChangeRate(-0.1)}
                className={`bg-[var(--surface)] px-1 py-1.5 text-sm ${MONO}`}
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)" }}
              >
                :-0.1
              </button>
              <button
                type="button"
                aria-label="重みを 0.1 上げる"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChangeRate(0.1)}
                className={`bg-[var(--surface)] px-1 py-1.5 text-sm ${MONO}`}
                style={{ minHeight: "2.5rem" }}
              >
                :+0.1
              </button>
              {/* Row 3: 定型文 / Undo / Redo (inherited from the
                  abolished operation panel) + {...} under the
                  (...) button + "/" beside it (keim 2026-12-06)
                  + 全選択 in the bottom-right cell. */}
              {/* 定型文選択 moved to the back row (keim
                  2026-12-20); the cell stays empty so the
                  other row-3 controls keep their places. */}
              <span
                aria-hidden="true"
                className="bg-[var(--surface)]"
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)", borderTop: "1px solid var(--border)" }}
              />
              <button
                type="button"
                aria-label="元に戻す"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onUndo}
                disabled={!canUndo}
                className="flex items-center justify-center bg-[var(--surface)] px-1 py-1.5 disabled:opacity-40"
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)", borderTop: "1px solid var(--border)" }}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M9 14 4 9l5-5" />
                  <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11" />
                </svg>
              </button>
              <button
                type="button"
                aria-label="やり直す"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onRedo}
                disabled={!canRedo}
                className="flex items-center justify-center bg-[var(--surface)] px-1 py-1.5 disabled:opacity-40"
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)", borderTop: "1px solid var(--border)" }}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m15 14 5-5-5-5" />
                  <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H13" />
                </svg>
              </button>
              <button
                type="button"
                aria-label="波括弧で囲う"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onBraceWrap}
                className={`bg-[var(--surface)] px-1 py-1.5 text-sm ${MONO}`}
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)", borderTop: "1px solid var(--border)" }}
              >
                {"{...}"}
              </button>
              <button
                type="button"
                aria-label="スラッシュを入力"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onInsertSlash}
                className={`bg-[var(--surface)] px-1 py-1.5 text-sm ${MONO}`}
                style={{ minHeight: "2.5rem", borderRight: "1px solid var(--border)", borderTop: "1px solid var(--border)" }}
              >
                /
              </button>
              <button
                type="button"
                aria-label="全選択"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onSelectAllPrompt}
                className="bg-[var(--surface)] px-1 py-1.5 text-sm font-medium"
                style={{ minHeight: "2.5rem", borderTop: "1px solid var(--border)" }}
              >
                全選択
              </button>
            </div>
            {/* Back row (keim 2026-12-20): 戻る / 定型文選択 /
                プロンプト履歴へ移行 (main) or プロンプト
                リセット (inpaint) / ステータス / 生成.
                Widths 1:1:1:2:1; everything but the status
                is a round icon button. */}
            <div
              className="grid items-center border-t border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              style={{ gridTemplateColumns: "1fr 1fr 1fr 2fr 1fr" }}
            >
              <span className="flex justify-center">{listBackButton}</span>
              <span className="flex justify-center">
                <button
                  type="button"
                  aria-label="定型文を開く"
                  aria-haspopup="dialog"
                  aria-expanded={snippetPopupOpen}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setSnippetPopupOpen(true)}
                  className="flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                  style={{ width: "3.2rem", height: "3.2rem", minHeight: "3.2rem" }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <path d="M4 6h16" />
                    <path d="M4 12h16" />
                    <path d="M4 18h10" />
                  </svg>
                  <span className="text-[10px] font-semibold leading-none">定型文</span>
                </button>
              </span>
              <span className="flex justify-center">
                {textTarget === "main" ? (
                  <button
                    type="button"
                    aria-label="プロンプト履歴に移行"
                    onClick={() => {
                      setHistoryTab("prompt");
                      switchTab("history");
                    }}
                    className="flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                    style={{ width: "3.2rem", height: "3.2rem", minHeight: "3.2rem" }}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                      <path d="M3 3v5h5" />
                      <path d="M12 7v5l3 2" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">履歴</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="プロンプトリセット"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      // Overwrite the inpaint prompt with the
                      // generation prompt (keim 2026-12-20).
                      setInpaintPrompt(prompt);
                      recordHistory(prompt);
                    }}
                    className="flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                    style={{ width: "3.2rem", height: "3.2rem", minHeight: "3.2rem" }}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                      <path d="M3 3v5h5" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">リセット</span>
                  </button>
                )}
              </span>
              <div
                aria-label="生成ステータス"
                className="min-w-0 truncate text-center text-sm text-[var(--dim)]"
              >
                {statusMain !== "" ? `${statusMain}${statusSub}` : "待機中"}
              </div>
              <span className="flex justify-center">
                <button
                  type="button"
                  aria-label="生成して戻る"
                  onClick={() => {
                    void submit();
                    switchTab("editor");
                  }}
                  disabled={createJob.isPending || prompt.trim() === ""}
                  className="flex shrink-0 items-center justify-center shadow-md disabled:opacity-50"
                  style={{
                    // txt2img: red circle; img2img/inpaint:
                    // blue rounded square, same as the
                    // Editor generate button (keim
                    // 2026-12-21).
                    backgroundColor:
                      img2imgChecked || textTarget === "inpaint"
                        ? "#2563eb"
                        : "var(--accent2)",
                    color: "var(--on-accent2)",
                    width: "3.2rem",
                    height: "3.2rem",
                    minHeight: "3.2rem",
                    borderRadius:
                      img2imgChecked || textTarget === "inpaint"
                        ? "1rem"
                        : "50%",
                  }}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M8 5.5v13l11-6.5z" />
                  </svg>
                </button>
              </span>
            </div>
          </section>
        )}

        {tab === "process" && (
          <section
            aria-label="画像加工"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows: "1fr",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            <div className="relative min-h-0 min-w-0">
              {editorSource.kind !== "none" && editorSource.displayUrl ? (
                <>
                  <div
                    data-process-area
                    ref={(el) => {
                      processBoxRef.current = el;
                      processZoom.areaRef.current = el;
                    }}
                    {...processZoom.handlers}
                    onPointerDown={onProcessAreaPointerDown}
                    onPointerMove={onProcessAreaPointerMove}
                    onPointerUp={onProcessAreaPointerUp}
                    onPointerCancel={onProcessAreaPointerCancel}
                    onClick={onProcessAreaClick}
                    className="absolute inset-0 flex items-center justify-center overflow-hidden bg-[var(--surface-alt)]"
                    style={{
                      touchAction: "none",
                      // Center the view in the area the floating
                      // capsule menu does not cover (menu height
                      // 3.375rem + its 0.5rem bottom offset).
                      bottom:
                        filterAreaInsetPx != null
                          ? `${filterAreaInsetPx}px`
                          : aiAreaInsetPx != null
                            ? `${aiAreaInsetPx}px`
                            : sizeAreaInsetPx != null
                            ? `${sizeAreaInsetPx}px`
                            : "calc(3.875rem + env(safe-area-inset-bottom))",
                    }}
                  >
                    {drawRect && (
                      <div
                        aria-hidden="true"
                        data-draw-backdrop="true"
                        className="absolute"
                        style={{
                          left: drawRect.left,
                          top: drawRect.top,
                          width: drawRect.w,
                          height: drawRect.h,
                          backgroundColor: "#f0f0f0",
                          backgroundImage:
                            "repeating-conic-gradient(#c6c6c6 0% 25%, #f0f0f0 0% 50%)",
                          backgroundSize: "16px 16px",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(drawRect.left, drawRect.top),
                        }}
                      />
                    )}
                    {/* The bottom of the stack is the
                        checkerboard backdrop above (a repeating
                        CSS pattern at the source image's size —
                        never edited, so it costs no image
                        memory). There is no base <img>: the
                        source image itself is the initial layer
                        in the canvas stack. */}
                    {/* Canvas stack (bottom to top): lower
                        composite / current layer / input surface /
                        one canvas per upper layer. The upper
                        canvases sit above the input surface (so
                        an in-progress stroke is correctly occluded
                        by upper layers) but have pointerEvents:
                        none, so pointer input still reaches the
                        input surface below them. Each upper canvas
                        carries its layer's blend / alpha as CSS
                        (like the current layer's canvas), so upper
                        layers blend against the whole stack below
                        them — a single shared upper composite
                        could not do that (its bottom layer baked
                        against transparency and displayed as a
                        normal blend). */}
                    {drawRect && drawNatural && (
                      <canvas
                        ref={drawLowerRef}
                        data-draw-lower-canvas="true"
                        aria-hidden="true"
                        width={panelCapacity.w}
                        height={panelCapacity.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                        }}
                      />
                    )}
                    {drawRect && drawNatural && (
                      <canvas
                        ref={drawOutlineBelowRef}
                        data-draw-outline-below="true"
                        aria-hidden="true"
                        width={panelCapacity.w}
                        height={panelCapacity.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          visibility: activeLayerVisible
                            ? undefined
                            : "hidden",
                        }}
                      />
                    )}
                    {drawRect && drawNatural && (
                      <canvas
                        ref={drawCurrentRef}
                        data-draw-canvas="true"
                        aria-hidden="true"
                        width={panelCapacity.w}
                        height={panelCapacity.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          // The preview is a selection-masked
                          // patch over the visible source layer
                          // (keim 2026-12-10), exactly like the
                          // confirmed result layer will sit.
                          visibility: activeLayerVisible
                            ? undefined
                            : "hidden",
                          ...activeBlendStyle,
                        }}
                      />
                    )}
                    {drawRect && drawNatural && (
                      <canvas
                        ref={drawOutlineAboveRef}
                        data-draw-outline-above="true"
                        aria-hidden="true"
                        width={panelCapacity.w}
                        height={panelCapacity.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          visibility: activeLayerVisible
                            ? undefined
                            : "hidden",
                        }}
                      />
                    )}
                    {drawRect && drawNatural && (
                      <canvas
                        ref={drawPreviewRef}
                        data-draw-preview-canvas="true"
                        aria-label="描画エリア"
                        width={outpaintPreview?.w ?? panelCapacity.w}
                        height={outpaintPreview?.h ?? panelCapacity.h}
                        data-outpaint-margin={outpaintMargin || undefined}
                        onPointerDown={dofOpen ? onDofPointerDown : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerDown : onDrawPointerDown}
                        onPointerMove={dofOpen ? onDofPointerMove : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerMove : onDrawPointerMove}
                        onPointerUp={dofOpen ? onDofPointerUp : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerUp : onDrawPointerUp}
                        onPointerCancel={dofOpen ? onDofPointerCancel : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerCancel : onDrawPointerCancel}
                        className="absolute"
                        style={{
                          left: outpaintMargin
                            ? (previewRect?.left ?? drawRect.left)
                            : contentRect.left,
                          top: outpaintMargin
                            ? (previewRect?.top ?? drawRect.top)
                            : contentRect.top,
                          width: outpaintMargin ? drawRect.w : contentRect.w,
                          height: outpaintMargin ? drawRect.h : contentRect.h,
                          touchAction: "none",
                          cursor: "crosshair",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(
                            outpaintMargin
                              ? (previewRect?.left ?? drawRect.left)
                              : contentRect.left,
                            outpaintMargin
                              ? (previewRect?.top ?? drawRect.top)
                              : contentRect.top,
                          ),
                          visibility: activeLayerVisible
                            ? undefined
                            : "hidden",
                          ...activeBlendStyle,
                        }}
                      />
                    )}
                    {drawRect &&
                      drawNatural &&
                      drawLayers
                        .slice(
                          drawLayers.findIndex(
                            (l) => l.id === activeDrawLayerId,
                          ) + 1,
                        )
                        .flatMap((l) => {
                          const outlineCanvas =
                            l.outline?.enabled && l.outlineGeom ? (
                              <canvas
                                key={`${l.id}-outline`}
                                ref={(el) => {
                                  if (el) {
                                    drawUpperOutlineRefs.current.set(l.id, el);
                                  } else {
                                    drawUpperOutlineRefs.current.delete(l.id);
                                  }
                                }}
                                data-draw-upper-outline={l.id}
                                aria-hidden="true"
                                width={l.outlineGeom.w}
                                height={l.outlineGeom.h}
                                className="absolute"
                                style={{
                                  left:
                                    contentRect.left +
                                    l.outlineGeom.x *
                                      (contentRect.w / panelCapacity.w),
                                  top:
                                    contentRect.top +
                                    l.outlineGeom.y *
                                      (contentRect.h / panelCapacity.h),
                                  width:
                                    l.outlineGeom.w *
                                    (contentRect.w / panelCapacity.w),
                                  height:
                                    l.outlineGeom.h *
                                    (contentRect.h / panelCapacity.h),
                                  pointerEvents: "none",
                                  transform: processZoom.transform,
                                  transformOrigin: zoomOrigin(
                                    contentRect.left +
                                      l.outlineGeom.x *
                                        (contentRect.w / panelCapacity.w),
                                    contentRect.top +
                                      l.outlineGeom.y *
                                        (contentRect.h / panelCapacity.h),
                                  ),
                                  opacity:
                                    (l.alpha / 100) *
                                    (l.outline.opacity / 100),
                                  visibility: l.visible
                                    ? undefined
                                    : "hidden",
                                }}
                              />
                            ) : null;
                          const subjectCanvas = (
                          <canvas
                            key={l.id}
                            ref={(el) => {
                              if (el) {
                                drawUpperRefs.current.set(l.id, el);
                              } else {
                                drawUpperRefs.current.delete(l.id);
                              }
                            }}
                            data-draw-upper-canvas={l.id}
                            aria-hidden="true"
                            width={panelCapacity.w}
                            height={panelCapacity.h}
                            className="absolute"
                            style={{
                              left: contentRect.left,
                              top: contentRect.top,
                              width: contentRect.w,
                              height: contentRect.h,
                              pointerEvents: "none",
                              transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                              opacity: l.alpha / 100,
                              mixBlendMode: (l.blend === "source-over"
                                ? "normal"
                                : l.blend) as React.CSSProperties["mixBlendMode"],
                              visibility: l.visible
                                ? undefined
                                : "hidden",
                            }}
                          />
                          );
                          return l.outline?.position === "outside"
                            ? [outlineCanvas, subjectCanvas]
                            : [subjectCanvas, outlineCanvas];
                        })}
                    {dofOpen && dofPreviewDims && drawRect && drawNatural && (
                      <canvas
                        ref={dofPreviewCanvasRef}
                        data-dof-preview="true"
                        aria-hidden="true"
                        width={dofPreviewDims.w}
                        height={dofPreviewDims.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          visibility: dofBypass ? "hidden" : undefined,
                        }}
                      />
                    )}
                    {(filterFunc === "tone" ||
                      filterFunc === "blur" ||
                      filterFunc === "mosaic") &&
                      filterPreviewDims && drawRect && drawNatural && (
                      <canvas
                        ref={filterPreviewCanvasRef}
                        data-filter-preview="true"
                        aria-hidden="true"
                        width={filterPreviewDims.w}
                        height={filterPreviewDims.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          visibility: filterBypass ? "hidden" : undefined,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                        }}
                      />
                    )}
                    {(cropOpen || filterOpen || inpaintOpen) && (
                      <canvas
                        ref={cropOverlayRef}
                        data-crop-overlay="true"
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0"
                        style={{ width: "100%", height: "100%" }}
                      />
                    )}
                    {inpaintOpen && inpaintFunc === "outpaint" && drawNatural && displayNatural && drawRect && (
                      <div
                        aria-hidden="true"
                        data-outpaint-outline="true"
                        className="pointer-events-none absolute border-2 border-dashed border-[var(--accent)]"
                        style={{
                          left: drawRect.left + ((128 - (outpaintDir === "left" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                          top: drawRect.top + ((128 - (outpaintDir === "up" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                          width: ((drawNatural.w + (outpaintDir === "left" || outpaintDir === "right" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                          height: ((drawNatural.h + (outpaintDir === "up" || outpaintDir === "down" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(
                            drawRect.left + ((128 - (outpaintDir === "left" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                            drawRect.top + ((128 - (outpaintDir === "up" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                          ),
                        }}
                      />
                    )}
                    {inpaintOpen && inpaintFunc === "face" && drawNatural &&
                      faceBoxes.map((b, i) => (
                        <button
                          key={i}
                          type="button"
                          aria-label={`顔認識範囲 ${i + 1}`}
                          aria-pressed={b.selected}
                          onClick={() =>
                            setFaceBoxes((prev) =>
                              prev.map((x, j) => (j === i ? { ...x, selected: !x.selected } : x)),
                            )
                          }
                          className="absolute border-2 border-dashed"
                          style={{
                            left: contentRect.left + (b.x / panelCapacity.w) * contentRect.w,
                            top: contentRect.top + (b.y / panelCapacity.h) * contentRect.h,
                            width: (b.w / panelCapacity.w) * contentRect.w,
                            height: (b.h / panelCapacity.h) * contentRect.h,
                            borderColor: b.selected ? "var(--accent)" : "rgba(128,128,128,0.8)",
                            background: b.selected ? "rgba(255,255,255,0.08)" : "transparent",
                            transform: processZoom.transform,
                            transformOrigin: zoomOrigin(
                              contentRect.left + (b.x / panelCapacity.w) * contentRect.w,
                              contentRect.top + (b.y / panelCapacity.h) * contentRect.h,
                            ),
                            padding: 0,
                            minHeight: 0,
                          }}
                        >
                          <span
                            aria-hidden="true"
                            className="absolute flex items-center justify-center border"
                            style={{
                              right: 2, top: 2, width: 18, height: 18,
                              fontSize: 13, lineHeight: 1,
                              background: b.selected ? "var(--accent)" : "rgba(255,255,255,0.85)",
                              color: b.selected ? "#fff" : "transparent",
                              borderColor: "var(--accent)",
                            }}
                          >
                            ✓
                          </span>
                        </button>
                      ))}
                    {layerOpen && drawRect && drawNatural && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 overflow-hidden"
                        style={{ zIndex: 15 }}
                      >
                      <svg
                        data-panel-mask="true"
                        aria-label="コマ枠マスク"
                        viewBox={`0 0 ${panelCapacity.w} ${panelCapacity.h}`}
                        preserveAspectRatio="none"
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          transform: processZoom.transform,
                          transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          touchAction: "none",
                          zIndex: 15,
                          // The panel frame may extend beyond
                          // the image (keim 2026-12-19):
                          // render and hit-test outside the
                          // image box. Only the 8 drag points
                          // take pointer events; everywhere
                          // else the press falls through to
                          // the layer tool's hit test (topmost
                          // layer becomes the edit target).
                          overflow: "visible",
                          pointerEvents: "none",
                        }}
                        onPointerDown={(e) => {
                          const target = e.target as Element;
                          const vertexAttr =
                            target.getAttribute("data-panel-vertex");
                          const edgeAttr =
                            target.getAttribute("data-panel-edge");
                          if (vertexAttr == null && edgeAttr == null) {
                            return;
                          }
                          e.stopPropagation();
                          const points = panelMask ?? [
                            { x: panelOrigin.x, y: panelOrigin.y },
                            { x: panelOrigin.x + drawNatural.w, y: panelOrigin.y },
                            {
                              x: panelOrigin.x + drawNatural.w,
                              y: panelOrigin.y + drawNatural.h,
                            },
                            { x: panelOrigin.x, y: panelOrigin.y + drawNatural.h },
                          ];
                          panelMaskDragRef.current = {
                            pointerId: e.pointerId,
                            startX: e.clientX,
                            startY: e.clientY,
                            origMask: points.map((pt) => ({ ...pt })),
                            kind:
                              vertexAttr != null
                                ? "mask-vertex"
                                : "mask-edge",
                            index: Number(vertexAttr ?? edgeAttr ?? 0),
                          };
                          if (!panelMask) setPanelMask(points);
                          try {
                            (e.currentTarget as Element).setPointerCapture?.(
                              e.pointerId,
                            );
                          } catch {
                            // Synthetic / already-released pointer.
                          }
                        }}
                        onPointerMove={(e) => {
                          const drag = panelMaskDragRef.current;
                          if (!drag || drag.pointerId !== e.pointerId) {
                            return;
                          }
                          e.stopPropagation();
                          const rect = (
                            e.currentTarget as SVGSVGElement
                          ).getBoundingClientRect();
                          const scaleX = panelCapacity.w / rect.width;
                          const scaleY = panelCapacity.h / rect.height;
                          const dx = (e.clientX - drag.startX) * scaleX;
                          const dy = (e.clientY - drag.startY) * scaleY;
                          // A vertex never crosses the other
                          // vertices' range (keim 2026-12-19):
                          // left vertices stay left of both
                          // right vertices, top vertices above
                          // both bottom ones, and symmetrically.
                          const orig = drag.origMask;
                          const clampVertex = (
                            i: number,
                            nx: number,
                            ny: number,
                            pts: { x: number; y: number }[],
                          ) => {
                            const left = i === 0 || i === 3;
                            const top = i === 0 || i === 1;
                            const xs = pts
                              .filter((_, k) =>
                                left ? k === 1 || k === 2 : k === 0 || k === 3,
                              )
                              .map((pt) => pt.x);
                            const ys = pts
                              .filter((_, k) =>
                                top ? k === 2 || k === 3 : k === 0 || k === 1,
                              )
                              .map((pt) => pt.y);
                            return {
                              x: left
                                ? Math.min(nx, Math.min(...xs))
                                : Math.max(nx, Math.max(...xs)),
                              y: top
                                ? Math.min(ny, Math.min(...ys))
                                : Math.max(ny, Math.max(...ys)),
                            };
                          };
                          if (drag.kind === "mask-edge") {
                            // Edge midpoint: both vertices move
                            // together on ONE axis (left/right
                            // edges x only, top/bottom y only),
                            // with no detent (keim 2026-12-19).
                            const i = drag.index;
                            const j = (i + 1) % 4;
                            const vertical = i === 1 || i === 3;
                            let d = vertical ? dx : dy;
                            for (const k of [i, j]) {
                              const moved = clampVertex(
                                k,
                                orig[k]!.x + (vertical ? d : 0),
                                orig[k]!.y + (vertical ? 0 : d),
                                orig,
                              );
                              const allowed = vertical
                                ? moved.x - orig[k]!.x
                                : moved.y - orig[k]!.y;
                              if (Math.abs(allowed) < Math.abs(d)) {
                                d = allowed;
                              }
                            }
                            setPanelMask(
                              orig.map((pt, k) =>
                                k === i || k === j
                                  ? {
                                      x: Math.round(
                                        pt.x + (vertical ? d : 0),
                                      ),
                                      y: Math.round(
                                        pt.y + (vertical ? 0 : d),
                                      ),
                                    }
                                  : pt,
                              ),
                            );
                            return;
                          }
                          const i = drag.index;
                          let nx = orig[i]!.x + dx;
                          let ny = orig[i]!.y + dy;
                          // Detent (keim 2026-12-19): snap to
                          // horizontal / vertical edge positions
                          // within ~12 display px.
                          const snapX = SNAP_PX * scaleX;
                          const snapY = SNAP_PX * scaleY;
                          for (const j of [(i + 1) % 4, (i + 3) % 4]) {
                            if (Math.abs(nx - orig[j]!.x) <= snapX) {
                              nx = orig[j]!.x;
                            }
                            if (Math.abs(ny - orig[j]!.y) <= snapY) {
                              ny = orig[j]!.y;
                            }
                          }
                          const clamped = clampVertex(i, nx, ny, orig);
                          setPanelMask(
                            orig.map((pt, k) =>
                              k === i
                                ? {
                                    x: Math.round(clamped.x),
                                    y: Math.round(clamped.y),
                                  }
                                : pt,
                            ),
                          );
                        }}
                        onPointerUp={(e) => {
                          if (
                            panelMaskDragRef.current?.pointerId ===
                            e.pointerId
                          ) {
                            panelMaskDragRef.current = null;
                            // Allocation on drop only (grow).
                            ensurePanelCapacity(panelMask, false);
                          }
                        }}
                        onPointerCancel={() => {
                          panelMaskDragRef.current = null;
                        }}
                      >
                        {(() => {
                          const points = panelMask ?? [
                            { x: 0, y: 0 },
                            { x: drawNatural.w, y: 0 },
                            { x: drawNatural.w, y: drawNatural.h },
                            { x: 0, y: drawNatural.h },
                          ];
                          const frame = Math.max(
                            2,
                            Math.round(drawNatural.w / 300),
                          );
                          // Handles sized in display px: 24px
                          // visible, 40px hit area (the common
                          // drag rule).
                          const displayScale =
                            contentRect.w / panelCapacity.w;
                          const handle = 24 / displayScale;
                          const hit = (DRAG_HIT_HALF_PX * 2) / displayScale;
                          const pts = points
                            .map((pt) => `${pt.x},${pt.y}`)
                            .join(" ");
                          const extent =
                            Math.max(drawNatural.w, drawNatural.h) * 4;
                          const mid = (a: number, b: number) =>
                            (a + b) / 2;
                          return (
                            <>
                              {/* Compositing range (keim
                                  2026-12-19): the WHOLE mask
                                  bounding box — layers composite
                                  over the full bbox rectangle,
                                  and only outside the bbox does
                                  the background show. The panel
                                  polygon itself is just the
                                  black frame. */}
                              <path
                                data-panel-outside="true"
                                d={(() => {
                                  const bb = panelMaskBBox(points, drawNatural, panelOrigin);
                                  return `M${-extent} ${-extent}H${extent}V${extent}H${-extent}Z M${bb.minX} ${bb.minY}H${bb.maxX}V${bb.maxY}H${bb.minX}Z`;
                                })()}
                                fillRule="evenodd"
                                style={{ fill: "var(--surface-alt)" }}
                                pointerEvents="none"
                              />
                              <polygon
                                data-panel-frame="true"
                                points={pts}
                                fill="none"
                                stroke="#000"
                                strokeWidth={frame}
                                pointerEvents="none"
                              />
                              {points.map((pt, i) => {
                                const next = points[(i + 1) % 4]!;
                                const mx = mid(pt.x, next.x);
                                const my = mid(pt.y, next.y);
                                return (
                                  <g key={i}>
                                    <rect
                                      data-panel-edge={i}
                                      aria-label={`コマ枠辺 ${i + 1} 中点`}
                                      x={mx - hit / 2}
                                      y={my - hit / 2}
                                      width={hit}
                                      height={hit}
                                      fill="transparent"
                                      pointerEvents="all"
                                      style={{
                                        cursor:
                                          i === 1 || i === 3
                                            ? "ew-resize"
                                            : "ns-resize",
                                      }}
                                    />
                                    <rect
                                      x={mx - handle / 2}
                                      y={my - handle / 2}
                                      width={handle}
                                      height={handle}
                                      fill="#fff"
                                      stroke="#000"
                                      strokeWidth={frame}
                                      pointerEvents="none"
                                    />
                                    <rect
                                      data-panel-vertex={i}
                                      aria-label={`コマ枠頂点 ${i + 1}`}
                                      x={pt.x - hit / 2}
                                      y={pt.y - hit / 2}
                                      width={hit}
                                      height={hit}
                                      fill="transparent"
                                      pointerEvents="all"
                                      style={{ cursor: "grab" }}
                                    />
                                    <rect
                                      x={pt.x - handle / 2}
                                      y={pt.y - handle / 2}
                                      width={handle}
                                      height={handle}
                                      fill="#fff"
                                      stroke="#000"
                                      strokeWidth={frame}
                                      pointerEvents="none"
                                    />
                                  </g>
                                );
                              })}
                            </>
                          );
                        })()}
                      </svg>
                      </div>
                    )}
                    <canvas
                      ref={drawBBoxOverlayRef}
                      data-draw-bbox-overlay="true"
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0"
                      style={{ width: "100%", height: "100%", zIndex: 16 }}
                    />
                    {dofOpen && (
                      <canvas
                        ref={dofOverlayRef}
                        data-dof-overlay="true"
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0"
                        style={{
                          width: "100%",
                          height: "100%",
                          visibility: dofBypass ? "hidden" : undefined,
                        }}
                      />
                    )}
                    {eyedropperUi && (
                      <div
                        aria-hidden="true"
                        data-eyedropper-donut="true"
                        className="pointer-events-none"
                        style={{
                          position: "fixed",
                          left: eyedropperUi.x,
                          top: eyedropperUi.y,
                          width: 300,
                          height: 300,
                          transform: "translate(-50%, -50%)",
                          borderRadius: "50%",
                          border: `50px solid ${eyedropperUi.color}`,
                          boxSizing: "border-box",
                          boxShadow:
                            "0 0 0 1px rgba(0, 0, 0, 0.35), inset 0 0 0 1px rgba(0, 0, 0, 0.35)",
                          zIndex: 40,
                        }}
                      />
                    )}
                    {drawBrushChanging && (
                      <div
                        aria-hidden="true"
                        data-brush-sample="true"
                        className="pointer-events-none absolute z-10 rounded-full"
                        style={{
                          left: "50%",
                          top: "50%",
                          width: drawSampleDiameter,
                          height: drawSampleDiameter,
                          transform: "translate(-50%, -50%)",
                          backgroundColor: "rgba(255, 255, 255, 0.5)",
                          border: "2px solid var(--accent2)",
                        }}
                      />
                    )}
                    {/* Layer thumbnail rail: shown at the
                        area's bottom-right while one of the
                        draw / crop / layer / filter tool
                        panels is open (hidden with no tool
                        open and while a filter function is
                        selected — the filter target layer must
                        not change mid-operation), lifted one
                        popup row height (53px) above the area's
                        bottom edge so an open tool popup never
                        covers it. Each entry is its own floating
                        button with a small vertical gap: on top a
                        round "+" button (its own outline is the
                        circle, the same size as a thumbnail)
                        that adds a new layer; below it, one
                        button per layer (top layer first,
                        mirroring the layer panel) whose face is
                        the layer's thumbnail as a rounded
                        square 1/6 of the overall width minus 8px (keim
                        2026-12-19 revision), each floating
                        independently with a small margin and
                        shadow; inside, the panel-frame bbox
                        crop with its short side matched.
                        Tapping
                        a thumbnail activates that layer; the
                        active layer is told apart by its frame
                        thickness alone (3px black vs 1px). */}
                    {(drawOpen || cropOpen || layerOpen ||
                      (inpaintOpen && !inpaintFunc) ||
                      (filterOpen && !filterFunc)) && (
                    <div
                      role="group"
                      aria-label="レイヤーサムネイル"
                      className="absolute z-10 flex flex-col items-end gap-1"
                      style={{
                        right: "4px",
                        zIndex: 20,
                        bottom: "calc(4px + 53px)",
                      }}
                    >
                      <button
                        type="button"
                        aria-label="新規レイヤー"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => addDrawLayer()}
                        className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)]"
                        style={{
                          width: "2.25rem",
                          height: "2.25rem",
                          minHeight: "2.25rem",
                          padding: 0,
                          boxShadow: "0 1px 4px rgba(0, 0, 0, 0.3)",
                          opacity:
                            drawLayers.length >= DRAW_LAYER_MAX
                              ? 0.4
                              : undefined,
                        }}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                          <path d="M12 5v14M5 12h14" />
                        </svg>
                      </button>
                      {drawLayers
                        .map((layer, orderIdx) => ({ layer, orderIdx }))
                        .reverse()
                        .map(({ layer, orderIdx }) => {
                          const isActive = layer.id === activeDrawLayerId;
                          return (
                            <button
                              key={layer.id}
                              type="button"
                              aria-label={`レイヤー ${orderIdx + 1} を選択`}
                              aria-pressed={isActive}
                              data-layer-rail-thumb={layer.id}
                              data-layer-active={isActive || undefined}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                onLayerDragPointerDown(e, layer.id, "rail");
                              }}
                              onPointerMove={(e) => {
                                e.stopPropagation();
                                onLayerDragPointerMove(e);
                              }}
                              onPointerUp={(e) => {
                                e.stopPropagation();
                                onLayerDragPointerEnd(e);
                              }}
                              onPointerCancel={(e) => {
                                e.stopPropagation();
                                onLayerDragPointerEnd(e);
                              }}
                              onContextMenu={(e) => e.preventDefault()}
                              onClick={() => {
                                if (layerDragSwallowRef.current) {
                                  layerDragSwallowRef.current = false;
                                  return;
                                }
                                selectDrawLayer(layer.id);
                              }}
                              className="flex shrink-0 items-center justify-center overflow-hidden"
                              style={{
                                width: "calc(100vw / 6 - 8px)",
                                height: "calc(100vw / 6 - 8px)",
                                minHeight: "calc(100vw / 6 - 8px)",
                                padding: 0,
                                touchAction: "none",
                                userSelect: "none",
                                WebkitUserSelect: "none",
                                WebkitTouchCallout: "none",
                                opacity: layerDragId === layer.id ? 0.55 : undefined,
                                position: "relative",
                                borderRadius: "0.75rem",
                                backgroundColor: "#fff",
                                backgroundImage:
                                  "repeating-conic-gradient(#d4d4d4 0% 25%, #f4f4f4 0% 50%)",
                                backgroundSize: "9px 9px",
                                boxShadow: "0 2px 8px rgba(0, 0, 0, 0.35)",
                                border: isActive
                                  ? "3px solid #000"
                                  : "1px solid var(--border)",
                              }}
                            >
                              {layer.thumb ? (
                                <img
                                  src={layer.thumb}
                                  alt=""
                                  draggable={false}
                                  className="h-full w-full object-cover"
                                  style={{
                                    opacity: layer.visible
                                      ? undefined
                                      : 0.4,
                                  }}
                                />
                              ) : null}
                              {layer.outline?.enabled && (
                                <span
                                  data-layer-outline-badge="true"
                                  aria-hidden="true"
                                  style={{
                                    position: "absolute",
                                    right: 1,
                                    bottom: 1,
                                    fontSize: "8px",
                                    lineHeight: 1,
                                    padding: "1px 3px",
                                    borderRadius: "4px",
                                    backgroundColor: "var(--accent)",
                                    color: "var(--accent-text)",
                                  }}
                                >
                                  fx
                                </span>
                              )}
                            </button>
                          );
                        })}
                    </div>
                    )}
                  </div>
                  {imageNamePlate("left-0", true)}
                  <svg aria-hidden="true" style={{ position: "absolute", width: 0, height: 0 }}>
                    <defs>
                      <filter id="tone-temp-filter" colorInterpolationFilters="sRGB">
                        <feColorMatrix type="matrix" values={toneTempMatrix} />
                      </filter>
                    </defs>
                  </svg>
                  <button
                    type="button"
                    aria-label="Editorに戻る"
                    onClick={() => onProcessBackButton()}
                    className="absolute right-2 top-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                    style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
                  >
                    <svg
                      width="24"
                      height="24"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="m14 6-6 6 6 6" />
                    </svg>
                  </button>
                  {exitConfirmOpen && (
                    <div
                      className="fixed inset-0 z-50 flex items-center justify-center px-4"
                      style={{ background: "rgba(0, 0, 0, 0.45)" }}
                      role="dialog"
                      aria-modal="true"
                      aria-label="保存確認"
                      onClick={() => setExitConfirmOpen(false)}
                    >
                      <div
                        className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <h3 className="text-base font-semibold">加工を保存しますか？</h3>
                        <p className="mt-2 text-sm text-[var(--text)]">
                          保存しない場合、この加工内容は破棄されます。
                        </p>
                        <div className="mt-4 flex flex-col gap-2">
                          <button
                            type="button"
                            aria-label="保存して戻る"
                            disabled={
                              createEditedJob.isPending || !editorCanSaveEdited
                            }
                            onClick={() => {
                              setExitConfirmOpen(false);
                              saveEditedFromProcessPane();
                            }}
                            className="w-full px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                            style={{ background: "var(--accent)" }}
                          >
                            保存する
                          </button>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              aria-label="キャンセル"
                              onClick={() => setExitConfirmOpen(false)}
                              className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                            >
                              キャンセル
                            </button>
                            <button
                              type="button"
                              aria-label="保存しないで戻る"
                              onClick={() => {
                                setExitConfirmOpen(false);
                                exitBypassRef.current = true;
                                window.history.back();
                              }}
                              className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                            >
                              保存しない
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                  {drawOpen && colorPickerOpen && (
                    <>
                      {/* The picker is modal: a transparent
                          backdrop covers the pane, and a tap
                          anywhere outside the popup closes it
                          (choosing a color no longer closes
                          it). The backdrop sits below the
                          popup (z-20) and swallows the tap, so
                          it does not also start a stroke. */}
                      <div
                        data-color-picker-backdrop
                        className="absolute inset-0 z-10"
                        onPointerDown={() => setColorPickerOpen(false)}
                      />
                      <div
                        className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] p-3"
                        role="group"
                        aria-label="色ピッカー"
                        style={{ bottom: "8rem" }}
                      >
                        <HexColorPicker
                          color={drawColor}
                          onChange={setDrawColor}
                          style={{ width: "100%", height: 180 }}
                        />
                      </div>
                    </>
                  )}
                  {drawOpen && drawTypeOpen && (
                    <div
                      className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
                      role="group"
                      aria-label="種類の選択"
                      style={{ bottom: "8rem" }}
                    >
                      {(drawTool !== "eraser"
                        ? DRAW_PEN_TYPES.map((t) => ({
                            id: t.id,
                            name: t.name,
                          }))
                        : DRAW_ERASER_TYPES.map((t) => ({
                            id: t.id,
                            name: t.name,
                          }))
                      ).map((t) => {
                        const selected =
                          drawTool !== "eraser"
                            ? drawPenTypeId === t.id
                            : drawEraserTypeId === t.id;
                        return (
                          <button
                            key={t.id}
                            type="button"
                            aria-label={t.name}
                            aria-pressed={selected}
                            onClick={() => {
                              if (drawTool !== "eraser") {
                                setDrawPenTypeId(t.id);
                              } else {
                                setDrawEraserTypeId(t.id);
                              }
                              setDrawTypeOpen(false);
                            }}
                            className="flex w-full items-center justify-center px-1 py-0 text-center"
                            style={{
                              minHeight: "2.5rem",
                              fontWeight: selected ? 700 : 400,
                              backgroundColor: selected
                                ? "var(--surface-alt)"
                                : undefined,
                            }}
                          >
                            <span className="text-xs">{t.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {drawOpen && (
                    <div
                      className="absolute inset-x-0 z-10 grid border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="描画パネル"
                      style={{
                        bottom: "4.25rem",
                        gridTemplateColumns: "2fr 2fr 4fr 2fr",
                      }}
                    >
                      <button
                        type="button"
                        aria-label="描画色"
                        aria-pressed={colorPickerOpen}
                        onClick={() => {
                          setDrawTypeOpen(false);
                          setColorPickerOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">色</span>
                        <span
                          aria-hidden="true"
                          data-draw-swatch="true"
                          className="block h-6 w-10 border border-[var(--border)]"
                          style={{ backgroundColor: drawColor }}
                        />
                      </button>
                      <button
                        type="button"
                        aria-label="種類"
                        aria-pressed={drawTypeOpen}
                        onClick={() => {
                          setColorPickerOpen(false);
                          setDrawTypeOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">種類</span>
                        <span className="text-xs font-semibold leading-tight">
                          {drawTool !== "eraser"
                            ? drawPenType.name
                            : drawEraserType.name}
                        </span>
                      </button>
                      <label
                        className="flex flex-col items-center justify-center gap-0.5 px-2 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          太さ {drawBrush}
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={DRAW_BRUSH_SIZES.length - 1}
                          step={1}
                          aria-label="ブラシの太さ"
                          value={Math.max(0, DRAW_BRUSH_SIZES.indexOf(drawBrush))}
                          onChange={(e) => {
                            const s = DRAW_BRUSH_SIZES[Number(e.target.value)];
                            if (s != null) setDrawBrush(s);
                          }}
                          onPointerDown={() => setDrawBrushChanging(true)}
                          onPointerUp={() => setDrawBrushChanging(false)}
                          onLostPointerCapture={() => setDrawBrushChanging(false)}
                          onFocus={() => setDrawBrushChanging(true)}
                          onBlur={() => setDrawBrushChanging(false)}
                          className="w-full min-w-0"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </label>
                      <button
                        type="button"
                        aria-label="描画モード"
                        aria-pressed={drawTool === "eraser"}
                        onClick={() =>
                          switchDrawTool(
                            drawTool === "pen"
                              ? "line"
                              : drawTool === "line"
                                ? "eraser"
                                : "pen",
                          )
                        }
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">モード</span>
                        <span className="text-sm font-semibold leading-tight">
                          {drawTool === "eraser"
                            ? "消しゴム"
                            : drawTool === "line"
                              ? "直線"
                              : "ペン"}
                        </span>
                      </button>
                    </div>
                  )}
                  {editError && (
                    <p
                      role="alert"
                      className="absolute left-2 max-w-[calc(100%-1rem)] border border-[var(--err)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--err)]"
                      style={{ top: "4.25rem" }}
                    >
                      {editError}
                    </p>
                  )}
                  {filterOpen && filterFunc === "tone" && (
                    <div
                      className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      data-filter-popup="true"
                      aria-label="色補正の調整"
                      style={{ bottom: "7.75rem" }}
                    >
                      {/* 4 rows x 3 columns (keim 2026-12-03):
                          every row is label 20% / slider 60% /
                          button 20%. Buttons: reset on the
                          first row, フィルタオフ (hold to show
                          the source) on the third — right
                          above the 確定 on the last row — and
                          the second row stays empty. */}
                      <div className="flex flex-col">
                        {(
                          [
                            ["brightness", "明度", -50, 50, 5],
                            ["saturation", "彩度", -100, 100, 10],
                            ["contrast", "明暗", -50, 50, 5],
                            ["temperature", "温度", -50, 50, 5],
                          ] as const
                        ).map(([key, label, rangeMin, rangeMax, rangeStep], rowIdx) => (
                          <div
                            key={key}
                            className="grid"
                            style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                          >
                            <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                              {label} {filterTone[key] > 0 ? `+${filterTone[key]}%` : `${filterTone[key]}%`}
                            </span>
                            <input
                              type="range"
                              min={rangeMin}
                              max={rangeMax}
                              step={rangeStep}
                              value={filterTone[key]}
                              aria-label={`${label}の調整`}
                              onChange={(e) => {
                                const next = {
                                  ...filterTone,
                                  [key]: Number(e.target.value),
                                };
                                setFilterTone(next);
                                updateFilterPreview("tone", next);
                              }}
                              className="min-w-0 w-full self-center"
                              style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                            />
                            {rowIdx === 0 ? (
                              <button
                                type="button"
                                aria-label="色補正をリセット"
                                onClick={() => resetFilterTone()}
                                className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                                style={{ minHeight: "2.25rem" }}
                              >
                                リセット
                              </button>
                            ) : rowIdx === 3 ? (
                              <button
                                type="button"
                                aria-label="色補正を確定"
                                onClick={() => confirmFilter("tone")}
                                className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                                style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                              >
                                確定
                              </button>
                            ) : rowIdx === 2 ? (
                              <button
                                type="button"
                                aria-label="フィルタオフ"
                                aria-pressed={filterBypass}
                                onPointerDown={(e) => {
                                  e.preventDefault();
                                  setFilterBypass(true);
                                }}
                                onPointerUp={() => setFilterBypass(false)}
                                onPointerLeave={() => setFilterBypass(false)}
                                onPointerCancel={() => setFilterBypass(false)}
                                onContextMenu={(e) => e.preventDefault()}
                                className="flex items-center justify-center px-1 py-0"
                                style={{
                                  minHeight: "2.25rem",
                                  backgroundColor: filterBypass
                                    ? "var(--surface-alt)"
                                    : undefined,
                                  touchAction: "none",
                                  userSelect: "none",
                                  WebkitUserSelect: "none",
                                  WebkitTouchCallout: "none",
                                }}
                              >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                              </button>
                            ) : (
                              <div />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {filterOpen && filterFunc === "blur" && (
                    <div
                      className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      data-filter-popup="true"
                      aria-label="ブラーの調整"
                      style={{ bottom: "7.75rem" }}
                    >
                      {/* 3 rows x 3 columns (keim 2026-12-03):
                          every row is label 20% / slider 60% /
                          button 20% — link toggle on the 水平
                          row, フィルタオフ (hold to show the
                          source) on the 垂直 row, 確定 on the
                          角度 row. While linked, the vertical
                          length follows the horizontal one
                          and its slider is disabled. */}
                      <div className="flex flex-col">
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            水平 {BLUR_PX_LIST[blurHIdx]}px
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={BLUR_PX_LIST.length - 1}
                            step={1}
                            value={blurHIdx}
                            aria-label="水平ブラー"
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              setBlurHIdx(v);
                              if (blurLinked) setBlurVIdx(v);
                            }}
                            onPointerUp={() => updateFilterPreview("blur")}
                            className="min-w-0 w-full self-center"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="水平と垂直をリンク"
                            aria-pressed={blurLinked}
                            onClick={() => toggleBlurLink()}
                            className="flex items-center justify-center px-1 py-0"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: blurLinked
                                ? "var(--surface-alt)"
                                : undefined,
                            }}
                          >
                            {blurLinked ? (
                              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                              </svg>
                            ) : (
                              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                <path d="m2 2 20 20" />
                              </svg>
                            )}
                          </button>
                        </div>
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            垂直 {BLUR_PX_LIST[blurVIdx]}px
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={BLUR_PX_LIST.length - 1}
                            step={1}
                            value={blurVIdx}
                            aria-label="垂直ブラー"
                            disabled={blurLinked}
                            onChange={(e) => setBlurVIdx(Number(e.target.value))}
                            onPointerUp={() => updateFilterPreview("blur")}
                            className="min-w-0 w-full self-center disabled:opacity-50"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="フィルタオフ"
                            aria-pressed={filterBypass}
                            onPointerDown={(e) => {
                              e.preventDefault();
                              setFilterBypass(true);
                            }}
                            onPointerUp={() => setFilterBypass(false)}
                            onPointerLeave={() => setFilterBypass(false)}
                            onPointerCancel={() => setFilterBypass(false)}
                            onContextMenu={(e) => e.preventDefault()}
                            className="flex items-center justify-center px-1 py-0"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: filterBypass
                                ? "var(--surface-alt)"
                                : undefined,
                              touchAction: "none",
                              userSelect: "none",
                              WebkitUserSelect: "none",
                              WebkitTouchCallout: "none",
                            }}
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                          </button>
                        </div>
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            角度 {blurAngle}°
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={180}
                            step={5}
                            value={blurAngle}
                            aria-label="ブラー角度"
                            onChange={(e) => setBlurAngle(Number(e.target.value))}
                            onPointerUp={() => updateFilterPreview("blur")}
                            className="min-w-0 w-full self-center"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="ブラーを確定"
                            onClick={() => confirmFilter("blur")}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                          >
                            確定
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                  {filterOpen && filterFunc === "mosaic" && (
                    <div
                      className="absolute inset-x-0 z-20 grid border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      data-filter-popup="true"
                      aria-label="モザイクの調整"
                      style={{ bottom: "7.75rem" }}
                    >
                      {/* 2 rows x 3 columns — the blur / tone
                          popup format: label 20% / slider 60% /
                          button 20% — フィルタオフ (hold to
                          show the source) on the block row,
                          確定 on the row below it. */}
                      <div className="flex flex-col">
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            サイズ {MOSAIC_BLOCK_LIST[mosaicBlockIdx]}px
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={MOSAIC_BLOCK_LIST.length - 1}
                            step={1}
                            value={mosaicBlockIdx}
                            aria-label="モザイクのサイズ"
                            onChange={(e) => setMosaicBlockIdx(Number(e.target.value))}
                            onPointerUp={() => updateFilterPreview("mosaic")}
                            className="min-w-0 w-full self-center"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="フィルタオフ"
                            aria-pressed={filterBypass}
                            onPointerDown={(e) => {
                              e.preventDefault();
                              setFilterBypass(true);
                            }}
                            onPointerUp={() => setFilterBypass(false)}
                            onPointerLeave={() => setFilterBypass(false)}
                            onPointerCancel={() => setFilterBypass(false)}
                            onContextMenu={(e) => e.preventDefault()}
                            className="flex items-center justify-center px-1 py-0"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: filterBypass
                                ? "var(--surface-alt)"
                                : undefined,
                              touchAction: "none",
                              userSelect: "none",
                              WebkitUserSelect: "none",
                              WebkitTouchCallout: "none",
                            }}
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                          </button>
                        </div>
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span />
                          <span />
                          <button
                            type="button"
                            aria-label="モザイクを確定"
                            onClick={() => confirmFilter("mosaic")}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                          >
                            確定
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                  {inpaintOpen && filterFunc === "inpaint" && (
                    <>
                      {/* Panel + popup (keim 2026-12-14): the
                          panel shows on tool entry with the
                          popup hidden; selecting a function
                          shows the popup — upper row fixed
                          プロンプト/ブラー/デノイズ/生成 at
                          2:1:1:1 （生成 black-inverted), lower
                          row per function with 確定 (red). */}
                      {inpaintFunc !== null && (
                        <div
                          className="absolute inset-x-0 border-t border-[var(--border)] bg-[var(--surface)]"
                          role="group"
                          data-ai-popup="true"
                          aria-label="AIポップアップ"
                          style={{
                            bottom: "7.75rem",
                            zIndex:
                              maskBlurPopupOpen || inpaintDenoisePopupOpen
                                ? 40
                                : 20,
                          }}
                        >
                          {inpaintFunc !== "eraser" && (
                          <div
                            className="relative grid"
                            style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr" }}
                          >
                        <button
                          type="button"
                          aria-label="インペイント用プロンプトを編集"
                          onClick={() => {
                            setTextTarget("inpaint");
                            switchTab("text");
                          }}
                          className="min-w-0 overflow-hidden whitespace-nowrap px-2 py-0 text-left text-[11px] text-[var(--text)]"
                          style={{ minHeight: "2.5rem" }}
                        >
                          {(inpaintPrompt ?? prompt).trim() !== "" ? (
                            inpaintPrompt ?? prompt
                          ) : (
                            <span className="text-[var(--dim)]">
                              インペイント用プロンプト
                            </span>
                          )}
                        </button>
                            {renderInpaintBlurDenoiseCells()}
                            <button
                              type="button"
                              aria-label="インペイント生成"
                              disabled={
                                sdInpaint.isPending ||
                                !activePainted ||
                                !activeVisible ||
                                (inpaintFunc === "face"
                                  ? !faceBoxes.some((b) => b.selected)
                                  : inpaintFunc !== "outpaint" && !cropUsable)
                              }
                              onClick={() => {
                                // Generate closes the blur/denoise
                                // popups (keim 2026-12-15).
                                setMaskBlurPopupOpen(false);
                                setMaskBlurChanging(false);
                                setInpaintDenoisePopupOpen(false);
                                if (inpaintFunc === "outpaint") runOutpaint();
                                else if (inpaintFunc === "face") runFaceInpaint();
                                else runInpaint();
                              }}
                              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                              style={{
                                minHeight: "2rem",
                                margin: "0.25rem",
                                borderRadius: "var(--radius)",
                                backgroundColor: "#000000",
                                color: "#ffffff",
                              }}
                            >
                              <span className="text-xs font-semibold leading-none">
                                {sdInpaint.isPending ? "生成中" : "生成"}
                              </span>
                            </button>
                          </div>
                          )}
                          {renderInpaintPopupLower()}
                        </div>
                      )}
                      <div
                        className="absolute inset-x-0 z-10"
                        style={{ bottom: "4.25rem" }}
                      >
                        {renderInpaintToolPanel()}
                      </div>
                    </>
                  )}
                  {dofOpen && (
                    <div
                      className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      data-filter-popup="true"
                      aria-label="焦点深度の調整"
                      style={{ bottom: "7.75rem" }}
                    >
                      {/* 2 rows x 3 columns — the blur / tone
                          popup format (keim 2026-12-04): label
                          20% / slider 60% / button 20%. The
                          vignetting slider sits ABOVE the blur
                          strength; its row carries the
                          filter-off button (hold to compare
                          against the unfiltered source), the
                          strength row the 確定. */}
                      <div className="flex flex-col">
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            減光 {dofVignette}
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={10}
                            step={1}
                            value={dofVignette}
                            aria-label="減光"
                            onChange={(e) => setDofVignette(Number(e.target.value))}
                            onPointerUp={() => updateDofPreview()}
                            className="min-w-0 w-full self-center"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="フィルタオフ"
                            aria-pressed={dofBypass}
                            onPointerDown={(e) => {
                              e.preventDefault();
                              setDofBypass(true);
                            }}
                            onPointerUp={() => setDofBypass(false)}
                            onPointerLeave={() => setDofBypass(false)}
                            onPointerCancel={() => setDofBypass(false)}
                            onContextMenu={(e) => e.preventDefault()}
                            className="flex items-center justify-center px-1 py-0"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: dofBypass
                                ? "var(--surface-alt)"
                                : undefined,
                              touchAction: "none",
                              userSelect: "none",
                              WebkitUserSelect: "none",
                              WebkitTouchCallout: "none",
                            }}
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                              <circle cx="12" cy="12" r="3" />
                            </svg>
                          </button>
                        </div>
                        <div
                          className="grid"
                          style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                        >
                          <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                            強度 {dofStrength}
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={10}
                            step={0.5}
                            value={dofStrength}
                            aria-label="強度"
                            onChange={(e) => setDofStrength(Number(e.target.value))}
                            onPointerUp={() => updateDofPreview()}
                            className="min-w-0 w-full self-center"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                          <button
                            type="button"
                            aria-label="焦点深度を確定"
                            onClick={() => confirmDof()}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                          >
                            確定
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                  {filterOpen && (
                    <div
                      className="absolute inset-x-0 z-10 grid border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="フィルターパネル"
                      style={{ bottom: "4.25rem", gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
                    >
                      <button
                        type="button"
                        aria-label="色補正"
                        aria-pressed={filterFunc === "tone"}
                        disabled={!activePainted || !activeVisible}
                        onClick={() => selectFilterFunc("tone")}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem",
                          backgroundColor:
                            filterFunc === "tone"
                              ? "var(--surface-alt)"
                              : undefined,
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 22C6.49 22 2 17.51 2 12S6.49 2 12 2s10 4.04 10 9c0 3.31-2.69 6-6 6h-1.77c-.28 0-.5.22-.5.5 0 .12.05.23.13.33.41.47.64 1.06.64 1.67A2.5 2.5 0 0 1 12 22z" />
                          <circle cx="13.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
                          <circle cx="17.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
                          <circle cx="8.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
                          <circle cx="6.5" cy="12.5" r="1" fill="currentColor" stroke="none" />
                        </svg>
                        <span className="text-[10px] font-semibold leading-none">色補正</span>
                      </button>
                      <button
                        type="button"
                        aria-label="焦点深度"
                        aria-pressed={filterFunc === "dof"}
                        disabled={estimateDepth.isPending || drawLayers.length >= DRAW_LAYER_MAX || !activePainted || !activeVisible}
                        onClick={() => {
                          if (dofOpen) closeFilterSession();
                          else startDof();
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem",
                          backgroundColor:
                            filterFunc === "dof"
                              ? "var(--surface-alt)"
                              : undefined,
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                          <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                          <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                          <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                        <span className="text-[10px] font-semibold leading-none">焦点深度</span>
                      </button>
                      <button
                        type="button"
                        aria-label="ブラー"
                        aria-pressed={filterFunc === "blur"}
                        disabled={!activePainted || !activeVisible}
                        onClick={() => selectFilterFunc("blur")}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem",
                          backgroundColor:
                            filterFunc === "blur"
                              ? "var(--surface-alt)"
                              : undefined,
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z" />
                        </svg>
                        <span className="text-[10px] font-semibold leading-none">ブラー</span>
                      </button>
                      <button
                        type="button"
                        aria-label="モザイク"
                        aria-pressed={filterFunc === "mosaic"}
                        disabled={!activePainted || !activeVisible}
                        onClick={() => selectFilterFunc("mosaic")}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem",
                          backgroundColor:
                            filterFunc === "mosaic"
                              ? "var(--surface-alt)"
                              : undefined,
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="3" y="3" width="8" height="8" />
                          <rect x="13" y="3" width="8" height="8" />
                          <rect x="3" y="13" width="8" height="8" />
                          <rect x="13" y="13" width="8" height="8" fill="currentColor" stroke="none" />
                        </svg>
                        <span className="text-[10px] font-semibold leading-none">モザイク</span>
                      </button>
                    </div>
                  )}
                  {cropNotice && (
                    <p
                      role="status"
                      className="absolute left-2 top-2 z-20 max-w-[calc(100%-1rem)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                    >
                      {cropNotice}
                    </p>
                  )}
                  {removeBg.isPending && (
                    <div
                      className="absolute inset-0 z-30 flex items-center justify-center"
                      style={{ background: "rgba(0, 0, 0, 0.25)" }}
                      role="status"
                      aria-label="自動選択の処理中"
                    >
                      <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                        処理中...
                      </p>
                    </div>
                  )}
                  {estimateDepth.isPending && (
                    <div
                      className="absolute inset-0 z-30 flex items-center justify-center"
                      style={{ background: "rgba(0, 0, 0, 0.25)" }}
                      role="status"
                      aria-label="焦点深度の処理中"
                    >
                      <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                        処理中...
                      </p>
                    </div>
                  )}
                  {lamaInpaint.isPending && (
                    <div
                      className="absolute inset-0 z-30 flex items-center justify-center"
                      style={{ background: "rgba(0, 0, 0, 0.25)" }}
                      role="status"
                      aria-label="消しゴムの処理中"
                    >
                      <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                        処理中...
                      </p>
                    </div>
                  )}
                  {cropOpen && cropSizeOpen && (
                    <div
                      data-size-spec-popup="true"
                      className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)] py-1"
                      role="group"
                      aria-label="サイズ指定"
                      style={{ bottom: "7.75rem" }}
                    >
                      <div className="grid grid-cols-6">
                        {SIZE_LANDSCAPE_ROW.slice(1).map((item) => cropRatioButton(item))}
                        {SIZE_PORTRAIT_COL.map((item) => cropRatioButton(item))}
                        {cropRatioButton({ key: "1:1" })}
                        <div />
                        <div />
                        {cropAnchorButton("bottomLeft", "左下")}
                        {cropAnchorButton("center", "中央")}
                        {cropAnchorButton("topRight", "右上")}
                      </div>
                    </div>
                  )}
                  {cropOpen && autoSelectOpen && (
                    <div
                      className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="自動選択のモデル"
                      style={{ bottom: "7.75rem" }}
                    >
                      <div className="grid grid-cols-1">
                        {AUTO_SELECT_MODELS.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            aria-label={m.id}
                            disabled={removeBg.isPending}
                            onClick={() => doAutoSelect(m.id)}
                            className="flex items-center justify-center gap-1.5 px-1 py-0 disabled:opacity-50"
                            style={{ minHeight: "2.75rem" }}
                          >
                            <span className="font-semibold">{m.id}</span>
                            <span className="text-sm text-[var(--dim)]">（{m.label}）</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {cropOpen && (
                    <div
                      className="absolute inset-x-0 z-10 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="切抜パネル"
                      style={{ bottom: "4.25rem" }}
                    >
                      <div className="grid grid-cols-6">
                        <button
                          type="button"
                          aria-label="サイズ指定"
                          aria-expanded={cropSizeOpen}
                          onClick={() => {
                            setCropSizeOpen((v) => !v);
                            setAutoSelectOpen(false);
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M15 3h6v6" />
                            <path d="M9 21H3v-6" />
                            <path d="M21 3l-7 7" />
                            <path d="M3 21l7-7" />
                          </svg>
                          <span className="whitespace-nowrap">サイズ指定</span>
                        </button>
                        <button
                          type="button"
                          aria-label="自動選択"
                          aria-expanded={autoSelectOpen}
                          disabled={
                            removeBg.isPending ||
                            !(drawLayers.find((l) => l.id === activeDrawLayerId)?.painted ?? false)
                          }
                          onClick={() => {
                            setAutoSelectOpen((v) => !v);
                            setCropSizeOpen(false);
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                            <circle cx="12" cy="7" r="4" />
                          </svg>
                          自動選択
                        </button>
                        
                        <button
                          type="button"
                          aria-label="選択範囲を切り取り"
                          disabled={!cropClosed || !cropUsable}
                          onClick={() => {
                            setCropSizeOpen(false);
                            doCropCut();
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="6" cy="6" r="3" />
                            <path d="M8.12 8.12 12 12" />
                            <path d="M20 4 8.12 15.88" />
                            <circle cx="6" cy="18" r="3" />
                            <path d="M14.8 14.8 20 20" />
                          </svg>
                          切り取り
                        </button>
                        <button
                          type="button"
                          aria-label="選択範囲をコピー"
                          disabled={!cropClosed || !cropUsable}
                          onClick={() => {
                            setCropSizeOpen(false);
                            doCropCopy();
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="9" y="9" width="12" height="12" rx="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                          コピー
                        </button><button
                          type="button"
                          aria-label="マスク分離"
                          disabled={!cropClosed || !cropUsable || drawLayers.length >= DRAW_LAYER_MAX}
                          onClick={() => {
                            setCropSizeOpen(false);
                            doMaskSeparate();
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                            <path d="M12 8v5" />
                            <path d="m9.5 10.5 2.5-2.5 2.5 2.5" />
                          </svg>
                          マスク分離
                        </button>
                        
                        <button
                          type="button"
                          aria-label="貼り付け"
                          disabled={!hasDrawClipboard || drawLayers.length >= DRAW_LAYER_MAX}
                          onClick={() => {
                            setCropSizeOpen(false);
                            if (doCropPaste()) selectProcessTool("layer");
                          }}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="8" y="2" width="8" height="4" rx="1" />
                            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                          </svg>
                          貼り付け
                        </button>
                      </div>
                    </div>
                  )}
                  {layerOpen && (
                    <>
                    {/* The layer tool (keim 2026-12-06 rework):
                        no layer list and no modal backdrop.
                        The pane shows the thumbnail rail (right
                        edge, as with the other tools), the former
                        property panel as a popup above the action
                        row, and the 4-button action row in the
                        usual panel slot. The property panel is
                        5/6 wide and left-aligned so the rail
                        thumbnails stay visible beside it; its
                        popups stack above it at the same width.
                        Five equal buttons (keim 2026-12-19):
                        visibility / blend / outline / alpha /
                        type. Alpha is a numeric button opening
                        a slider popup; type is normal-only for
                        now. All act on the active layer. */}
                    {blendPopupOpen && (
                      <div
                        className="absolute z-30 border border-[var(--border)] bg-[var(--surface)]"
                        role="group"
                        aria-label="合成の選択"
                        style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                      >
                        <div className="grid grid-cols-4">
                          {DRAW_BLEND_MODES.map((m) => (
                            <button
                              key={m.value}
                              type="button"
                              aria-label={m.label}
                              aria-pressed={activeBlend === m.value}
                              onClick={() => {
                                setDrawLayerBlend(activeDrawLayerId, m.value);
                                setBlendPopupOpen(false);
                              }}
                              className="flex items-center justify-center px-1 py-0 text-[11px] font-semibold"
                              style={{
                                minHeight: "2.5rem",
                                backgroundColor:
                                  activeBlend === m.value
                                    ? "var(--surface-alt)"
                                    : undefined,
                              }}
                            >
                              {m.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {outlinePopupOpen && (
                      <div
                        className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1"
                        role="group"
                        aria-label="輪郭線効果"
                        style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                      >
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "3.5rem 1fr 1fr 1fr" }}
                        >
                          <button
                            type="button"
                            aria-label="輪郭線の有効切替"
                            aria-pressed={activeOutline.enabled}
                            onClick={() =>
                              updateOutlineEffect({
                                enabled: !activeOutline.enabled,
                              })
                            }
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: activeOutline.enabled
                                ? "var(--surface-alt)"
                                : undefined,
                            }}
                          >
                            {activeOutline.enabled ? "ON" : "OFF"}
                          </button>
                          {(
                            [
                              ["outside", "外側"],
                              ["inside", "内側"],
                              ["center", "中心"],
                            ] as const
                          ).map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              aria-label={`輪郭線の位置：${label}`}
                              aria-pressed={activeOutline.position === value}
                              onClick={() =>
                                updateOutlineEffect({ position: value })
                              }
                              className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                              style={{
                                minHeight: "2.25rem",
                                backgroundColor:
                                  activeOutline.position === value
                                    ? "var(--surface-alt)"
                                    : undefined,
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "5.5rem 1fr" }}
                        >
                          <span className="text-xs font-semibold">
                            太さ {activeOutline.width}px
                          </span>
                          <input
                            type="range"
                            min={0.5}
                            max={64}
                            step={0.5}
                            aria-label="輪郭線の太さ"
                            value={activeOutline.width}
                            onChange={(e) =>
                              updateOutlineEffect({
                                width: Number(e.target.value),
                              })
                            }
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "5.5rem 1fr 1fr 1fr" }}
                        >
                          <span className="text-xs font-semibold">色</span>
                          <button
                            type="button"
                            aria-label="輪郭線の色：黒"
                            aria-pressed={activeOutline.color === "#000000"}
                            onClick={() =>
                              updateOutlineEffect({ color: "#000000" })
                            }
                            className="flex items-center justify-center px-1 py-0"
                            style={{ minHeight: "2.25rem" }}
                          >
                            <span
                              aria-hidden="true"
                              className="block h-5 w-8 border border-[var(--border)]"
                              style={{ backgroundColor: "#000000" }}
                            />
                          </button>
                          <button
                            type="button"
                            aria-label="輪郭線の色：白"
                            aria-pressed={activeOutline.color === "#ffffff"}
                            onClick={() =>
                              updateOutlineEffect({ color: "#ffffff" })
                            }
                            className="flex items-center justify-center px-1 py-0"
                            style={{ minHeight: "2.25rem" }}
                          >
                            <span
                              aria-hidden="true"
                              className="block h-5 w-8 border border-[var(--border)]"
                              style={{ backgroundColor: "#ffffff" }}
                            />
                          </button>
                          <button
                            type="button"
                            aria-label="輪郭線の色：カスタム"
                            aria-expanded={outlineColorPickerOpen}
                            onClick={() =>
                              setOutlineColorPickerOpen((v) => !v)
                            }
                            className="flex items-center justify-center px-1 py-0"
                            style={{ minHeight: "2.25rem" }}
                          >
                            <span
                              aria-hidden="true"
                              className="block h-5 w-8 border border-[var(--border)]"
                              style={{ backgroundColor: activeOutline.color }}
                            />
                          </button>
                        </div>
                        {outlineColorPickerOpen && (
                          <HexColorPicker
                            color={activeOutline.color}
                            onChange={(color) =>
                              updateOutlineEffect({ color })
                            }
                            style={{ width: "100%", height: 140 }}
                          />
                        )}
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "5.5rem 1fr" }}
                        >
                          <span className="text-xs font-semibold">
                            不透明度 {activeOutline.opacity}%
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            aria-label="輪郭線の不透明度"
                            value={activeOutline.opacity}
                            onChange={(e) =>
                              updateOutlineEffect({
                                opacity: Number(e.target.value),
                              })
                            }
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "5.5rem 1fr" }}
                        >
                          <span className="text-xs font-semibold">
                            閾値 {activeOutline.threshold}
                          </span>
                          <input
                            type="range"
                            min={1}
                            max={255}
                            step={1}
                            aria-label="輪郭線の閾値"
                            value={activeOutline.threshold}
                            onChange={(e) =>
                              updateOutlineEffect({
                                threshold: Number(e.target.value),
                              })
                            }
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                      </div>
                    )}
                    {alphaPopupOpen && (
                      <div
                        className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1"
                        role="group"
                        aria-label="アルファの調整"
                        style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                      >
                        <div
                          className="grid items-center gap-1"
                          style={{ gridTemplateColumns: "5.5rem 1fr" }}
                        >
                          <span className="text-xs font-semibold">
                            アルファ {activeAlpha}%
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            aria-label="レイヤーのアルファ値"
                            value={activeAlpha}
                            onChange={(e) =>
                              setDrawLayerAlpha(activeDrawLayerId, Number(e.target.value))
                            }
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                      </div>
                    )}
                    {layerTypePopupOpen && (
                      <div
                        className="absolute z-30 border border-[var(--border)] bg-[var(--surface)]"
                        role="group"
                        aria-label="種類の選択"
                        style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                      >
                        <div className="grid grid-cols-1">
                          <button
                            type="button"
                            aria-label="ノーマル"
                            aria-pressed={true}
                            onClick={() => setLayerTypePopupOpen(false)}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{
                              minHeight: "2.5rem",
                              backgroundColor: "var(--surface-alt)",
                            }}
                          >
                            ノーマル
                          </button>
                        </div>
                      </div>
                    )}
                    <div
                      className="absolute z-20 grid border-y border-r border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="プロパティパネル"
                      style={{
                        bottom: "7.75rem",
                        left: 0,
                        width: "calc(100% * 5 / 6)",
                        gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
                      }}
                    >
                      <button
                        type="button"
                        aria-label="レイヤーの可視切替"
                        aria-pressed={activeVisible}
                        onClick={() => toggleDrawLayerVisible(activeDrawLayerId)}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          {activeVisible ? "表示" : "非表示"}
                        </span>
                        {activeVisible ? (
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        ) : (
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
                            <path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.2 17.2 0 0 1-2.16 3.19" />
                            <path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.39-1.61" />
                            <path d="m2 2 20 20" />
                          </svg>
                        )}
                      </button>
                      <button
                        type="button"
                        aria-label="レイヤーの合成"
                        aria-expanded={blendPopupOpen}
                        onClick={() => {
                          setOutlinePopupOpen(false);
                          setAlphaPopupOpen(false);
                          setLayerTypePopupOpen(false);
                          setBlendPopupOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          合成
                        </span>
                        <span
                          className="whitespace-nowrap font-semibold leading-tight"
                          style={{ fontSize: "0.65rem" }}
                        >
                          {DRAW_BLEND_MODES.find((m) => m.value === activeBlend)?.label ?? "通常"}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="レイヤーの輪郭線"
                        aria-expanded={outlinePopupOpen}
                        onClick={() => {
                          setBlendPopupOpen(false);
                          setAlphaPopupOpen(false);
                          setLayerTypePopupOpen(false);
                          setOutlinePopupOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          輪郭
                        </span>
                        <span
                          className="whitespace-nowrap font-semibold leading-tight"
                          style={{ fontSize: "0.65rem" }}
                        >
                          {activeOutline.enabled
                            ? `${activeOutline.width}px`
                            : "OFF"}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="レイヤーのアルファ"
                        aria-expanded={alphaPopupOpen}
                        onClick={() => {
                          setBlendPopupOpen(false);
                          setOutlinePopupOpen(false);
                          setLayerTypePopupOpen(false);
                          setAlphaPopupOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          アルファ
                        </span>
                        <span
                          className="whitespace-nowrap font-semibold leading-tight"
                          style={{ fontSize: "0.65rem" }}
                        >
                          {activeAlpha}%
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="レイヤーの種類"
                        aria-expanded={layerTypePopupOpen}
                        onClick={() => {
                          setBlendPopupOpen(false);
                          setOutlinePopupOpen(false);
                          setAlphaPopupOpen(false);
                          setLayerTypePopupOpen((v) => !v);
                        }}
                        className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                        style={{ minHeight: "3.25rem" }}
                      >
                        <span className="text-xs font-semibold leading-none">
                          種類
                        </span>
                        <span
                          className="whitespace-nowrap font-semibold leading-tight"
                          style={{ fontSize: "0.65rem" }}
                        >
                          ノーマル
                        </span>
                      </button>
                    </div>
                    {layerOpen && (
                      <button
                        type="button"
                        aria-label="コマ枠マスクを全体に戻す"
                        onClick={() => {
                          setPanelMask(null);
                          ensurePanelCapacity(null, false);
                        }}
                        className="absolute left-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-semibold text-[var(--text)]"
                        style={{
                          bottom: "11.5rem",
                          minHeight: "2.25rem",
                        }}
                      >
                        枠を全体に
                      </button>
                    )}
                    <div
                      className="absolute inset-x-0 z-[18] border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      aria-label="レイヤーパネル"
                      style={{ bottom: "4.25rem" }}
                    >
                      <div className="border-b border-[var(--border)]">
                        <span className="flex items-center px-3 text-xs">
                          コマ枠マスク
                          {panelMask
                            ? ` ${panelMask.map((pt) => `(${pt.x},${pt.y})`).join(" ")}`
                            : "（全体）"}
                          {drawNatural
                            ? ` ${panelLogicalSize(panelMask, drawNatural, panelOrigin).w}x${panelLogicalSize(panelMask, drawNatural, panelOrigin).h}（確保${panelCapacity.w}x${panelCapacity.h}）`
                            : ""}
                        </span>
                      </div>
                      <div
                        className="grid"
                        style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}
                      >
                        <button
                          type="button"
                          aria-label="レイヤーを追加"
                          disabled={drawLayers.length >= DRAW_LAYER_MAX}
                          onClick={() => addDrawLayer()}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                            <path d="M12 5v14" />
                            <path d="M5 12h14" />
                          </svg>
                          新規
                        </button>
                        <button
                          type="button"
                          aria-label="レイヤーを複製"
                          disabled={drawLayers.length >= DRAW_LAYER_MAX}
                          onClick={() => duplicateDrawLayer()}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="9" y="9" width="12" height="12" rx="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                          複製
                        </button>
                        <button
                          type="button"
                          aria-label="レイヤ切抜"
                          disabled={!activePainted}
                          onClick={() => cropCanvasToActiveLayer()}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                            <path d="M16 3h3a2 2 0 0 1 2 2v3" />
                            <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                            <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
                          </svg>
                          <span className="whitespace-nowrap">レイヤ切抜</span>
                        </button>
                        <button
                          type="button"
                          aria-label="レイヤーを下と統合"
                          disabled={(drawLayers.findIndex((l) => l.id === activeDrawLayerId) ?? 0) <= 0}
                          onClick={() => mergeDrawLayerDown()}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="m7 4 5 5 5-5" />
                            <path d="m7 11 5 5 5-5" />
                            <path d="M5 21h14" />
                          </svg>
                          統合
                        </button>
                        <button
                          type="button"
                          aria-label="マスク統合"
                          disabled={
                            (drawLayers.findIndex((l) => l.id === activeDrawLayerId) ?? 0) <= 0 ||
                            !activePainted
                          }
                          onClick={() => doMaskMerge()}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                            <path d="M12 9v6" />
                            <path d="m9.5 12.5 2.5 2.5 2.5-2.5" />
                          </svg>
                          マスク統合
                        </button>
                        <button
                          type="button"
                          aria-label="レイヤーを削除"
                          disabled={drawLayers.length <= 1}
                          onClick={() => deleteDrawLayer(activeDrawLayerId)}
                          className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                          style={{ minHeight: "3.25rem" }}
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M4 7h16" />
                            <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                            <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
                          </svg>
                          削除
                        </button>
                      </div>
                    </div>
                    </>
                  )}
                  {downloadOpen && (
                    <div
                      className="absolute inset-x-0 z-10 grid border-t bg-[var(--surface)]"
                      role="group"
                      aria-label="ダウンロードパネル"
                      style={{
                        bottom: "4.25rem",
                        gridTemplateColumns: "3fr 1fr 1fr",
                      }}
                    >
                      <input
                        type="text"
                        aria-label="ダウンロード名"
                        value={downloadName}
                        onChange={(e) => setDownloadName(e.target.value)}
                        className="min-w-0 border border-[var(--border)] bg-[var(--surface)] px-2 text-sm rounded-[var(--radius)]"
                        style={{ minHeight: "2.25rem", margin: "0.5rem 0.25rem 0.5rem 0.5rem" }}
                      />
                      <button
                        type="button"
                        aria-label="PNGでダウンロード"
                        onClick={() => downloadProcessImage("png")}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{ minHeight: "3.25rem" }}
                      >
                        PNG
                      </button>
                      <button
                        type="button"
                        aria-label="JPGでダウンロード"
                        onClick={() => downloadProcessImage("jpg")}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{ minHeight: "3.25rem" }}
                      >
                        JPG
                      </button>
                    </div>
                  )}
                  <div
                    role="group"
                    aria-label="加工メニュー"
                    className="absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-1 shadow-lg"
                    style={{
                      bottom: "calc(0.5rem + env(safe-area-inset-bottom))",
                      height: "3.375rem",
                    }}
                  >
                    <button
                      type="button"
                      aria-label="描画"
                      aria-pressed={drawOpen}
                      onClick={() => selectProcessTool("draw")}
                      className="flex items-center justify-center rounded-full disabled:opacity-50"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(drawOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                        <path d="m15 5 4 4" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="切抜"
                      aria-pressed={cropOpen}
                      onClick={() => selectProcessTool("crop")}
                      className="flex items-center justify-center rounded-full disabled:opacity-50"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(cropOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M6 2v14a2 2 0 0 0 2 2h14" />
                        <path d="M18 22V8a2 2 0 0 0-2-2H2" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="フィルター"
                      aria-pressed={filterOpen}
                      onClick={() => selectProcessTool("filter")}
                      data-filter-icon="sliders"
                      className="flex items-center justify-center rounded-full disabled:opacity-50"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(filterOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      {/* Sliders icon (keim 2026-12-11, F1):
                          the wand moved to inpaint so the two
                          no longer look alike. */}
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="21" x2="14" y1="4" y2="4" />
                        <line x1="10" x2="3" y1="4" y2="4" />
                        <line x1="21" x2="12" y1="12" y2="12" />
                        <line x1="8" x2="3" y1="12" y2="12" />
                        <line x1="21" x2="16" y1="20" y2="20" />
                        <line x1="12" x2="3" y1="20" y2="20" />
                        <line x1="14" x2="14" y1="2" y2="6" />
                        <line x1="8" x2="8" y1="10" y2="14" />
                        <line x1="16" x2="16" y1="18" y2="22" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="AI"
                      aria-pressed={inpaintOpen}
                      onClick={() => selectProcessTool("inpaint")}
                      className="flex items-center justify-center rounded-full disabled:opacity-50"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(inpaintOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      {/* Wand icon (keim 2026-12-11, F4):
                          inpaint's own mark now that filter
                          uses sliders. */}
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28c.47.47 1.24.47 1.72 0L21.64 5.36a1.21 1.21 0 0 0 0-1.72Z" />
                        <path d="m14 7 3 3" />
                        <path d="M5 6v4" />
                        <path d="M19 14v4" />
                        <path d="M10 2v2" />
                        <path d="M7 8H3" />
                        <path d="M21 16h-4" />
                        <path d="M11 3H9" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤー"
                      aria-pressed={layerOpen}
                      onClick={() => selectProcessTool("layer")}
                      className="flex items-center justify-center rounded-full"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(layerOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polygon points="12 2 2 7 12 12 22 7 12 2" />
                        <polyline points="2 17 12 22 22 17" />
                        <polyline points="2 12 12 17 22 12" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="ダウンロード"
                      aria-pressed={downloadOpen}
                      onClick={() => selectProcessTool("download")}
                      className="flex items-center justify-center rounded-full"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        ...(downloadOpen
                          ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                          : {}),
                      }}
                    >
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 4v11" />
                        <path d="M7 11l5 5 5-5" />
                        <path d="M4 20h16" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label="漫画（封鎖中）"
                      aria-pressed={false}
                      disabled
                      onClick={() => selectProcessTool("manga")}
                      className="flex items-center justify-center rounded-full"
                      style={{
                        width: "3rem",
                        height: "3rem",
                        opacity: 0.4,
                      }}
                    >
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="1" />
                        <path d="M3 12h18" />
                        <path d="M12 12v9" />
                      </svg>
                    </button>
                  </div>
                </>
              ) : (
                <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
                  <span className="px-4 text-center text-sm text-[var(--dim)]">
                    画像はまだありません。Editor で画像を設定してください。
                  </span>
                </div>
              )}
            </div>
          </section>
        )}
        {tab === "inpaint" && (
          <section
            aria-label="Inpaint"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows: "1fr auto",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            <div className="flex min-h-0 min-w-0 flex-col">
              {inpaintImageDisplay}
            </div>
            {renderInpaintParamPanel()}
          </section>
        )}

        {/* ============ Preview pane: the Editor's current image
            full-screen (the image display mirrors the Inpaint
            pane's), over a bottom thumbnail strip instead of the
            footer generate row (the footer is hidden on this
            pane). The strip is the merged preview list — outputs
            and uploads interleaved by time, newest first, left =
            newest — laid out in one horizontally scrolling row;
            tapping a thumbnail, or the image's left / right
            eighth, moves the preview through the list. The name
            plate (top-left) and the download / save / delete trio
            (bottom-right) are the Editor image area's own. The
            round pencil button (bottom-left) is the route into
            the Inpaint pane with the shown image; the round ×
            (top-right) closes back to the Editor. ============ */}
        {tab === "preview" && (
          <section
            aria-label="プレビュー"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows: "1fr auto",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            <div className="relative min-h-0 min-w-0">
              {editorSource.kind !== "none" && editorSource.displayUrl ? (
                <>
                  <div
                    ref={previewZoom.areaRef}
                    {...previewZoom.handlers}
                    className="absolute inset-0 flex items-center justify-center overflow-hidden bg-[var(--surface-alt)]"
                    style={{ touchAction: "none" }}
                  >
                    <img
                      src={editorSource.displayUrl}
                      alt="現在の画像"
                      draggable={false}
                      className="h-full w-full object-contain"
                      style={{ transform: previewZoom.transform }}
                    />
                  </div>
                  <button
                    type="button"
                    aria-label="左の画像へ移動"
                    disabled={previewIndex <= 0}
                    onClick={() => {
                      const item = mergedPreview[previewIndex - 1];
                      if (item) goToPreviewItem(item);
                    }}
                    className="absolute inset-y-0 left-0 w-[12.5%] cursor-pointer bg-transparent disabled:cursor-default"
                    style={{ minHeight: 0 }}
                  />
                  <button
                    type="button"
                    aria-label="右の画像へ移動"
                    disabled={
                      previewIndex < 0 ||
                      previewIndex >= mergedPreview.length - 1
                    }
                    onClick={() => {
                      const item = mergedPreview[previewIndex + 1];
                      if (item) goToPreviewItem(item);
                    }}
                    className="absolute inset-y-0 right-0 w-[12.5%] cursor-pointer bg-transparent disabled:cursor-default"
                    style={{ minHeight: 0 }}
                  />
                  {imageNamePlate("left-0")}
                  <button
                    type="button"
                    aria-label="プレビューを閉じる"
                    onClick={() => switchTab("editor")}
                    className="absolute right-2 top-2 z-10 flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                    style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
                  >
                    <svg
                      width="24"
                      height="24"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M6 6l12 12" />
                      <path d="M18 6L6 18" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    aria-label="画像加工へ移動"
                    onClick={() => {
                      setProcessSource(editorSource);
                      switchTab("process");
                    }}
                    className="absolute bottom-2 left-2 z-10 flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                    style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
                  >
                    <svg
                      width="24"
                      height="24"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                      <path d="m15 5 4 4" />
                    </svg>
                  </button>
                  {renderEditorImageButtons(previewAdoptButton)}
                  {(saveNotice || saveError) && (
                    <p
                      role={saveError ? "alert" : "status"}
                      className="absolute bottom-2 max-w-[calc(100%-11rem)] border bg-[var(--surface)] px-3 py-2 text-sm"
                      style={{
                        left: "4.5rem",
                        borderColor: saveError ? "var(--err)" : "var(--ok)",
                        color: saveError ? "var(--err)" : "var(--ok)",
                      }}
                    >
                      {saveError ?? saveNotice}
                    </p>
                  )}
                  {uploadError && (
                    <p
                      role="alert"
                      className="absolute bottom-2 max-w-[calc(100%-11rem)] border border-[var(--err)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--err)]"
                      style={{ left: "4.5rem" }}
                    >
                      {uploadError}
                    </p>
                  )}
                </>
              ) : (
                <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
                  <span className="px-4 text-center text-sm text-[var(--dim)]">
                    画像はまだありません。Editor で画像を設定してください。
                  </span>
                </div>
              )}
            </div>
            <div
              className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)]"
              style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
            >
              <div
                ref={previewStripRef}
                className="flex overflow-x-auto"
                role="group"
                aria-label="画像一覧"
                style={{ height: "4.5rem" }}
              >
                {mergedPreview.map((item) => {
                  const current =
                    (item.kind === "job" &&
                      editorSource.kind === "job" &&
                      editorSource.jobId === item.job.id) ||
                    (item.kind === "upload" &&
                      editorSource.kind === "upload" &&
                      editorSource.uploadId != null &&
                      editorSource.uploadId === item.upload.id);
                  const thumbCls =
                    "relative block aspect-square h-full shrink-0 overflow-hidden p-0";
                  const thumbStyle = {
                    minHeight: 0,
                    borderRight: "1px solid var(--border)",
                    ...(current
                      ? {
                          outline: "2px solid var(--accent2)",
                          outlineOffset: "-2px",
                        }
                      : {}),
                  };
                  if (item.kind === "upload") {
                    const u = item.upload;
                    return (
                      <button
                        key={`upload-${u.id}`}
                        type="button"
                        data-current={current || undefined}
                        aria-label={`アップロード画像 ${u.fileName ?? u.storedName} を表示`}
                        onClick={() => goToPreviewItem(item)}
                        className={thumbCls}
                        style={thumbStyle}
                      >
                        {isSourceUpload(u.id) && <SourceLockBadge />}
                        <img
                          src={(u.thumbUrl ?? u.displayUrl ?? u.imageUrl) ?? undefined}
                            loading="lazy"
                          alt=""
                          className="block h-full w-full object-cover"
                        />
                        <span
                          aria-hidden="true"
                          className="absolute bottom-1 left-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[10px] font-semibold leading-tight text-[var(--text)]"
                          style={{ minHeight: "1rem" }}
                        >
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M12 19V5" />
                            <path d="M5 12l7-7 7 7" />
                          </svg>
                          UP
                        </span>
                      </button>
                    );
                  }
                  const j = item.job;
                  return j.canSendToEditor ? (
                    <button
                      key={`job-${j.id}`}
                      type="button"
                      data-current={current || undefined}
                      aria-label={`履歴 ${j.id} の画像を表示`}
                      onClick={() => goToPreviewItem(item)}
                      className={thumbCls}
                      style={thumbStyle}
                    >
                      {isSourceJob(j.id) && <SourceLockBadge />}
                        {isSourceJob(j.id) && <SourceLockBadge />}
                        <img
                        src={(j.thumbUrl ?? j.displayUrl) ?? undefined}
                          loading="lazy"
                        alt=""
                        className="block h-full w-full object-cover"
                      />
                    </button>
                  ) : (
                    <div
                      key={`job-${j.id}`}
                      data-current={current || undefined}
                      className={thumbCls}
                      style={thumbStyle}
                    >
                      <img
                        src={(j.thumbUrl ?? j.displayUrl) ?? undefined}
                          loading="lazy"
                        alt=""
                        className="block h-full w-full object-cover"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        {/* ============ Parameter pane: model / style controls
            moved to the Editor pane; this pane keeps seed, the
            editable negative prompt (fixed height), and the
            detailed generation settings. ============ */}
        {tab === "parameters" && (
          <section
            aria-label="生成パラメータ"
            className="relative grid h-full min-h-0 min-w-0"
            style={{
              gridTemplateRows:
                paramTab === "global" ? "1fr auto auto" : "1fr auto auto auto",
              gridTemplateColumns: "minmax(0, 1fr)",
            }}
          >
            <div className="min-h-0 overflow-y-auto px-3 py-2">
            {/* Template fields (2026-11-24): the active
                template's title / model / positive template
                text, committed by the 更新 button. Internally
                the template stays a JSON record; these fields
                update its entries. 複製 duplicates the active
                template (with the live values) and switches to
                the copy; 削除 removes it after a confirmation. */}
            {paramTab === "template" && (
            <div className="mb-2">
              <span className={labelCls}>テンプレート</span>
              <div className="grid gap-2">
                <div>
                  <label htmlFor="template-title" className={labelCls}>タイトル</label>
                  <input
                    id="template-title"
                    value={titleDraft}
                    onChange={(e) => { setTitleDraft(e.target.value); setTemplateFieldsError(null); }}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="template-model" className={labelCls}>モデル</label>
                  <select
                    id="template-model"
                    value={modelDraft}
                    onChange={(e) => { setModelDraft(e.target.value); setTemplateFieldsError(null); }}
                    className={inputCls}
                  >
                    {[...modelOptions,
                      ...(modelOptions.includes(modelDraft) ? [] : [modelDraft]),
                    ].map((cp) => (
                      <option key={cp} value={cp}>{cp}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="prompt-template" className={labelCls}>生成テンプレート</label>
                  <textarea
                    id="prompt-template"
                    aria-label="生成テンプレート"
                    value={templateTextDraft}
                    onChange={(e) => { setTemplateTextDraft(e.target.value); setTemplateFieldsError(null); }}
                    className={`${inputCls} resize-none`}
                    style={{ height: "7.5rem" }}
                  />
                </div>
                <div>
                  <label htmlFor="style-prompt-template" className={labelCls}>画風テンプレート</label>
                  <textarea
                    id="style-prompt-template"
                    aria-label="画風テンプレート"
                    value={styleTemplateTextDraft}
                    onChange={(e) => { setStyleTemplateTextDraft(e.target.value); setTemplateFieldsError(null); }}
                    className={`${inputCls} resize-none`}
                    style={{ height: "7.5rem" }}
                  />
                </div>
              </div>
              {templateFieldsError && (
                <p role="alert" className="mt-1 text-xs" style={{ color: "var(--err)" }}>
                  {templateFieldsError}
                </p>
              )}
            </div>
            )}
            {/* Save index: browser-managed (see the state block at
                the workspace query). Editing commits to the
                server on blur via setSaveIndex. Not a per-model
                setting — the reset button below does not touch
                it. */}
            {paramTab === "model" && (
            <div className="mb-2">
              {modelTabMsg && (
                <p className="mt-1 text-xs" role="status">{modelTabMsg}</p>
              )}
              {(
                [
                  ["checkpoint", "モデル", modelFiles?.checkpoints ?? []],
                  ["lora", "LoRA", modelFiles?.loras ?? []],
                ] as const
              ).map(([kind, heading, items]) => (
                <div key={kind} className="mt-3">
                  <span className={labelCls}>{heading}</span>
                  <div className="grid gap-1">
                    {(modelFiles?.downloads ?? [])
                      .filter((d) => d.kind === kind)
                      .map((d) => {
                        const pct =
                          d.total > 0
                            ? Math.min(
                                100,
                                Math.floor((d.downloaded / d.total) * 100),
                              )
                            : 0;
                        return (
                          <div
                            key={`dl-${d.name}`}
                            className="relative overflow-hidden border border-[var(--border)] px-2 py-1.5 rounded-[var(--radius)]"
                            style={{ backgroundColor: "var(--surface)" }}
                          >
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-sm">
                                {d.name}
                              </span>
                              <span className={`shrink-0 text-xs text-[var(--dim)] ${MONO}`}>
                                {d.status === "error"
                                  ? "エラー"
                                  : `${pct}%`}
                              </span>
                            </div>
                            <div
                              aria-label={`${d.name}のダウンロード進捗`}
                              className="absolute bottom-0 left-0"
                              style={{
                                height: "3px",
                                width: `${pct}%`,
                                backgroundColor: "#dc2626",
                              }}
                            />
                          </div>
                        );
                      })}
                    {items.length === 0 &&
                      !(modelFiles?.downloads ?? []).some(
                        (d) => d.kind === kind,
                      ) && (
                        <p className="text-xs text-[var(--dim)]">なし</p>
                      )}
                    {items.map((item) => (
                      <div
                        key={item.name}
                        className="grid items-center gap-2 border border-[var(--border)] px-2 py-1.5 rounded-[var(--radius)]"
                        style={{
                          backgroundColor: "var(--surface)",
                          gridTemplateColumns: "10fr 3fr 2fr",
                        }}
                      >
                        <span className="min-w-0 truncate text-sm">
                          {item.name}
                        </span>
                        <span className={`min-w-0 truncate text-right text-xs text-[var(--dim)] ${MONO}`}>
                          {item.size >= 1024 ** 3
                            ? `${(item.size / 1024 ** 3).toFixed(1)}GB`
                            : `${Math.round(item.size / 1024 ** 2)}MB`}
                        </span>
                        <button
                          type="button"
                          aria-label={`${item.name}を削除`}
                          onClick={() =>
                            setModelDeleteTarget({ kind, name: item.name })
                          }
                          className="flex items-center justify-center justify-self-center"
                          style={{ color: "var(--err)", width: "2rem", height: "2rem" }}
                        >
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 6h18" />
                            <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            )}
            <div className="grid gap-2">
              {paramTab === "template" && (
              <div>
                <label htmlFor="negative-prompt" className={labelCls}>ネガティブプロンプト</label>
                <textarea
                  {...FIELD_PROPS.createJob.negativePrompt}
                  id="negative-prompt"
                  lang="en"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-label="ネガティブプロンプト"
                  value={negativePrompt}
                  onChange={(e) => setNegativePrompt(e.target.value)}
                  className={`${inputCls} resize-none`}
                  style={{ height: "7.5rem" }}
                />
              </div>
              )}
              {paramTab === "template" && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="settings-denoise-value" className="block text-xs text-[var(--dim)] mb-1">
                    デノイズ
                  </label>
                  <input
                    {...FIELD_PROPS.createJob.denoisingStrength}
                    id="settings-denoise-value"
                    aria-label="デノイズ値"
                    inputMode="decimal"
                    value={editorDenoise}
                    onChange={(e) => setEditorDenoise(e.target.value)}
                    onBlur={flushSettingsSave}
                    className={`${inputCls} ${MONO}`}
                  />
                </div>
                <div>
                  <label htmlFor="settings-resize-mode" className="block text-xs text-[var(--dim)] mb-1">リサイズ</label>
                  <select
                    id="settings-resize-mode"
                    aria-label="リサイズ方法"
                    value={resizeMode}
                    onChange={(e) => {
                      markSettingsImmediate();
                      setResizeMode(Number(e.target.value));
                    }}
                    className={inputCls}
                  >
                    {RESIZE_MODES.map((r) => (
                      <option key={r.value} value={r.value}>{r.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              )}
              {paramTab === "template" && (
              <div>
<div className="mt-1 grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="steps" className="block text-xs text-[var(--dim)] mb-1">Steps</label>
                    <input {...FIELD_PROPS.createJob.steps} id="steps" inputMode="numeric" value={steps} onChange={(e) => setSteps(e.target.value)} onBlur={flushSettingsSave} className={`${inputCls} ${MONO}`} />
                  </div>
                  <div>
                    <label htmlFor="cfg" className="block text-xs text-[var(--dim)] mb-1">CFG</label>
                    <input {...FIELD_PROPS.createJob.cfg} id="cfg" inputMode="decimal" value={cfg} onChange={(e) => setCfg(e.target.value)} onBlur={flushSettingsSave} className={`${inputCls} ${MONO}`} />
                  </div>
                  <div>
                    <label htmlFor="sampler" className="block text-xs text-[var(--dim)] mb-1">サンプラー</label>
                    <select id="sampler" value={sampler} onChange={(e) => { markSettingsImmediate(); setSampler(e.target.value); }} className={inputCls}>
                      {[...samplerOptions,
                        ...(samplerOptions.includes(sampler) ? [] : [sampler]),
                      ].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="scheduler" className="block text-xs text-[var(--dim)] mb-1">スケジューラ</label>
                    <select id="scheduler" value={scheduler} onChange={(e) => { markSettingsImmediate(); setScheduler(e.target.value); }} className={inputCls}>
                      {[...schedulerOptions,
                        ...(schedulerOptions.includes(scheduler) ? [] : [scheduler]),
                      ].map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={resetTemplateSettings}
                  className="mt-3 w-full border px-3 py-2 text-sm font-medium rounded-[var(--radius)]"
                  style={{ color: "var(--err)", borderColor: "var(--err)", backgroundColor: "var(--surface)" }}
                >
                  選択中のテンプレートをデフォルトに戻す
                </button>
              </div>
              )}
              {paramTab === "global" && (
              <>


              <div>
                {/* The payload's formerly fixed values: every key
                    the client puts in the payload is now set here. */}
                <div className="mt-2 grid gap-2">
                  <div className="grid grid-cols-2 gap-2">
                    <ToggleSetting
                      label="生成後にモデルを元に戻す"
                      stateLabel={restoreAfterwards ? "戻す" : "戻さない"}
                      active={restoreAfterwards}
                      onToggle={() => { markSettingsImmediate(); setRestoreAfterwards(!restoreAfterwards); }}
                    />
                    <ToggleSetting
                      label="inpaint の処理範囲"
                      stateLabel={inpaintFullRes ? "マスク周辺のみ" : "全体"}
                      active={inpaintFullRes}
                      onToggle={() => { markSettingsImmediate(); setInpaintFullRes(!inpaintFullRes); }}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label htmlFor="inpainting-fill" className="block text-xs text-[var(--dim)] mb-1">inpaint の埋め方</label>
                      <select id="inpainting-fill" value={inpaintingFill} onChange={(e) => { markSettingsImmediate(); setInpaintingFill(Number(e.target.value)); }} className={inputCls}>
                        <option value={0}>塗りつぶし</option>
                        <option value={1}>オリジナル</option>
                        <option value={2}>潜在ノイズ</option>
                        <option value={3}>潜在（空）</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="inpaint-full-res-padding" className="block text-xs text-[var(--dim)] mb-1">マスク周辺のみの余白 px</label>
                      <input id="inpaint-full-res-padding" inputMode="numeric" value={inpaintFullResPadding} onChange={(e) => setInpaintFullResPadding(e.target.value)} onBlur={flushSettingsSave} className={`${inputCls} ${MONO}`} />
                    </div>
                  </div>
                </div>
                
              </div>
                            <div>
                <span className={labelCls}>seed</span>
                <div className="flex gap-1">
                  <input
                    {...FIELD_PROPS.createJob.seed}
                    id="seed-value"
                    aria-label="seed の値"
                    inputMode="numeric"
                    value={seedText}
                    onChange={(e) => setSeedText(e.target.value)}
                    onBlur={flushSettingsSave}
                    className={`${inputCls} ${MONO} flex-1`}
                  />
                  <button
                    type="button"
                    aria-pressed={seedPinned}
                    aria-label="seed をピン留め"
                    onClick={() => {
                      markSettingsImmediate();
                      setSeedPinned((v) => !v);
                    }}
                    className="flex items-center px-2.5"
                    style={{
                      border: "1px solid var(--border)",
                      ...(seedPinned
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                        : { backgroundColor: "var(--surface)" }),
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
                      <path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" />
                    </svg>
                  </button>
                </div>
              </div>
              </>
              )}
            </div>
            {paramTab === "global" && (
            <div className="mb-2">
              <label htmlFor="save-index" className={labelCls}>現在の保存インデクス値</label>
              <input
                id="save-index"
                type="number"
                inputMode="numeric"
                min={0}
                value={saveIndexText}
                onChange={(e) => setSaveIndexText(e.target.value)}
                onBlur={commitSaveIndex}
                className={inputCls}
              />
              <label htmlFor="downloaded-retention" className={labelCls}>ダウンロード履歴の保存期間（日）</label>
              <input
                id="downloaded-retention"
                type="number"
                inputMode="numeric"
                min={1}
                value={downloadedRetentionText}
                onChange={(e) => setDownloadedRetentionText(e.target.value)}
                onBlur={() => commitRetention("downloaded")}
                className={inputCls}
              />
              <label htmlFor="trash-retention" className={labelCls}>ゴミ箱の保存期間（日）</label>
              <input
                id="trash-retention"
                type="number"
                inputMode="numeric"
                min={1}
                value={trashRetentionText}
                onChange={(e) => setTrashRetentionText(e.target.value)}
                onBlur={() => commitRetention("trash")}
                className={inputCls}
              />
              <label htmlFor="prompt-history-cap" className={labelCls}>プロンプト履歴の上限（件）</label>
              <input
                id="prompt-history-cap"
                type="number"
                inputMode="numeric"
                min={1}
                value={promptHistoryCapText}
                onChange={(e) => setPromptHistoryCapText(e.target.value)}
                onBlur={commitPromptHistoryCap}
                className={inputCls}
              />
            </div>
            )}
            </div>
            {/* Tab area above the back row, fixed layout
                (keim 2026-12-15). */}
            {paramTab === "template" && (
              <div className="grid gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                {/* Current-template combobox (keim 2026-12-18),
                    linked with the main pane's template switch:
                    both drive applyTemplate / activeTitle. */}
                <select
                  aria-label="現在のテンプレート"
                  value={activeTitle}
                  onChange={(e) => applyTemplate(e.target.value)}
                  className={inputCls}
                >
                  {templates.map((t) => (
                    <option key={t.title} value={t.title}>
                      {t.title}
                    </option>
                  ))}
                </select>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={duplicateTemplate}
                  className="border px-2.5 py-1.5 text-sm font-medium rounded-[var(--radius)]"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                >
                  複製
                </button>
                <button
                  type="button"
                  onClick={() => setShowTemplateDeleteConfirm(true)}
                  disabled={templates.length <= 1}
                  className="border px-2.5 py-1.5 text-sm font-medium rounded-[var(--radius)] disabled:opacity-40"
                  style={{ borderColor: "var(--err)", color: "var(--err)", backgroundColor: "var(--surface)" }}
                >
                  削除
                </button>
                <button
                  type="button"
                  onClick={commitTemplateFields}
                  disabled={!templateDirty}
                  className="border px-2.5 py-1.5 text-sm font-medium rounded-[var(--radius)] disabled:opacity-40"
                  style={{
                    color: "var(--accent-text)",
                    backgroundColor: "var(--accent)",
                    borderColor: "var(--accent)",
                  }}
                >
                  更新
                </button>
              </div>
              </div>
            )}
            {paramTab === "model" && (
              <div
                className="grid gap-2 border-t border-[var(--border)] bg-[var(--surface)] px-3 py-2"
                style={{ gridTemplateColumns: "2fr 1fr 1fr" }}
              >
                <input
                  aria-label="Civitai URL"
                  placeholder="Civitai モデルURL"
                  value={civitaiUrl}
                  onChange={(e) => setCivitaiUrl(e.target.value)}
                  className={`${inputCls} text-xs`}
                />
                <button
                  type="button"
                  disabled={checkingVersions || !civitaiUrl.trim()}
                  onClick={() => {
                    setCheckingVersions(true);
                    setModelTabMsg(null);
                    void api
                      .civitaiVersions({ url: civitaiUrl.trim() })
                      .then((r) => {
                        if (r.ok && r.versions) {
                          setVersionPicker({
                            modelName: r.modelName ?? "",
                            versions: r.versions,
                          });
                        } else {
                          setModelTabMsg(
                            r.error ?? "バージョン確認に失敗しました。",
                          );
                        }
                      })
                      .catch((e) =>
                        setModelTabMsg(`バージョン確認に失敗しました: ${String(e)}`),
                      )
                      .finally(() => setCheckingVersions(false));
                  }}
                  className="whitespace-nowrap border px-2 py-1.5 text-xs font-medium rounded-[var(--radius)] disabled:opacity-40"
                  style={{
                    color: "var(--accent-text)",
                    backgroundColor: "var(--accent)",
                    borderColor: "var(--accent)",
                  }}
                >
                  {checkingVersions ? "確認中…" : "インポート"}
                </button>
                <button
                  type="button"
                  aria-label="Civitai APIキー設定"
                  onClick={() => setApiKeyPopupOpen(true)}
                  className="whitespace-nowrap border px-2 py-1.5 text-xs font-medium rounded-[var(--radius)]"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                >
                  APIキー
                </button>
              </div>
            )}
            <div
              role="tablist"
              aria-label="設定タブ"
              className="grid grid-cols-3 border-t border-[var(--border)] bg-[var(--surface)]"
            >
              {(
                [
                  ["template", "テンプレート"],
                  ["model", "モデル"],
                  ["global", "全体設定"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={paramTab === id}
                  onClick={() => setParamTab(id)}
                  className="flex items-center justify-center px-1 py-0 text-sm font-semibold"
                  style={{
                    minHeight: "2.75rem",
                    backgroundColor:
                      paramTab === id ? "var(--surface-alt)" : undefined,
                    color: paramTab === id ? "var(--text)" : "var(--dim)",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {/* Back / reload row, fixed at the bottom
                (keim 2026-12-11). */}
            <div
              className="flex items-center justify-between border-t border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              style={{
                paddingBottom:
                  "calc(0.5rem + env(safe-area-inset-bottom))",
              }}
            >
{backToEditorButton}
          <button
            type="button"
            aria-label="ページをリロード"
            onClick={() => {
              flushSettingsSave();
              flushPromptSave();
              // Give the flushed saves a moment to leave before
              // the navigation tears the page down.
              window.setTimeout(() => window.location.reload(), 350);
            }}
            className="flex shrink-0 items-center gap-1.5 border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)]"
            style={{ borderRadius: "var(--radius)", minHeight: "2.25rem" }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
            リロード
          </button>
            </div>
            {apiKeyPopupOpen && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center px-4"
                style={{ background: "rgba(0, 0, 0, 0.45)" }}
                role="dialog"
                aria-modal="true"
                aria-label="Civitai APIキー設定"
              >
                <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]">
                  <h3 className="text-base font-semibold">
                    Civitai APIキー{modelFiles?.hasApiKey ? "（設定済み）" : "（未設定）"}
                  </h3>
                  <input
                    id="civitai-api-key"
                    aria-label="Civitai APIキー"
                    type="password"
                    autoComplete="off"
                    placeholder={modelFiles?.hasApiKey ? "設定済み（変更時のみ入力）" : "APIキーを入力"}
                    value={civitaiKeyText}
                    onChange={(e) => setCivitaiKeyText(e.target.value)}
                    className={`${inputCls} mt-3`}
                  />
                  <div className="mt-4 flex flex-col gap-2">
                    <button
                      type="button"
                      aria-label="APIキーを保存"
                      disabled={!civitaiKeyText.trim()}
                      onClick={() => {
                        void api
                          .setCivitaiApiKey({ apiKey: civitaiKeyText.trim() })
                          .then(() => {
                            setCivitaiKeyText("");
                            setApiKeyPopupOpen(false);
                            reloadModelFiles();
                          })
                          .catch(() => {});
                      }}
                      className="border px-3 py-2 text-sm font-medium rounded-[var(--radius)] disabled:opacity-40"
                      style={{
                        color: "var(--accent-text)",
                        backgroundColor: "var(--accent)",
                        borderColor: "var(--accent)",
                      }}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      aria-label="APIキー設定をキャンセル"
                      onClick={() => {
                        setCivitaiKeyText("");
                        setApiKeyPopupOpen(false);
                      }}
                      className="border px-3 py-2 text-sm font-medium rounded-[var(--radius)]"
                      style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                    >
                      キャンセル
                    </button>
                  </div>
                </div>
              </div>
            )}
            {versionPicker && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center px-4"
                style={{ background: "rgba(0, 0, 0, 0.45)" }}
                role="dialog"
                aria-modal="true"
                aria-label="バージョン選択"
              >
                <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]">
                  <h3 className="text-base font-semibold">
                    {versionPicker.modelName || "バージョンを選択"}
                  </h3>
                  <div className="mt-3 grid max-h-[50vh] gap-1 overflow-y-auto">
                    {versionPicker.versions.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        aria-label={`バージョン ${v.name} をダウンロード`}
                        onClick={() => {
                          setVersionPicker(null);
                          void api
                            .startCivitaiImport({ versionId: v.id })
                            .then((r) => {
                              setModelTabMsg(
                                r.ok
                                  ? `ダウンロード開始: ${r.name}`
                                  : (r.error ?? "開始に失敗しました。"),
                              );
                              if (r.ok) {
                                setCivitaiUrl("");
                                reloadModelFiles();
                              }
                            })
                            .catch((e) =>
                              setModelTabMsg(`開始に失敗しました: ${String(e)}`),
                            );
                        }}
                        className="border border-[var(--border)] px-3 py-2 text-left rounded-[var(--radius)]"
                        style={{ backgroundColor: "var(--surface)" }}
                      >
                        <span className="block truncate text-sm font-medium">
                          {v.name}
                        </span>
                        <span className={`block truncate text-xs text-[var(--dim)] ${MONO}`}>
                          {v.fileName} /{" "}
                          {v.sizeKB >= 1024 * 1024
                            ? `${(v.sizeKB / 1024 / 1024).toFixed(1)}GB`
                            : `${Math.round(v.sizeKB / 1024)}MB`}
                          {v.createdAt
                            ? ` / ${v.createdAt.slice(0, 10)}`
                            : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    aria-label="バージョン選択をキャンセル"
                    onClick={() => setVersionPicker(null)}
                    className="mt-4 w-full border px-3 py-2 text-sm font-medium rounded-[var(--radius)]"
                    style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            )}
            {modelDeleteTarget && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center px-4"
                style={{ background: "rgba(0, 0, 0, 0.45)" }}
                role="dialog"
                aria-modal="true"
                aria-label="モデル削除確認"
              >
                <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]">
                  <h3 className="text-base font-semibold">モデルを削除しますか？</h3>
                  <p className="mt-2 break-all text-sm text-[var(--text)]">
                    {modelDeleteTarget.name}
                  </p>
                  <div className="mt-4 flex flex-col gap-2">
                    <button
                      type="button"
                      aria-label="モデル削除を実行"
                      onClick={() => {
                        const target = modelDeleteTarget;
                        setModelDeleteTarget(null);
                        void api
                          .deleteModelFile(target)
                          .then((r) => {
                            setModelTabMsg(
                              r.ok
                                ? `削除しました: ${target.name}`
                                : (r.error ?? "削除に失敗しました。"),
                            );
                            reloadModelFiles();
                            if (r.ok) refreshModelLists();
                          })
                          .catch((e) =>
                            setModelTabMsg(`削除に失敗しました: ${String(e)}`),
                          );
                      }}
                      className="border px-3 py-2 text-sm font-medium rounded-[var(--radius)]"
                      style={{ color: "var(--err)", borderColor: "var(--err)", backgroundColor: "var(--surface)" }}
                    >
                      削除する
                    </button>
                    <button
                      type="button"
                      aria-label="モデル削除をキャンセル"
                      onClick={() => setModelDeleteTarget(null)}
                      className="border px-3 py-2 text-sm font-medium rounded-[var(--radius)]"
                      style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                    >
                      キャンセル
                    </button>
                  </div>
                </div>
              </div>
            )}
            {showTemplateLeaveConfirm && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center px-4"
                style={{ background: "rgba(0, 0, 0, 0.45)" }}
                role="dialog"
                aria-modal="true"
                aria-label="テンプレート更新確認"
              >
                <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]">
                  <h3 className="text-base font-semibold">テンプレートが更新されていません</h3>
                  <p className="mt-2 text-sm text-[var(--text)]">
                    変更を更新してから離脱しますか？
                  </p>
                  <div className="mt-4 flex flex-col gap-2">
                    <button
                      type="button"
                      aria-label="更新して離脱"
                      onClick={() => {
                        commitTemplateFields();
                        setShowTemplateLeaveConfirm(false);
                        const dest = pendingLeaveRef.current ?? "editor";
                        pendingLeaveRef.current = null;
                        leaveBypassRef.current = true;
                        switchTab(dest);
                        leaveBypassRef.current = false;
                      }}
                      className="w-full px-4 py-2.5 text-sm font-semibold text-white rounded-[var(--radius)]"
                      style={{ background: "var(--accent)" }}
                    >
                      更新して離脱
                    </button>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        aria-label="キャンセル"
                        onClick={() => {
                          setShowTemplateLeaveConfirm(false);
                          pendingLeaveRef.current = null;
                        }}
                        className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                      >
                        キャンセル
                      </button>
                      <button
                        type="button"
                        aria-label="更新せず離脱"
                        onClick={() => {
                          // Discard uncommitted template edits.
                          setNegativePrompt(activeTemplate.negativePrompt);
                          applySettingsRecord(activeTemplate.settings, { skipGlobal: true });
                          // Style values are not part of the
                          // discard (edited outside settings).
                          setTemplateValues(liveSnapshot.templateValues);
                          syncTemplateFields(activeTemplate);
                          setShowTemplateLeaveConfirm(false);
                          const dest = pendingLeaveRef.current ?? "editor";
                          pendingLeaveRef.current = null;
                          leaveBypassRef.current = true;
                          switchTab(dest);
                          leaveBypassRef.current = false;
                        }}
                        className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                      >
                        更新せず離脱
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {/* ============ History pane: rows = heading / list (internal scroll) ============ */}
        {tab === "history" && (
          <section
            aria-label="ファイルリスト"
            className="grid h-full min-h-0 min-w-0"
            style={{
              userSelect: "none",
              WebkitUserSelect: "none",
              WebkitTouchCallout: "none",
              gridTemplateRows: "auto 1fr auto",
              gridTemplateColumns: "minmax(0, 1fr)",
              // The generate row is hidden on this pane, so the
              // section itself is the bottom-most element and
              // carries the safe-area inset.
              paddingBottom: "env(safe-area-inset-bottom)",
            }}
          >
            {/* --- heading: title only. All operation buttons
                (tabs / select-all / delete / back) live in
                the bottom panel (keim 2026-12-08). --- */}
            <div className="border-b border-[var(--border)] px-3 py-1.5">
              <div className="flex items-center gap-1.5">
                <h2 className="mr-auto text-sm font-semibold">
                  {historyTab === "output"
                    ? "生成履歴"
                    : historyTab === "uploads"
                      ? "アップロードファイル"
                      : historyTab === "saved"
                        ? "アーカイブ一覧"
                        : historyTab === "trash"
                          ? "ゴミ箱（自動削除）"
                          : historyTab === "prompt"
                            ? "プロンプト履歴"
                            : "ダウンロード履歴（自動削除）"}
                </h2>
              </div>
              {historyTab === "output" && activeGroup && (
                <nav aria-label="パンくずリスト" className="mt-1.5 flex items-center gap-1 text-sm">
                  <button
                    type="button"
                    onClick={() => setListGroup(null)}
                    className="font-medium underline"
                  >
                    出力
                  </button>
                  <span aria-hidden="true">＞</span>
                  <span className="text-[var(--dim)]">{`グループ（${groupRootLabel}）`}</span>
                </nav>
              )}
              {historyTab === "output" && deleteError && (
                <p className="mt-1 text-sm" style={{ color: "var(--err)" }} role="alert">{deleteError}</p>
              )}
              {historyTab === "saved" && savedDeleteError && (
                <p className="mt-1 text-sm" style={{ color: "var(--err)" }} role="alert">{savedDeleteError}</p>
              )}
              {historyTab === "uploads" && uploadDeleteError && (
                <p className="mt-1 text-sm" style={{ color: "var(--err)" }} role="alert">{uploadDeleteError}</p>
              )}
              {historyTab === "downloaded" && downloadedDeleteError && (
                <p className="mt-1 text-sm" style={{ color: "var(--err)" }} role="alert">{downloadedDeleteError}</p>
              )}
              {(saveNotice || saveError) && (
                <p
                  className="mt-1 text-sm"
                  style={{ color: saveError ? "var(--err)" : "var(--ok)" }}
                  role={saveError ? "alert" : "status"}
                >
                  {saveError ?? saveNotice}
                </p>
              )}
            
            </div>

            {/* --- list region (only this region scrolls) --- */}
            <div className="min-h-0 overflow-y-auto">
              {historyTab === "output" && (
              <>
              {jobsQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {jobsQuery.error && (
                <p className="px-3 py-2 text-sm" style={{ color: "var(--err)" }}>
                  履歴を読み込めませんでした。
                  <button type="button" onClick={() => void jobsQuery.refetch()} className="ml-2 underline">再読み込み</button>
                </p>
              )}
              {jobsQuery.data && history.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">まだ生成履歴がありません。</p>
              )}
              <ul>
                {activeGroup
                  ? groupJobs.map((j) => renderJobRow(j))
                  : outputItems.map((item) =>
                      item.type === "folder"
                        ? renderFolderRow(item)
                        : renderJobRow(item.job),
                    )}
              </ul>
              </>
              )}

              {historyTab === "saved" && (
              <>
              {savedQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {savedQuery.error && (
                <p className="px-3 py-2 text-sm" style={{ color: "var(--err)" }}>
                  保存一覧を読み込めませんでした。
                  <button type="button" onClick={() => void savedQuery.refetch()} className="ml-2 underline">再読み込み</button>
                </p>
              )}
              {savedQuery.data && savedImages.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">まだ保存した画像がありません。</p>
              )}
              <ul>
                {savedImages.map((s) => {
                  const isChecked = checkedSavedIds.includes(s.id);
                  const thumb = s.displayUrl ?? s.imageUrl;
                  const previewing =
                    editorSel?.kind === "saved" && editorSel.id === s.id;
                  return (
                  <li key={s.id} className="border-b border-[var(--border)]">
                    <div className="flex w-full items-center gap-2 px-3" data-preview-row={previewing || undefined} style={previewing ? { backgroundColor: "var(--surface-alt)" } : undefined}>
                      <label
                        className="flex shrink-0 cursor-pointer items-center gap-2 px-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => toggleCheckedSaved(s.id, e.target.checked)}
                          className="h-5 w-5"
                          style={{ accentColor: "var(--accent)" }}
                          aria-label={`保存画像 ${s.name} を選択`}
                        />
                        {thumb ? (
                          <img src={thumb} loading="lazy" alt="" className="h-16 w-16 shrink-0 object-cover" />
                        ) : (
                          <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                            画像なし
                          </span>
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => setEditorFromSavedId(s.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        aria-label={`保存画像 ${s.name}`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className={`block truncate text-base font-bold leading-tight ${MONO}`}>{s.name}</span>
                          <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                            {[
                              s.model ?? (s.sourceKind === "job" ? history.find((j) => j.id === s.sourceJobId)?.model : uploadImages.find((u) => u.id === s.sourceUploadId)?.model) ?? "-",
                              s.width != null && s.height != null ? `${s.width}×${s.height}` : "-",
                              fmtTime(s.createdAt),
                            ].map((t, i) => (
                              <span key={i} className="block truncate">{t}</span>
                            ))}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`保存画像 ${s.name} を加工`}
                        onClick={() => {
                          setEditorFromSavedId(s.id);
                          setProcessSource(
                            resolveImageRef({ kind: "saved", id: s.id }),
                          );
                          switchTab("process");
                        }}
                        className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)]"
                        style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                      >
                        <svg
                          width="18"
                          height="18"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                          <path d="m15 5 4 4" />
                        </svg>
                      </button>
                      {s.imageUrl && (
                        <DownloadButton
                          url={s.imageUrl}
                          fileName={`${s.name}.${s.fileExt}`}
                          ariaLabel={`保存画像 ${s.name} をダウンロード`}
                          onSettled={reconcileAfterDownload}
                          className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)] disabled:opacity-50"
                          style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                        >
                          <svg
                            width="18"
                            height="18"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M12 4v11" />
                            <path d="M7 11l5 5 5-5" />
                            <path d="M4 20h16" />
                          </svg>
                        </DownloadButton>
                      )}
                      <button
                        type="button"
                        aria-label={`保存画像 ${s.name} の詳細情報`}
                        onClick={() => openDetail("saved", s.id)}
                        className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-full"
                        style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10" />
                          <path d="M12 16v-4" />
                          <path d="M12 8h.01" />
                        </svg>
                      </button>
                    </div>
                  </li>
                  );
                })}
              </ul>
              </>
              )}

              {historyTab === "downloaded" && (
              <>
              {downloadedQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {downloadedQuery.error && (
                <p className="px-3 py-2 text-sm" style={{ color: "var(--err)" }}>
                  ダウンロード一覧を読み込めませんでした。
                  <button type="button" onClick={() => void downloadedQuery.refetch()} className="ml-2 underline">再読み込み</button>
                </p>
              )}
              {downloadedQuery.data && downloadedItems.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">まだダウンロード履歴がありません。</p>
              )}
              <ul>
                {downloadedItems.map((d) => {
                  const isChecked = checkedDownloadedIds.includes(d.id);
                  const thumb = d.thumbUrl ?? d.imageUrl;
                  return (
                  <li
                    key={d.id}
                    className="flex items-center gap-2 border-b border-[var(--border)] px-3"
                  >
                    <label className="flex shrink-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={(e) => toggleCheckedDownloaded(d.id, e.target.checked)}
                        className="h-5 w-5"
                        style={{ accentColor: "var(--accent)" }}
                        aria-label={`ダウンロードファイル ${d.fileName} を選択`}
                      />
                      {thumb ? (
                        <img src={thumb} loading="lazy" alt="" className="h-16 w-16 shrink-0 object-cover" />
                      ) : (
                        <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                          画像なし
                        </span>
                      )}
                    </label>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-base font-bold leading-tight ${MONO}`}>{d.fileName}</span>
                      <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                        {[
                          d.width != null && d.height != null ? `${d.width}×${d.height}` : "-",
                          fmtTime(d.createdAt),
                        ].map((t, i) => (
                          <span key={i} className="block truncate">{t}</span>
                        ))}
                      </span>
                    </span>
                    {d.imageUrl && (
                      <DownloadButton
                        url={d.imageUrl}
                        fileName={d.fileName}
                        ariaLabel={`ダウンロードファイル ${d.fileName} をダウンロード`}
                        className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-[var(--radius)]"
                        style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 4v11" />
                          <path d="M7 11l5 5 5-5" />
                          <path d="M4 20h16" />
                        </svg>
                      </DownloadButton>
                    )}
                  </li>
                  );
                })}
              </ul>
              </>
              )}

              {historyTab === "prompt" && (
              <>
              {promptHistoryQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {promptHistoryQuery.error && (
                <p className="px-3 py-2 text-sm" style={{ color: "var(--err)" }}>
                  プロンプト履歴を読み込めませんでした。
                  <button type="button" onClick={() => void promptHistoryQuery.refetch()} className="ml-2 underline">再読み込み</button>
                </p>
              )}
              {promptHistoryQuery.data && filteredPromptHistory.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">
                  {promptHistoryItems.length === 0
                    ? "まだプロンプト履歴がありません。"
                    : "絞り込みに一致する履歴がありません。"}
                </p>
              )}
              <ul>
                {filteredPromptHistory.map((item) => {
                  const isChecked = checkedPromptHistoryIds.includes(item.id);
                  return (
                  <li key={item.id} className="flex items-center gap-2 border-b border-[var(--border)] px-3">
                    <label className="flex shrink-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={(e) => toggleCheckedPromptHistory(item.id, e.target.checked)}
                        className="h-5 w-5"
                        style={{ accentColor: "var(--accent)" }}
                        aria-label={`プロンプト履歴 ${item.prompt} を選択`}
                      />
                      {item.thumbUrl ? (
                        <img src={item.thumbUrl} loading="lazy" alt="" className="h-16 w-16 shrink-0 object-cover" />
                      ) : (
                        <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">画像なし</span>
                      )}
                    </label>
                    <button
                      type="button"
                      aria-label={`プロンプト履歴「${item.prompt}」を採用`}
                      onClick={() => {
                        // Restore into the generation prompt
                        // and return to the text pane (keim
                        // 2026-12-21), not the Editor.
                        setPrompt(item.prompt);
                        if (textTarget === "main") {
                          recordHistory(item.prompt);
                        }
                        setTextTarget("main");
                        switchTab("text");
                      }}
                      className="min-w-0 flex-1 py-1 text-left"
                    >
                      <span className={`block text-sm leading-tight ${MONO}`} style={{ display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{item.prompt}</span>
                      <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>{fmtTime(item.createdAt)}</span>
                    </button>
                  </li>
                  );
                })}
              </ul>
              </>
              )}

              {historyTab === "trash" && (
              <>
              {trashQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {trashQuery.data && trashItems.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">ゴミ箱は空です。</p>
              )}
              <ul>
                {trashItems.map((t) => {
                  const isChecked = checkedTrashIds.includes(t.id);
                  return (
                  <li key={t.id} className="flex items-center gap-2 border-b border-[var(--border)] px-3">
                    <label className="flex shrink-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={(e) => toggleCheckedTrash(t.id, e.target.checked)}
                        className="h-5 w-5"
                        style={{ accentColor: "var(--accent)" }}
                        aria-label={`ゴミ箱 ${t.fileName ?? ""} を選択`}
                      />
                      {t.thumbUrl ? (
                        <img src={t.thumbUrl} loading="lazy" alt="" className="h-16 w-16 shrink-0 object-cover" />
                      ) : (
                        <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">画像なし</span>
                      )}
                    </label>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-base font-bold leading-tight ${MONO}`}>{t.fileName ?? "-"}</span>
                      <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                        <span className="block truncate">{t.prompt ?? "-"}</span>
                        <span className="block truncate">{fmtTime(t.deletedAt)}</span>
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`ゴミ箱 ${t.fileName ?? ""} を復帰`}
                      disabled={restoreTrash.isPending}
                      onClick={() => restoreTrash.mutate([t.id])}
                      className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] disabled:opacity-50"
                      style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                        <path d="M3 3v5h5" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      aria-label={`ゴミ箱 ${t.fileName ?? ""} を完全に削除`}
                      disabled={deleteTrash.isPending}
                      onClick={() => deleteTrash.mutate([t.id])}
                      className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] disabled:opacity-50"
                      style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem", color: "var(--err)" }}
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 6h18" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                        <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                    </button>
                  </li>
                  );
                })}
              </ul>
              </>
              )}

              {historyTab === "uploads" && (
              <>
              {uploadsQuery.isPending && <p className="px-3 py-2 text-sm text-[var(--dim)]">読み込み中…</p>}
              {uploadsQuery.error && (
                <p className="px-3 py-2 text-sm" style={{ color: "var(--err)" }}>
                  アップロード一覧を読み込めませんでした。
                  <button type="button" onClick={() => void uploadsQuery.refetch()} className="ml-2 underline">再読み込み</button>
                </p>
              )}
              {uploadsQuery.data && uploadImages.length === 0 && listUploadItems.length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--dim)]">まだアップロードした画像がありません。</p>
              )}
              <ul>
                {listUploadItems.map((it) => (
                  <li key={`uploading-${it.key}`} className="border-b border-[var(--border)]">
                    <div
                      className="flex w-full items-center gap-2 px-3"
                      role="status"
                      aria-label={`アップロード中 ${it.fileName}`}
                    >
                      <span className="flex shrink-0 items-center gap-2 px-1">
                        <span className="h-5 w-5 shrink-0" aria-hidden="true" />
                        <img
                          src={it.previewUrl}
                          alt=""
                          className="block h-16 w-16 shrink-0 object-cover opacity-60"
                        />
                      </span>
                      <span className="min-w-0 flex-1 py-1">
                        <span className="block truncate text-base font-bold leading-tight">
                          {it.fileName}
                        </span>
                        {it.status === "error" ? (
                          <span
                            className="block text-xs leading-tight"
                            style={{ color: "var(--err)" }}
                          >
                            アップロードできませんでした
                          </span>
                        ) : (
                          <>
                            <span className="mt-1 block h-2 w-full overflow-hidden rounded-full bg-[var(--surface-alt)]">
                              <span
                                className="block h-full rounded-full"
                                style={{
                                  width: `${Math.round(it.progress * 100)}%`,
                                  backgroundColor: "var(--accent)",
                                  transition: "width 0.15s linear",
                                }}
                              />
                            </span>
                            <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                              {it.status === "waiting"
                                ? "待機中"
                                : `アップロード中 ${Math.round(it.progress * 100)}%`}
                            </span>
                          </>
                        )}
                      </span>
                    </div>
                  </li>
                ))}
                {uploadImages.map((u) => {
                  const locked = isSourceUpload(u.id);
                  const isChecked = checkedUploadIds.includes(u.id);
                  const thumb = u.thumbUrl ?? u.displayUrl ?? u.imageUrl;
                  const previewing =
                    editorSel?.kind === "upload" && editorSel.id === u.id;
                  return (
                  <li key={u.id} className="border-b border-[var(--border)]">
                    <div className="flex w-full items-center gap-2 px-3" data-preview-row={previewing || undefined} style={previewing ? { backgroundColor: "var(--surface-alt)" } : undefined}>
                      <label
                        className="flex shrink-0 items-center gap-2 px-1 cursor-pointer"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                                                    onChange={(e) => toggleCheckedUpload(u.id, e.target.checked)}
                          className="h-5 w-5"
                          style={{ accentColor: "var(--accent)" }}
                          aria-label={`アップロード画像 ${u.fileName ?? u.storedName} を選択`}
                        />
                        {thumb ? (
                          <span className="relative shrink-0">
                            <img src={thumb} loading="lazy" alt="" className="block h-16 w-16 object-cover" />
                            {locked && <SourceLockBadge />}
                          </span>
                        ) : (
                          <span className="flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--surface-alt)] text-xs text-[var(--dim)]">
                            画像なし
                          </span>
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => setEditorFromUploadId(u.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        aria-label={`アップロード画像 ${u.fileName ?? u.storedName}`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-base font-bold leading-tight">{u.fileName ?? u.storedName}</span>
                          <span className={`block text-[10px] leading-tight text-[var(--dim)] ${MONO}`}>
                            {[
                              u.prompt?.split("\n")[0]?.trim() || "-",
                              u.width != null && u.height != null ? `${u.width}×${u.height}` : "-",
                              fmtTime(u.createdAt),
                            ].map((t, i) => (
                              <span key={i} className="block truncate">{t}</span>
                            ))}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`アップロード画像 ${u.fileName ?? u.storedName} の詳細情報`}
                        onClick={() => openDetail("upload", u.id)}
                        className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] rounded-full"
                        style={{ width: "2.25rem", height: "2.25rem", minHeight: "2.25rem" }}
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10" />
                          <path d="M12 16v-4" />
                          <path d="M12 8h.01" />
                        </svg>
                      </button>
                    </div>
                  </li>
                  );
                })}
              </ul>
              </>
              )}
            </div>
            {/* --- bottom bar (keim 2026-12-08, replacing
                the 2x4 panel): a narrow tab row — 生成 /
                アップロード / 保存 — above a single row as
                tall as the main pane's generate row: a round
                back button (the size button's disc) at the
                left, and a capsule button group in the
                process menu's form holding 全選択 / 選択削除.
                The buttons act on the active tab. --- */}
            <div className="relative border-t border-[var(--border)] px-3 pb-2">
              {historyTab === "uploads" && (
                <>
                  <input
                    ref={listUploadInputRef}
                    type="file"
                    multiple
                    aria-label="複数ファイルを選択"
                    className="sr-only"
                    style={{ minHeight: 0, height: "1px", width: "1px", margin: 0, padding: 0 }}
                    onChange={(e) => {
                      void onListUploadChange(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    aria-label="複数ファイルをアップロード"
                    onClick={() => listUploadInputRef.current?.click()}
                    className="absolute right-4 z-40 flex items-center justify-center rounded-full shadow-lg"
                    style={{
                      bottom: "calc(100% + 0.75rem)",
                      width: "3.5rem",
                      height: "3.5rem",
                      minHeight: "3.5rem",
                      backgroundColor: "var(--accent)",
                      color: "var(--accent-text)",
                    }}
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>
                  </button>
                </>
              )}
              {historyTab === "prompt" && (
                <input
                  type="search"
                  aria-label="プロンプト履歴を検索"
                  placeholder="プロンプトで絞り込み"
                  value={promptHistorySearch}
                  onChange={(e) => setPromptHistorySearch(e.target.value)}
                  className="mb-2 w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)] rounded-[var(--radius)]"
                />
              )}
              <div role="tablist" aria-label="一覧の切り替え" className="grid grid-cols-6 gap-1" style={{ marginInline: "-0.5rem" }}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "output"}
                    onClick={() => setHistoryTab("output")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "output"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>生成</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "uploads"}
                    onClick={() => setHistoryTab("uploads")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "uploads"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>アップロード</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "saved"}
                    onClick={() => setHistoryTab("saved")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "saved"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>アーカイブ</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "downloaded"}
                    onClick={() => setHistoryTab("downloaded")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "downloaded"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>ダウンロード</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "prompt"}
                    onClick={() => setHistoryTab("prompt")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "prompt"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>プロンプト</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "trash"}
                    onClick={() => setHistoryTab("trash")}
                    className="flex items-center justify-center border border-t-0 border-[var(--border)] px-1.5 text-[9px] font-semibold whitespace-nowrap"
                    style={
                      historyTab === "trash"
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)", transform: "translateY(2px)", boxShadow: "0 2px 4px rgba(0,0,0,0.25)", position: "relative", zIndex: 1 }
                        : { backgroundColor: "var(--surface)", color: "var(--text)", height: "2.625rem", minHeight: "2.625rem", borderRadius: "0 0 var(--radius) var(--radius)" }
                    }
                  >
                    <span>ゴミ箱</span>
                  </button>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <div
                  role="group"
                  aria-label="リスト操作パネル"
                  className="flex flex-1 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] p-1 shadow-lg"
                  style={{ height: "3.2rem" }}
                >
                <button
                  type="button"
                  onClick={
                    historyTab === "output"
                      ? toggleSelectAllScoped
                      : historyTab === "saved"
                        ? toggleSelectAllSaved
                        : historyTab === "uploads"
                          ? toggleSelectAllUploads
                          : historyTab === "trash"
                            ? toggleSelectAllTrash
                            : historyTab === "prompt"
                              ? toggleSelectAllPromptHistory
                              : toggleSelectAllDownloaded
                  }
                  disabled={
                    historyTab === "output"
                      ? activeGroup
                        ? (groupDeletable ?? []).length === 0
                        : deletableJobs.length === 0
                      : historyTab === "saved"
                        ? savedImages.length === 0
                        : historyTab === "uploads"
                          ? uploadImages.length === 0
                          : historyTab === "trash"
                            ? trashItems.length === 0
                            : historyTab === "prompt"
                              ? filteredPromptHistory.length === 0
                              : downloadedItems.length === 0
                  }
                  className="flex h-full flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 text-[10px] font-medium whitespace-nowrap disabled:opacity-50"
                  style={{ color: "var(--text)" }}
                  aria-label={
                    (
                      historyTab === "output"
                        ? activeGroup
                          ? allGroupSelected
                          : allDeletableSelected
                        : historyTab === "saved"
                          ? allSavedSelected
                          : historyTab === "uploads"
                            ? allUploadsSelected
                            : historyTab === "trash"
                              ? allTrashSelected
                              : historyTab === "prompt"
                                ? allPromptHistorySelected
                                : allDownloadedSelected
                    )
                      ? "全解除"
                      : "全選択"
                  }
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
                  <span>
                  {(
                    historyTab === "output"
                      ? activeGroup
                        ? allGroupSelected
                        : allDeletableSelected
                      : historyTab === "saved"
                        ? allSavedSelected
                        : historyTab === "uploads"
                          ? allUploadsSelected
                          : historyTab === "trash"
                            ? allTrashSelected
                            : historyTab === "prompt"
                              ? allPromptHistorySelected
                              : allDownloadedSelected
                  )
                    ? "全解除"
                    : "全選択"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (historyTab === "output" || historyTab === "uploads") {
                      saveSelected.mutate(historyTab);
                    } else if (historyTab === "trash") {
                      restoreTrash.mutate(checkedTrashIds);
                    }
                  }}
                  disabled={
                    saveSelected.isPending ||
                    (historyTab === "output"
                      ? !checkedIds.some(
                          (id) =>
                            history.find((j) => j.id === id)?.status ===
                            "completed",
                        )
                      : historyTab === "uploads"
                        ? checkedUploadIds.length === 0
                        : historyTab === "trash"
                          ? checkedTrashIds.length === 0
                          : true)
                  }
                  className="flex h-full flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 text-[10px] font-medium whitespace-nowrap disabled:opacity-50"
                  style={{ color: "var(--text)" }}
                  aria-label={historyTab === "trash" ? `復帰（${checkedTrashIds.length}）` : `アーカイブ（${historyTab === "output" ? checkedIds.length : historyTab === "uploads" ? checkedUploadIds.length : 0}）`}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/></svg>
                  <span>{historyTab === "trash" ? `復帰（${checkedTrashIds.length}）` : `アーカイブ（${historyTab === "output" ? checkedIds.length : historyTab === "uploads" ? checkedUploadIds.length : 0}）`}</span>
                </button>
                <button
                  type="button"
                  onClick={
                    historyTab === "output"
                      ? () => { setDeleteError(null); setShowDeleteConfirm(true); }
                      : historyTab === "saved"
                        ? () => { setSavedDeleteError(null); setShowSavedDeleteConfirm(true); }
                        : historyTab === "uploads"
                          ? () => { setUploadDeleteError(null); setShowUploadBulkDeleteConfirm(true); }
                          : historyTab === "trash"
                            ? () => deleteTrash.mutate(checkedTrashIds)
                            : historyTab === "prompt"
                              ? () => deletePromptHistory.mutate(checkedPromptHistoryIds)
                              : () => { setDownloadedDeleteError(null); setShowDownloadedDeleteConfirm(true); }
                  }
                  disabled={
                    historyTab === "output"
                      ? checkedIds.length === 0 || deleteJobs.isPending
                      : historyTab === "saved"
                        ? checkedSavedIds.length === 0 || deleteSaved.isPending
                        : historyTab === "uploads"
                          ? checkedUploadIds.length === 0 || deleteUploads.isPending
                          : historyTab === "trash"
                            ? checkedTrashIds.length === 0 || deleteTrash.isPending
                            : historyTab === "prompt"
                              ? checkedPromptHistoryIds.length === 0 || deletePromptHistory.isPending
                              : checkedDownloadedIds.length === 0 || deleteDownloaded.isPending
                  }
                  className="flex h-full flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 text-[10px] font-medium whitespace-nowrap disabled:opacity-50"
                  style={{ color: "var(--err)" }}
                  aria-label={
                    historyTab === "output"
                      ? `選択削除（${checkedIds.length}）`
                      : historyTab === "saved"
                        ? `保存画像の選択削除（${checkedSavedIds.length}）`
                        : historyTab === "uploads"
                          ? `アップロード画像の選択削除（${checkedUploadIds.length}）`
                          : historyTab === "trash"
                            ? `ゴミ箱の選択削除（${checkedTrashIds.length}）`
                            : historyTab === "prompt"
                              ? `プロンプト履歴の選択削除（${checkedPromptHistoryIds.length}）`
                              : `ダウンロードファイルの選択削除（${checkedDownloadedIds.length}）`
                  }
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                  <span>{`選択削除（${historyTab === "output" ? checkedIds.length : historyTab === "saved" ? checkedSavedIds.length : historyTab === "uploads" ? checkedUploadIds.length : historyTab === "trash" ? checkedTrashIds.length : historyTab === "prompt" ? checkedPromptHistoryIds.length : checkedDownloadedIds.length}）`}</span>
                </button>
                </div>
                {listBackButton}
              </div>
            </div>
          </section>
        )}

        {tab === "detail" && detailPane}
      </main>

      {/* --- footer bottom menu (the Editor pane's own
          UI, not shared: generation happens only here —
          the Inpaint and Parameters panes no longer
          generate): four columns at 1:1:2:2 (keim
          2026-12-09), all with a soft shadow — saved-list
          jump (white round float button, icon only) /
          prompt focus toggle (white round float button,
          icon only) / generate (red capsule: play icon +
          generation status text) / size (white capsule:
          "width x height" and aspect (pixel count) side
          by side; the size popup's toggle, with a dot at
          its top-right corner when the selected size
          differs from the displayed image's own). The size
          popup opens directly above this row and never
          covers it; a tap anywhere outside the popup
          closes it (the document-level outside-pointer-down
          handler at the sizePopupOpen state). The row
          carries the Android safe-area bottom padding
          itself now that it is the bottom-most element. --- */}
      {tab === "editor" && (
        <div
          className="relative border-t border-[var(--border)] bg-[var(--surface)]"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {sizePopupOpen && (
              <div
                className="absolute inset-x-0 bottom-full z-50 flex justify-center"
                role="dialog"
                aria-modal="true"
                aria-label="サイズ選択"
              >
                <div
                  ref={sizePopupRef}
                  className="flex w-full max-w-md flex-col border border-b-0 border-[var(--border)] bg-[var(--surface)] p-4"
                  // Bottom padding is the plain p-4 1rem only. This
                  // panel is NOT flush with the viewport bottom — it
                  // sits directly above the generate row (3.2rem),
                  // and the generate row already carries the
                  // Android safe-area bottom padding
                  // (env(safe-area-inset-bottom)) at the real screen
                  // edge. Adding the same inset inside this panel as
                  // well double-counted it and showed up as an extra
                  // blank strip under the width/height inputs.
                  // The panel may use the height up to just under
                  // the shell header (8rem + the generate row's
                  // 1.2rem growth = 9.2rem); together with the
                  // height-capped aspect grid, the whole popup fits
                  // without scrolling.
                  style={{
                    maxHeight: "calc(100dvh - 9.2rem)",
                  }}
                >
                  {/* No title row. The popup's bottom row is the
                      「画像サイズをあわせる」 button: enabled only
                      while the SOURCE image's own pixel size
                      differs from the form's width/height
                      (sizeMismatch — the same condition that shows
                      the size button's corner dot); pressing it
                      adopts the source image's dimensions
                      verbatim. */}
                  <div className="min-h-0 overflow-y-auto">{sizeSettings}</div>
                  <button
                    type="button"
                    onClick={applyImageSize}
                    disabled={!sizeMismatch}
                    className="mt-3 w-full shrink-0 border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium disabled:opacity-40 rounded-[var(--radius)]"
                  >
                    画像サイズをあわせる
                  </button>
                </div>
              </div>
          )}
          {formError && (
            <p className="px-3 pt-2 text-sm" style={{ color: "var(--err)" }} role="alert">{formError}</p>
          )}
          {/* The popup opens above this row and never
              covers it: the size capsule receives its own
              taps (it is the popup's toggle), and Generate
              stays tappable while the popup is open. */}
          <div className="px-3 py-2" style={{ position: "relative", zIndex: 50 }}>
            <div
              className="grid items-center rounded-full border border-[var(--border)] shadow-md"
              style={{
                gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
                height: "3.6rem",
                backgroundColor: img2imgChecked ? "#dbeafe" : "#fee2e2",
              }}
            >
              <button
                type="button"
                aria-label="生成モード切り替え"
                aria-pressed={img2imgChecked}
                onClick={() => {
                  if (img2imgChecked) switchToTxt2imgSide();
                  else {
                    markSettingsImmediate();
                    setImg2imgChecked(true);
                  }
                }}
                className="flex h-full min-w-0 flex-col items-center justify-start gap-1 rounded-full px-1 text-[var(--text)]" style={{ paddingTop: "0.6rem" }}
              >
                {modeSideLabel === "txt2img" ? (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <path d="M8 8h8" />
                    <path d="M12 8v8" />
                  </svg>
                ) : modeSideLabel === "img2img" ? (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="8" y="8" width="13" height="13" rx="2" />
                    <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
                  </svg>
                ) : (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                    <path d="m14.5 12.5 5-5a2.12 2.12 0 1 0-3-3l-5 5-1 4 4-1z" />
                  </svg>
                )}
                <span className="max-w-full truncate text-[10px] font-semibold leading-tight">{modeSideLabel}</span>
              </button>
              <button
                type="button"
                aria-label="テキストエディタのフォーカス切り替え"
                aria-pressed={promptFocused}
                onClick={() => {
                  setTextTarget("main");
                  switchTab("text");
                }}
                className="flex h-full flex-col items-center justify-start gap-1 rounded-full text-[var(--text)]" style={{ paddingTop: "0.6rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="4" width="20" height="11" rx="2" />
                  <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M7 11.5h10" />
                  <path d="M8 18.5l4 3 4-3" />
                </svg>
                <span className="text-[10px] font-semibold leading-tight">プロンプト</span>
              </button>
              <div className="flex h-full items-end justify-center" style={{ paddingBottom: "0.2rem" }}>
                <button
                  type="button"
                  aria-label="生成"
                  onClick={submit}
                  disabled={createJob.isPending || prompt.trim() === ""}
                  className="flex flex-col items-center justify-center gap-0 shadow-md disabled:opacity-50"
                  style={{
                    backgroundColor: img2imgChecked ? "#2563eb" : "var(--accent2)",
                    color: "var(--on-accent2)",
                    width: "4rem",
                    height: "4rem",
                    minHeight: "4rem",
                    borderRadius: img2imgChecked ? "1rem" : "50%",
                    transform: "translateY(-0.25rem)",
                  }}
                >
                  <svg className="shrink-0" width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M8 5.5v13l11-6.5z" />
                  </svg>
                  {statusMain && (
                    <span className="flex max-w-full flex-col items-center px-1 text-[8px] leading-tight">
                      <span className="max-w-full truncate">{statusMain}</span>
                      {statusSub.trim() !== "" && (
                        <span className="max-w-full truncate">{statusSub.trim()}</span>
                      )}
                    </span>
                  )}
                </button>
              </div>
              <button
                ref={sizeToggleRef}
                type="button"
                aria-label="サイズ選択を開く"
                aria-haspopup="dialog"
                aria-expanded={sizePopupOpen}
                onClick={() => setSizePopupOpen((v) => !v)}
                className="relative flex h-full min-w-0 flex-col items-center justify-start gap-1 rounded-full px-1 text-[var(--text)]" style={{ paddingTop: "0.6rem" }}
              >
                {(() => {
                  // Aspect-ratio rectangle icon (keim
                  // 2026-12-15): the rect shape follows the
                  // current size (portrait / square /
                  // landscape).
                  const wn = Number(width) || 1;
                  const hn = Number(height) || 1;
                  const scale = 18 / Math.max(wn, hn);
                  const rw = Math.max(6, wn * scale);
                  const rh = Math.max(6, hn * scale);
                  return (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <rect x={(24 - rw) / 2} y={(24 - rh) / 2} width={rw} height={rh} rx="1" />
                    </svg>
                  );
                })()}
                <span className="max-w-full truncate text-[10px] font-semibold leading-tight">
                  {`${width}x${height}`}
                </span>
                {sizeMismatch && (
                  <span
                    aria-hidden="true"
                    className="absolute right-2 top-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: "var(--accent2)" }}
                  />
                )}
              </button>
              <button
                type="button"
                aria-label="保存リスト表示"
                onClick={() => {
                  setListGroup(null);
                  setHistoryTab("saved");
                  switchTab("history");
                }}
                className="flex h-full flex-col items-center justify-start gap-1 rounded-full text-[var(--text)]" style={{ paddingTop: "0.6rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
                <span className="text-[10px] font-semibold leading-tight">アーカイブ</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- prompt-load overwrite confirmation --- */}
      {promptLoadConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="プロンプト上書きの確認"
          onClick={() => setPromptLoadConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">ポジティブプロンプトを上書きしますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              プロンプトエリアの現在の内容は、選択中の画像のポジティブプロンプトで置き換わります。
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setPromptLoadConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => {
                  if (editorSource.prompt) setPrompt(editorSource.prompt);
                  setPromptLoadConfirm(false);
                }}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--accent)" }}
              >
                上書きする
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- text snippet popup (selection / toggle / edit / add) --- */}
      {snippetPopupOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center"
          // Modal but fully transparent backdrop (keim
          // 2026-12-20): no dimming; the sheet sits above
          // the text pane's back row and may overlap the
          // operation panel.
          style={{
            backgroundColor: "transparent",
            paddingBottom:
              "calc(3.2rem + 1rem + env(safe-area-inset-bottom))",
          }}
          role="dialog"
          aria-modal="true"
          aria-label="定型文スニペット"
          onClick={closeSnippetPopup}
        >
          <div
            className="flex max-h-[70vh] w-full max-w-md flex-col border border-[var(--border)] bg-[var(--surface)] rounded-[var(--radius)] shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header row: no title — the new-snippet 「＋」 sits
                where the title was (left), the close 「✕」 is
                right-aligned. */}
            {/* Snippet list: seamless rows sharing edges — no gaps,
                no margins around or between rows, so the freed width
                goes to the snippet text, which wraps instead of
                truncating. */}
            <div className="min-h-0 overflow-y-auto border-t border-[var(--border)]">
              {snippetTab !== "lora" &&
                snippets.every((entry) => entry.cat !== snippetTab) &&
                !snippetEdit && (
                  <p className="px-2 py-2 text-sm text-[var(--dim)]">登録済みの定型文はありません。</p>
                )}
              {snippetTab === "lora" && (
                <ul>
                  {(lorasQuery.data ?? []).map((name) => {
                    const tag = `<lora:${name}:1>`;
                    const toggled = findPromptTextMatch(prompt, tag) !== null;
                    return (
                      <li key={name} className="border-t border-[var(--border)] first:border-t-0">
                        <button
                          type="button"
                          aria-label={`LoRA「${name}」を切り替え`}
                          aria-pressed={toggled}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => onToggleSnippet(tag)}
                          className={`w-full truncate px-2 py-1.5 text-left text-sm ${toggled ? "" : "bg-[var(--surface)]"}`}
                          style={{
                            minHeight: "2.25rem",
                            ...(toggled
                              ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                              : {}),
                          }}
                        >
                          {name}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <ul>
                {snippets.map(({ text, cat }, index) => {
                  if (snippetTab === "lora" || cat !== snippetTab) return null;
                  // Port of TextSelector.updateToggleStates: recomputed
                  // on every prompt change.
                  const toggled = findPromptTextMatch(prompt, text) !== null;
                  const editing = snippetEdit?.index === index;
                  return (
                    <li
                      key={`${index}-${text}`}
                      className={index > 0 ? "border-t border-[var(--border)]" : undefined}
                    >
                      <div
                        className={`flex items-stretch ${toggled ? "" : "bg-[var(--surface)]"}`}
                        style={
                          toggled
                            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                            : undefined
                        }
                      >
                        <button
                          type="button"
                          aria-label={`スニペット「${text}」を切り替え`}
                          aria-pressed={toggled}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => onToggleSnippet(text)}
                          className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-sm"
                          style={{ minHeight: "2.25rem" }}
                        >
                          {text}
                        </button>
                        <button
                          type="button"
                          aria-label={`スニペット「${text}」を編集`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { setSnippetEditError(null); setSnippetEdit({ index, value: text }); }}
                          className="shrink-0 px-2.5 text-sm opacity-70"
                          style={{ minHeight: "2.25rem" }}
                        >
                          ✎
                        </button>
                      </div>
                      {editing && <div className="px-2 py-1.5">{snippetEditor}</div>}
                    </li>
                  );
                })}
              </ul>

              {snippetEdit?.index == null && (
                <div className="border-t border-[var(--border)] px-2 py-1.5">{snippetEditor}</div>
              )}
            </div>
            <div className="flex items-center px-1.5 py-1" role="tablist" aria-label="定型文タブ">
              <button
                type="button"
                aria-label="スニペットを追加"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setSnippetEditError(null);
                  if (snippetTab === "lora") setSnippetTab(1);
                  // Prefill with the textarea selection when
                  // there is one (keim 2026-12-20).
                  const selected =
                    selEnd > selStart
                      ? activeText.slice(selStart, selEnd)
                      : "";
                  setSnippetEdit({ index: null, value: selected });
                }}
                className="shrink-0 px-2.5 py-1 text-base font-medium"
                style={{ minHeight: "2rem" }}
              >
                ＋
              </button>
              {[1, 2, 3, 4].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={snippetTab === cat}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { setSnippetTab(cat); setSnippetEdit(null); }}
                  className="min-w-0 flex-1 px-1 py-1 text-sm font-medium"
                  style={{
                    minHeight: "2rem",
                    ...(snippetTab === cat
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  cat.{cat}
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={snippetTab === "lora"}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setSnippetTab("lora"); setSnippetEdit(null); }}
                className="min-w-0 flex-1 px-1 py-1 text-sm font-medium"
                style={{
                  minHeight: "2rem",
                  ...(snippetTab === "lora"
                    ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                    : {}),
                }}
              >
                LoRA
              </button>
              <button
                type="button"
                aria-label="定型文を閉じる"
                onClick={closeSnippetPopup}
                className="shrink-0 px-2.5 py-1 text-base"
                style={{ minHeight: "2rem" }}
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- editor image delete confirmation dialog (job and
          upload sources alike; the confirm dispatches to the
          matching delete, each pre-resolved with the merged
          list's next image) --- */}
      {showEditorDeleteConfirm &&
        ((editorSource.kind === "job" && editorSource.jobId != null) ||
          (editorSource.kind === "upload" && editorSource.uploadId != null)) && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
            role="dialog"
            aria-modal="true"
            aria-label="画像削除の確認"
            onClick={() => setShowEditorDeleteConfirm(false)}
          >
            <div
              className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 className="text-base font-semibold">この画像を削除しますか？</h3>
              <p className="mt-2 text-sm text-[var(--text)]">
                {editorSource.kind === "job"
                  ? `生成画像 ${editorSource.jobId}-${editorSource.resultSeed ?? "x"} を履歴から削除します。`
                  : `アップロード画像「${editorImageName}」を削除します。保存したコピーは削除されません。`}
              </p>
              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowEditorDeleteConfirm(false)}
                  className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (editorSource.kind === "job" && editorSource.jobId != null) {
                      deleteEditorJob.mutate({
                        jobId: editorSource.jobId,
                        next: nextEditorImage(editorSource.jobId),
                      });
                    } else if (
                      editorSource.kind === "upload" &&
                      editorSource.uploadId != null
                    ) {
                      deleteEditorUpload.mutate({
                        uploadId: editorSource.uploadId,
                        next: nextEditorImageForUpload(editorSource.uploadId),
                      });
                    }
                  }}
                  disabled={deleteEditorJob.isPending || deleteEditorUpload.isPending}
                  className="flex-1 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                  style={{ backgroundColor: "var(--err)" }}
                >
                  {deleteEditorJob.isPending || deleteEditorUpload.isPending
                    ? "削除中…"
                    : "削除する"}
                </button>
              </div>
            </div>
          </div>
        )}

      {/* --- workspace load failure banner: saving is disabled
          until a reload succeeds, so the stored settings can
          never be overwritten by the on-screen defaults --- */}
      {workspaceLoadFailed && (
        <div
          role="alert"
          className="fixed inset-x-0 top-0 z-40 flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 pb-2"
          style={{ paddingTop: "max(0.5rem, env(safe-area-inset-top))" }}
        >
          <span className="text-xs leading-snug text-[var(--text)]">
            保存済み設定を読み込めませんでした。設定を守るため、サーバへの保存は止まっています。
          </span>
          <button
            type="button"
            aria-label="設定を再読み込み"
            onClick={() => void workspaceQuery.refetch()}
            className="shrink-0 border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-medium rounded-[var(--radius)]"
          >
            再読み込み
          </button>
        </div>
      )}

      {/* --- startup auto-delete notice (keim 2026-12-20) --- */}
      {autoDeletedNotice && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="自動削除の確認"
          onClick={() => {
            setAutoDeletedNotice(null);
            void api.ackAutoDeleted({}).catch(() => {});
          }}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm leading-relaxed text-[var(--text)]">
              ダウンロード履歴{autoDeletedNotice.downloaded}件、
              <br />
              ゴミ箱{autoDeletedNotice.trash}件、
              <br />
              自動削除しました。
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setAutoDeletedNotice(null);
                  void api.ackAutoDeleted({}).catch(() => {});
                }}
                className="flex-1 px-4 py-2.5 text-sm font-semibold rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-text)" }}
              >
                確認
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- first-run initialization popup: nothing is saved to
          the server until the user answers はい --- */}
      {initConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="初期化の確認"
        >
          <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]">
            <p className="text-sm leading-relaxed text-[var(--text)]">
              SDWebUI mobile +がインストールされました。初期化しますか？
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={declineInitialize}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                いいえ
              </button>
              <button
                type="button"
                onClick={confirmInitialize}
                className="flex-1 px-4 py-2.5 text-sm font-semibold rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-text)" }}
              >
                はい
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- delete confirmation dialog --- */}
      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="履歴削除の確認"
          onClick={() => setShowDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">履歴を削除しますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              {`選択した ${checkedIds.length} 件の履歴を削除します。`}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => deleteJobs.mutate([...checkedIds])}
                disabled={deleteJobs.isPending || checkedIds.length === 0}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--err)" }}
              >
                {deleteJobs.isPending ? "削除中…" : "削除する"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- upload-image delete confirmation dialog --- */}
      {/* --- template delete confirmation dialog --- */}
      {showTemplateDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="テンプレート削除の確認"
          onClick={() => setShowTemplateDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">テンプレートを削除しますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              {`「${activeTemplate.title}」を削除します。`}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setShowTemplateDeleteConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={deleteTemplate}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--err)" }}
              >
                削除する
              </button>
            </div>
          </div>
        </div>
      )}


      {/* --- saved-image delete confirmation dialog --- */}
      {showSavedDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="保存画像削除の確認"
          onClick={() => setShowSavedDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">保存画像を削除しますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              {`選択した ${checkedSavedIds.length} 件の保存画像を削除します。元の生成結果は削除されません。`}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setShowSavedDeleteConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => deleteSaved.mutate([...checkedSavedIds])}
                disabled={deleteSaved.isPending || checkedSavedIds.length === 0}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--err)" }}
              >
                {deleteSaved.isPending ? "削除中…" : "削除する"}
              </button>
            </div>
          </div>
        </div>
      )}
      {showDownloadedDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="ダウンロードファイル削除の確認"
          onClick={() => setShowDownloadedDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">ダウンロードファイルを削除しますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              {`選択した ${checkedDownloadedIds.length} 件のダウンロードファイルを削除します。元のファイルは削除されません。`}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setShowDownloadedDeleteConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => deleteDownloaded.mutate([...checkedDownloadedIds])}
                disabled={deleteDownloaded.isPending || checkedDownloadedIds.length === 0}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--err)" }}
              >
                {deleteDownloaded.isPending ? "削除中…" : "削除する"}
              </button>
            </div>
          </div>
        </div>
      )}
      {showUploadBulkDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: "rgba(38,24,58,0.55)" }}
          role="dialog"
          aria-modal="true"
          aria-label="アップロード画像削除の確認"
          onClick={() => setShowUploadBulkDeleteConfirm(false)}
        >
          <div
            className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">アップロード画像を削除しますか？</h3>
            <p className="mt-2 text-sm text-[var(--text)]">
              {`選択した ${checkedUploadIds.length} 件のアップロード画像を削除します。`}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setShowUploadBulkDeleteConfirm(false)}
                className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => deleteUploads.mutate([...checkedUploadIds])}
                disabled={deleteUploads.isPending || checkedUploadIds.length === 0}
                className="flex-1 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                style={{ backgroundColor: "var(--err)" }}
              >
                {deleteUploads.isPending ? "削除中…" : "削除する"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
