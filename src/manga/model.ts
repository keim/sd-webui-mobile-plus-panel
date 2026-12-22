// Manga document model (phase 0, keim 2026-12-21).
//
// Design: ~/workspace/goals/sd-webui-mobile-plus-development/
// files/manga-data-model-design.md — all six open points settled
// 2026-12-21:
//  1. Page coordinates are shared by every panel group; there
//     is no per-group local origin. Moving a panel translates
//     its frame and every layer together.
//  2. Text layers keep an HTML string plus structured params;
//     HTML is generated one-way from the params.
//  3. The browser-local copy (IndexedDB) is the working truth;
//     the server is written only on explicit save at pane exit
//     (phase 4). Image layers that merely place an AI-generated
//     image by affine transform hold a server reference and are
//     materialized by a server-side copy at save time; only
//     layers whose pixels were created/changed locally upload.
//  4. Text layers belong to their panel; page titles etc. live
//     in pageLayers.
//  5. Layer cap: 10 per panel group (same as the process pane).
//  6. Undo is page-wide document snapshots (later phase).
//
// Everything here is pure and JSON-serializable: the document
// is what IndexedDB stores locally and what page.json will
// hold in the archive page.json. Composite bitmaps are a regenerable
// cache and never part of the document.
import {
  DRAW_LAYER_MAX,
  pointInQuad,
  quadBBox,
  type AffineMatrix,
  type BalloonSpec,
  type DrawEffectSpec,
  type DrawBBox,
  type TextLayerParams,
  type LayerQuad,
  type QuadPoint,
} from "../geometry";
import type { LayerOutlineEffect } from "../outline";

// New-page defaults (keim 2026-12-22): long side 2400px,
// aspect 1:sqrt(2) (width:height), short side rounded to a
// 20px unit: 2400/sqrt(2)=1697 -> 1700.
export const MANGA_PAGE_DEFAULT_W = 1700;
export const MANGA_PAGE_DEFAULT_H = 2400;
export const MANGA_LONG_SIDE_OPTIONS = [1200, 1600, 2400, 3200, 4000] as const;
export const MANGA_DEFAULT_LONG_SIDE = 2400;
export type MangaAspectOption = { label: string; widthRatio: number; heightRatio: number };
export const MANGA_ASPECT_OPTIONS: MangaAspectOption[] = [
  { label: "√2:1", widthRatio: Math.SQRT2, heightRatio: 1 },
  { label: "4:3", widthRatio: 4, heightRatio: 3 },
  { label: "1:1", widthRatio: 1, heightRatio: 1 },
  { label: "3:4", widthRatio: 3, heightRatio: 4 },
  { label: "1:√2", widthRatio: 1, heightRatio: Math.SQRT2 },
];
export const MANGA_DEFAULT_ASPECT_LABEL = "1:√2";

// Page size from a long side + aspect (width:height), each
// side rounded to a 20px unit (keim 2026-12-22).
export function computePageSize(
  longSide: number,
  aspect: MangaAspectOption,
): { width: number; height: number } {
  const round20 = (v: number) => Math.max(20, Math.round(v / 20) * 20);
  const longIsWidth = aspect.widthRatio >= aspect.heightRatio;
  const short = (longSide * Math.min(aspect.widthRatio, aspect.heightRatio)) /
    Math.max(aspect.widthRatio, aspect.heightRatio);
  return longIsWidth
    ? { width: round20(longSide), height: round20(short) }
    : { width: round20(short), height: round20(longSide) };
}

export type NewPageTemplate = "none" | "one" | "split13" | "split22" | "split31";
export const NEW_PAGE_TEMPLATES: { key: NewPageTemplate; label: string }[] = [
  { key: "none", label: "コマ無" },
  { key: "one", label: "1コマ" },
  { key: "split13", label: "上下2コマ1:3" },
  { key: "split22", label: "上下2コマ2:2" },
  { key: "split31", label: "上下2コマ3:1" },
];
export const MANGA_LAYER_MAX = DRAW_LAYER_MAX;

