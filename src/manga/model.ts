// Manga document model (phase 0, keim 2026-12-21).
//
// Design: ~/workspace/goals/sd-webui-mobile-plus-development/
// files/manga-data-model-design.md — all six open points settled
// 2026-12-21:
//  1. Page coordinates are shared by every panel group; there
//     is no per-group local origin. Moving a panel translates
//     its frame and every layer together.
//  2. Text layers keep structured params only (the former
//     generated HTML string was derivable and is gone).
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
//
// Development premise (keim 2026-12-26): the manga JSON is
// still under development, so there is NO backward
// compatibility. Past manga JSON may break. The stored form
// omits derivable / default-equal values as a shorthand of
// the CURRENT spec (stripDerivableDocument on save,
// expandStoredDocument on load); that shorthand is spec,
// not compatibility, and whether it survives into the
// future version 1 is decided then. No code here converts
// or repairs documents written by older specs.
import {
  clampBalloonShapeValue,
  clampBalloonWidthWobble,
  clampLetterSpacing,
  clampLineHeight,
  defaultBalloonShapeValue,
  defaultBalloonWidthWobble,
  DEFAULT_STAMP_OUTLINE_WIDTH,
  DEFAULT_STAMP_SIZE,
  DRAW_LAYER_MAX,
  newBalloonSeed,
  textAnchorFromRect,
  textLayerBBox,
  pointInQuad,
  quadBBox,
  type AffineMatrix,
  type BalloonItem,
  type BalloonShape,
  type BalloonSpec,
  type BalloonTail,
  type DrawEffectSpec,
  type DrawGradientSpec,
  type DrawStampSpec,
  type StampPatternRef,
  type StampPlacement,
  type FillType,
  type DrawBBox,
  type TextLayerParams,
  type TextLayerVariant,
  type LayerQuad,
  type QuadPoint,
} from "../geometry";
import {
  DEFAULT_BALLOON_OUTLINE_EFFECT,
  DEFAULT_TEXT_OUTLINE_EFFECT,
  outlineEffectEquals,
  type LayerOutlineEffect,
} from "../outline";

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
  // Version 0 = under development (keim 2026-12-26). No
  // backward compatibility is kept between development
  // specs; the first stable spec will be version 1, cut
  // cleanly from whatever the current spec is then.
  version: 0;
  id: string;
  title: string;
  pages: MangaPage[];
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

// Page settings (keim 2026-12-22, directional gaps
// 2026-12-23): margin / panel gaps / frame line width, held
// in page px. The new-page modal inputs margin and gaps as
// % of the long side and converts to px at creation; new
// frame generation and panel split (gap) use these px
// values. gapVerticalPx is the vertical gap between
// upper/lower panels (上下分割), gapHorizontalPx the
// horizontal gap between left/right panels (左右分割).
export type MangaPageSettings = {
  marginPx: number;
  gapVerticalPx: number;
  gapHorizontalPx: number;
  frameWidthPx: number;
};
export const MANGA_DEFAULT_MARGIN_PERCENT = 8;
export const MANGA_DEFAULT_GAP_VERTICAL_PERCENT = 2;
export const MANGA_DEFAULT_GAP_HORIZONTAL_PERCENT = 0.8;
export const MANGA_DEFAULT_FRAME_WIDTH_PX = 10;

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
  gapVerticalPercent: number = MANGA_DEFAULT_GAP_VERTICAL_PERCENT,
  gapHorizontalPercent: number = MANGA_DEFAULT_GAP_HORIZONTAL_PERCENT,
  frameWidthPx: number = MANGA_DEFAULT_FRAME_WIDTH_PX,
): MangaPageSettings {
  return {
    marginPx: percentOfLongSide(width, height, marginPercent),
    gapVerticalPx: percentOfLongSide(width, height, gapVerticalPercent),
    gapHorizontalPx: percentOfLongSide(width, height, gapHorizontalPercent),
    frameWidthPx: Math.min(64, Math.max(0, Math.round(frameWidthPx))),
  };
}

// Page-default gap for a split direction (keim 2026-12-23):
// a vertical cut line separates left/right panels, so the
// gap between them is the horizontal one, and vice versa.
export function gapForDirection(
  settings: MangaPageSettings,
  dir: PanelSplitDirection,
): number {
  return dir === "vertical"
    ? settings.gapHorizontalPx
    : settings.gapVerticalPx;
}

// Settings with shorthand defaults filled: the stored form
// omits settings (or individual values) equal to the page
// defaults, and absence means the default.
export function pageSettingsOf(page: MangaPage): MangaPageSettings {
  const d = defaultPageSettings(page.width, page.height);
  const s = page.settings;
  if (!s) return d;
  return {
    marginPx: s.marginPx ?? d.marginPx,
    gapVerticalPx: s.gapVerticalPx ?? d.gapVerticalPx,
    gapHorizontalPx: s.gapHorizontalPx ?? d.gapHorizontalPx,
    frameWidthPx: Math.min(64, s.frameWidthPx ?? d.frameWidthPx),
  };
}

export type MangaPage = {
  id: string;
  width: number;
  height: number;
  direction: "rtl" | "ltr";
  settings?: MangaPageSettings;
  // Split-tree panel layout (keim 2026-12-22): the main
  // panels are generated by recursively splitting the
  // margin-inset page rect; `panels` holds the materialized
  // leaf panels (reading order) followed by free panels
  // (float / overall frame, not referenced by the tree).
  // Absent/null = free panels only.
  splitTree?: SplitTree | null;
  // Array order is the within-draw-layer paint order
  // (later = on top): split-tree leaves in reading order,
  // free panels in creation order. The three panel draw
  // layers (background / main / foreground, keim
  // 2026-12-23) order across groups via paintOrderPanels.
  panels: PanelGroup[];
  // Page-level layers (titles, page numbers).
  pageLayers: Layer[];
};

// Panel type, three states (keim 2026-12-23): "normal"
// (framed), "frameless" (no frame line), "none" (hidden:
// the area and layers are kept but the panel itself is
// not drawn, in the pane or in exports; only its number
// badge shows). Stored shorthand: absent style = "normal".
export type PanelFrameStyle = "normal" | "frameless" | "none";

export function normalizeFrameStyle(
  style: PanelFrameStyle | undefined,
): PanelFrameStyle {
  return style ?? "normal";
}

export type PanelFrame = {
  // Four vertices TL, TR, BR, BL in page coordinates (the
  // current panel-mask shape; generalizable to a polygon).
  points: LayerQuad;
  // "frameless" = breakout panel (no frame line); "none" =
  // hidden panel (kept area/layers, not drawn).
  style: PanelFrameStyle;
  // Per-panel frame line width (keim 2026-12-23); absent =
  // page settings frameWidthPx. For split-tree leaves this
  // is materialized from the leaf's own value by
  // syncSplitTree; free panels carry it directly.
  widthPx?: number;
};

// Effective frame line width of a panel (per-panel override
// or page default, keim 2026-12-23). An override of 0 means
// "preset" — the page settings value — same as absent
// (keim 2026-12-24: the frame-width slider's 0 is the
// preset); frameless style covers "no frame line".
export function frameWidthOf(page: MangaPage, panel: PanelGroup): number {
  const w = panel.frame.widthPx;
  return typeof w === "number" && Number.isFinite(w) && w > 0
    ? Math.min(64, w)
    : pageSettingsOf(page).frameWidthPx;
}

// Panel-gap slider stops (keim 2026-12-24): discrete values
// for the per-split-line gap slider in the panel settings
// popup. The slider itself is index-based over these stops.
export const MANGA_GAP_SLIDER_STOPS = [
  0, 10, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300,
] as const;

// Index of the stop nearest to a gap value (for showing a
// stored gap that is not exactly on a stop).
export function gapSliderIndex(gapPx: number): number {
  let best = 0;
  for (let i = 1; i < MANGA_GAP_SLIDER_STOPS.length; i++) {
    if (
      Math.abs(MANGA_GAP_SLIDER_STOPS[i]! - gapPx) <
      Math.abs(MANGA_GAP_SLIDER_STOPS[best]! - gapPx)
    ) {
      best = i;
    }
  }
  return best;
}

// Panel draw layers (keim 2026-12-23): panels paint in
// background -> main -> foreground order; within one layer
// the `panels` array order holds (tree leaves in reading
// order, free panels in creation order). Split-tree panels
// are main only; free (standalone) panels are background or
// foreground only, chosen at creation and changeable later.
export type PanelDrawLayer = "background" | "main" | "foreground";
export type FreePanelDrawLayer = "background" | "foreground";

export type PanelGroup = {
  id: string;
  // Draw layer (keim 2026-12-23). Stored shorthand: absent
  // means the derived value (tree leaves main, free panels
  // foreground); expandStoredDocument materializes it.
  drawLayer?: PanelDrawLayer;
  frame: PanelFrame;
  // Array order is paint order (later = on top).
  layers: Layer[];
  // Bumped on frame/layer changes; the composite cache is
  // invalidated by comparing against this.
  contentVersion: number;
};

// Common layer parameters (7): id / name / visible /
// locked / blend / alpha / contentVersion. The outline is
// NOT common (keim 2026-12-27): only normal (raster image),
// balloon and text layers carry it, as a per-kind parameter;
// image (IMG) / effect / fill layers have no outline.
export type LayerBase = {
  id: string;
  name: string;
  visible: boolean;
  // Locked (keim 2026-12-25); absent = unlocked.
  locked?: boolean;
  // Canvas globalCompositeOperation value.
  blend: string;
  // Opacity percent.
  alpha: number;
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
  // coordinates. Affine / alpha / blend changes are
  // parameters and keep a server reference; only pixel edits
  // transition the layer to a local asset.
  affine: AffineMatrix;
  // Outline effect, NORMAL (raster) layers only (keim
  // 2026-12-27 per-kind outline). Image (IMG) layers never
  // carry it; absent/null = no outline.
  outline?: LayerOutlineEffect | null;
  // Normal raster layer vs image layer (IMG) distinction
  // (keim 2026-12-26 unification): raster=true is the
  // process pane's normal layer; absent = image layer
  // (manga-pane insertion, main-pane archive).
  raster?: boolean;
  // Placed from the manga pane's image insertion (keim
  // 2026-12-25): a later manga-pane insertion replaces
  // this layer instead of stacking a new one. Absent =
  // not manga-placed.
  mangaPlaced?: boolean;
  // Image-layer flip / tiling parameters (keim 2026-12-26,
  // tiling 2026-12-27): non-destructive, applied at
  // composite time; absent = no flip / no tiling. A server
  // reference is kept while only these change.
  flipX?: boolean;
  flipY?: boolean;
  tile?: boolean;
};

export type { BalloonItem, BalloonSpec, BalloonTail, DrawEffectSpec, DrawGradientSpec, DrawStampSpec, FillType, TextLayerParams, TextLayerVariant };
export { DEFAULT_BALLOON_OUTLINE_EFFECT, DEFAULT_TEXT_OUTLINE_EFFECT };


// Layer placement affine (keim 2026-12-26, complete
// reproduction): every layer kind records the parameters
// that reproduce its current state exactly. Image layers
// map natural coordinates to page coordinates; text /
// effect / gradient layers map rect-local coordinates
// (x - rect.minX, y - rect.minY) to page coordinates, so
// move / scale / rotate survive the JSON round trip
// instead of folding into rect (which lost rotation and
// folded effect density). The stored shorthand omits the
// affine when it is the default placement
// (translate(rect.minX, rect.minY)).
export function defaultLayerAffine(rect: DrawBBox): AffineMatrix {
  return { a: 1, b: 0, c: 0, d: 1, e: rect.minX, f: rect.minY };
}
export function isDefaultLayerAffine(
  affine: AffineMatrix,
  rect: DrawBBox,
): boolean {
  const d = defaultLayerAffine(rect);
  return (
    affine.a === d.a && affine.b === d.b && affine.c === d.c &&
    affine.d === d.d && affine.e === d.e && affine.f === d.f
  );
}