export type MangaDocument = {
  version: 1;
  id: string;
  title: string;
  pages: MangaPage[];
  // Generation-JSON v1 correspondence (optional): characters /
  // scenes / style stay owned by the generation side.
  sourceJsonRef?: string;
  // Archive page (keim 2026-12-22): "page" means this single
  // page is bound to a standalone archive folder under
  // files/pages/<id>/ (page.json) and re-saving writes back
  // there. Absent = not archived yet (local temporary page).
  storage?: "page";
  archive?: {
    counter?: number;
    seed?: number;
    sourceKind?: string;
    sourceId?: number;
    params?: Record<string, unknown> | null;
    createdAt?: string;
  };
  updatedAt: number;
};

// Page settings (keim 2026-12-22): margin / panel gap /
// frame line width, held in page px. The new-page modal
// inputs margin and gap as % of the long side and converts
// to px at creation; new frame generation and panel split
// (gap) use these px values.
export type MangaPageSettings = {
  marginPx: number;
  gapPx: number;
  frameWidthPx: number;
};
export const MANGA_DEFAULT_MARGIN_PERCENT = 8;
export const MANGA_DEFAULT_GAP_PERCENT = 2;
export const MANGA_DEFAULT_FRAME_WIDTH_PX = 4;

export function percentOfLongSide(
  width: number,
  height: number,
  percent: number,
): number {
  const clamped = Math.min(40, Math.max(0, percent));
  return Math.round(Math.max(width, height) * (clamped / 100));
}

export function defaultPageSettings(
  width: number,
  height: number,
  marginPercent: number = MANGA_DEFAULT_MARGIN_PERCENT,
  gapPercent: number = MANGA_DEFAULT_GAP_PERCENT,
  frameWidthPx: number = MANGA_DEFAULT_FRAME_WIDTH_PX,
): MangaPageSettings {
  return {
    marginPx: percentOfLongSide(width, height, marginPercent),
    gapPx: percentOfLongSide(width, height, gapPercent),
    frameWidthPx: Math.min(64, Math.max(0, Math.round(frameWidthPx))),
  };
}

// Settings with defaults filled (pages saved before page
// settings existed carry none).
export function pageSettingsOf(page: MangaPage): MangaPageSettings {
  const d = defaultPageSettings(page.width, page.height);
  const s = page.settings;
  if (!s) return d;
  const num = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  return {
    marginPx: num(s.marginPx, d.marginPx),
    gapPx: num(s.gapPx, d.gapPx),
    frameWidthPx: Math.min(64, num(s.frameWidthPx, d.frameWidthPx)),
  };
}

export type MangaPage = {
  id: string;
  width: number;
  height: number;
  direction: "rtl" | "ltr";
  settings?: MangaPageSettings;
  // Array order is paint order (later = on top).
  panels: PanelGroup[];
  // Page-level layers (titles, page numbers).
  pageLayers: Layer[];
};

export type PanelFrameStyle = "normal" | "none" | "cloud";

export type PanelFrame = {
  // Four vertices TL, TR, BR, BL in page coordinates (the
  // current panel-mask shape; generalizable to a polygon).
  points: LayerQuad;
  // "none" = breakout / frameless panel. Bleed is not stored:
  // an edge touching the page border draws no frame line.
  style: PanelFrameStyle;
};

export type PanelGroup = {
  id: string;
  frame: PanelFrame;
  // Array order is paint order (later = on top).
  layers: Layer[];
  // Bumped on frame/layer changes; the composite cache is
  // invalidated by comparing against this.
  contentVersion: number;
};

export type LayerBase = {
  id: string;
  name: string;
  visible: boolean;
  // Canvas globalCompositeOperation value.
  blend: string;
  // Opacity percent.
  alpha: number;
  outline: LayerOutlineEffect | null;
  contentVersion: number;
};