// Text + balloon are ONE layer (keim 2026-12-21): the balloon
// is the text layer's background. balloon=null is lettering /
// sfx / narration. Current layer: string editing with the
// balloon always drawn behind; otherwise a transparent-BMP
// cache of balloon+text (phase 3).
export type TextLayer = LayerBase & {
  kind: "text";
  // Balloon layer vs plain text layer (keim 2026-12-25);
  // absent in stored data = balloon layer. Text layers
  // carry no balloon background.
  variant?: TextLayerVariant;
  params: TextLayerParams;
  // No stored html (keim 2026-12-26): it was generated
  // one-way from params and rendering never consumed it,
  // so it is derivable dead weight.
  // Balloon rect. A plain text layer has no rect (keim
  // 2026-12-29): the single text (keim 2026-12-30)
  // carries an xy anchor (x / y), the layer range is
  // its text block, and rect here is that derived
  // block in memory only — never stored.
  rect: DrawBBox;
  x?: number;
  y?: number;
  affine: AffineMatrix;
  // Balloon spec; fill is the balloon color (default white,
  // keim 2026-12-27). Null = no balloon.
  balloon: BalloonSpec | null;
  // Additional balloon lobes (keim 2026-12-28; shared
  // properties 2026-12-29): every layer property applies
  // to all balloons; an extra carries only rect / tail /
  // text / offset, rendered as one union with the primary
  // so the outline follows the merged contour. Absent =
  // single balloon.
  extraBalloons?: BalloonItem[];
  // Per-kind outline (keim 2026-12-27): for a balloon layer
  // this IS the balloon's own outline line (default outside
  // / black / 100% / 6px / threshold 128, no UI yet); for a
  // plain text layer it is the glyph border (the former
  // stroke spec, unified). Null = no outline.
  outline: LayerOutlineEffect | null;
};

// Parameters only (phase 5): the bitmap is regenerated from
// the spec at composite time and never stored / uploaded.
export type EffectLinesLayer = LayerBase & {
  kind: "effect_lines";
  effect: "concentration" | "speed";
  center?: QuadPoint;
  rect: DrawBBox;
  affine: AffineMatrix;
  density?: number;
  // Stored as a boolean; a legacy numeric value (the
  // short-lived 0-10 slider) reads as 0 = false, >0 = true.
  variance?: boolean;
  cluster?: number;
  innerRadius?: number;
  lineWidth?: number;
  color?: string;
};

export const DEFAULT_EFFECT_SPEC: Omit<DrawEffectSpec, "rect"> = {
  effect: "concentration",
  center: null,
  density: 60,
  variance: true,
  cluster: 0,
  innerRadius: 120,
  lineWidth: 3,
  color: "#000000",
};

export function effectSpecOf(layer: EffectLinesLayer): DrawEffectSpec {
  return {
    effect: layer.effect,
    rect: layer.rect,
    center: layer.center ?? null,
    density: layer.density ?? DEFAULT_EFFECT_SPEC.density,
    // Legacy numeric variance (0-10 slider) migrates to the
    // toggle: 0 = なし, anything above = あり.
    variance:
      typeof layer.variance === "number"
        ? (layer.variance as number) > 0
        : layer.variance ?? DEFAULT_EFFECT_SPEC.variance,
    cluster: layer.cluster ?? DEFAULT_EFFECT_SPEC.cluster,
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
    rect: spec.rect,
    affine: defaultLayerAffine(spec.rect),
    density: spec.density,
    variance: spec.variance,
    cluster: spec.cluster,
    innerRadius: spec.innerRadius,
    lineWidth: spec.lineWidth,
    color: spec.color,
  };
}

// Fill layer (keim 2026-12-24 as gradient layer, renamed
// 塗りレイヤー with solid / horizontal / vertical / radial
// types 2026-12-25): parameters only, two colors filling
// rect (start color -> end color; fillType absent in
// stored data = horizontal). Painted directly at composite time,
// never stored as a bitmap / uploaded. Panel composites
// keep their alpha (no white underlay); a main (split-tree)
// panel instead carries a white solid fill layer at the
// bottom, placed when the panel is generated, so it stays
// opaque while standalone panels composite transparently.
export type GradientLayer = LayerBase & {
  kind: "gradient";
  rect: DrawBBox;
  affine: AffineMatrix;
  leftColor: string;
  rightColor: string;
  fillType?: FillType;
};

export function gradientSpecOf(layer: GradientLayer): DrawGradientSpec {
  return {
    rect: layer.rect,
    leftColor: layer.leftColor,
    rightColor: layer.rightColor,
    fillType: layer.fillType ?? "horizontal",
  };
}

export function createGradientLayer(
  rect: DrawBBox,
  leftColor: string,
  rightColor: string,
  idGen: IdGen = defaultIdGen,
  name = "塗り",
  fillType: FillType = "horizontal",
): GradientLayer {
  return {
    ...layerBase(idGen("layer"), name),
    kind: "gradient",
    rect,
    affine: defaultLayerAffine(rect),
    leftColor,
    rightColor,
    fillType,
  };
}

// White solid underlay for a newly generated main panel
// (keim 2026-12-24). The rect spans the whole page so
// later split-line drags / bleed never uncover an edge;
// the frame polygon clips it at composite time.
export function createWhiteGradientLayer(
  pageWidth: number,
  pageHeight: number,
  idGen: IdGen = defaultIdGen,
): GradientLayer {
  // Locked white solid (keim 2026-12-25): the underlay
  // is infrastructure, not an editing target.
  return {
    ...createGradientLayer(
      { minX: 0, minY: 0, maxX: pageWidth, maxY: pageHeight },
      "#ffffff",
      "#ffffff",
      idGen,
      "塗り",
      "solid",
    ),
    locked: true,
  };
}

export function isWhiteGradientLayer(layer: Layer): boolean {
  return (
    layer.kind === "gradient" &&
    layer.leftColor.toLowerCase() === "#ffffff" &&
    layer.rightColor.toLowerCase() === "#ffffff"
  );
}

// Ensure the bottom layer is the white gradient underlay,
// respecting the layer cap. This runs only where a main
// panel is generated (template / split / missing leaf).
export function withWhiteUnderlay(
  layers: Layer[],
  pageWidth: number,
  pageHeight: number,
  idGen: IdGen = defaultIdGen,
): Layer[] {
  if (layers.length > 0 && isWhiteGradientLayer(layers[0] as Layer)) {
    return layers;
  }
  if (layers.length >= DRAW_LAYER_MAX) return layers;
  return [createWhiteGradientLayer(pageWidth, pageHeight, idGen), ...layers];
}

// Stamp layer (keim 2026-12-28): parameters only, like
// effect / fill. One layer handles multiple stamps:
// `patterns` is the layer's stamp set (enabled = usable
// for new pastes, checkbox-selected in the layer-edit
// stamp list) and each placement carries its stamp id
// with its affine matrix. At archive save the whole set
// is copied into the archive panel folder under separate
// ids and placement / active ids are rewritten to the
// copies, so deleting a global pattern no longer breaks
// the archived page. A pattern entry's `file` names its
// archive copy; `url` is the copy's display URL, supplied
// on load / save and never stored in page.json.
// `activePatternId` is the draw-type selection (a pattern
// id or "random"). Color / size / outline are
// layer-common. `rect` is the placements bbox; `affine`
// maps rect-local to page coordinates.
export type StampLayer = LayerBase & {
  kind: "stamp";
  patterns: StampPatternRef[];
  activePatternId: string;
  color: string;
  outlineColor: string;
  size: number;
  outlineWidth: number;
  rect: DrawBBox;
  affine: AffineMatrix;
  placements: StampPlacement[];
};

export function stampSpecOf(layer: StampLayer): DrawStampSpec {
  return {
    patterns: layer.patterns ?? [],
    activePatternId: layer.activePatternId ?? "random",
    color: layer.color,
    outlineColor: layer.outlineColor,
    size: layer.size,
    outlineWidth: layer.outlineWidth,
    rect: layer.rect,
    placements: layer.placements ?? [],
  };
}

export type Layer = ImageLayer | TextLayer | EffectLinesLayer | GradientLayer | StampLayer;

// Archived stamp patterns of a document (keim 2026-12-28):
// the stamp copies materialized inside this archive page,
// shown above the global files/stamps/ patterns in the
// layer-edit stamp list. Deduplicated by pattern file;
// patterns not yet archived (no file) do not appear.
export type ArchivedStampPattern = {
  id: string;
  name: string;
  folder: string;
  imageUrl: string;
  width: number;
  height: number;
  patternFile: string;
  archived: true;
};
export function archivedStampPatternsOf(
  doc: MangaDocument | null | undefined,
): ArchivedStampPattern[] {
  if (!doc) return [];
  const seen = new Set<string>();
  const out: ArchivedStampPattern[] = [];
  for (const page of doc.pages) {
    const groups = [...page.panels.map((p) => p.layers), page.pageLayers];
    for (const layers of groups) {
      for (const layer of layers) {
        if (layer.kind !== "stamp") continue;
        for (const pat of layer.patterns ?? []) {
          if (!pat.file || seen.has(pat.file)) continue;
          seen.add(pat.file);
          out.push({
            id: pat.id,
            name: pat.id,
            folder: "",
            imageUrl: pat.url ?? "",
            width: pat.width,
            height: pat.height,
            patternFile: pat.file,
            archived: true,
          });
        }
      }
    }
  }
  return out;
}

// --- id generation -------------------------------------------------
// Injectable so unit tests can supply deterministic ids.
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
  // Margin / panel gaps as % of the long side (keim
  // 2026-12-22, directional 2026-12-23, defaults
  // 8 / vertical 2 / horizontal 0.8).
  marginPercent?: number;
  gapVerticalPercent?: number;
  gapHorizontalPercent?: number;
  frameWidthPx?: number;
};

export function createDocument(
  title: string,
  idGen: IdGen = defaultIdGen,
  now: number = Date.now(),
  spec?: NewPageSpec,
): MangaDocument {
  return {
    version: 0,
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
      spec?.gapVerticalPercent,
      spec?.gapHorizontalPercent,
      spec?.frameWidthPx,
    ),
    ...(spec && spec.template !== "none"
      ? (() => {
          const settings = defaultPageSettings(
            width, height, spec.marginPercent,
            spec.gapVerticalPercent, spec.gapHorizontalPercent,
            spec.frameWidthPx,
          );
          const built = templateSplitTree(width, height, spec.template, settings, idGen);
          return { splitTree: built.tree, panels: built.panels };
        })()
      : {
          panels: spec
            ? templatePanels(width, height, spec.template, idGen, spec.marginPercent, spec.gapVerticalPercent)
            : [],
        }),
    pageLayers: [],
  };
}

// Panel layout templates for a new page (keim 2026-12-22).
// "none" is one frameless panel covering the whole page.
// Framed templates inset by marginPercent (default 8) of
// the long side on every side; two-panel templates leave a
// vertical gapPercent (default 2) gap and split the remaining height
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
    return [{ ...panel, frame: { ...panel.frame, style: "frameless" } }];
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
  // Standalone panels are background or foreground only
  // (keim 2026-12-23); foreground is the default, matching
  // the former paint position of free panels.
  drawLayer: FreePanelDrawLayer = "foreground",
): PanelGroup {
  return {
    id: idGen("panel"),
    drawLayer,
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
  };
}

// Balloon layer defaults (keim 2026-12-25): vertical, 32px.
export const DEFAULT_BALLOON_PARAMS: TextLayerParams = {
  text: "",
  fontSize: 32,
  writingMode: "vertical-rl",
  color: "#000000",
  fontFamily: "sans-serif",
  lineHeight: 1.3,
  letterSpacing: 0,
  fontWeight: 400,
};
// Plain text layer defaults (keim 2026-12-25): horizontal, 60px.
export const DEFAULT_TEXT_PARAMS: TextLayerParams = {
  ...DEFAULT_BALLOON_PARAMS,
  fontSize: 60,
  writingMode: "horizontal-tb",
};

// Last-used lettering settings (keim 2026-12-29): the
// balloon font / font size / colors / outline and the
// plain-text font size / colors / outline always carry
// over from the previous setting, shared app-wide across
// pages and layers. Stored in localStorage (same route
// as the new-page settings memory); balloon and text keep
// separate previous values. The plain-text font family
// carries over too (judgment: the text layer has the
// same font cell, so only its size/color/outline carrying
// over would leave the font resetting alone). Writing
// mode and balloon shape are not part of the carry-over.
export type LastBalloonSettings = {
  fontFamily: string;
  fontSize: number;
  color: string;
  fill: string;
  outline: LayerOutlineEffect;
  // 文字間 / 行間 (keim 2026-12-30) carry over too.
  letterSpacing: number;
  lineHeight: number;
};
export type LastTextSettings = {
  fontFamily: string;
  fontSize: number;
  color: string;
  outline: LayerOutlineEffect;
  letterSpacing: number;
  lineHeight: number;
};
const LAST_TEXT_SETTINGS_KEY = "mobile-plus-text-last-settings";
type LastTextSettingsStore = {
  balloon?: Partial<LastBalloonSettings>;
  text?: Partial<LastTextSettings>;
};
function loadLastTextSettings(): LastTextSettingsStore {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(LAST_TEXT_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as LastTextSettingsStore;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function saveLastTextSettings(store: LastTextSettingsStore): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      LAST_TEXT_SETTINGS_KEY,
      JSON.stringify(store),
    );
  } catch {
    // Storage unavailable: settings simply do not persist.
  }
}
function validOutline(
  value: Partial<LayerOutlineEffect> | undefined,
  fallback: LayerOutlineEffect,
): LayerOutlineEffect {
  if (!value || typeof value !== "object") return { ...fallback };
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : fallback.enabled,
    position:
      value.position === "outside" ||
      value.position === "inside" ||
      value.position === "center"
        ? value.position
        : fallback.position,
    width:
      typeof value.width === "number" && Number.isFinite(value.width)
        ? value.width
        : fallback.width,
    color: typeof value.color === "string" ? value.color : fallback.color,
    opacity:
      typeof value.opacity === "number" && Number.isFinite(value.opacity)
        ? value.opacity
        : fallback.opacity,
    threshold:
      typeof value.threshold === "number" && Number.isFinite(value.threshold)
        ? value.threshold
        : fallback.threshold,
  };
}
export function lastBalloonSettings(): LastBalloonSettings {
  const saved = loadLastTextSettings().balloon;
  return {
    fontFamily:
      typeof saved?.fontFamily === "string"
        ? saved.fontFamily
        : DEFAULT_BALLOON_PARAMS.fontFamily,
    fontSize:
      typeof saved?.fontSize === "number" && Number.isFinite(saved.fontSize)
        ? saved.fontSize
        : DEFAULT_BALLOON_PARAMS.fontSize,
    color:
      typeof saved?.color === "string"
        ? saved.color
        : DEFAULT_BALLOON_PARAMS.color,
    fill: typeof saved?.fill === "string" ? saved.fill : "#ffffff",
    outline: validOutline(saved?.outline, DEFAULT_BALLOON_OUTLINE_EFFECT),
    letterSpacing: clampLetterSpacing(saved?.letterSpacing),
    lineHeight: clampLineHeight(saved?.lineHeight),
  };
}
export function lastTextSettings(): LastTextSettings {
  const saved = loadLastTextSettings().text;
  return {
    fontFamily:
      typeof saved?.fontFamily === "string"
        ? saved.fontFamily
        : DEFAULT_TEXT_PARAMS.fontFamily,
    fontSize:
      typeof saved?.fontSize === "number" && Number.isFinite(saved.fontSize)
        ? saved.fontSize
        : DEFAULT_TEXT_PARAMS.fontSize,
    color:
      typeof saved?.color === "string"
        ? saved.color
        : DEFAULT_TEXT_PARAMS.color,
    outline: validOutline(saved?.outline, DEFAULT_TEXT_OUTLINE_EFFECT),
    letterSpacing: clampLetterSpacing(saved?.letterSpacing),
    lineHeight: clampLineHeight(saved?.lineHeight),
  };
}
export function recordLastBalloonSettings(settings: LastBalloonSettings): void {
  const store = loadLastTextSettings();
  store.balloon = { ...settings, outline: { ...settings.outline } };
  saveLastTextSettings(store);
}
export function recordLastTextSettings(settings: LastTextSettings): void {
  const store = loadLastTextSettings();
  store.text = { ...settings, outline: { ...settings.outline } };
  saveLastTextSettings(store);
}
// Last-used stamp settings (keim 2027-01-02): every
// stamp operation-panel setting except the stamp kind
// (patterns / active type) is shared app-wide and a new
// stamp layer starts from the previous values. The kind
// always starts with zero stamps selected and the draw
// type on ランダム. Stored in localStorage beside the
// lettering settings; recorded only when a setting
// actually changes, so merely selecting or pasting with
// an old layer never overwrites them.
export type LastStampSettings = {
  color: string;
  outlineColor: string;
  size: number;
  outlineWidth: number;
};
const LAST_STAMP_SETTINGS_KEY = "mobile-plus-stamp-last-settings";
export function lastStampSettings(
  defaultColor = "#000000",
): LastStampSettings {
  let saved: Partial<LastStampSettings> | undefined;
  try {
    if (typeof window !== "undefined") {
      const raw = window.localStorage.getItem(LAST_STAMP_SETTINGS_KEY);
      if (raw) saved = JSON.parse(raw) as Partial<LastStampSettings>;
    }
  } catch {
    saved = undefined;
  }
  const num = (v: unknown, fallback: number, min = 0) =>
    typeof v === "number" && Number.isFinite(v) && v >= min
      ? v
      : fallback;
  return {
    color: typeof saved?.color === "string" ? saved.color : defaultColor,
    outlineColor:
      typeof saved?.outlineColor === "string"
        ? saved.outlineColor
        : "#ffffff",
    size: num(saved?.size, DEFAULT_STAMP_SIZE, 1),
    outlineWidth: num(saved?.outlineWidth, DEFAULT_STAMP_OUTLINE_WIDTH),
  };
}
export function recordLastStampSettings(
  settings: LastStampSettings,
): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      LAST_STAMP_SETTINGS_KEY,
      JSON.stringify(settings),
    );
  } catch {
    // Storage unavailable: settings simply do not persist.
  }
}
// Per-shape balloon adjustment memory (keim 2026-12-30):
// each balloon shape's 形状値 / 太さゆれ setting is
// remembered independently and shared app-wide
// (process pane and manga pane alike), in localStorage
// beside the last-used lettering settings. Switching a
// layer's shape applies that shape's remembered values;
// moving a slider records them. A shape never adjusted
// falls back to its standard values. Merely selecting
// an existing layer never records (its values stay its
// own).
export type BalloonAdjustSettings = {
  shapeValue: number;
  widthWobble: number;
};
const BALLOON_ADJUST_KEY = "mobile-plus-balloon-adjust-settings";
type BalloonAdjustStore = Partial<
  Record<BalloonShape, Partial<BalloonAdjustSettings>>