// A server-side original (AI-generated / uploaded
// image). Affine-only placement keeps this reference; the
// explicit save materializes it with a server-side copy.
export type ServerImageRef = {
  kind: "job" | "upload";
  id: number;
};

export type ImageLayerSource =
  | {
      type: "server";
      ref: ServerImageRef;
      // Local display URL for the original (relative files/
      // path). Display only; identity is `ref`.
      imageUrl: string | null;
    }
  | {
      // Materialized in the server document folder by an
      // explicit save (server-side copy of a server reference,
      // or an uploaded local asset). `file` is a bare relative
      // file name inside the panel group folder.
      type: "file";
      file: string;
      sourceRef: ServerImageRef | null;
      // Display URL supplied by loadArchivePage (not stored
      // in page.json; identity is page/panel/file).
      imageUrl?: string | null;
    }
  | {
      type: "local";
      // IndexedDB asset id holding the pixel bitmap (PNG blob).
      assetId: string;
      // Provenance kept after a pixel edit turned a server
      // reference into a local asset (prompt recall etc.).
      sourceRef: ServerImageRef | null;
    };

export type ImageLayer = LayerBase & {
  kind: "image";
  source: ImageLayerSource;
  // Natural size of the source bitmap.
  naturalWidth: number;
  naturalHeight: number;
  // Affine mapping natural image coordinates to page
  // coordinates. Affine / alpha / blend / outline changes are
  // parameters and keep a server reference; only pixel edits
  // transition the layer to a local asset.
  affine: AffineMatrix;
  painted: boolean;
};

export type { BalloonSpec, DrawEffectSpec, TextLayerParams };


// Text + balloon are ONE layer (keim 2026-12-21): the balloon
// is the text layer's background. balloon=null is lettering /
// sfx / narration. Current layer: string editing with the
// balloon always drawn behind; otherwise a transparent-BMP
// cache of balloon+text (phase 3).
export type TextLayer = LayerBase & {
  kind: "text";
  params: TextLayerParams;
  // Generated one-way from params (buildTextHtml).
  html: string;
  rect: DrawBBox;
  balloon: BalloonSpec | null;
};

// Parameters only (phase 5): the bitmap is regenerated from
// the spec at composite time and never stored / uploaded.
export type EffectLinesLayer = LayerBase & {
  kind: "effect_lines";
  effect: "concentration" | "speed";
  center?: QuadPoint;
  direction?: "left" | "right" | "up" | "down";
  rect?: DrawBBox;
  density?: number;
  innerRadius?: number;
  lineWidth?: number;
  color?: string;
};

export const DEFAULT_EFFECT_SPEC: Omit<DrawEffectSpec, "rect"> = {
  effect: "concentration",
  center: null,
  direction: "left",
  density: 60,
  innerRadius: 120,
  lineWidth: 3,
  color: "#000000",
};

export function effectSpecOf(layer: EffectLinesLayer, fallbackRect: DrawBBox): DrawEffectSpec {
  return {
    effect: layer.effect,
    rect: layer.rect ?? fallbackRect,
    center: layer.center ?? null,
    direction: layer.direction ?? "left",
    density: layer.density ?? DEFAULT_EFFECT_SPEC.density,
    innerRadius: layer.innerRadius ?? DEFAULT_EFFECT_SPEC.innerRadius,
    lineWidth: layer.lineWidth ?? DEFAULT_EFFECT_SPEC.lineWidth,
    color: layer.color ?? DEFAULT_EFFECT_SPEC.color,
  };
}

export function createEffectLinesLayer(
  spec: DrawEffectSpec,
  idGen: IdGen = defaultIdGen,
  name = "効果線",
): EffectLinesLayer {
  return {
    ...layerBase(idGen("layer"), name),
    kind: "effect_lines",
    effect: spec.effect,
    center: spec.center ?? undefined,
    direction: spec.direction,
    rect: spec.rect,
    density: spec.density,
    innerRadius: spec.innerRadius,
    lineWidth: spec.lineWidth,
    color: spec.color,
  };
}

export type Layer = ImageLayer | TextLayer | EffectLinesLayer;

// --- id generation -------------------------------------------------
// Injectable so unit tests (and later the generation-JSON
// import, which reuses panel ids) can supply deterministic ids.
export type IdGen = (prefix: string) => string;

let idSeq = 0;
export const defaultIdGen: IdGen = (prefix) => {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq.toString(36)}`;
};

// --- construction --------------------------------------------------

export type NewPageSpec = {
  width: number;
  height: number;
  template: NewPageTemplate;
  // Margin / panel-gap as % of the long side (keim
  // 2026-12-22, defaults 8 / 2).
  marginPercent?: number;
  gapPercent?: number;
  frameWidthPx?: number;
};

export function createDocument(
  title: string,
  idGen: IdGen = defaultIdGen,
  now: number = Date.now(),
  spec?: NewPageSpec,
): MangaDocument {
  return {
    version: 1,
    id: idGen("doc"),
    title,
    pages: [createPage(idGen, spec)],
    updatedAt: now,
  };
}

export function createPage(
  idGen: IdGen = defaultIdGen,
  spec?: NewPageSpec,
): MangaPage {
  const width = spec?.width ?? MANGA_PAGE_DEFAULT_W;
  const height = spec?.height ?? MANGA_PAGE_DEFAULT_H;
  return {
    id: idGen("page"),
    width,
    height,
    direction: "rtl",
    settings: defaultPageSettings(
      width,
      height,
      spec?.marginPercent,
      spec?.gapPercent,
      spec?.frameWidthPx,
    ),
    panels: spec ? templatePanels(width, height, spec.template, idGen, spec.marginPercent, spec.gapPercent) : [],
    pageLayers: [],
  };
}

// Panel layout templates for a new page (keim 2026-12-22).
// "none" is one frameless panel covering the whole page.
// Framed templates inset by marginPercent (default 8) of
// the long side on every side; two-panel templates leave a
// gapPercent (default 2) gap and split the remaining height
// by the template ratio (top: bottom). Percents clamp to
// 0..40 so the inner rect stays positive.
export function templatePanels(
  width: number,
  height: number,
  template: NewPageTemplate,
  idGen: IdGen = defaultIdGen,
  marginPercent: number = 8,
  gapPercent: number = 2,
): PanelGroup[] {
  if (template === "none") {
    const panel = createPanel({ minX: 0, minY: 0, maxX: width, maxY: height }, idGen);
    return [{ ...panel, frame: { ...panel.frame, style: "none" } }];
  }
  const margin = percentOfLongSide(width, height, marginPercent);
  const inner: DrawBBox = {
    minX: margin,
    minY: margin,
    maxX: width - margin,
    maxY: height - margin,
  };
  if (template === "one") return [createPanel(inner, idGen)];
  const gap = percentOfLongSide(width, height, gapPercent);
  const ratios = { split13: [1, 3], split22: [2, 2], split31: [3, 1] } as const;
  const [topRatio, bottomRatio] = ratios[template];
  const available = inner.maxY - inner.minY - gap;
  const topHeight = Math.round((available * topRatio) / (topRatio + bottomRatio));
  return [
    createPanel({ ...inner, maxY: inner.minY + topHeight }, idGen),
    createPanel({ ...inner, minY: inner.minY + topHeight + gap }, idGen),
  ];
}

export function frameFromRect(rect: DrawBBox): PanelFrame {
  return {
    points: [
      { x: rect.minX, y: rect.minY },
      { x: rect.maxX, y: rect.minY },
      { x: rect.maxX, y: rect.maxY },
      { x: rect.minX, y: rect.maxY },
    ],
    style: "normal",
  };
}

export function createPanel(
  rect: DrawBBox,
  idGen: IdGen = defaultIdGen,
): PanelGroup {
  return {
    id: idGen("panel"),
    frame: frameFromRect(rect),
    layers: [],
    contentVersion: 1,
  };
}

function layerBase(id: string, name: string): LayerBase {
  return {
    id,
    name,
    visible: true,
    blend: "source-over",
    alpha: 100,
    outline: null,
    contentVersion: 1,
  };
}

// Cover-fit affine: scale the natural image so it covers the
// target rect, centered (the usual panel fill).
export function coverAffine(
  naturalWidth: number,
  naturalHeight: number,
  rect: DrawBBox,
): AffineMatrix {
  const w = Math.max(1, rect.maxX - rect.minX);
  const h = Math.max(1, rect.maxY - rect.minY);
  const s = Math.max(w / Math.max(1, naturalWidth), h / Math.max(1, naturalHeight));
  return {
    a: s,
    b: 0,
    c: 0,
    d: s,
    e: rect.minX + (w - naturalWidth * s) / 2,
    f: rect.minY + (h - naturalHeight * s) / 2,
  };
}

export function createServerImageLayer(
  ref: ServerImageRef,
  imageUrl: string | null,
  naturalWidth: number,
  naturalHeight: number,
  affine: AffineMatrix,
  idGen: IdGen = defaultIdGen,
  name = "画像",
): ImageLayer {
  return {
    ...layerBase(idGen("layer"), name),
    kind: "image",
    source: { type: "server", ref, imageUrl },
    naturalWidth,
    naturalHeight,
    affine,
    painted: true,
  };
}

export function createLocalImageLayer(
  assetId: string,
  naturalWidth: number,
  naturalHeight: number,
  affine: AffineMatrix,
  idGen: IdGen = defaultIdGen,
  name = "画像",
): ImageLayer {
  return {
    ...layerBase(idGen("layer"), name),
    kind: "image",
    source: { type: "local", assetId, sourceRef: null },
    naturalWidth,
    naturalHeight,
    affine,
    painted: true,
  };
}

export const DEFAULT_TEXT_PARAMS: TextLayerParams = {
  text: "",
  fontSize: 36,
  writingMode: "vertical-rl",
  color: "#000000",
  fontFamily: "sans-serif",
  lineHeight: 1.4,
  fontWeight: 400,
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// One-way params -> HTML (settled point 2): the editing UI
// manipulates params, rendering consumes the HTML string.
export function buildTextHtml(params: TextLayerParams): string {
  const body = escapeHtml(params.text).replace(/\n/g, "<br>");
  const style = [
    `writing-mode:${params.writingMode}`,
    `font-size:${params.fontSize}px`,
    `color:${params.color}`,
    `font-family:${params.fontFamily}`,
    `line-height:${params.lineHeight}`,
    `font-weight:${params.fontWeight}`,
  ].join(";");
  return `<div style="${style}">${body}</div>`;
}

export function createTextLayer(
  params: TextLayerParams,
  rect: DrawBBox,
  balloon: BalloonSpec | null,
  idGen: IdGen = defaultIdGen,
  name = "テキスト",
): TextLayer {
  return {
    ...layerBase(idGen("layer"), name),
    kind: "text",
    params,
    html: buildTextHtml(params),
    rect,
    balloon,
  };
}

export function withTextParams(layer: TextLayer, params: TextLayerParams): TextLayer {
  return {
    ...layer,
    params,
    html: buildTextHtml(params),
    contentVersion: layer.contentVersion + 1,
  };
}

// Legacy migration (keim 2026-12-21): balloon padding was
// removed — the layer rect IS the balloon rect and the font
// size is absolute. Documents stored with balloon.padding
// (rect = text rect, balloon inflated by padding) load with
// the rect expanded by that padding, preserving appearance.
export function migrateDocument(doc: MangaDocument): MangaDocument {
  const fixLayer = (layer: Layer): Layer => {
    if (layer.kind !== "text" || !layer.balloon) return layer;
    const legacy = (layer.balloon as { padding?: unknown }).padding;
    if (typeof legacy !== "number") return layer;
    const { padding: _dropped, ...balloon } = layer.balloon as BalloonSpec & {
      padding: number;
    };
    return {
      ...layer,
      rect: {
        minX: layer.rect.minX - legacy,
        minY: layer.rect.minY - legacy,
        maxX: layer.rect.maxX + legacy,
        maxY: layer.rect.maxY + legacy,
      },
      balloon,
    };
  };
  return {
    ...doc,
    pages: doc.pages.map((page) => ({
      ...page,
      settings: pageSettingsOf(page),
      panels: page.panels.map((panel) => ({
        ...panel,
        layers: panel.layers.map(fixLayer),
      })),
      pageLayers: page.pageLayers.map(fixLayer),
    })),
  };
}

// --- pixel-edit transition -----------------------------------------
// The rule (keim 2026-12-21): a pixel edit (draw / cutout /
// filter) on a server-reference layer turns it into a local
// asset layer — that asset is what uploads at explicit save.
// Parameter changes never call this.
export function markLayerPixelEdited(
  layer: ImageLayer,
  assetId: string,
): ImageLayer {
  const sourceRef =
    layer.source.type === "server" ? layer.source.ref : layer.source.sourceRef;
  return {
    ...layer,
    source: { type: "local", assetId, sourceRef },
    painted: true,
    contentVersion: layer.contentVersion + 1,
  };
}

export function isServerReferenceLayer(layer: Layer): boolean {
  return layer.kind === "image" && layer.source.type === "server";
}

// --- geometry / translation ----------------------------------------

export function frameBBox(frame: PanelFrame): DrawBBox {
  return quadBBox(frame.points);
}

export function translateAffine(m: AffineMatrix, dx: number, dy: number): AffineMatrix {
  return { ...m, e: m.e + dx, f: m.f + dy };
}

export function translateLayer(layer: Layer, dx: number, dy: number): Layer {
  if (dx === 0 && dy === 0) return layer;
  switch (layer.kind) {
    case "image":
      return { ...layer, affine: translateAffine(layer.affine, dx, dy) };
    case "text":
      return {
        ...layer,
        rect: {
          minX: layer.rect.minX + dx,
          minY: layer.rect.minY + dy,
          maxX: layer.rect.maxX + dx,
          maxY: layer.rect.maxY + dy,
        },
        balloon: layer.balloon
          ? {
              ...layer.balloon,
              tail: layer.balloon.tail
                ? { x: layer.balloon.tail.x + dx, y: layer.balloon.tail.y + dy }
                : null,
            }
          : null,
      };
    case "effect_lines":
      return {
        ...layer,
        center: layer.center
          ? { x: layer.center.x + dx, y: layer.center.y + dy }
          : undefined,
        rect: layer.rect
          ? {
              minX: layer.rect.minX + dx,
              minY: layer.rect.minY + dy,
              maxX: layer.rect.maxX + dx,
              maxY: layer.rect.maxY + dy,
            }
          : undefined,
      };
  }
}

// Panel move = frame + every layer translated together (page
// coordinates are shared; there is no local origin to adjust).
export function translatePanel(panel: PanelGroup, dx: number, dy: number): PanelGroup {
  if (dx === 0 && dy === 0) return panel;
  return {
    ...panel,
    frame: {
      ...panel.frame,
      points: panel.frame.points.map((p) => ({
        x: p.x + dx,
        y: p.y + dy,
      })) as LayerQuad,
    },
    layers: panel.layers.map((l) => translateLayer(l, dx, dy)),
    contentVersion: panel.contentVersion + 1,
  };
}

export function withFramePoints(panel: PanelGroup, points: LayerQuad): PanelGroup {
  return {
    ...panel,
    frame: { ...panel.frame, points },
    contentVersion: panel.contentVersion + 1,
  };
}

// Topmost panel whose frame contains the page point, or null.
export function panelAtPoint(page: MangaPage, x: number, y: number): PanelGroup | null {
  for (let i = page.panels.length - 1; i >= 0; i--) {
    const panel = page.panels[i] as PanelGroup;
    if (pointInQuad(panel.frame.points, { x, y })) return panel;
  }
  return null;
}

// --- duplication -----------------------------------------------------

export function duplicateLayer(layer: Layer, idGen: IdGen = defaultIdGen): Layer {
  // Deep copy through JSON: layers are serializable by design.
  const copy = JSON.parse(JSON.stringify(layer)) as Layer;
  copy.id = idGen("layer");
  return copy;
}

export function duplicatePanel(
  panel: PanelGroup,
  dx: number,
  dy: number,
  idGen: IdGen = defaultIdGen,
): PanelGroup {
  const copy: PanelGroup = {
    id: idGen("panel"),
    frame: JSON.parse(JSON.stringify(panel.frame)) as PanelFrame,
    layers: panel.layers.map((l) => duplicateLayer(l, idGen)),
    contentVersion: 1,
  };
  return translatePanel(copy, dx, dy);
}

// --- panel split (keim 2026-12-22) -----------------------------------
// Split the current panel into two halves. "vertical" cuts
// with a vertical line (left / right halves, edge midpoints
// of the top and bottom edges joined); "horizontal" cuts
// with a horizontal line (top / bottom halves). Works on a
// general quad by interpolating the edge midpoints, so a
// slanted frame splits along its own shape. Layers are
// duplicated independently into both halves at unchanged
// page coordinates — each half's frame clips its composite,
// so the picture continues across the cut. Local-asset
// independence (blob copy) is the caller's job: pass a
// layer duplicator that remaps asset ids.
export type PanelSplitDirection = "vertical" | "horizontal";

export function splitPanel(
  panel: PanelGroup,
  direction: PanelSplitDirection,
  idGen: IdGen = defaultIdGen,
  duplicate: (layer: Layer) => Layer = (l) => duplicateLayer(l, idGen),
  gapPx: number = 0,
): [PanelGroup, PanelGroup] {
  const [tl, tr, br, bl] = panel.frame.points;
  const mid = (a: QuadPoint, b: QuadPoint): QuadPoint => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  });
  // Cut edge endpoints, then each half's cut edge retreats
  // by gapPx/2 along the cut normal (page settings gap,
  // keim 2026-12-22), so the halves end up gapPx apart.
  // The gap clamps so neither half inverts.
  const cut: [QuadPoint, QuadPoint] =
    direction === "vertical"
      ? [mid(tl, tr), mid(bl, br)]
      : [mid(tl, bl), mid(tr, br)];
  const bbox = quadBBox(panel.frame.points);
  const extent =
    direction === "vertical" ? bbox.maxX - bbox.minX : bbox.maxY - bbox.minY;
  const gap = Math.max(0, Math.min(gapPx, Math.max(0, extent - 2)));
  const cutDir = { x: cut[1].x - cut[0].x, y: cut[1].y - cut[0].y };
  const cutLen = Math.hypot(cutDir.x, cutDir.y) || 1;
  let normal = { x: -cutDir.y / cutLen, y: cutDir.x / cutLen };
  const centroidA =
    direction === "vertical"
      ? { x: (tl.x + bl.x) / 2, y: (tl.y + bl.y) / 2 }
      : { x: (tl.x + tr.x) / 2, y: (tl.y + tr.y) / 2 };
  const cutMid = mid(cut[0], cut[1]);
  if (
    (centroidA.x - cutMid.x) * normal.x +
      (centroidA.y - cutMid.y) * normal.y <
    0
  ) {
    normal = { x: -normal.x, y: -normal.y };
  }
  const shift = (p: QuadPoint, sign: 1 | -1): QuadPoint => ({
    x: Math.round(p.x + sign * normal.x * (gap / 2)),
    y: Math.round(p.y + sign * normal.y * (gap / 2)),
  });
  const cutA: [QuadPoint, QuadPoint] = [shift(cut[0], 1), shift(cut[1], 1)];
  const cutB: [QuadPoint, QuadPoint] = [shift(cut[0], -1), shift(cut[1], -1)];
  const pointsA: LayerQuad =
    direction === "vertical"
      ? [tl, cutA[0], cutA[1], bl]
      : [tl, tr, cutA[1], cutA[0]];
  const pointsB: LayerQuad =
    direction === "vertical"
      ? [cutB[0], tr, br, cutB[1]]
      : [cutB[0], cutB[1], br, bl];
  const half = (points: LayerQuad, keepId: boolean): PanelGroup => ({
    id: keepId ? panel.id : idGen("panel"),
    frame: { points, style: panel.frame.style },
    layers: panel.layers.map(duplicate),
    contentVersion: panel.contentVersion + 1,
  });
  return [half(pointsA, true), half(pointsB, false)];
}

// Replace a panel with its two split halves, in place, so
// paint order against neighbouring panels is preserved.
export function splitPanelInPage(
  page: MangaPage,
  panelId: string,
  direction: PanelSplitDirection,
  idGen: IdGen = defaultIdGen,
  duplicate?: (layer: Layer) => Layer,
  gapPx: number = pageSettingsOf(page).gapPx,
): MangaPage {
  const index = page.panels.findIndex((p) => p.id === panelId);
  if (index < 0) return page;
  const [a, b] = splitPanel(page.panels[index] as PanelGroup, direction, idGen, duplicate, gapPx);
  return {
    ...page,
    panels: [...page.panels.slice(0, index), a, b, ...page.panels.slice(index + 1)],
  };
}

// --- page / document edits (immutable) -------------------------------

export function canAddLayer(panel: PanelGroup): boolean {
  return panel.layers.length < MANGA_LAYER_MAX;
}

export function addPanel(page: MangaPage, panel: PanelGroup): MangaPage {
  return { ...page, panels: [...page.panels, panel] };
}

export function removePanel(page: MangaPage, panelId: string): MangaPage {
  return { ...page, panels: page.panels.filter((p) => p.id !== panelId) };
}

export function replacePanel(page: MangaPage, panel: PanelGroup): MangaPage {
  return {
    ...page,
    panels: page.panels.map((p) => (p.id === panel.id ? panel : p)),
  };
}

export function replacePage(doc: MangaDocument, page: MangaPage, now: number = Date.now()): MangaDocument {
  return {
    ...doc,
    pages: doc.pages.map((p) => (p.id === page.id ? page : p)),
    updatedAt: now,
  };
}

// A document whose first panel is filled with the current
// server image (the "現在の画像から1コマ" entry).
export function createDocumentFromServerImage(
  title: string,
  ref: ServerImageRef,
  imageUrl: string | null,
  naturalWidth: number,
  naturalHeight: number,
  idGen: IdGen = defaultIdGen,
  now: number = Date.now(),
): MangaDocument {
  const doc = createDocument(title, idGen, now);
  const page = doc.pages[0] as MangaPage;
  const margin = pageSettingsOf(page).marginPx;
  const rect: DrawBBox = {
    minX: margin,
    minY: margin,
    maxX: page.width - margin,
    maxY: page.height - margin,
  };
  const panel = createPanel(rect, idGen);
  const layer = createServerImageLayer(
    ref,
    imageUrl,
    naturalWidth,
    naturalHeight,
    coverAffine(naturalWidth, naturalHeight, rect),
    idGen,
  );
  const filled: PanelGroup = { ...panel, layers: [layer] };
  return replacePage(doc, addPanel(page, filled), now);
}

// Every local asset id a document references (orphan cleanup /
// explicit-save upload set).
export function referencedAssetIds(doc: MangaDocument): string[] {
  const ids: string[] = [];
  const visit = (layer: Layer) => {
    if (layer.kind === "image" && layer.source.type === "local") {
      ids.push(layer.source.assetId);
    }
  };
  for (const page of doc.pages) {
    for (const panel of page.panels) panel.layers.forEach(visit);
    page.pageLayers.forEach(visit);
  }
  return ids;
}