>;
function loadBalloonAdjustStore(): BalloonAdjustStore {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(BALLOON_ADJUST_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as BalloonAdjustStore;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
export function balloonAdjustSettings(
  shape: BalloonShape,
): BalloonAdjustSettings {
  const saved = loadBalloonAdjustStore()[shape];
  return {
    shapeValue: clampBalloonShapeValue(saved?.shapeValue, shape),
    widthWobble: clampBalloonWidthWobble(saved?.widthWobble, shape),
  };
}
export function recordBalloonAdjustSettings(
  shape: BalloonShape,
  adjust: BalloonAdjustSettings,
): void {
  try {
    if (typeof window === "undefined") return;
    const store = loadBalloonAdjustStore();
    store[shape] = {
      shapeValue: clampBalloonShapeValue(adjust.shapeValue, shape),
      widthWobble: clampBalloonWidthWobble(adjust.widthWobble, shape),
    };
    window.localStorage.setItem(BALLOON_ADJUST_KEY, JSON.stringify(store));
  } catch {
    // Storage unavailable: settings simply do not persist.
  }
}
// Initial lettering for a newly created balloon: last-used
// settings, lettering at the default center difference
// 0,0 (keim 2026-12-30; the former 10% lowering is gone).
export function initialBalloonLettering(
  _rect: DrawBBox,
  text: string,
): { params: TextLayerParams; fill: string; outline: LayerOutlineEffect } {
  const last = lastBalloonSettings();
  return {
    params: {
      ...DEFAULT_BALLOON_PARAMS,
      text,
      fontFamily: last.fontFamily,
      fontSize: last.fontSize,
      color: last.color,
      letterSpacing: last.letterSpacing,
      lineHeight: last.lineHeight,
      offsetX: 0,
      offsetY: 0,
    },
    fill: last.fill,
    outline: { ...last.outline },
  };
}
export function initialTextLettering(
  text: string,
): { params: TextLayerParams; outline: LayerOutlineEffect } {
  const last = lastTextSettings();
  return {
    params: {
      ...DEFAULT_TEXT_PARAMS,
      text,
      fontFamily: last.fontFamily,
      fontSize: last.fontSize,
      color: last.color,
      letterSpacing: last.letterSpacing,
      lineHeight: last.lineHeight,
    },
    outline: { ...last.outline },
  };
}

export function createTextLayer(
  params: TextLayerParams,
  rect: DrawBBox,
  balloon: BalloonSpec | null,
  idGen: IdGen = defaultIdGen,
  name = "吹き出し",
  variant: TextLayerVariant = "balloon",
  outline: LayerOutlineEffect | null = null,
): TextLayer {
  // Plain text (keim 2026-12-29): the creation rect only
  // seeds the xy anchor; the layer rect is the
  // derived single text block.
  const anchor =
    variant === "text" ? textAnchorFromRect(params, rect) : null;
  const textParams =
    variant === "text" ? { ...params, offsetX: 0, offsetY: 0 } : params;
  const layerRect = anchor
    ? textLayerBBox(textParams, anchor.x, anchor.y)
    : rect;
  return {
    ...layerBase(idGen("layer"), name),
    kind: "text",
    variant,
    params: textParams,
    rect: layerRect,
    ...(anchor ? { x: anchor.x, y: anchor.y } : {}),
    affine: defaultLayerAffine(layerRect),
    // Plain text layers never carry a background.
    balloon: variant === "text" ? null : balloon,
    // Per-kind outline default (keim 2026-12-27): balloon
    // outline line / text glyph border.
    outline:
      outline ??
      (variant === "text"
        ? { ...DEFAULT_TEXT_OUTLINE_EFFECT }
        : { ...DEFAULT_BALLOON_OUTLINE_EFFECT }),
  };
}

export function withTextParams(layer: TextLayer, params: TextLayerParams): TextLayer {
  return {
    ...layer,
    params,
    contentVersion: layer.contentVersion + 1,
  };
}

// Manga-pane balloon function (keim 2026-12-30): a drag
// on a panel creates a NEW balloon layer in the panel the
// pointer went down on, with the drag rect as the balloon
// rect (each side at least 40px, expanded in the drag
// direction, like the process pane's balloon tool). The
// shape / font / settings come from the operation
// panel; the rest of the lettering follows the
// last-used settings, except the colors, which are
// always black text / white fill / black balloon line
// for a new manga-pane balloon (keim 2026-12-31).
// Null at the layer cap. This replaces the former object
// insertion tap placement (keim 2026-12-27).
export function createBalloonLayerInPanel(
  panel: PanelGroup,
  start: { x: number; y: number },
  point: { x: number; y: number },
  shape: BalloonSpec["shape"] = "ellipse",
  fontSize?: number,
  idGen: IdGen = defaultIdGen,
  adjust?: {
    shapeValue: number;
    widthWobble: number;
    seed?: number;
    fontFamily?: string;
    writingMode?: TextLayerParams["writingMode"];
    letterSpacing?: number;
    lineHeight?: number;
    outlineWidth?: number;
  },
): { panel: PanelGroup; layer: TextLayer } | null {
  if (!canAddLayer(panel)) return null;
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
  const initial = initialBalloonLettering(rect, "");
  const layer = createTextLayer(
    {
      ...initial.params,
      ...(fontSize != null ? { fontSize } : {}),
      ...(adjust?.fontFamily != null
        ? { fontFamily: adjust.fontFamily }
        : {}),
      ...(adjust?.writingMode != null
        ? { writingMode: adjust.writingMode }
        : {}),
      ...(adjust?.letterSpacing != null
        ? { letterSpacing: adjust.letterSpacing }
        : {}),
      ...(adjust?.lineHeight != null
        ? { lineHeight: adjust.lineHeight }
        : {}),
      color: "#000000",
    },
    rect,
    {
      shape,
      shapeValue: adjust?.shapeValue ?? defaultBalloonShapeValue(shape),
      widthWobble:
        adjust?.widthWobble ?? defaultBalloonWidthWobble(shape),
      seed: adjust?.seed ?? newBalloonSeed(),
      tail: null,
      fill: "#ffffff",
    },
    idGen,
    "吹き出し",
    "balloon",
    {
      ...initial.outline,
      ...(adjust?.outlineWidth != null
        ? {
            enabled: adjust.outlineWidth > 0,
            width: adjust.outlineWidth,
          }
        : {}),
      color: "#000000",
    },
  );
  return {
    panel: {
      ...panel,
      layers: [...panel.layers, layer],
      contentVersion: panel.contentVersion + 1,
    },
    layer,
  };
}

// Expand the stored shorthand form into the in-memory
// shape (keim 2026-12-26): stored JSON omits derivable /
// default-equal values (stripDerivableDocument), and this
// fills them back in. This is current-spec shorthand, not
// backward compatibility: documents written by older
// development specs are not converted or repaired and may
// break (keim 2026-12-26 premise).
export function expandStoredDocument(doc: MangaDocument): MangaDocument {
  const expandLayer = (layer: Layer): Layer => {
    const raw = layer as Layer & Record<string, unknown>;
    const base = {
      visible: raw.visible ?? true,
      blend: raw.blend ?? "source-over",
      alpha: raw.alpha ?? 100,
      contentVersion: raw.contentVersion ?? 1,
    };
    const filled = { ...raw, ...base } as Layer;
    if (filled.kind === "stamp") {
      const { outline: _dropped, ...rest } = filled as Layer &
        Record<string, unknown>;
      return {
        ...rest,
        patterns: filled.patterns ?? [],
        activePatternId: filled.activePatternId ?? "random",
        placements: filled.placements ?? [],
        affine: filled.affine ?? defaultLayerAffine(filled.rect),
      } as Layer;
    }
    if (filled.kind === "gradient" || filled.kind === "effect_lines") {
      // No outline parameter on these kinds (keim
      // 2026-12-27 per-kind outline).
      const { outline: _dropped, ...rest } = filled as Layer &
        Record<string, unknown>;
      return {
        ...rest,
        ...(filled.kind === "gradient"
          ? { fillType: filled.fillType ?? "horizontal" }
          : {}),
        affine: filled.affine ?? defaultLayerAffine(filled.rect),
      } as Layer;
    }
    if (filled.kind === "image") {
      // Outline rides only on normal (raster) layers; IMG
      // layers never carry it (keim 2026-12-27).
      if (!filled.raster) {
        const { outline: _dropped, ...rest } = filled;
        return rest as Layer;
      }
      return { ...filled, outline: filled.outline ?? null };
    }
    if (filled.kind !== "text") return filled;
    // Balloon / plain-text split (keim 2026-12-25): absent
    // variant is the balloon layer; plain text layers never
    // carry a background and gain the default glyph border
    // when missing.
    const variant = filled.variant === "text" ? "text" : "balloon";
    // Plain text has no stored rect (keim 2026-12-29):
    // derive the layer range from every text block; the
    // affine local origin is that derived rect's min.
    const textAnchor =
      variant === "text"
        ? {
            x: filled.x ?? textAnchorFromRect(filled.params, filled.rect).x,
            y: filled.y ?? textAnchorFromRect(filled.params, filled.rect).y,
          }
        : null;
    const textRect = textAnchor
      ? textLayerBBox(filled.params, textAnchor.x, textAnchor.y)
      : filled.rect;
    const { extraTexts: _droppedExtraTexts, ...filledRest } =
      filled as typeof filled & { extraTexts?: unknown };
    return {
      ...filledRest,
      variant,
      rect: textRect,
      ...(textAnchor ? { x: textAnchor.x, y: textAnchor.y } : {}),
      affine: filled.affine ?? defaultLayerAffine(textRect),
      // 文字寄せは左寄せ固定 (keim 2026-12-28): a stored
      // align value from before is dropped, not honored.
      params: (() => {
        const { align: _droppedAlign, ...params } = filled.params as typeof filled.params & { align?: string };
        return params;
      })(),
      balloon:
        variant === "text"
          ? null
          : filled.balloon
            ? {
                ...filled.balloon,
                shapeValue:
                  filled.balloon.shapeValue ??
                  defaultBalloonShapeValue(filled.balloon.shape),
                widthWobble:
                  filled.balloon.widthWobble ??
                  defaultBalloonWidthWobble(filled.balloon.shape),
                tail: filled.balloon.tail ?? null,
                // Balloon color default white (keim 2026-12-27).
                fill: filled.balloon.fill ?? "#ffffff",
              }
            : null,
      extraBalloons:
        variant === "text"
          ? undefined
          : (filled.extraBalloons ?? []).map((b) => ({
              rect: b.rect,
              seed: b.seed,
              tail: b.tail ?? null,
              text: b.text ?? "",
              offsetX: b.offsetX ?? 0,
              offsetY: b.offsetY ?? 0,
            })),
      // Per-kind outline (keim 2026-12-27): absent = the
      // kind default (balloon outline line / text glyph
      // border); explicit null = no outline.
      outline:
        "outline" in raw
          ? (filled.outline ?? null)
          : variant === "text"
            ? { ...DEFAULT_TEXT_OUTLINE_EFFECT }
            : { ...DEFAULT_BALLOON_OUTLINE_EFFECT },
    };
  };
  return {
    ...doc,
    pages: doc.pages.map((page) => {
      const splitTree = page.splitTree ?? null;
      const leafIds = new Set(
        splitTree ? splitLeaves(splitTree).map((l) => l.panelId) : [],
      );
      const expanded: MangaPage = {
        ...page,
        settings: pageSettingsOf(page),
        splitTree,
        panels: page.panels.map((panel) => ({
          ...panel,
          // Draw layers (keim 2026-12-23): absent means the
          // derived value (tree leaves main, free panels
          // foreground unless background is stored).
          drawLayer: leafIds.has(panel.id)
            ? "main"
            : panel.drawLayer === "background"
              ? "background"
              : "foreground",
          frame: {
            ...panel.frame,
            style: normalizeFrameStyle(panel.frame.style),
          },
          contentVersion: panel.contentVersion ?? 1,
          layers: panel.layers.map(expandLayer),
        })),
        pageLayers: page.pageLayers.map(expandLayer),
      };
      return syncSplitTree(expanded);
    }),
  };
}

// Strip derivable / default-equal values before a document
// is stored as JSON (keim 2026-12-26): the stored form
// carries only what cannot be re-derived, and
// expandStoredDocument fills the defaults back in on load.
// This omission shorthand is part of the current spec, not
// backward compatibility. Removed: base defaults
// (visible, source-over, alpha 100, unlocked);
// image defaults (mangaPlaced/flip false, zero tone);
// text defaults (balloon variant, no balloon,
// outline equal to the kind default, balloon fill white);
// effect values equal to DEFAULT_EFFECT_SPEC and
// a center at the rect center; gradient horizontal fillType;
// page settings equal to the page defaults; panel drawLayer
// when it matches the tree/free derivation; frame style
// normal; splitTree null. Kept despite being re-derivable
// in principle: naturalWidth/Height (geometry before the
// bitmap loads), contentVersion (cache invalidation), and
// source.imageUrl (file names are not derivable from refs).
export function stripDerivableDocument(doc: MangaDocument): MangaDocument {
  const clone = JSON.parse(JSON.stringify(doc)) as MangaDocument;
  const stripLayer = (layer: Layer): void => {
    const l = layer as unknown as Record<string, unknown>;
    if (
      (layer.kind === "text" ||
        layer.kind === "effect_lines" ||
        layer.kind === "stamp" ||
        layer.kind === "gradient") &&
      layer.affine &&
      isDefaultLayerAffine(layer.affine, layer.rect)
    )
      delete l.affine;
    if (l.visible === true) delete l.visible;
    if (l.blend === "source-over") delete l.blend;
    if (l.alpha === 100) delete l.alpha;
    if (!l.locked) delete l.locked;
    if (layer.kind === "image") {
      // Outline is normal-layer only (keim 2026-12-27):
      // IMG layers never store it; raster null is omitted.
      if (!layer.raster || layer.outline == null) delete l.outline;
      if (!layer.mangaPlaced) delete l.mangaPlaced;
      if (!layer.flipX) delete l.flipX;
      if (!layer.flipY) delete l.flipY;
      if (!layer.tile) delete l.tile;
      if (!layer.raster) delete l.raster;
    } else if (layer.kind === "text") {
      if (layer.variant !== "text") delete l.variant;
      // Plain text rect is derived, never stored (keim
      // 2026-12-29); x / y carry the range.
      if (layer.variant === "text") delete l.rect;
      // align is fixed left and not a parameter (keim
      // 2026-12-28); never store a legacy value.
      delete (layer.params as Record<string, unknown>).align;
      // 文字位置 offset 0 = default position (keim
      // 2026-12-28); omitted stored.
      if (!layer.params.offsetX)
        delete (layer.params as Record<string, unknown>).offsetX;
      if (!layer.params.offsetY)
        delete (layer.params as Record<string, unknown>).offsetY;
      // 文字間 0 = standard spacing (keim 2026-12-30);
      // omitted stored, absent reads as 0.
      if (!layer.params.letterSpacing)
        delete (layer.params as Record<string, unknown>).letterSpacing;
      if (!layer.extraBalloons?.length) delete l.extraBalloons;
      else
        for (const b of layer.extraBalloons) {
          if (b.tail == null)
            delete (b as Record<string, unknown>).tail;
          if (!b.text) delete (b as Record<string, unknown>).text;
          if (!b.offsetX)
            delete (b as Record<string, unknown>).offsetX;
          if (!b.offsetY)
            delete (b as Record<string, unknown>).offsetY;
        }
      delete l.extraTexts;
      if (layer.balloon == null) delete l.balloon;
      else {
        if (layer.balloon.tail == null)
          delete (layer.balloon as Record<string, unknown>).tail;
        // Balloon color default white is omitted (keim
        // 2026-12-27); expansion fills it back.
        if ((layer.balloon.fill ?? "#ffffff") === "#ffffff")
          delete (layer.balloon as Record<string, unknown>).fill;
        // Adjustment values equal to the shape standard
        // are omitted (keim 2026-12-30); expansion fills
        // them back.
        if (
          layer.balloon.shapeValue ===
          defaultBalloonShapeValue(layer.balloon.shape)
        )
          delete (layer.balloon as Record<string, unknown>).shapeValue;
        if (
          layer.balloon.widthWobble ===
          defaultBalloonWidthWobble(layer.balloon.shape)
        )
          delete (layer.balloon as Record<string, unknown>).widthWobble;
      }
      // Per-kind outline equal to the kind default is
      // omitted (keim 2026-12-27); explicit null (no
      // outline) is kept so expansion does not refill it.
      if (
        outlineEffectEquals(
          layer.outline,
          layer.variant === "text"
            ? DEFAULT_TEXT_OUTLINE_EFFECT
            : DEFAULT_BALLOON_OUTLINE_EFFECT,
        )
      )
        delete l.outline;
    } else if (layer.kind === "effect_lines") {
      delete l.outline;
      if (layer.density === DEFAULT_EFFECT_SPEC.density) delete l.density;
      if (layer.variance === DEFAULT_EFFECT_SPEC.variance)
        delete l.variance;
      if ((layer.cluster ?? DEFAULT_EFFECT_SPEC.cluster) === DEFAULT_EFFECT_SPEC.cluster)
        delete l.cluster;
      if (layer.innerRadius === DEFAULT_EFFECT_SPEC.innerRadius)
        delete l.innerRadius;
      if (layer.lineWidth === DEFAULT_EFFECT_SPEC.lineWidth)
        delete l.lineWidth;
      if (layer.color === DEFAULT_EFFECT_SPEC.color) delete l.color;
      if (layer.center && layer.rect) {
        const cx = (layer.rect.minX + layer.rect.maxX) / 2;
        const cy = (layer.rect.minY + layer.rect.maxY) / 2;
        if (Math.abs(layer.center.x - cx) < 0.001 && Math.abs(layer.center.y - cy) < 0.001)
          delete l.center;
      }
      if (layer.center == null) delete l.center;
    } else if (layer.kind === "gradient") {
      delete l.outline;
      if ((layer.fillType ?? "horizontal") === "horizontal")
        delete l.fillType;
    } else if (layer.kind === "stamp") {
      delete l.outline;
      if (Array.isArray(l.patterns)) {
        l.patterns = (l.patterns as Record<string, unknown>[]).map((pat) => {
          const q = { ...pat };
          if (q.enabled === true) delete q.enabled;
          if (q.file == null) delete q.file;
          return q;
        });
      }
      // Each pattern entry's `file` names its archive
      // copy (keim 2026-12-28) and is stored. `url` is
      // kept like source.imageUrl: the local slot needs
      // it to paint (the mock serves blob URLs), and the
      // backend / mocks drop it from page.json, where
      // load re-supplies it from the folder layout.
      // enabled=true is the default shorthand.
    }
  };
  for (const page of clone.pages) {
    const defaults = defaultPageSettings(page.width, page.height);
    if (page.settings) {
      const st = page.settings as unknown as Record<string, unknown>;
      for (const key of Object.keys(defaults) as (keyof MangaPageSettings)[]) {
        if (st[key] === defaults[key]) delete st[key];
      }
      if (Object.keys(st).length === 0) delete page.settings;
    }
    if (page.splitTree == null) delete page.splitTree;
    const leafIds = new Set(
      page.splitTree
        ? splitLeaves(page.splitTree).map((leaf) => leaf.panelId)
        : [],
    );
    for (const panel of page.panels) {
      const derived = leafIds.has(panel.id) ? "main" : "foreground";
      if (panel.drawLayer === derived) delete panel.drawLayer;
      if (panel.frame.style === "normal")
        delete (panel.frame as Record<string, unknown>).style;
      panel.layers.forEach(stripLayer);
    }
    page.pageLayers.forEach(stripLayer);
  }
  return clone;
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
    case "gradient":
    case "stamp":
    case "effect_lines":
      // Placement rides on the affine; rect / center / tail
      // stay in spec coordinates (keim 2026-12-26).
      return { ...layer, affine: translateAffine(layer.affine, dx, dy) };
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

// Topmost panel whose frame contains the page point, or
// null. Hit priority is the reverse paint order, so a
// foreground panel wins over main / background ones.
export function panelAtPoint(page: MangaPage, x: number, y: number): PanelGroup | null {
  const ordered = paintOrderPanels(page);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const panel = ordered[i] as PanelGroup;
    // Hidden panels have no tap判定 (keim 2026-12-23):
    // the panel below wins.
    if (panel.frame.style === "none") continue;
    if (pointInQuad(panel.frame.points, { x, y })) return panel;
  }
  return null;
}

// --- duplication -----------------------------------------------------

export function duplicateLayer(layer: Layer, idGen: IdGen = defaultIdGen): Layer {
  // Deep copy through JSON: layers are serializable by design.
  const copy = JSON.parse(JSON.stringify(layer)) as Layer;
  copy.id = idGen("layer");
  // The mangaPlaced flag survives duplication and splits
  // (keim 2026-12-25): a panel may hold several flagged
  // layers; image insertion replaces the topmost one.
  return copy;
}

// Manga-pane image insertion (keim 2026-12-25): the
// inserted layer carries the mangaPlaced flag. When the
// panel already has a flagged layer, the new image
// replaces it in place (same slot, id, lock, visibility,
// blend, alpha); otherwise it is inserted on
// top. Returns null when the panel is at the layer cap
// and no flagged layer exists to replace.
export function placeMangaImageInPanel(
  panel: PanelGroup,
  layer: ImageLayer,
): PanelGroup | null {
  const flagged: ImageLayer = { ...layer, mangaPlaced: true };
  // Several flagged layers may exist (duplication keeps
  // the flag); the topmost one is the replacement target.
  let idx = -1;
  panel.layers.forEach((l, i) => {
    if (l.kind === "image" && l.mangaPlaced) idx = i;
  });
  if (idx >= 0) {
    const old = panel.layers[idx] as ImageLayer;
    const layers = panel.layers.slice();
    layers[idx] = {
      ...flagged,
      id: old.id,
      visible: old.visible,
      locked: old.locked,
      blend: old.blend,
      alpha: old.alpha,
      contentVersion: old.contentVersion + 1,
    };
    return { ...panel, layers, contentVersion: panel.contentVersion + 1 };
  }
  if (!canAddLayer(panel)) return null;
  return {
    ...panel,
    layers: [...panel.layers, flagged],
    contentVersion: panel.contentVersion + 1,
  };
}

// EDIT insertion (keim 2026-12-27, replacement rule
// 2026-12-28): the parked process layer structure is
// placed like a manga-pane image insertion. The
// structure's bottom-most image layer is the placed
// image: it carries the mangaPlaced flag (any flags the
// converted layers brought along are cleared), so a
// later insertion replaces that image while the layers
// above it (balloons, fill, effects) stay. When the
// panel already has a flagged layer, the whole
// structure replaces the topmost flagged layer in its
// slot, and the bottom-most image layer inherits the
// slot's id / visibility / lock / blend / alpha, exactly
// like a plain image replacement. Without a flagged
// layer the structure stacks on top. Returns null when
// the result would exceed the layer cap.
function normalizeEditLayers(layers: Layer[]): Layer[] {
  let flagged = false;
  return layers.map((layer) => {
    if (layer.kind !== "image") return layer;
    if (!flagged) {
      flagged = true;
      return { ...layer, mangaPlaced: true };
    }
    if (!layer.mangaPlaced) return layer;
    const copy = { ...layer };
    delete copy.mangaPlaced;
    return copy;
  });
}

export function placeEditLayersInPanel(
  panel: PanelGroup,
  layers: Layer[],
): PanelGroup | null {
  if (layers.length === 0) return null;
  const structure = normalizeEditLayers(layers);
  let idx = -1;
  panel.layers.forEach((l, i) => {
    if (l.kind === "image" && l.mangaPlaced) idx = i;
  });
  if (idx >= 0) {
    if (panel.layers.length - 1 + structure.length > MANGA_LAYER_MAX) {
      return null;
    }
    const old = panel.layers[idx] as ImageLayer;
    let inherited = false;
    const placed = structure.map((layer) => {
      if (inherited || layer.kind !== "image") return layer;
      inherited = true;
      return {
        ...layer,
        id: old.id,
        visible: old.visible,
        locked: old.locked,
        blend: old.blend,
        alpha: old.alpha,
        contentVersion: old.contentVersion + 1,
      };
    });
    return {
      ...panel,
      layers: [
        ...panel.layers.slice(0, idx),
        ...placed,
        ...panel.layers.slice(idx + 1),
      ],
      contentVersion: panel.contentVersion + 1,
    };
  }
  if (panel.layers.length + structure.length > MANGA_LAYER_MAX) {
    return null;
  }
  return {
    ...panel,
    layers: [...panel.layers, ...structure],
    contentVersion: panel.contentVersion + 1,
  };
}

// EDIT into a fresh panel (keim 2026-12-28): a fill
// layer at the very bottom of the editing structure is
// NOT carried into the new panel — a standalone panel
// composites transparently, and a bottom fill (the
// process pane's ground, e.g. a main panel's white
// underlay) would cover whatever is below the new
// panel. Only the bottom-most layer is dropped, and
// only when it is a fill; fills higher in the structure
// stay. Selected-panel placement (stack / mangaPlaced
// replacement) keeps the structure as-is.
export function editLayersForNewPanel(layers: Layer[]): Layer[] {
  const rest =
    layers.length > 0 && layers[0]!.kind === "gradient"
      ? layers.slice(1)
      : layers;
  return normalizeEditLayers(rest);
}

export function duplicatePanel(
  panel: PanelGroup,
  dx: number,
  dy: number,
  idGen: IdGen = defaultIdGen,
): PanelGroup {
  const copy: PanelGroup = {
    id: idGen("panel"),
    drawLayer: panel.drawLayer,
    frame: JSON.parse(JSON.stringify(panel.frame)) as PanelFrame,
    layers: panel.layers.map((l) => duplicateLayer(l, idGen)),
    contentVersion: 1,
  };
  return translatePanel(copy, dx, dy);
}

// Vertex where a gap-retreated cut edge meets the parent
// frame (keim 2026-12-22): the cut line is offset by `dist`
// along its normal, and the vertex is the intersection of
// that offset line with the parent edge line — NOT the
// offset endpoint itself. Using the offset endpoint put the
// vertex off the parent edge, so an angled split bent the
// outer frame edge instead of keeping it straight. Returns
// the point plus its fraction u along the edge segment, or
// null when the offset line is parallel to the edge.
function offsetCutVertex(
  hit: QuadPoint,
  edge: [QuadPoint, QuadPoint],
  lineDir: QuadPoint,
  normal: QuadPoint,
  dist: number,
): { point: QuadPoint; u: number } | null {
  const [s, e] = edge;
  const ex = e.x - s.x;
  const ey = e.y - s.y;
  const denom = ex * lineDir.y - ey * lineDir.x;
  if (Math.abs(denom) < 1e-9) return null;
  const px = hit.x + normal.x * dist;
  const py = hit.y + normal.y * dist;
  // p + t*lineDir = s + u*(e-s)
  const dx = s.x - px;
  const dy = s.y - py;
  const u = (lineDir.x * dy - lineDir.y * dx) / denom;
  return { point: { x: s.x + ex * u, y: s.y + ey * u }, u };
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
  // Vertices are the offset cut line's intersections with
  // the parent edges (keim 2026-12-22), clamped onto the
  // edge segment for very slanted frames.
  const cutEdges: [[QuadPoint, QuadPoint], [QuadPoint, QuadPoint]] =
    direction === "vertical"
      ? [
          [tl, tr],
          [bl, br],
        ]
      : [
          [tl, bl],
          [tr, br],
        ];
  const unitDir = { x: cutDir.x / cutLen, y: cutDir.y / cutLen };
  const vertex = (index: 0 | 1, sign: 1 | -1): QuadPoint => {
    const hit = offsetCutVertex(
      cut[index],
      cutEdges[index],
      unitDir,
      normal,
      sign * (gap / 2),
    );
    if (!hit) {
      return {
        x: Math.round(cut[index].x + sign * normal.x * (gap / 2)),
        y: Math.round(cut[index].y + sign * normal.y * (gap / 2)),
      };
    }
    const [s, e] = cutEdges[index];
    const u = Math.min(1, Math.max(0, hit.u));
    return {
      x: Math.round(s.x + (e.x - s.x) * u),
      y: Math.round(s.y + (e.y - s.y) * u),
    };
  };
  const cutA: [QuadPoint, QuadPoint] = [vertex(0, 1), vertex(1, 1)];
  const cutB: [QuadPoint, QuadPoint] = [vertex(0, -1), vertex(1, -1)];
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
    drawLayer: panel.drawLayer,
    frame: { points, style: panel.frame.style, widthPx: panel.frame.widthPx },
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
  gapPx: number = gapForDirection(pageSettingsOf(page), direction),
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

// Move one layer to another panel (keim 2026-12-31
// manga-pane balloon edit): balloon / text layers may
// cross panels by drag. Page coordinates are shared,
// so the layer keeps its page position as-is and lands
// on top of the destination panel. The caller may pass
// a modified copy of the layer (the live drag state).
// Null when the destination is at the layer cap.
export function moveLayerToPanel(
  page: MangaPage,
  fromPanelId: string,
  layer: Layer,
  toPanelId: string,
): MangaPage | null {
  if (fromPanelId === toPanelId) {
    const panel = page.panels.find((p) => p.id === fromPanelId);
    if (!panel) return null;
    return replacePanel(page, {
      ...panel,
      layers: panel.layers.map((l) => (l.id === layer.id ? layer : l)),
      contentVersion: panel.contentVersion + 1,
    });
  }
  const dest = page.panels.find((p) => p.id === toPanelId);
  if (!dest || !canAddLayer(dest)) return null;
  return {
    ...page,
    panels: page.panels.map((p) => {
      if (p.id === fromPanelId)
        return {
          ...p,
          layers: p.layers.filter((l) => l.id !== layer.id),
          contentVersion: p.contentVersion + 1,
        };
      if (p.id === toPanelId)
        return {
          ...p,
          layers: [...p.layers, layer],
          contentVersion: p.contentVersion + 1,
        };
      return p;
    }),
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
  const filled: PanelGroup = {
    ...panel,
    layers: [
      createWhiteGradientLayer(page.width, page.height, idGen),
      layer,
    ],
  };
  // One split-tree leaf (keim 2026-12-22): the margin-inset
  // single panel is the tree root.
  const tree: SplitTree = {
    kind: "leaf",
    id: idGen("leaf"),
    panelId: filled.id,
  };
  return replacePage(
    doc,
    syncSplitTree({ ...page, splitTree: tree, panels: [filled] }),
    now,
  );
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

// --- split-tree panel layout (keim 2026-12-22) -----------------------
// The main panels are generated by recursively splitting the
// margin-inset page rect (binary tree). A split node holds a
// relative position (ratio, 0..1 across the parent quad) and
// a line angle in degrees; leaves hold a stable id, the
// materialized panel id, bleed sides and frame style.
// Reading order is the traversal order (vertical split:
// right first in rtl, left first in ltr; horizontal: top
// first) — no manual override for now (keim 2026-12-22).
// Float / overall frames stay free 4-vertex panels after the
// leaves in `panels`; paint order across the background /
// main / foreground draw layers is paintOrderPanels. The angle limit is dynamic: a split is
// valid only while both children stay quadrilaterals (the
// line meets the parent's opposite edges), clamped at edit
// time; a minimum panel size is enforced the same way.
export type BleedSides = {
  top?: boolean;
  right?: boolean;
  bottom?: boolean;
  left?: boolean;
};
export type SplitLeaf = {
  kind: "leaf";
  id: string;
  panelId: string;
  bleed?: BleedSides;
  style?: PanelFrameStyle;
  // Per-panel frame line width (keim 2026-12-23); absent =
  // page settings frameWidthPx.
  frameWidthPx?: number;
};
export type SplitNode = {
  kind: "split";
  id: string;
  dir: PanelSplitDirection;
  // Relative position of the split-line center across the
  // parent quad (vertical: left->right, horizontal:
  // top->bottom), 0..1.
  ratio: number;
  // Line angle in degrees from the split axis, clockwise
  // on screen. 0 = axis-aligned.
  angle: number;
  // Per-split-line panel gap (keim 2026-12-23); absent =
  // the page settings gap for this direction.
  gapPx?: number;
  first: SplitTree;
  second: SplitTree;
};
export type SplitTree = SplitLeaf | SplitNode;

export const MANGA_MIN_PANEL_PX = 40;

export function splitLeaves(tree: SplitTree): SplitLeaf[] {
  return tree.kind === "leaf"
    ? [tree]
    : [...splitLeaves(tree.first), ...splitLeaves(tree.second)];
}

export function treePanelIds(page: MangaPage): Set<string> {
  return new Set(
    page.splitTree ? splitLeaves(page.splitTree).map((l) => l.panelId) : [],
  );
}

export function isTreePanel(page: MangaPage, panelId: string): boolean {
  return treePanelIds(page).has(panelId);
}

// Effective draw layer (keim 2026-12-23): tree panels are
// always main; free panels are background / foreground,
// with an absent stored value reading as foreground.
export function drawLayerOf(page: MangaPage, panel: PanelGroup): PanelDrawLayer {
  if (isTreePanel(page, panel.id)) return "main";
  return panel.drawLayer === "background" ? "background" : "foreground";
}

const DRAW_LAYER_RANK: Record<PanelDrawLayer, number> = {
  background: 0,
  main: 1,
  foreground: 2,
};

// Panels in paint order: background -> main -> foreground,
// stable within each layer so the `panels` array order
// (reading order for leaves, creation order for free
// panels) is preserved inside a layer.
export function paintOrderPanels(page: MangaPage): PanelGroup[] {
  const leafIds = treePanelIds(page);
  const rank = (panel: PanelGroup): number =>
    leafIds.has(panel.id)
      ? DRAW_LAYER_RANK.main
      : panel.drawLayer === "background"
        ? DRAW_LAYER_RANK.background
        : DRAW_LAYER_RANK.foreground;
  return page.panels
    .map((panel, index) => ({ panel, index, rank: rank(panel) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.panel);
}

// Change a free panel's draw layer (keim 2026-12-23).
// Tree panels are main only and free panels cannot become
// main, so those requests are no-ops.
export function setPanelDrawLayer(
  page: MangaPage,
  panelId: string,
  drawLayer: PanelDrawLayer,
): MangaPage {
  if (drawLayer === "main" || isTreePanel(page, panelId)) return page;
  return {
    ...page,
    panels: page.panels.map((p) =>
      p.id === panelId ? { ...p, drawLayer } : p,
    ),
  };
}

function bilinear(quad: LayerQuad, u: number, v: number): QuadPoint {
  const [tl, tr, br, bl] = quad;
  const top = { x: tl.x + (tr.x - tl.x) * u, y: tl.y + (tr.y - tl.y) * u };
  const bottom = { x: bl.x + (br.x - bl.x) * u, y: bl.y + (br.y - bl.y) * u };
  return { x: top.x + (bottom.x - top.x) * v, y: top.y + (bottom.y - top.y) * v };
}

export type SplitLineGeometry = {
  center: QuadPoint;
  // Line direction / normal (unit). Normal points toward
  // the first child (left / top).
  dirVec: QuadPoint;
  normal: QuadPoint;
  // Line endpoints on the parent edges (before gap retreat).
  a: QuadPoint;
  b: QuadPoint;
  first: LayerQuad;
  second: LayerQuad;
};

// Geometry of one split, or null when the line would leave
// a non-quadrilateral child (meets a neighbouring edge) or
// a child below the minimum panel size. Gap retreat: each
// child's cut edge shifts gapPx/2 along the normal (keim
// 2026-12-22), so the children end up gapPx apart.
export function splitLineGeometry(
  parent: LayerQuad,
  dir: PanelSplitDirection,
  ratio: number,
  angleDeg: number,
  gapPx: number,
): SplitLineGeometry | null {
  if (!(ratio > 0 && ratio < 1)) return null;
  const center =
    dir === "vertical" ? bilinear(parent, ratio, 0.5) : bilinear(parent, 0.5, ratio);
  const rad = (angleDeg * Math.PI) / 180;
  const dirVec =
    dir === "vertical"
      ? { x: -Math.sin(rad), y: Math.cos(rad) }
      : { x: Math.cos(rad), y: Math.sin(rad) };
  // Normal toward the first child (left / top).
  const normal =
    dir === "vertical"
      ? { x: -dirVec.y, y: dirVec.x }
      : { x: dirVec.y, y: -dirVec.x };
  const [tl, tr, br, bl] = parent;
  // Opposite edges the line must meet: vertical split ->
  // top & bottom; horizontal -> left & right.
  const edges: [[QuadPoint, QuadPoint], [QuadPoint, QuadPoint]] =
    dir === "vertical"
      ? [
          [tl, tr],
          [bl, br],
        ]
      : [
          [tl, bl],
          [tr, br],
        ];
  const hits: QuadPoint[] = [];
  for (const [s, e] of edges) {
    const ex = e.x - s.x;
    const ey = e.y - s.y;
    const denom = ex * dirVec.y - ey * dirVec.x;
    if (Math.abs(denom) < 1e-9) return null;
    // center + t*dirVec = s + u*(e-s)
    const dx = s.x - center.x;
    const dy = s.y - center.y;
    const u = (dirVec.x * dy - dirVec.y * dx) / denom;
    const edgeLen = Math.hypot(ex, ey) || 1;
    const minFrac = Math.min(0.45, MANGA_MIN_PANEL_PX / edgeLen);
    if (u < minFrac || u > 1 - minFrac) return null;
    hits.push({ x: s.x + ex * u, y: s.y + ey * u });
  }
  const [a, b] = hits as [QuadPoint, QuadPoint];
  // Minimum child size along the split axis at the center.
  const bbox = quadBBox(parent);
  const extent =
    dir === "vertical" ? bbox.maxX - bbox.minX : bbox.maxY - bbox.minY;
  const minRatio = Math.min(
    0.45,
    (MANGA_MIN_PANEL_PX + gapPx / 2) / Math.max(1, extent),
  );
  if (ratio < minRatio || ratio > 1 - minRatio) return null;
  const round = (p: QuadPoint): QuadPoint => ({
    x: Math.round(p.x),
    y: Math.round(p.y),
  });
  // Child vertices are the offset split line's intersections
  // with the parent edges (keim 2026-12-22), so the outer
  // frame edge stays one straight line across both children.
  // An intersection landing outside the edge segment (or
  // closer than the minimum panel size to a corner) means
  // the offset line leaves through a neighbouring edge:
  // not a quadrilateral split, hence invalid.
  const vertex = (
    hit: QuadPoint,
    edge: [QuadPoint, QuadPoint],
    sign: 1 | -1,
  ): QuadPoint | null => {
    const found = offsetCutVertex(
      hit,
      edge,
      dirVec,
      normal,
      sign * (gapPx / 2),
    );
    if (!found) return null;
    const edgeLen =
      Math.hypot(edge[1].x - edge[0].x, edge[1].y - edge[0].y) || 1;
    const minFrac = Math.min(0.45, MANGA_MIN_PANEL_PX / edgeLen);
    if (found.u < minFrac || found.u > 1 - minFrac) return null;
    return round(found.point);
  };
  const aFirst = vertex(a, edges[0], 1);
  const bFirst = vertex(b, edges[1], 1);
  const aSecond = vertex(a, edges[0], -1);
  const bSecond = vertex(b, edges[1], -1);
  if (!aFirst || !bFirst || !aSecond || !bSecond) return null;
  const first: LayerQuad =
    dir === "vertical"
      ? [round(tl), aFirst, bFirst, round(bl)]
      : [round(tl), round(tr), bFirst, aFirst];
  const second: LayerQuad =
    dir === "vertical"
      ? [aSecond, round(tr), round(br), bSecond]
      : [aSecond, bSecond, round(br), round(bl)];
  return { center, dirVec, normal, a, b, first, second };
}

// Clamp ratio/angle into the valid (both children
// quadrilateral, minimum size) region: ratio toward the
// middle, angle toward 0, by binary search on validity.
export function clampSplitParams(
  parent: LayerQuad,
  dir: PanelSplitDirection,
  ratio: number,
  angleDeg: number,
  gapPx: number,
): { ratio: number; angle: number } {
  const valid = (r: number, a: number) =>
    splitLineGeometry(parent, dir, r, a, gapPx) != null;
  let r = Math.min(0.98, Math.max(0.02, ratio));
  let a = Math.min(80, Math.max(-80, angleDeg));
  if (valid(r, a)) return { ratio: r, angle: a };
  if (!valid(r, 0)) {
    // Ratio itself is out of range: search toward 0.5.
    let lo = r;
    let hi = 0.5;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (valid(mid, 0)) hi = mid;
      else lo = mid;
    }
    r = hi;
    if (!valid(r, a)) a = 0;
    return { ratio: r, angle: a };
  }
  let lo = 0;
  let hi = a;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (valid(r, mid)) lo = mid;
    else hi = mid;
  }
  return { ratio: r, angle: lo };
}

export type ComputedLeaf = {
  leaf: SplitLeaf;
  points: LayerQuad;
  order: number;
  // Sides whose pre-bleed edge lies on the root (margin
  // inset) border, i.e. adjacent to the page edge. The
  // bleed buttons enable only these sides (keim
  // 2026-12-24); a stored bleed on another side stays as
  // data and is not validated away.
  bleedAvailable: Record<keyof BleedSides, boolean>;
};
export type ComputedSplitLine = {
  nodeId: string;
  dir: PanelSplitDirection;
  ratio: number;
  angle: number;
  // Effective gap (per-line override or page default).
  gapPx: number;
  gapOverridden: boolean;
  center: QuadPoint;
  a: QuadPoint;
  b: QuadPoint;
  parent: LayerQuad;
};

// Bleed vertex calculation (keim 2026-12-23): a bleed
// side's edge line is replaced by the page border pushed
// out by frameWidth/2 + 10px (a 10px margin area outside
// the page, so the frame line is not clipped at the edge),
// and each vertex is the intersection of its two edge
// lines. A slanted frame edge therefore continues along
// its own extension line to the pushed-out border instead
// of being axis-projected, so neighbouring frames stay
// parallel across an angled split.
export function applyBleedToQuad(
  quad: LayerQuad,
  bleed: BleedSides,
  pageWidth: number,
  pageHeight: number,
  out: number,
): LayerQuad {
  const [tl, tr, br, bl] = quad;
  type EdgeLine = { a: QuadPoint; b: QuadPoint };
  const top: EdgeLine = bleed.top
    ? { a: { x: 0, y: -out }, b: { x: 1, y: -out } }
    : { a: tl, b: tr };
  const bottom: EdgeLine = bleed.bottom
    ? { a: { x: 0, y: pageHeight + out }, b: { x: 1, y: pageHeight + out } }
    : { a: bl, b: br };
  const left: EdgeLine = bleed.left
    ? { a: { x: -out, y: 0 }, b: { x: -out, y: 1 } }
    : { a: tl, b: bl };
  const right: EdgeLine = bleed.right
    ? { a: { x: pageWidth + out, y: 0 }, b: { x: pageWidth + out, y: 1 } }
    : { a: tr, b: br };
  const intersect = (l1: EdgeLine, l2: EdgeLine, fallback: QuadPoint) => {
    const d1 = { x: l1.b.x - l1.a.x, y: l1.b.y - l1.a.y };
    const d2 = { x: l2.b.x - l2.a.x, y: l2.b.y - l2.a.y };
    const denom = d1.x * d2.y - d1.y * d2.x;
    if (Math.abs(denom) < 1e-9) return { ...fallback };
    const t =
      ((l2.a.x - l1.a.x) * d2.y - (l2.a.y - l1.a.y) * d2.x) / denom;
    return {
      x: Math.round(l1.a.x + d1.x * t),
      y: Math.round(l1.a.y + d1.y * t),
    };
  };
  return [
    intersect(top, left, tl),
    intersect(top, right, tr),
    intersect(bottom, right, br),
    intersect(bottom, left, bl),
  ];
}

// Materialize the tree into leaf quads + split lines. The
// root quad is the page rect inset by marginPx; bleed
// sides go through applyBleedToQuad above. Invalid stored
// params are clamped on the fly so a hand-edited page.json
// still renders quadrilaterals.
export function computeSplitTree(page: MangaPage): {
  leaves: ComputedLeaf[];
  lines: ComputedSplitLine[];
} {
  const leaves: ComputedLeaf[] = [];
  const lines: ComputedSplitLine[] = [];
  if (!page.splitTree) return { leaves, lines };
  const settings = pageSettingsOf(page);
  const m = settings.marginPx;
  const root: LayerQuad = [
    { x: m, y: m },
    { x: page.width - m, y: m },
    { x: page.width - m, y: page.height - m },
    { x: m, y: page.height - m },
  ];
  const walk = (tree: SplitTree, quad: LayerQuad) => {
    if (tree.kind === "leaf") {
      const bleed = tree.bleed ?? {};
      const frameWidth = Math.min(
        64,
        Math.max(0, tree.frameWidthPx ?? settings.frameWidthPx),
      );
      const out = frameWidth / 2 + 10;
      const pts = applyBleedToQuad(
        quad, bleed, page.width, page.height, out,
      );
      // Adjacency is judged on the pre-bleed quad: both
      // endpoints of a side on the root border line (an
      // angled split still leaves the outer side collinear
      // with the border). 1px tolerance for rounding.
      const near = (a: number, b: number) => Math.abs(a - b) <= 1;
      const [tl, tr, br, bl] = quad;
      leaves.push({
        leaf: tree,
        points: pts,
        order: 0,
        bleedAvailable: {
          top: near(tl.y, m) && near(tr.y, m),
          bottom: near(bl.y, page.height - m) && near(br.y, page.height - m),
          left: near(tl.x, m) && near(bl.x, m),
          right: near(tr.x, page.width - m) && near(br.x, page.width - m),
        },
      });
      return;
    }
    const gapPx = tree.gapPx ?? gapForDirection(settings, tree.dir);
    const clamped = clampSplitParams(
      quad, tree.dir, tree.ratio, tree.angle, gapPx,
    );
    const geo = splitLineGeometry(
      quad, tree.dir, clamped.ratio, clamped.angle, gapPx,
    );
    if (!geo) {
      // Degenerate parent: both subtrees share the quad.
      walk(tree.first, quad);
      walk(tree.second, quad);
      return;
    }
    lines.push({
      nodeId: tree.id,
      dir: tree.dir,
      ratio: clamped.ratio,
      angle: clamped.angle,
      gapPx,
      gapOverridden: tree.gapPx !== undefined,
      center: geo.center,
      a: geo.a,
      b: geo.b,
      parent: quad,
    });
    walk(tree.first, geo.first);
    walk(tree.second, geo.second);
  };
  walk(page.splitTree, root);
  // Reading order: traversal with direction-aware child
  // order (rtl vertical = right first).
  let order = 0;
  const orderOf = new Map<string, number>();
  const walkOrder = (tree: SplitTree) => {
    if (tree.kind === "leaf") {
      order += 1;
      orderOf.set(tree.id, order);
      return;
    }
    const swap = tree.dir === "vertical" && page.direction === "rtl";
    walkOrder(swap ? tree.second : tree.first);
    walkOrder(swap ? tree.first : tree.second);
  };
  walkOrder(page.splitTree);
  for (const leaf of leaves) leaf.order = orderOf.get(leaf.leaf.id) ?? 0;
  leaves.sort((x, y) => x.order - y.order);
  return { leaves, lines };
}

export function readingOrderOf(page: MangaPage): Map<string, number> {
  return new Map(
    computeSplitTree(page).leaves.map((l) => [l.leaf.panelId, l.order]),
  );
}

// Re-materialize leaf panels from the tree (frames, style,
// main draw layer, array order leaves-then-free). Free
// panels pass through with their background / foreground
// draw layer normalized.
// Page-settings changes flow through here: every leaf frame
// follows margin/gap (keim 2026-12-22).
export function syncSplitTree(page: MangaPage): MangaPage {
  if (!page.splitTree) return page;
  const { leaves } = computeSplitTree(page);
  const byId = new Map(page.panels.map((p) => [p.id, p]));
  const leafIds = new Set(leaves.map((l) => l.leaf.panelId));
  const leafPanels = leaves.map(({ leaf, points }) => {
    const existing = byId.get(leaf.panelId);
    const style = normalizeFrameStyle(leaf.style ?? existing?.frame.style);
    const widthPx = leaf.frameWidthPx;
    if (!existing) {
      return {
        id: leaf.panelId,
        drawLayer: "main",
        frame: { points, style, widthPx },
        layers: [createWhiteGradientLayer(page.width, page.height)],
        contentVersion: 1,
      } satisfies PanelGroup;
    }
    const same =
      existing.drawLayer === "main" &&
      existing.frame.style === style &&
      existing.frame.widthPx === widthPx &&
      existing.frame.points.every(
        (p, i) => p.x === points[i]?.x && p.y === points[i]?.y,
      );
    return same
      ? existing
      : {
          ...existing,
          drawLayer: "main" as const,
          frame: { points, style, widthPx },
          contentVersion: existing.contentVersion + 1,
        };
  });
  // Free panels are background / foreground only; an absent
  // value materializes as foreground.
  const free = page.panels
    .filter((p) => !leafIds.has(p.id))
    .map((p) =>
      p.drawLayer === "background" || p.drawLayer === "foreground"
        ? p
        : { ...p, drawLayer: "foreground" as const },
    );
  return { ...page, panels: [...leafPanels, ...free] };
}

// Page-settings edit (keim 2026-12-28): apply new page
// size + margin / gaps / frame width to the current page.
// Split-tree panels keep their ratios — frames are
// re-materialized from the tree at the new size/settings.
// Independent (free) panels scale their frame coordinates
// by the page width/height change rates. Layer placement
// keeps its aspect ratio even when the panel frame's
// aspect changes (keim 2027-01-01): each panel's layers
// scale uniformly by the cover rate of the frame bbox
// (short-side match, overflow cropped by the frame clip),
// anchored center-to-center, via the affine; pageLayers
// do the same against the page itself. Spec coordinates
// (rect / center / placements) are untouched.
export function applyPageSettings(
  page: MangaPage,
  width: number,
  height: number,
  settings: MangaPageSettings,
): MangaPage {
  const sx = page.width > 0 ? width / page.width : 1;
  const sy = page.height > 0 ? height / page.height : 1;
  const scaled = sx !== 1 || sy !== 1;
  const leafIds = treePanelIds(page);
  // Provisional page at the new size/settings so tree
  // frames are known before layers are placed against
  // them; free frames scale by the page rates.
  const provisional = syncSplitTree({
    ...page,
    width,
    height,
    settings,
    panels: page.panels.map((panel) =>
      scaled && !leafIds.has(panel.id)
        ? {
            ...panel,
            frame: {
              ...panel.frame,
              points: panel.frame.points.map((pt) => ({
                x: pt.x * sx, y: pt.y * sy,
              })) as LayerQuad,
            },
          }
        : panel,
    ),
  });
  const coverLayer = (
    layer: Layer,
    oldBox: DrawBBox,
    newBox: DrawBBox,
  ): Layer => {
    if (!scaled) return layer;
    const oldW = Math.max(1, oldBox.maxX - oldBox.minX);
    const oldH = Math.max(1, oldBox.maxY - oldBox.minY);
    const s = Math.max(
      (newBox.maxX - newBox.minX) / oldW,
      (newBox.maxY - newBox.minY) / oldH,
    );
    const ocx = (oldBox.minX + oldBox.maxX) / 2;
    const ocy = (oldBox.minY + oldBox.maxY) / 2;
    const ncx = (newBox.minX + newBox.maxX) / 2;
    const ncy = (newBox.minY + newBox.maxY) / 2;
    const m = layer.affine;
    return {
      ...layer,
      affine: {
        a: m.a * s, b: m.b * s, c: m.c * s, d: m.d * s,
        e: ncx + s * (m.e - ocx),
        f: ncy + s * (m.f - ocy),
      },
      contentVersion: layer.contentVersion + 1,
    };
  };
  const panels = provisional.panels.map((panel) => {
    const old = page.panels.find((p) => p.id === panel.id);
    if (!old || !scaled) return panel;
    return {
      ...panel,
      layers: old.layers.map((layer) =>
        coverLayer(layer, frameBBox(old.frame), frameBBox(panel.frame))),
      contentVersion: panel.contentVersion + 1,
    };
  });
  return {
    ...provisional,
    panels,
    pageLayers: page.pageLayers.map((layer) =>
      coverLayer(
        layer,
        { minX: 0, minY: 0, maxX: page.width, maxY: page.height },
        { minX: 0, minY: 0, maxX: width, maxY: height },
      )),
  };
}

function mapTree(
  tree: SplitTree,
  fn: (node: SplitTree) => SplitTree | null,
): SplitTree {
  const replaced = fn(tree);
  if (replaced) return replaced;
  if (tree.kind === "leaf") return tree;
  return { ...tree, first: mapTree(tree.first, fn), second: mapTree(tree.second, fn) };
}

// Split a tree leaf (layers duplicated independently into
// the new panel, same rule as the free-panel split) or, for
// a free panel, the in-place free split.
export function splitLeafInPage(
  page: MangaPage,
  panelId: string,
  direction: PanelSplitDirection,
  idGen: IdGen = defaultIdGen,
  duplicate: (layer: Layer) => Layer = (l) => duplicateLayer(l, idGen),
): MangaPage {
  const panel = page.panels.find((p) => p.id === panelId);
  if (!panel) return page;
  if (!page.splitTree || !isTreePanel(page, panelId)) {
    return splitPanelInPage(page, panelId, direction, idGen, duplicate);
  }
  const newPanel: PanelGroup = {
    id: idGen("panel"),
    drawLayer: "main",
    frame: panel.frame,
    // Split generation places the white gradient underlay
    // at the bottom of both children (keim 2026-12-24), cap
    // permitting.
    layers: withWhiteUnderlay(
      panel.layers.map(duplicate),
      page.width,
      page.height,
      idGen,
    ),
    contentVersion: 1,
  };
  const tree = mapTree(page.splitTree, (node) =>
    node.kind === "leaf" && node.panelId === panelId
      ? {
          kind: "split",
          id: idGen("split"),
          dir: direction,
          ratio: 0.5,
          angle: 0,
          first: node,
          second: {
            kind: "leaf",
            id: idGen("leaf"),
            panelId: newPanel.id,
            style: node.style,
            frameWidthPx: node.frameWidthPx,
          },
        }
      : null,
  );
  return syncSplitTree({
    ...page,
    splitTree: tree,
    panels: [
      ...page.panels.map((p) =>
        p.id === panelId
          ? {
              ...p,
              layers: withWhiteUnderlay(p.layers, page.width, page.height, idGen),
              contentVersion: p.contentVersion + 1,
            }
          : p,
      ),
      newPanel,
    ],
  });
}

// Update a split node's ratio/angle with dynamic clamping
// against its current parent quad.
export function updateSplitNode(
  page: MangaPage,
  nodeId: string,
  // gapPx: number sets the per-line override, null clears
  // it back to the page default (keim 2026-12-23).
  patch: { ratio?: number; angle?: number; gapPx?: number | null },
): MangaPage {
  if (!page.splitTree) return page;
  const line = computeSplitTree(page).lines.find((l) => l.nodeId === nodeId);
  if (!line) return page;
  const gapPx =
    patch.gapPx === undefined
      ? line.gapPx
      : patch.gapPx === null
        ? gapForDirection(pageSettingsOf(page), line.dir)
        : Math.max(0, patch.gapPx);
  const clamped = clampSplitParams(
    line.parent,
    line.dir,
    patch.ratio ?? line.ratio,
    patch.angle ?? line.angle,
    gapPx,
  );
  const tree = mapTree(page.splitTree, (node) =>
    node.kind === "split" && node.id === nodeId
      ? {
          ...node,
          ratio: clamped.ratio,
          angle: clamped.angle,
          ...(patch.gapPx === undefined
            ? {}
            : { gapPx: patch.gapPx === null ? undefined : gapPx }),
        }
      : null,
  );
  return syncSplitTree({ ...page, splitTree: tree });
}

// Per-panel frame line width (keim 2026-12-23): tree leaves
// hold it on the leaf (materialized by syncSplitTree), free
// panels on the frame itself. null — and 0, the slider's
// preset position (keim 2026-12-24) — clears back to the
// page default.
export function setPanelFrameWidth(
  page: MangaPage,
  panelId: string,
  widthPx: number | null,
): MangaPage {
  const value =
    widthPx === null || widthPx <= 0
      ? undefined
      : Math.min(64, widthPx);
  if (page.splitTree && isTreePanel(page, panelId)) {
    const tree = mapTree(page.splitTree, (node) =>
      node.kind === "leaf" && node.panelId === panelId
        ? { ...node, frameWidthPx: value }
        : null,
    );
    return syncSplitTree({ ...page, splitTree: tree });
  }
  return {
    ...page,
    panels: page.panels.map((p) =>
      p.id === panelId
        ? { ...p, frame: { ...p.frame, widthPx: value } }
        : p,
    ),
  };
}

export function setLeafBleed(
  page: MangaPage,
  panelId: string,
  side: keyof BleedSides,
  on: boolean,
): MangaPage {
  if (!page.splitTree) return page;
  const tree = mapTree(page.splitTree, (node) =>
    node.kind === "leaf" && node.panelId === panelId
      ? { ...node, bleed: { ...(node.bleed ?? {}), [side]: on } }
      : null,
  );
  return syncSplitTree({ ...page, splitTree: tree });
}

// Panel type (keim 2026-12-23): normal / frameless /
// hidden. Tree leaves hold it on the leaf (materialized by
// syncSplitTree); free panels carry it on the frame.
export function setPanelStyle(
  page: MangaPage,
  panelId: string,
  style: PanelFrameStyle,
): MangaPage {
  if (page.splitTree && isTreePanel(page, panelId)) {
    const tree = mapTree(page.splitTree, (node) =>
      node.kind === "leaf" && node.panelId === panelId
        ? { ...node, style }
        : null,
    );
    return syncSplitTree({ ...page, splitTree: tree });
  }
  return {
    ...page,
    panels: page.panels.map((p) =>
      p.id === panelId
        ? {
            ...p,
            frame: { ...p.frame, style },
            contentVersion: p.contentVersion + 1,
          }
        : p,
    ),
  };
}

// Delete a tree leaf: the sibling subtree is promoted and
// the leaf's layers are discarded (panel deletion; split
// merging was deleted 2026-12-24). Root leaf deletion
// clears the tree.
export function removeLeafInPage(page: MangaPage, panelId: string): MangaPage {
  if (!page.splitTree || !isTreePanel(page, panelId)) {
    return removePanel(page, panelId);
  }
  const prune = (tree: SplitTree): SplitTree | null => {
    if (tree.kind === "leaf") {
      return tree.panelId === panelId ? null : tree;
    }
    const first = prune(tree.first);
    const second = prune(tree.second);
    if (first && second) return { ...tree, first, second };
    return first ?? second;
  };
  const tree = prune(page.splitTree);
  return syncSplitTree({
    ...page,
    splitTree: tree,
    panels: page.panels.filter((p) => p.id !== panelId),
  });
}

// New-page templates as split trees (keim 2026-12-22):
// "one" is a single leaf; the 2-panel templates are one
// horizontal split whose ratio reproduces the previous
// template geometry exactly (gap included).
export function templateSplitTree(
  width: number,
  height: number,
  template: Exclude<NewPageTemplate, "none">,
  settings: MangaPageSettings,
  idGen: IdGen = defaultIdGen,
): { tree: SplitTree; panels: PanelGroup[] } {
  const leaf = (): SplitLeaf => ({
    kind: "leaf",
    id: idGen("leaf"),
    panelId: idGen("panel"),
  });
  const panelOf = (l: SplitLeaf): PanelGroup => ({
    id: l.panelId,
    drawLayer: "main",
    frame: frameFromRect({ minX: 0, minY: 0, maxX: width, maxY: height }),
    // Main panels are generated with a white gradient
    // underlay at the bottom (keim 2026-12-24).
    layers: [createWhiteGradientLayer(width, height, idGen)],
    contentVersion: 1,
  });
  if (template === "one") {
    const only = leaf();
    const tree: SplitTree = only;
    const page: MangaPage = {
      id: "template",
      width,
      height,
      direction: "rtl",
      settings,
      splitTree: tree,
      panels: [panelOf(only)],
      pageLayers: [],
    };
    return { tree, panels: syncSplitTree(page).panels };
  }
  const ratios = { split13: [1, 3], split22: [2, 2], split31: [3, 1] } as const;
  const [topRatio, bottomRatio] = ratios[template];
  const innerH = height - settings.marginPx * 2;
  const available = innerH - settings.gapVerticalPx;
  const topHeight = Math.round(
    (available * topRatio) / (topRatio + bottomRatio),
  );
  const ratio =
    (topHeight + settings.gapVerticalPx / 2) / Math.max(1, innerH);
  const top = leaf();
  const bottom = leaf();
  const tree: SplitTree = {
    kind: "split",
    id: idGen("split"),
    dir: "horizontal",
    ratio,
    angle: 0,
    first: top,
    second: bottom,
  };
  const page: MangaPage = {
    id: "template",
    width,
    height,
    direction: "rtl",
    settings,
    splitTree: tree,
    panels: [panelOf(top), panelOf(bottom)],
    pageLayers: [],
  };
  return { tree, panels: syncSplitTree(page).panels };
}
