// Manga pane skeleton (phase 1, keim 2026-12-21): page
// display + panel selection / add / duplicate / delete / move
// + frame 8-point editing. Group (in-panel layer) editing is
// phase 2; this pane stops at panel selection.
//
// The document lives in IndexedDB (localStore) — editing
// makes no server requests. Panel composites are generated
// locally (canvas -> Blob, kept in IndexedDB as a regenerable
// cache) and painted clipped to the frame polygon; the frame
// line is drawn over them, then pageLayers on top (design
// paint order).
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  DRAG_ARM_PX,
  DRAG_HIT_HALF_PX,
  ROT_HANDLE_DIST_PX,
  SNAP_PX,
  BALLOON_MOVE_HIT_PX,
  BALLOON_SHAPE_OPTIONS,
  BALLOON_ELLIPSE_N,
  BALLOON_HEIGHT_SCALE,
  BALLOON_RECT_CORNER_PX,
  balloonShapeLabel,
  newBalloonSeed,
  LETTERING_DETENT_BAND_PX,
  VERTEX_OUTWARD_HIT_PX,
  VERTEX_INWARD_HIT_PX,
  balloonMoveHit,
  balloonMoveHitZone,
  outwardCornerHit,
  outwardCornerHitZone,
  detentRotationAngle,
  detentGuidelinePoint,
  steppedTextFontSize,
  affineApply,
  affineInvert,
  BALLOON_FONT_SIZE_STOPS,
  fontSizeStopIndex,
  SPACING_STEPS,
  letterSpacingStopIndex,
  lineHeightStopIndex,
  drawImageLayerBitmap,
  imageSpecOf,
  type BalloonSpec,
  type DrawBBox,
  type DrawTextSpec,
  type LayerQuad,
} from "../geometry";
import {
  addPanel,
  applyPageSettings,
  defaultPageSettings,
  computePageSize,
  MANGA_ASPECT_OPTIONS,
  MANGA_DEFAULT_ASPECT_LABEL,
  MANGA_DEFAULT_LONG_SIDE,
  MANGA_LONG_SIDE_OPTIONS,
  MANGA_PAGE_DEFAULT_H,
  MANGA_PAGE_DEFAULT_W,
  NEW_PAGE_TEMPLATES,
  placeMangaImageInPanel,
  placeEditLayersInPanel,
  editLayersForNewPanel,
  createBalloonLayerInPanel,
  balloonAdjustSettings,
  recordBalloonAdjustSettings,
  lastBalloonSettings,
  recordLastBalloonSettings,
  lastTextSettings,
  recordLastTextSettings,
  panelAtPoint,
  moveLayerToPanel,
  coverAffine,
  createDocument,
  createPanel,
  createServerImageLayer,
  duplicateLayer,
  duplicatePanel,
  frameBBox,
  frameWidthOf,
  gapSliderIndex,
  MANGA_GAP_SLIDER_STOPS,
  pageSettingsOf,
  setPanelFrameWidth,
  computeSplitTree,
  drawLayerOf,
  isTreePanel,
  paintOrderPanels,
  setPanelDrawLayer,
  removeLeafInPage,
  replacePage,
  replacePanel,
  setLeafBleed,
  setPanelStyle,
  splitLeafInPage,
  translatePanel,
  updateSplitNode,
  withFramePoints,
  type BleedSides,
  type ImageLayer,
  type Layer,
  type MangaDocument,
  type MangaPage,
  type NewPageTemplate,
  type PanelFrameStyle,
  type PanelGroup,
  type PanelSplitDirection,
  type ServerImageRef,
  type TextLayer,
} from "./model";
import {
  getAssetLocal,
  loadTemporaryDocumentLocal,
  markDocumentServerSaved,
  putAssetLocal,
  requestPersistentStorage,
  saveDocumentLocal,
} from "./localStore";
import { api, uploadFileToLibrary } from "../api";
import { savePageToArchive } from "./serverSync";
import {
  balloonLayerBBox,
  balloonLayerMoved,
  balloonLayerResized,
  balloonLobes,
  balloonTailDropSettled,
  balloonTailRemoved,
  lobeIndexAt,
  outlineBandBitmap,
  renderTextBitmap,
  tailFromDrag,
  textAnchorOf,
  textBlockBBox,
  textItemIndexAt,
} from "./textRender";
import { paintEffectLines } from "./effectRender";
import { paintGradient } from "./gradientRender";
import { effectSpecOf, gradientSpecOf, stampSpecOf } from "./model";
import { ensureStampPatterns, paintStampLayer } from "./stampRender";
import { bytesToBase64 } from "../api";
import { useImageZoom, type PageViewTransfer } from "../imageZoom";
import { loadInstalledFonts } from "../fonts";
import type { FontView } from "../types";
import {
  ImageCandidateGrid,
  type ImageCandidate,
} from "../ImageCandidateGrid";

export type MangaCurrentImage = {
  ref: ServerImageRef;
  imageUrl: string | null;
  name: string;
} | null;

// Image-placement candidate (keim 2026-12-22): shared
// with the process pane image layer (keim 2026-12-25).
export type MangaImageCandidate = ImageCandidate;

// Display composite (keim 2026-12-26): rendered unclipped
// with a pad around the frame bbox and shown clipped by the
// CURRENT frame polygon at its generation rect, so during a
// frame / split-line drag the picture stays fixed in page
// coordinates and only the cut follows the frame (no
// stretching to the new bbox). rect/points record the
// generation geometry; a pure translation of the frame
// (panel move) shifts the image by the same delta.
type Composite = {
  url: string;
  version: number;
  rect: { minX: number; minY: number; w: number; h: number };
  points: { x: number; y: number }[];
};

type DragState = {
  pointerId: number;
  kind: "move" | "vertex" | "edge" | "splitLine" | "splitRotate";
  panelId: string;
  index: number;
  startClientX: number;
  startClientY: number;
  origPanel: PanelGroup;
  armed: boolean;
  // Live applications so far: each move rebuilds from
  // the drag-start panel, so contentVersion must be
  // orig + count or every move carries the same
  // version and the composite scheduler sees no
  // change after the first move (keim 2026-12-31).
  applyCount?: number;
  // Split-line drags (keim 2026-12-22): node + geometry at
  // drag start; origPage restores on pinch cancel.
  splitNodeId?: string;
  origPage?: MangaPage;
  splitDir?: PanelSplitDirection;
  origRatio?: number;
  splitCenter?: { x: number; y: number };
  splitExtent?: number;
  splitHandleVec?: { x: number; y: number };
};

const imageCache = new Map<string, Promise<HTMLImageElement | null>>();

function loadImage(url: string): Promise<HTMLImageElement | null> {
  let pending = imageCache.get(url);
  if (!pending) {
    pending = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
    imageCache.set(url, pending);
  }
  return pending;
}

async function layerBitmap(
  docId: string,
  group: string,
  layer: Layer,
): Promise<HTMLImageElement | null> {
  if (layer.kind !== "image") return null;
  if (layer.source.type === "server") {
    return layer.source.imageUrl ? loadImage(layer.source.imageUrl) : null;
  }
  if (layer.source.type === "file") {
    // Materialized in the archive page folder; fetched
    // lazily when a composite actually needs the pixels.
    const url =
      layer.source.imageUrl ??
      `files/pages/${docId}/${group}/${layer.source.file}` +
        `?v=${layer.contentVersion}`;
    return loadImage(url);
  }
  const blob = await getAssetLocal(layer.source.assetId);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  const img = await loadImage(url);
  return img;
}

// Normal (raster) layer outline in the manga composite
// (keim 2026-12-27 per-kind outline): the band is generated
// from the layer alpha in page coordinates, painted normal
// blend below (outside) or above (inside / center) the
// subject, whose own blend / alpha the caller set on ctx.
// IMG / effect / fill layers carry no outline parameter.
function drawRasterImageLayer(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  layer: ImageLayer,
  targetW: number,
  targetH: number,
  originX: number,
  originY: number,
  // Tiling range in page coordinates: the panel-frame bbox
  // for panel layers, the page rect for pageLayers (keim
  // 2026-12-27).
  tileRect: { minX: number; minY: number; maxX: number; maxY: number },
): void {
  const outline = layer.raster ? layer.outline : null;
  if (!outline?.enabled) {
    drawImageLayerBitmap(ctx, img, 0, 0, layer.affine, imageSpecOf(layer), tileRect);
    return;
  }
  const subject = document.createElement("canvas");
  subject.width = Math.max(1, targetW);
  subject.height = Math.max(1, targetH);
  const sctx = subject.getContext("2d");
  if (!sctx) {
    drawImageLayerBitmap(ctx, img, 0, 0, layer.affine, imageSpecOf(layer), tileRect);
    return;
  }
  sctx.translate(-originX, -originY);
  drawImageLayerBitmap(sctx, img, 0, 0, layer.affine, imageSpecOf(layer), tileRect);
  const { canvas: band, dx, dy } = outlineBandBitmap(subject, outline);
  const paintBand = () => {
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = (layer.alpha / 100) * (outline.opacity / 100);
    ctx.drawImage(band, originX + dx, originY + dy);
    ctx.restore();
  };
  if (outline.position === "outside") paintBand();
  drawImageLayerBitmap(ctx, img, 0, 0, layer.affine, imageSpecOf(layer), tileRect);
  if (outline.position !== "outside") paintBand();
}

// Local composite generation: layers painted in order, cut
// out by the frame polygon last (overall mask, keim
// 2026-12-18). Text layers render formally (phase 3).
// The display variant (keim 2026-12-26) renders unclipped
// with a pad around the frame bbox; the SVG clip by the
// current frame polygon does the cutting, so a drag shows
// the fixed picture being re-cut instead of stretched.
async function renderPanelCanvas(
  doc: MangaDocument,
  panel: PanelGroup,
  pad: number,
  clipFrame: boolean,
): Promise<{
  canvas: HTMLCanvasElement;
  rect: { minX: number; minY: number; w: number; h: number };
} | null> {
  const docId = doc.id;
  const bbox = frameBBox(panel.frame);
  const w = Math.max(1, Math.round(bbox.maxX - bbox.minX)) + pad * 2;
  const h = Math.max(1, Math.round(bbox.maxY - bbox.minY)) + pad * 2;
  const rect = { minX: bbox.minX - pad, minY: bbox.minY - pad, w, h };
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.translate(-rect.minX, -rect.minY);
  ctx.save();
  if (clipFrame) {
    ctx.beginPath();
    panel.frame.points.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.clip();
  }
  // No white underlay (keim 2026-12-24): the composite
  // keeps its alpha. Standalone panels composite
  // transparently over what is below; main panels carry a
  // white fill layer at the bottom instead.
  for (const layer of panel.layers) {
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = layer.alpha / 100;
    ctx.globalCompositeOperation = layer.blend as GlobalCompositeOperation;
    if (layer.kind === "image") {
      const img = await layerBitmap(docId, panel.id, layer);
      if (img) {
        drawRasterImageLayer(ctx, img, layer, canvas.width, canvas.height, rect.minX, rect.minY, frameBBox(panel.frame));
      }
    } else if (layer.kind === "text") {
      // Formal rendering (phase 3): balloon shapes + tail +
      // vertical/horizontal text; the per-kind outline is
      // baked into the bitmap (keim 2026-12-27).
      const { canvas: bmp, bbox: tb } = renderTextBitmap({
        variant: layer.variant ?? "balloon",
        params: layer.params,
        rect: layer.rect,
        x: layer.x,
        y: layer.y,
        balloon: layer.variant === "text" ? null : layer.balloon,
        extraBalloons: layer.variant === "text" ? [] : (layer.extraBalloons ?? []),
        outline: layer.outline,
      });
      // Placement affine maps rect-local to page (keim
      // 2026-12-26); the bitmap sits at its bbox offset
      // inside that local space.
      ctx.transform(
        layer.affine.a, layer.affine.b, layer.affine.c,
        layer.affine.d, layer.affine.e, layer.affine.f,
      );
      ctx.drawImage(bmp, tb.minX - layer.rect.minX, tb.minY - layer.rect.minY);
    } else if (layer.kind === "effect_lines") {
      // Canvas-managed (keim 2026-12-24): direct stroke, no
      // bitmap and no outline parameter (keim 2026-12-27).
      paintEffectLines(ctx, effectSpecOf(layer), layer.affine);
    } else if (layer.kind === "gradient") {
      paintGradient(ctx, gradientSpecOf(layer), layer.affine);
    } else if (layer.kind === "stamp") {
      // Stamp layer (keim 2026-12-28): pattern from the
      // server pattern store, pasted per placement matrix.
      await ensureStampPatterns(stampSpecOf(layer));
      paintStampLayer(ctx, stampSpecOf(layer), layer.affine);
    }
    ctx.restore();
  }
  ctx.restore();
  return { canvas, rect };
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

// Export / cache composite: frame-clipped, bbox-sized
// (unchanged semantics).
async function renderPanelComposite(
  doc: MangaDocument,
  panel: PanelGroup,
): Promise<Blob | null> {
  const rendered = await renderPanelCanvas(doc, panel, 0, true);
  return rendered ? canvasToPng(rendered.canvas) : null;
}

// Display composite pad: enough that a micro-adjustment
// drag expanding the frame still has picture to reveal
// before the next regeneration lands.
function compositePad(panel: PanelGroup): number {
  const bbox = frameBBox(panel.frame);
  const longest = Math.max(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY);
  return Math.min(192, Math.max(48, Math.round(longest * 0.12)));
}

// Whole-page export composite (phase 5): white page, panels
// in draw-layer paint order (background -> main ->
// foreground, keim 2026-12-23; composite + frame line,
// frameless panels draw no line, hidden panels are not
// drawn at all), then pageLayers on top.
// The archive display.jpg / thumb.jpg come from this same
// composite, so they follow the same order.
export async function renderPageExport(
  doc: MangaDocument,
  page: MangaPage,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement("canvas");
  canvas.width = page.width;
  canvas.height = page.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, page.width, page.height);
  for (const panel of paintOrderPanels(page)) {
    if (panel.frame.style === "none") continue;
    const blob = await renderPanelComposite(doc, panel);
    const bbox = frameBBox(panel.frame);
    if (blob) {
      const url = URL.createObjectURL(blob);
      const img = await loadImage(url);
      if (img) {
        ctx.drawImage(img, bbox.minX, bbox.minY, bbox.maxX - bbox.minX, bbox.maxY - bbox.minY);
      }
      URL.revokeObjectURL(url);
    }
    if (panel.frame.style === "normal") {
      ctx.beginPath();
      panel.frame.points.forEach((pt, i) => {
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = frameWidthOf(page, panel);
      if (ctx.lineWidth > 0) ctx.stroke();
    }
  }
  for (const layer of page.pageLayers) {
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = layer.alpha / 100;
    ctx.globalCompositeOperation = layer.blend as GlobalCompositeOperation;
    if (layer.kind === "text") {
      const { canvas: bmp, bbox: tb } = renderTextBitmap({
        variant: layer.variant ?? "balloon",
        params: layer.params,
        rect: layer.rect,
        x: layer.x,
        y: layer.y,
        balloon: layer.variant === "text" ? null : layer.balloon,
        extraBalloons: layer.variant === "text" ? [] : (layer.extraBalloons ?? []),
        outline: layer.outline,
      });
      // Placement affine maps rect-local to page (keim
      // 2026-12-26); the bitmap sits at its bbox offset
      // inside that local space.
      ctx.transform(
        layer.affine.a, layer.affine.b, layer.affine.c,
        layer.affine.d, layer.affine.e, layer.affine.f,
      );
      ctx.drawImage(bmp, tb.minX - layer.rect.minX, tb.minY - layer.rect.minY);
    } else if (layer.kind === "effect_lines") {
      paintEffectLines(ctx, effectSpecOf(layer), layer.affine);
    } else if (layer.kind === "gradient") {
      paintGradient(ctx, gradientSpecOf(layer), layer.affine);
    } else if (layer.kind === "stamp") {
      await ensureStampPatterns(stampSpecOf(layer));
      paintStampLayer(ctx, stampSpecOf(layer), layer.affine);
    } else if (layer.kind === "image") {
      const img = await layerBitmap(doc.id, "_page", layer);
      if (img) {
        drawRasterImageLayer(ctx, img, layer, canvas.width, canvas.height, 0, 0, {
          minX: 0,
          minY: 0,
          maxX: page.width,
          maxY: page.height,
        });
      }
    }
    ctx.restore();
  }
  return canvas;
}

// New-page modal settings are remembered locally and become
// the next opening's defaults (keim 2026-12-22): size,
// long-side / aspect selection, margin / gap %, frame width,
// template. Saved on every change while the modal is open
// (judgment), so cancelling keeps the last-touched values.
const NEW_PAGE_SETTINGS_KEY = "mobile-plus-manga-new-page-settings";
type NewPageSettings = {
  width: string;
  height: string;
  longSide: number | null;
  aspectLabel: string | null;
  template: NewPageTemplate;
  marginPercent: string;
  // Directional panel gaps (keim 2026-12-23): vertical =
  // between upper/lower panels, horizontal = left/right.
  gapVerticalPercent: string;
  gapHorizontalPercent: string;
  frameWidthPx: string;
};
const NEW_PAGE_SETTINGS_DEFAULT: NewPageSettings = {
  width: String(MANGA_PAGE_DEFAULT_W),
  height: String(MANGA_PAGE_DEFAULT_H),
  longSide: MANGA_DEFAULT_LONG_SIDE,
  aspectLabel: MANGA_DEFAULT_ASPECT_LABEL,
  template: "none",
  marginPercent: "8",
  gapVerticalPercent: "2",
  gapHorizontalPercent: "0.8",
  frameWidthPx: "10",
};
function loadNewPageSettings(): NewPageSettings {
  try {
    const raw = window.localStorage.getItem(NEW_PAGE_SETTINGS_KEY);
    if (!raw) return NEW_PAGE_SETTINGS_DEFAULT;
    const parsed = JSON.parse(raw) as Partial<NewPageSettings>;
    return { ...NEW_PAGE_SETTINGS_DEFAULT, ...parsed };
  } catch {
    return NEW_PAGE_SETTINGS_DEFAULT;
  }
}
function saveNewPageSettings(settings: NewPageSettings): void {
  try {
    window.localStorage.setItem(NEW_PAGE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable: defaults simply do not persist.
  }
}

export function MangaPane(props: {
  onBack: () => void;
  // True while the page being edited was opened from the
  // archive list (keim 2026-12-28): the back button then
  // returns to the archive list instead of the Editor.
  // Creating a new page replaces the document, so the
  // pane reports that through onArchiveOriginReset and
  // the back destination reverts.
  backToArchive?: boolean;
  onArchiveOriginReset?: () => void;
  currentImage: MangaCurrentImage;
  imageCandidates?: MangaImageCandidate[];
  // Phase 2: expand the selected PanelGroup into the
  // process pane (App owns the mapping / write-back). The
  // current page view rides along so the process pane
  // opens at the same position and magnification (keim
  // 2026-12-23).
  onEditPanel: (
    doc: MangaDocument,
    panel: PanelGroup,
    view?: PageViewTransfer,
  ) => void;
  initialDocId?: string | null;
  initialPanelId?: string | null;
  // View handed back from the process pane; applied once
  // after the document loads, then consumed.
  initialView?: PageViewTransfer | null;
  onInitialConsumed?: () => void;
  // Save-index numbering (keim 2026-12-27): a NEW manga
  // archive page takes the next save index as its title /
  // folder name / archive counter, same numbering route as
  // the image archive (App owns the counter).
  nextSaveIndex: () => number;
  // Parked process-pane editing structure (keim 2026-12-27):
  // offered first in the image-insertion grid as its
  // composite image (EDIT label, thick frame); picking it
  // applies the whole layer structure to the panel. The
  // builder converts the parked stack into manga layers
  // cover-fitted to the target rect (App owns the parked
  // state; the park itself is kept — this is a copy).
  editThumbUrl?: string | null;
  onPickEditLayers?: (target: DrawBBox) => Promise<Layer[] | null>;
  // 統合登録 (keim 2027-01-02): the flattened page was
  // registered as a new job; App selects it in the Editor
  // and lands there, like the process pane's 統合登録.
  onRegisteredJob?: (jobId: number) => void;
  // 別名で保存 (keim 2027-01-02): after a successful
  // save-as the pane lands on the archive list (App owns
  // the tab switch). Overwrite stays in the pane.
  onSaveAsDone?: () => void;
}) {
  const queryClient = useQueryClient();
  const [dirty, setDirty] = useState(true);
  const uploadedAssetIdsRef = useRef<string[]>([]);
  const [doc, setDoc] = useState<MangaDocument | null>(null);
  const [selectedPanelId, setSelectedPanelIdState] = useState<string | null>(null);
  const [selectedSplitId, setSelectedSplitIdState] = useState<string | null>(null);
  // Exclusive selection (keim 2026-12-23): a split line and
  // a panel are never selected at once; tapping outside both
  // panels and drag points clears the selection.
  const setSelectedPanelId = (id: string | null) => {
    setSelectedPanelIdState(id);
    if (id !== null) setSelectedSplitIdState(null);
  };
  const setSelectedSplitId = (id: string | null) => {
    setSelectedSplitIdState(id);
    if (id !== null) setSelectedPanelIdState(null);
  };
  const clearSelection = () => {
    setSelectedPanelIdState(null);
    setSelectedSplitIdState(null);
  };
  const [pageIndex, setPageIndex] = useState(0);
  // Bottom capsule tool (keim 2026-12-22): same exclusive
  // toggle format as the process pane's bottom capsule.
  // New-page modal (keim 2026-12-22): size inputs + long-side
  // / aspect selectors + panel-layout template. Defaults are
  // 1700x2400, long side 2400, aspect 1:sqrt(2), template
  // none (judgment).
  const [newPageOpen, setNewPageOpen] = useState(false);
  // Page-settings modal (keim 2026-12-28): the new-page
  // modal fields minus the template row, editing the
  // current page. Opened by the capsule ページ設定
  // (page + gear) button that replaced 保存.
  const [pageSettingsOpen, setPageSettingsOpen] = useState(false);
  const [pageSettingsForm, setPageSettingsForm] =
    useState<Omit<NewPageSettings, "template"> | null>(null);
  const [newPageSettings, setNewPageSettings] = useState<NewPageSettings>(
    loadNewPageSettings,
  );
  const newWidthText = newPageSettings.width;
  const newHeightText = newPageSettings.height;
  const newLongSide = newPageSettings.longSide;
  const newAspectLabel = newPageSettings.aspectLabel;
  const newTemplate = newPageSettings.template;
  const newMarginText = newPageSettings.marginPercent;
  const newGapVerticalText = newPageSettings.gapVerticalPercent;
  const newGapHorizontalText = newPageSettings.gapHorizontalPercent;
  const newFrameWidthText = newPageSettings.frameWidthPx;
  const updateNewPageSettings = (patch: Partial<NewPageSettings>) => {
    setNewPageSettings((prev) => {
      const next = { ...prev, ...patch };
      saveNewPageSettings(next);
      return next;
    });
  };
  const setNewWidthText = (v: string) => updateNewPageSettings({ width: v });
  const setNewHeightText = (v: string) => updateNewPageSettings({ height: v });
  const setNewLongSide = (v: number | null) =>
    updateNewPageSettings({ longSide: v });
  const setNewAspectLabel = (v: string | null) =>
    updateNewPageSettings({ aspectLabel: v });
  const setNewTemplate = (v: NewPageTemplate) =>
    updateNewPageSettings({ template: v });
  const setNewMarginText = (v: string) =>
    updateNewPageSettings({ marginPercent: v });
  const setNewGapVerticalText = (v: string) =>
    updateNewPageSettings({ gapVerticalPercent: v });
  const setNewGapHorizontalText = (v: string) =>
    updateNewPageSettings({ gapHorizontalPercent: v });
  const setNewFrameWidthText = (v: string) =>
    updateNewPageSettings({ frameWidthPx: v });
  // Zoom-area size, measured so the page SVG box matches the
  // page aspect exactly: the white ground is the page size,
  // not the area size (keim 2026-12-22).
  const [areaSize, setAreaSize] = useState<{ w: number; h: number } | null>(null);
  // Entering the manga pane opens with the split tool
  // selected (keim 2026-12-26). The pane remounts on every
  // entry, so the initial state covers all entrances.
  const [tool, setTool] = useState<
    "split" | "image" | "balloon" | "save" | null
  >("split");
  // Balloon function (keim 2026-12-30; reworked
  // 2026-12-31): the operation panel is ツール
  // (フキダシ⇔しっぽ toggle) / 種類 / 調整値 /
  // フォント / 設定 / 削除 (keim 2026-12-31).
  // The selection target is the balloon / text LAYER:
  // a multi-balloon layer moves and resizes as one
  // unit (inside / green-zone drag moves it, red
  // vertex zones resize it), and it may cross panels
  // by drag. New balloon creation is フキダシ mode
  // only: a drag on a panel creates a new balloon
  // layer in the panel the pointer went down on.
  // 種類 / フォント / 設定 are the creation values and
  // also apply to the balloon layer last touched in this
  // function (judgment).
  const [balloonTool, setBalloonTool] = useState<
    "balloon" | "tail"
  >("balloon");
  // Guideline point (keim 2026-12-31): one point in
  // the preview (page coords, initial top-left 0,0);
  // its x / y lines are drawn and a text move's
  // anchor catches on them. No guideline button: the
  // point itself is always draggable in this function
  // (press within the common 40 display px square).
  // Session state only.
  const [guidelinePoint, setGuidelinePoint] = useState({ x: 0, y: 0 });
  // Selected balloon / text layer (keim 2026-12-30,
  // layer unit 2026-12-31): one layer across the page;
  // index keeps the tapped lobe for text editing /
  // tail operations. Tap selects, re-tap edits, the
  // delete cell removes the layer.
  const [balloonSelection, setBalloonSelection] = useState<{
    panelId: string; layerId: string; index: number;
  } | null>(null);
  // Five kinds (keim 2026-12-30): the former none kind
  // is deleted, so the creation shape is always a shape;
  // lettering only is the plain text layer.
  const [balloonShape, setBalloonShape] =
    useState<BalloonSpec["shape"]>("ellipse");
  // Adjustment values (keim 2026-12-30): creation
  // defaults, also applied to the last touched balloon
  // layer like 種類 / サイズ. Each shape's setting is
  // remembered independently, shared app-wide:
  // switching shape applies that shape's remembered
  // values, moving a slider records them.
  const [balloonAdjust, setBalloonAdjust] = useState(() =>
    balloonAdjustSettings("ellipse"),
  );
  // Pattern seed (keim 2026-12-30): shown at the bottom
  // of the adjustment popup; the next created balloon
  // uses it (then it rerolls so creations differ), and
  // the random button also applies it to the balloon
  // layer last touched, like the other adjust values.
  const [balloonSeed, setBalloonSeed] = useState(() => newBalloonSeed());
  const [balloonFontSize, setBalloonFontSize] = useState(
    () => lastBalloonSettings().fontSize,
  );
  // 文字間 / 行間 (keim 2026-12-30): creation defaults in
  // the サイズ popup, applied to the last touched layer
  // like サイズ, recorded as last-used settings.
  const [balloonLetterSpacing, setBalloonLetterSpacing] = useState(
    () => lastBalloonSettings().letterSpacing,
  );
  const [balloonLineHeight, setBalloonLineHeight] = useState(
    () => lastBalloonSettings().lineHeight,
  );
  // フォント / 設定 (keim 2026-12-31): same font list
  // and settings popup as the process pane balloon
  // layer (direction / 文字サイズ / 文字間 / 行間 /
  // フキダシ太さ). Creation defaults; also applied to
  // the last touched layer like the other cells.
  const [balloonFontFamily, setBalloonFontFamily] = useState(
    () => lastBalloonSettings().fontFamily,
  );
  const [balloonWritingMode, setBalloonWritingMode] = useState<
    "vertical-rl" | "horizontal-tb"
  >("vertical-rl");
  const [balloonOutlineWidth, setBalloonOutlineWidth] = useState(
    () => lastBalloonSettings().outline.width,
  );
  const [installedFonts, setInstalledFonts] = useState<FontView[]>([]);
  const [balloonPopup, setBalloonPopup] = useState<
    "kind" | "adjust" | "font" | "settings" | null
  >(null);
  useEffect(() => {
    if (balloonPopup === "font") {
      void loadInstalledFonts(true).then(setInstalledFonts);
    }
  }, [balloonPopup]);
  const [balloonText, setBalloonText] = useState<{
    panelId: string;
    layerId: string;
    lobeIndex: number;
    text: string;
  } | null>(null);
  const [balloonMessage, setBalloonMessage] = useState<string | null>(null);
  // Balloon layer last created / touched in this function:
  // 種類 / サイズ changes apply to it as shared properties.
  const balloonTargetRef = useRef<{
    panelId: string;
    layerId: string;
  } | null>(null);
  const balloonDragRef = useRef<{
    pointerId: number;
    kind: "create" | "move" | "tail" | "tailTip" | "tap" | "textItem" | "vertex" | "rotate" | "guideline";
    corner?: number;
    wasSelected?: boolean;
    panelId: string;
    // Panel the layer currently sits in during a
    // cross-panel drag (keim 2026-12-31); panelId
    // stays the drag-start panel.
    currentPanelId: string;
    // See DragState.applyCount: live writes rebuild
    // from the drag-start page, so versions advance
    // by this count to keep the composite updating.
    applyCount?: number;
    guidelineStart?: { x: number; y: number };
    layerId: string | null;
    lobeIndex: number;
    startClientX: number;
    startClientY: number;
    startPage: { x: number; y: number };
    // Spec-space start point / original layer for the
    // existing-balloon operations.
    startSpec: { x: number; y: number } | null;
    origLayer: TextLayer | null;
    origPage: MangaPage;
    // Page-y delta shifting the lettering drag point to
    // 20 display px below the text bbox (keim 2026-12-30).
    shiftY: number;
    armed: boolean;
  } | null>(null);
  // Live drag rect of a balloon creation, page coordinates.
  const [balloonDragRect, setBalloonDragRect] =
    useState<DrawBBox | null>(null);
  // Bleed sub-popup of the split popup (keim 2026-12-24):
  // opened by the 断ち切り button, only for a selected
  // main (split-tree) panel.
  const [bleedOpen, setBleedOpen] = useState(false);
  // Panel-settings sub-popup of the split popup (keim
  // 2026-12-24): display-type toggle + gap / frame-width
  // sliders, opened by the コマ設定 button.
  const [panelSettingsOpen, setPanelSettingsOpen] = useState(false);
  const [downloadName, setDownloadName] = useState("");
  // True once the user edits the download name; until then
  // the default s-{title} follows title changes (keim
  // 2026-12-27), e.g. a new archive renames the title to
  // the save index.
  const [downloadNameEdited, setDownloadNameEdited] = useState(false);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [registering, setRegistering] = useState(false);
  // Page-wide undo (phase 5): document snapshots taken in
  // this pane, coalesced so a drag is one step. Process-pane
  // (in-panel) edits write back as a fresh document load and
  // are outside this history.
  const undoStackRef = useRef<string[]>([]);
  const redoStackRef = useRef<string[]>([]);
  const lastSnapshotAtRef = useRef(0);
  const [, setHistoryTick] = useState(0);
  const [composites, setComposites] = useState<Record<string, Composite>>({});
  const compositesRef = useRef<Record<string, Composite>>({});
  const compositeDirtyRef = useRef(new Set<string>());
  const compositeRunningRef = useRef(false);
  const pageRef = useRef<MangaPage | null>(null);
  const compositeCacheTimersRef = useRef(new Map<string, number>());
  const [loaded, setLoaded] = useState(false);
  // Archive save: explicit action only, no automatic traffic
  // while editing.
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  // Server-save success notice (keim 2026-12-27): the pane
  // stays put after saving (checkpoint), so confirm with a
  // short-lived status notice, same form as the process
  // pane's crop notice (role=status, auto-clear 5s).
  // Failure already has its own alert + retry row below.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const saveNoticeTimerRef = useRef<number | undefined>(undefined);
  // Last archive-save route, so the error retry repeats the
  // same new / overwrite save.
  const saveModeRef = useRef<"new" | "overwrite">("new");
  // Serialized document as last persisted locally / loaded;
  // an unchanged document must not flip back to dirty (unsent)
  // just by being opened.
  const persistedJsonRef = useRef<string | null>(null);
  const dragRef = useRef<DragState | null>(null);
  // Panel long-press (keim 2026-12-23): 500ms held still on
  // a panel opens its process-pane edit, the same timing
  // as the other long-presses; moving past the common drag
  // arm distance, lifting, or a second finger cancels it.
  const longPressRef = useRef<{
    timer: number;
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const clearLongPress = () => {
    if (longPressRef.current) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current = null;
    }
  };
  const svgRef = useRef<SVGSVGElement | null>(null);
  const docRef = useRef<MangaDocument | null>(null);
  docRef.current = doc;
  // Pinch zoom / two-finger pan, same specification as the
  // process pane (keim 2026-12-22): shared useImageZoom,
  // 0.5x..8x pinch, wheel 0.5x..4x, double-tap reset. A
  // second finger cancels any panel drag in progress and
  // reverts it, like the process pane cancels a draw stroke
  // for a pinch.
  const activePointersRef = useRef(new Set<number>());
  const cancelDragForPinch = () => {
    clearLongPress();
    const balloonDrag = balloonDragRef.current;
    balloonDragRef.current = null;
    setBalloonDragRect(null);
    if (balloonDrag?.armed) updatePage(balloonDrag.origPage);
    const drag = dragRef.current;
    dragRef.current = null;
    const currentDoc = docRef.current;
    if (!drag?.armed || !currentDoc) return;
    if (drag.origPage) {
      updatePage(drag.origPage);
      return;
    }
    const currentPage =
      currentDoc.pages.find((pg) =>
        pg.panels.some((pn) => pn.id === drag.panelId),
      ) ?? currentDoc.pages[0];
    if (currentPage) {
      updatePage(replacePanel(currentPage, drag.origPanel));
    }
  };
  const zoom = useImageZoom(
    doc ? `${doc.id}:${pageIndex}` : null,
    { onPinchStart: cancelDragForPinch },
  );

  useEffect(() => {
    const el = zoom.areaRef.current;
    if (!el) return;
    const update = () =>
      setAreaSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
    // areaRef is stable; measure once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const page: MangaPage | null =
    doc?.pages[Math.min(pageIndex, Math.max(0, doc.pages.length - 1))] ?? null;
  pageRef.current = page;
  const selectedPanel =
    page?.panels.find((p) => p.id === selectedPanelId) ?? null;
  const selectedTreePanel =
    !!page && !!selectedPanel && isTreePanel(page, selectedPanel.id);
  useEffect(() => {
    if (tool !== "split" || !selectedTreePanel) setBleedOpen(false);
  }, [tool, selectedTreePanel]);
  useEffect(() => {
    if (tool !== "split") setPanelSettingsOpen(false);
  }, [tool]);
  // Keep the guideline point inside the page when the
  // page size shrinks or another page opens (keim
  // 2027-01-01).
  useEffect(() => {
    if (!page) return;
    setGuidelinePoint((g) => {
      const x = Math.min(page.width, Math.max(0, g.x));
      const y = Math.min(page.height, Math.max(0, g.y));
      return x === g.x && y === g.y ? g : { x, y };
    });
  }, [page?.width, page?.height]);

  useEffect(() => () => clearLongPress(), []);

  // Initial load: the one temporary local page, if any.
  // No server traffic.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await requestPersistentStorage();
      const initial = await loadTemporaryDocumentLocal().catch(() => null);
      if (cancelled) return;
      if (initial) {
        persistedJsonRef.current = JSON.stringify(initial.doc);
        uploadedAssetIdsRef.current = initial.uploadedAssetIds ?? [];
        setDirty(initial.dirty);
        setDoc(initial.doc);
        if (props.initialPanelId) setSelectedPanelId(props.initialPanelId);
      }
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Local persistence: every change to the temporary page is
  // written to IndexedDB (debounced, single slot) and marked
  // dirty (newer than the archive snapshot). Leaving the pane
  // flushes the pending write immediately, so a change inside
  // the debounce window is never lost.
  const pendingSaveRef = useRef<MangaDocument | null>(null);
  const flushPendingSave = () => {
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    void saveDocumentLocal(pending, true).catch(() => {});
    setDirty(true);
  };
  useEffect(() => {
    if (!doc || !loaded) return;
    if (JSON.stringify(doc) === persistedJsonRef.current) return;
    if (persistedJsonRef.current) {
      const prev = JSON.parse(persistedJsonRef.current) as MangaDocument;
      const nowMs = Date.now();
      if (prev.id === doc.id && nowMs - lastSnapshotAtRef.current > 800) {
        undoStackRef.current = [...undoStackRef.current.slice(-49), persistedJsonRef.current];
        redoStackRef.current = [];
        lastSnapshotAtRef.current = nowMs;
        setHistoryTick((t) => t + 1);
      } else if (prev.id !== doc.id) {
        undoStackRef.current = [];
        redoStackRef.current = [];
        setHistoryTick((t) => t + 1);
      }
    }
    if (pendingSaveRef.current && pendingSaveRef.current.id !== doc.id) {
      flushPendingSave();
    }
    persistedJsonRef.current = JSON.stringify(doc);
    pendingSaveRef.current = doc;
    // Edit flag (keim 2026-12-28): any document change —
    // a panel layer edit written back, a split operation /
    // split-line move, image insertion, new page —
    // raises it immediately; the red dot on the
    // サーバ保存 button shows it, and a server save
    // clears it. Opening an archive page loads dirty=false.
    setDirty(true);
    const timer = window.setTimeout(flushPendingSave, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, loaded]);
  useEffect(() => flushPendingSave, []);
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") flushPendingSave();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flushPendingSave);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flushPendingSave);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Composite (re)generation for panels whose content moved.
  // Latest-wins scheduler (keim 2026-12-26): a render in
  // flight is never cancelled by the next drag move (the old
  // effect cleanup discarded it, so the preview froze for
  // the whole drag); when it lands, a panel whose version
  // moved on is rendered again from the latest data. The
  // clip display follows the frame instantly in between.
  const scheduleCompositeCacheWrite = (
    docId: string,
    panel: PanelGroup,
    rendered: {
      canvas: HTMLCanvasElement;
      rect: { minX: number; minY: number; w: number; h: number };
    },
  ) => {
    const timers = compositeCacheTimersRef.current;
    const prev = timers.get(panel.id);
    if (prev) window.clearTimeout(prev);
    // The IndexedDB cache keeps the frame-clipped,
    // bbox-sized semantics; deriving it is debounced so a
    // drag does not pay a second PNG encode per move.
    timers.set(
      panel.id,
      window.setTimeout(() => {
        timers.delete(panel.id);
        const bbox = frameBBox(panel.frame);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(bbox.maxX - bbox.minX));
        canvas.height = Math.max(1, Math.round(bbox.maxY - bbox.minY));
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.translate(-bbox.minX, -bbox.minY);
        ctx.beginPath();
        panel.frame.points.forEach((pt, i) => {
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        });
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(
          rendered.canvas,
          rendered.rect.minX,
          rendered.rect.minY,
          rendered.rect.w,
          rendered.rect.h,
        );
        void canvasToPng(canvas).then((blob) => {
          if (blob) {
            void putAssetLocal(
              `composite:${docId}:${panel.id}`,
              blob,
            ).catch(() => {});
          }
        });
      }, 500),
    );
  };
  const kickCompositeScheduler = () => {
    if (compositeRunningRef.current) return;
    compositeRunningRef.current = true;
    void (async () => {
      try {
        while (compositeDirtyRef.current.size > 0) {
          const panelId = compositeDirtyRef.current.values().next()
            .value as string;
          compositeDirtyRef.current.delete(panelId);
          const currentDoc = docRef.current;
          const currentPage = pageRef.current;
          const panel = currentPage?.panels.find(
            (pn) => pn.id === panelId,
          );
          if (!currentDoc || !panel) continue;
          if (
            compositesRef.current[panelId]?.version ===
            panel.contentVersion
          ) {
            continue;
          }
          const rendered = await renderPanelCanvas(
            currentDoc,
            panel,
            compositePad(panel),
            false,
          );
          if (!rendered) continue;
          const blob = await canvasToPng(rendered.canvas);
          if (!blob) continue;
          const url = URL.createObjectURL(blob);
          const next: Composite = {
            url,
            version: panel.contentVersion,
            rect: rendered.rect,
            points: panel.frame.points.map((pt) => ({ ...pt })),
          };
          const old = compositesRef.current[panelId];
          if (old) URL.revokeObjectURL(old.url);
          compositesRef.current = {
            ...compositesRef.current,
            [panelId]: next,
          };
          setComposites(compositesRef.current);
          scheduleCompositeCacheWrite(currentDoc.id, panel, rendered);
          // The frame may have moved while rendering: chase
          // the latest version instead of dropping it.
          const latest = pageRef.current?.panels.find(
            (pn) => pn.id === panelId,
          );
          if (latest && latest.contentVersion !== panel.contentVersion) {
            compositeDirtyRef.current.add(panelId);
          }
        }
      } finally {
        compositeRunningRef.current = false;
      }
    })();
  };
  useEffect(() => {
    if (!doc || !page) return;
    for (const panel of page.panels) {
      if (compositesRef.current[panel.id]?.version !== panel.contentVersion) {
        compositeDirtyRef.current.add(panel.id);
      }
    }
    kickCompositeScheduler();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page]);
  useEffect(
    () => () => {
      for (const timer of compositeCacheTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      compositeCacheTimersRef.current.clear();
    },
    [],
  );

  const updatePage = (next: MangaPage) => {
    setDoc((prev) => (prev ? replacePage(prev, next) : prev));
  };

  // The local page is a single temporary slot: creating a new
  // page replaces it, so unsaved (unarchived) content asks
  // first (keim 2026-12-22 judgment).
  const confirmReplaceTemporary = (): boolean => {
    if (!doc || !dirty) return true;
    const hasContent = doc.pages.some(
      (pg) => pg.panels.length > 0 || pg.pageLayers.length > 0,
    );
    if (!hasContent) return true;
    return window.confirm(
      "未アーカイブの変更があります。新規ページを作成して置き換えますか？",
    );
  };

  const openNewPageModal = () => {
    setNewPageSettings(loadNewPageSettings());
    setNewPageOpen(true);
  };

  // Long-side / aspect selectors (keim 2026-12-22): one of
  // each group is selected; free size input deselects both.
  // Pressing one recomputes the pixel size from the other
  // group's value, adopting (and selecting) its default when
  // unselected. Results round to a 20px unit.
  const applyPageSize = (longSide: number, aspectLabel: string) => {
    const aspect =
      MANGA_ASPECT_OPTIONS.find((a) => a.label === aspectLabel) ??
      MANGA_ASPECT_OPTIONS[MANGA_ASPECT_OPTIONS.length - 1]!;
    const size = computePageSize(longSide, aspect);
    setNewWidthText(String(size.width));
    setNewHeightText(String(size.height));
  };
  const selectLongSide = (longSide: number) => {
    const aspectLabel = newAspectLabel ?? MANGA_DEFAULT_ASPECT_LABEL;
    setNewLongSide(longSide);
    setNewAspectLabel(aspectLabel);
    applyPageSize(longSide, aspectLabel);
  };
  const selectAspect = (aspectLabel: string) => {
    const longSide = newLongSide ?? MANGA_DEFAULT_LONG_SIDE;
    setNewAspectLabel(aspectLabel);
    setNewLongSide(longSide);
    applyPageSize(longSide, aspectLabel);
  };
  const freeSizeInput = (setter: (v: string) => void) => (v: string) => {
    setter(v);
    setNewLongSide(null);
    setNewAspectLabel(null);
  };

  const createNewPage = () => {
    const width = Math.round(Number(newWidthText));
    const height = Math.round(Number(newHeightText));
    const marginPercent = Number(newMarginText);
    const gapVerticalPercent = Number(newGapVerticalText);
    const gapHorizontalPercent = Number(newGapHorizontalText);
    const frameWidthPx = Number(newFrameWidthText);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 20 || height < 20) return;
    if (!(marginPercent >= 0 && marginPercent <= 40)) return;
    if (!(gapVerticalPercent >= 0 && gapVerticalPercent <= 40)) return;
    if (!(gapHorizontalPercent >= 0 && gapHorizontalPercent <= 40)) return;
    if (!(frameWidthPx >= 0 && frameWidthPx <= 64)) return;
    // Unarchived-change confirmation stays, applied at the
    // modal's create action; cancelling it keeps the modal
    // open (judgment).
    if (!confirmReplaceTemporary()) return;
    const next = createDocument("無題の漫画", undefined, Date.now(), {
      width,
      height,
      template: newTemplate,
      marginPercent,
      gapVerticalPercent,
      gapHorizontalPercent,
      frameWidthPx,
    });
    setPageIndex(0);
    setDoc(next);
    setSelectedPanelId(next.pages[0]?.panels[0]?.id ?? null);
    setTool(null);
    // New page resets the overwrite binding (keim
    // 2026-12-27): the fresh document has no archive
    // folder, so 上書き保存 is disabled in the save
    // popup; the edit flag rises (keim 2026-12-28), so
    // the red dot shows until a server save.
    setBalloonText(null);
    setBalloonMessage(null);
    props.onArchiveOriginReset?.();
    setNewPageOpen(false);
  };

  // Page settings (keim 2026-12-28): open the modal with
  // the current page's size / margin / gaps / frame width
  // (margin and gaps back-converted to % of the long side,
  // the modal's input unit). Long-side / aspect selection
  // is derived when the size matches an option pair.
  const openPageSettings = () => {
    if (!page) return;
    const settings = pageSettingsOf(page);
    const longSide = Math.max(page.width, page.height);
    const pct = (px: number) =>
      String(Math.round((px / longSide) * 1000) / 10);
    const matchedLong = (MANGA_LONG_SIDE_OPTIONS as readonly number[])
      .includes(longSide) ? longSide : null;
    const matchedAspect = MANGA_ASPECT_OPTIONS.find((a) => {
      const size = computePageSize(longSide, a);
      return size.width === page.width && size.height === page.height;
    })?.label ?? null;
    setPageSettingsForm({
      width: String(page.width),
      height: String(page.height),
      longSide: matchedLong,
      aspectLabel: matchedAspect,
      marginPercent: pct(settings.marginPx),
      gapVerticalPercent: pct(settings.gapVerticalPx),
      gapHorizontalPercent: pct(settings.gapHorizontalPx),
      frameWidthPx: String(settings.frameWidthPx),
    });
    setTool(null);
    setPageSettingsOpen(true);
  };
  const updatePageSettingsForm = (
    patch: Partial<Omit<NewPageSettings, "template">>,
  ) => setPageSettingsForm((prev) => (prev ? { ...prev, ...patch } : prev));
  const applyPageSettingsForm = () => {
    if (!page || !pageSettingsForm) return;
    const width = Math.round(Number(pageSettingsForm.width));
    const height = Math.round(Number(pageSettingsForm.height));
    const marginPercent = Number(pageSettingsForm.marginPercent);
    const gapVerticalPercent = Number(pageSettingsForm.gapVerticalPercent);
    const gapHorizontalPercent = Number(pageSettingsForm.gapHorizontalPercent);
    const frameWidthPx = Number(pageSettingsForm.frameWidthPx);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 20 || height < 20) return;
    if (!(marginPercent >= 0 && marginPercent <= 40)) return;
    if (!(gapVerticalPercent >= 0 && gapVerticalPercent <= 40)) return;
    if (!(gapHorizontalPercent >= 0 && gapHorizontalPercent <= 40)) return;
    if (!(frameWidthPx >= 0 && frameWidthPx <= 64)) return;
    // Tree panels keep ratios, free panels scale by the
    // page change rates (keim 2026-12-28; model.ts).
    updatePage(applyPageSettings(
      page, width, height,
      defaultPageSettings(width, height, marginPercent,
        gapVerticalPercent, gapHorizontalPercent, frameWidthPx),
    ));
    setPageSettingsOpen(false);
  };

  const addNewPanel = () => {
    if (!page) {
      // No page yet: コマ生成 creates the temporary
      // document with one foreground panel (keim
      // 2026-12-24).
      const fresh = createDocument("無題の漫画");
      const freshPage = fresh.pages[0]!;
      const margin = pageSettingsOf(freshPage).marginPx;
      const panel = createPanel({
        minX: margin, minY: margin,
        maxX: freshPage.width - margin,
        maxY: Math.min(freshPage.height - margin, margin + 496),
      }, undefined, "foreground");
      setDoc(replacePage(fresh, addPanel(freshPage, panel)));
      setPageIndex(0);
      setSelectedPanelId(panel.id);
      return;
    }
    const n = page.panels.length;
    const offset = (n % 4) * 40;
    // New frames inset by the page margin setting (px).
    const margin = pageSettingsOf(page).marginPx;
    const panel = createPanel({
      minX: margin + offset,
      minY: margin + offset,
      maxX: page.width - margin + offset,
      maxY: Math.min(page.height - margin, margin + 496) + offset,
    }, undefined, "foreground");
    updatePage(addPanel(page, panel));
    setSelectedPanelId(panel.id);
  };

  // Panel duplication (keim 2026-12-24): the copy is a
  // standalone foreground panel at the same position and
  // size as the source (no offset), with independently
  // duplicated layers; local asset blobs are copied to
  // fresh ids so editing the copy never touches the
  // original (same rule as panel split).
  const duplicateSelectedPanel = async () => {
    if (!page || !selectedPanel) return;
    const copy = duplicatePanel(selectedPanel, 0, 0);
    copy.drawLayer = "foreground";
    for (const layer of copy.layers) {
      if (layer.kind === "image" && layer.source.type === "local") {
        const blob = await getAssetLocal(layer.source.assetId).catch(() => null);
        if (blob) {
          const copyId = `${layer.source.assetId}-dup-${Date.now().toString(36)}-${layer.id}`;
          await putAssetLocal(copyId, blob).catch(() => {});
          layer.source = { ...layer.source, assetId: copyId };
        }
      }
    }
    updatePage(addPanel(page, copy));
    setSelectedPanelId(copy.id);
  };

  const deleteSelectedPanel = () => {
    if (!page || !selectedPanel) return;
    // Tree leaf: sibling promoted, leaf layers discarded.
    updatePage(removeLeafInPage(page, selectedPanel.id));
    setSelectedPanelId(null);
  };

  // Capsule tool selection, process-pane format: selecting
  // opens its popup, selecting again closes it. Panel
  // creation / duplication live in the split popup (keim
  // 2026-12-24); there is no new-panel capsule button.
  const selectTool = (next: typeof tool) => {
    if (next !== "balloon") {
      setBalloonText(null);
      setBalloonMessage(null);
      setBalloonPopup(null);
    }
    if (tool === next) {
      setTool(null);
      return;
    }
    if (next === "save" && doc && !downloadNameEdited) {
      // Download name default (keim 2026-12-27): s-{title};
      // a manga archive title is the save index, so this
      // reads s-12936. User edits win.
      setDownloadName(`s-${(doc.title || "manga").trim()}`);
    }
    setTool(next);
  };

  // Panel split (keim 2026-12-22): current panel halved,
  // layers duplicated independently into both halves. Local
  // asset blobs are copied to fresh asset ids so editing one
  // half never touches the other; server references are
  // duplicated as references (affine edits stay independent,
  // a pixel edit transitions only that half to a local asset).
  const splitSelectedPanel = async (direction: PanelSplitDirection) => {
    if (!page || !selectedPanel) return;
    const assetCopies = new Map<string, string>();
    for (const layer of selectedPanel.layers) {
      if (layer.kind === "image" && layer.source.type === "local") {
        const blob = await getAssetLocal(layer.source.assetId).catch(() => null);
        if (blob) {
          const copyId = `${layer.source.assetId}-split-${Date.now().toString(36)}-${assetCopies.size}`;
          await putAssetLocal(copyId, blob).catch(() => {});
          assetCopies.set(layer.source.assetId, copyId);
        }
      }
    }
    // Tree leaf: only the new panel's layers are duplicated
    // (the leaf keeps its own). Free panel: both halves are
    // duplicated, the second half gets the copied blobs.
    const treeLeaf = isTreePanel(page, selectedPanel.id);
    let copyIndex = 0;
    const duplicate = (layer: Layer): Layer => {
      const copy = duplicateLayer(layer);
      copyIndex += 1;
      if (
        (treeLeaf || copyIndex > selectedPanel.layers.length) &&
        copy.kind === "image" &&
        copy.source.type === "local"
      ) {
        const copied = assetCopies.get(copy.source.assetId);
        if (copied) copy.source = { ...copy.source, assetId: copied };
      }
      return copy;
    };
    updatePage(splitLeafInPage(page, selectedPanel.id, direction, undefined, duplicate));
    // The split popup stays open until another tool is
    // selected (keim 2026-12-22), including after a split.
  };

  // Image placement (keim 2026-12-25): the inserted
  // layer is flagged mangaPlaced; a flagged layer already
  // in the selected panel is replaced in place, otherwise
  // the image goes on top. No selection: a fresh panel.
  const placeImageLayer = (layer: ImageLayer) => {
    if (!page) return;
    if (selectedPanel) {
      const placed = placeMangaImageInPanel(selectedPanel, layer);
      if (!placed) {
        setNoticeMessage("レイヤー上限（10枚）に達しています。");
        return;
      }
      updatePage(replacePanel(page, placed));
    } else {
      const margin = pageSettingsOf(page).marginPx;
      const panel = createPanel({
        minX: margin, minY: margin,
        maxX: page.width - margin, maxY: page.height - margin,
      }, undefined, "foreground");
      updatePage(addPanel(page, { ...panel, layers: [{ ...layer, mangaPlaced: true }] }));
      setSelectedPanelId(panel.id);
    }
    setTool(null);
  };

  const targetRect = () => {
    if (selectedPanel) return frameBBox(selectedPanel.frame);
    const margin = page ? pageSettingsOf(page).marginPx : 48;
    return {
      minX: margin,
      minY: margin,
      maxX: (page?.width ?? MANGA_PAGE_DEFAULT_W) - margin,
      maxY: (page?.height ?? MANGA_PAGE_DEFAULT_H) - margin,
    };
  };

  const placeCandidateImage = async (candidate: MangaImageCandidate) => {
    if (!page) return;
    // Natural size from the actual bitmap (recorded job /
    // upload dimensions are only a fallback).
    let naturalWidth = candidate.width ?? 768;
    let naturalHeight = candidate.height ?? 768;
    if (candidate.imageUrl) {
      const img = await loadImage(candidate.imageUrl);
      if (img && img.naturalWidth > 0) {
        naturalWidth = img.naturalWidth;
        naturalHeight = img.naturalHeight;
      }
    }
    placeImageLayer(createServerImageLayer(
      candidate.ref, candidate.imageUrl, naturalWidth, naturalHeight,
      coverAffine(naturalWidth, naturalHeight, targetRect()),
    ));
  };

  // File placement goes through the upload list first
  // (keim 2027-01-02): the file is registered as an upload
  // record and the layer references it, exactly like picking
  // it from the candidate grid. A failed upload places
  // nothing and reports why.
  const placeImageFile = async (file: File) => {
    if (!page) return;
    let upload;
    try {
      upload = await uploadFileToLibrary(file);
    } catch (e) {
      setNoticeMessage(
        e instanceof Error ? e.message : "アップロードできませんでした。",
      );
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
    await placeCandidateImage({
      ref: { kind: "upload", id: upload.id },
      imageUrl: upload.imageUrl ?? upload.displayUrl,
      thumbUrl: upload.thumbUrl ?? upload.displayUrl,
      name: upload.fileName ?? file.name ?? "画像",
      width: upload.width,
      height: upload.height,
    });
  };

  // EDIT placement (keim 2026-12-27; mangaPlaced
  // replacement + bottom-fill rule 2026-12-28): the
  // parked process layer structure, applied as-is (all
  // layers, kinds / lock / visibility / blend / alpha /
  // outline / flip / tile kept). In the selected panel
  // it follows the mangaPlaced rule: a flagged layer is
  // replaced by the whole structure in its slot,
  // otherwise the structure stacks on top; the
  // structure's bottom-most image layer carries the
  // flag. With no selection a fresh foreground panel is
  // created, and a fill layer at the very bottom of the
  // structure is not carried into it. The whole apply
  // is refused when it would exceed the layer cap.
  const placeEditLayers = async () => {
    if (!page || !props.onPickEditLayers) return;
    const layers = await props.onPickEditLayers(targetRect());
    if (!layers || layers.length === 0) return;
    if (selectedPanel) {
      const placed = placeEditLayersInPanel(selectedPanel, layers);
      if (!placed) {
        setNoticeMessage(
          "レイヤー上限（10枚）を超えるため、編集中レイヤーを適用できません。",
        );
        return;
      }
      updatePage(replacePanel(page, placed));
    } else {
      const placed = editLayersForNewPanel(layers);
      if (placed.length === 0) {
        setNoticeMessage(
          "最背面の塗りレイヤーのみのため、新規コマに適用できません。",
        );
        return;
      }
      const margin = pageSettingsOf(page).marginPx;
      const panel = createPanel({
        minX: margin, minY: margin,
        maxX: page.width - margin, maxY: page.height - margin,
      }, undefined, "foreground");
      updatePage(addPanel(page, { ...panel, layers: placed.slice(0, 10) }));
      setSelectedPanelId(panel.id);
    }
    setTool(null);
  };

  // Display scale (display px per page px) for the common
  // drag constants, which are display-pixel based (keim rule
  // 2026-12-19).
  const displayScale = () => {
    const svg = svgRef.current;
    if (!svg || !page) return 1;
    const rect = svg.getBoundingClientRect();
    return rect.width / page.width;
  };

  // The current page view as a transfer (keim 2026-12-23):
  // display scale + screen position of the page origin,
  // read off the transformed SVG box (preserveAspectRatio
  // meet letterboxing inside the fitted box included).
  const captureView = (): PageViewTransfer | undefined => {
    const svg = svgRef.current;
    if (!svg || !page) return undefined;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    const scale = Math.min(rect.width / page.width, rect.height / page.height);
    return {
      scale,
      originX: rect.left + (rect.width - page.width * scale) / 2,
      originY: rect.top + (rect.height - page.height * scale) / 2,
    };
  };

  // --- balloon function (keim 2026-12-30) ----------------
  // Page point from client coordinates, via the captured
  // view (letterboxing included).
  const pagePointAt = (clientX: number, clientY: number) => {
    const view = captureView();
    if (!view || view.scale <= 0) return null;
    return {
      x: (clientX - view.originX) / view.scale,
      y: (clientY - view.originY) / view.scale,
    };
  };
  // A balloon layer as a draw spec (shared properties;
  // extras carry rect / tail / text / offset only).
  const balloonSpecOf = (layer: TextLayer): DrawTextSpec => ({
    variant: layer.variant ?? "balloon",
    params: layer.params,
    rect: layer.rect,
    x: layer.x,
    y: layer.y,
    balloon: layer.balloon,
    extraBalloons: layer.extraBalloons ?? [],
    outline: layer.outline,
  });
  // Spec-space point of a page point for one layer: the
  // placement affine maps rect-local to page, and spec
  // coordinates are rect-local + rect.min.
  const specPointOf = (
    layer: TextLayer,
    pt: { x: number; y: number },
  ): { x: number; y: number } | null => {
    const inv = affineInvert(layer.affine);
    if (!inv) return null;
    const local = affineApply(inv, pt.x, pt.y);
    return { x: local.x + layer.rect.minX, y: local.y + layer.rect.minY };
  };
  // Topmost balloon lobe under a page point, searching
  // panels in reverse paint order and layers top-first.
  // Locked / hidden layers are not operated on (judgment,
  // like the process pane).
  const balloonHitAt = (pt: { x: number; y: number }) => {
    if (!page) return null;
    const ordered = paintOrderPanels(page);
    for (let i = ordered.length - 1; i >= 0; i--) {
      const panel = ordered[i] as PanelGroup;
      if (panel.frame.style === "none") continue;
      for (let j = panel.layers.length - 1; j >= 0; j--) {
        const layer = panel.layers[j] as Layer;
        if (
          layer.kind !== "text" ||
          !layer.visible ||
          layer.locked
        )
          continue;
        const specPt = specPointOf(layer, pt);
        if (!specPt) continue;
        const spec = balloonSpecOf(layer);
        let lobeIndex: number | null = null;
        if (spec.variant === "text") {
          lobeIndex = textItemIndexAt(spec, specPt);
        } else if (spec.balloon) {
          lobeIndex = lobeIndexAt(spec, specPt);
        } else {
          const tbb = textBlockBBox(spec, -1);
          if (specPt.x >= tbb.minX && specPt.x <= tbb.maxX &&
              specPt.y >= tbb.minY && specPt.y <= tbb.maxY)
            lobeIndex = -1;
        }
        if (lobeIndex == null) {
          // Layer-unit selection (keim 2026-12-31): a
          // press inside the layer bbox (e.g. the gap
          // between lobes) still selects / moves the
          // layer; the nearest lobe is the edit target.
          const bb = balloonLayerBBox(spec);
          if (specPt.x >= bb.minX && specPt.x <= bb.maxX &&
              specPt.y >= bb.minY && specPt.y <= bb.maxY) {
            const lobes = balloonLobes(spec);
            lobeIndex = -1;
            let best = Infinity;
            lobes.forEach((lobe, k) => {
              const d = Math.hypot(
                (lobe.rect.minX + lobe.rect.maxX) / 2 - specPt.x,
                (lobe.rect.minY + lobe.rect.maxY) / 2 - specPt.y);
              if (d < best) { best = d; lobeIndex = k - 1; }
            });
          }
        }
        if (lobeIndex != null)
          return { panel, layer, lobeIndex, specPt };
      }
    }
    return null;
  };
  // A lobe rect as a page-space quad (layer affine maps
  // rect-local to page; spec coords are rect-local +
  // rect.min).
  const lobePageQuad = (
    layer: TextLayer,
    rect: DrawBBox,
  ): LayerQuad =>
    [
      { x: rect.minX, y: rect.minY },
      { x: rect.maxX, y: rect.minY },
      { x: rect.maxX, y: rect.maxY },
      { x: rect.minX, y: rect.maxY },
    ].map((c) =>
      affineApply(
        layer.affine,
        c.x - layer.rect.minX,
        c.y - layer.rect.minY,
      ),
    ) as LayerQuad;
  // Green move zone hit (keim 2026-12-30, layer unit
  // 2026-12-31): below the layer bbox bottom edge
  // between the bottom red zones, 40 display px deep.
  // Topmost layer first.
  const balloonMoveHitAt = (pt: { x: number; y: number }) => {
    if (!page) return null;
    const tol = BALLOON_MOVE_HIT_PX / Math.max(displayScale(), 0.01);
    const ordered = paintOrderPanels(page);
    for (let i = ordered.length - 1; i >= 0; i--) {
      const panel = ordered[i] as PanelGroup;
      if (panel.frame.style === "none") continue;
      for (let j = panel.layers.length - 1; j >= 0; j--) {
        const layer = panel.layers[j] as Layer;
        if (
          layer.kind !== "text" ||
          !layer.visible ||
          layer.locked
        )
          continue;
        const spec0 = balloonSpecOf(layer);
        if (balloonMoveHit(
          lobePageQuad(layer, balloonLayerBBox(spec0)), pt, tol)) {
          const specPt = specPointOf(layer, pt);
          if (specPt) return { panel, layer, lobeIndex: -1, specPt };
        }
      }
    }
    return null;
  };
  // Vertex resize grab (keim 2026-12-30, layer unit
  // 2026-12-31): the layer bbox corners, 40 display px
  // outward and 0 inward (red zones). Topmost first,
  // nearest vertex wins.
  const balloonVertexHitAt = (
    pt: { x: number; y: number },
  ): {
    panel: PanelGroup; layer: TextLayer; lobeIndex: number;
    corner: number; specPt: { x: number; y: number }; dist: number;
  } | null => {
    if (!page) return null;
    const tol = VERTEX_OUTWARD_HIT_PX / Math.max(displayScale(), 0.01);
    const ordered = paintOrderPanels(page);
    let best: {
      panel: PanelGroup; layer: TextLayer; lobeIndex: number;
      corner: number; specPt: { x: number; y: number }; dist: number;
    } | null = null;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const panel = ordered[i] as PanelGroup;
      if (panel.frame.style === "none") continue;
      for (let j = panel.layers.length - 1; j >= 0; j--) {
        const layer = panel.layers[j] as Layer;
        if (
          layer.kind !== "text" || !layer.visible || layer.locked
        ) continue;
        const spec = balloonSpecOf(layer);
        const hit = outwardCornerHit(
          lobePageQuad(layer, balloonLayerBBox(spec)), pt, tol, 0);
        if (hit && (!best || hit.dist < best.dist)) {
          const specPt = specPointOf(layer, pt);
          if (specPt)
            best = {
              panel, layer, lobeIndex: -1,
              corner: hit.corner, specPt, dist: hit.dist,
            };
        }
      }
      if (best) break;
    }
    return best;
  };
  // Plain-text rotation grab (keim 2026-12-30): the blue
  // 40 display px square above the top edge midpoint.
  const textRotateHitAt = (pt: { x: number; y: number }) => {
    if (!page) return null;
    const scale = Math.max(displayScale(), 0.01);
    const ordered = paintOrderPanels(page);
    for (let i = ordered.length - 1; i >= 0; i--) {
      const panel = ordered[i] as PanelGroup;
      if (panel.frame.style === "none") continue;
      for (let j = panel.layers.length - 1; j >= 0; j--) {
        const layer = panel.layers[j] as Layer;
        if (
          layer.kind !== "text" ||
          (layer.variant ?? "balloon") !== "text" ||
          !layer.visible || layer.locked
        ) continue;
        const quad = lobePageQuad(
          layer, textBlockBBox(balloonSpecOf(layer), -1));
        const topMid = {
          x: (quad[0]!.x + quad[1]!.x) / 2,
          y: (quad[0]!.y + quad[1]!.y) / 2,
        };
        const vx = quad[3]!.x - quad[0]!.x;
        const vy = quad[3]!.y - quad[0]!.y;
        const len = Math.hypot(vx, vy) || 1;
        const tip = {
          x: topMid.x - (vx / len) * (ROT_HANDLE_DIST_PX / scale),
          y: topMid.y - (vy / len) * (ROT_HANDLE_DIST_PX / scale),
        };
        const tol = DRAG_HIT_HALF_PX / scale;
        if (Math.abs(tip.x - pt.x) <= tol &&
            Math.abs(tip.y - pt.y) <= tol) {
          const specPt = specPointOf(layer, pt);
          if (specPt)
            return { panel, layer, lobeIndex: -1, specPt };
        }
      }
    }
    return null;
  };
  // Write a modified spec back into its layer / panel.
  const applyBalloonSpec = (
    panelId: string,
    layerId: string,
    spec: DrawTextSpec,
    affine?: TextLayer["affine"],
  ) => {
    if (!page) return;
    const panel = page.panels.find((pn) => pn.id === panelId);
    if (!panel) return;
    updatePage(replacePanel(page, {
      ...panel,
      layers: panel.layers.map((l) =>
        l.id === layerId && l.kind === "text"
          ? {
              ...l,
              params: spec.params,
              rect: spec.rect,
              x: spec.x,
              y: spec.y,
              balloon: spec.balloon,
              extraBalloons: spec.extraBalloons ?? [],
              ...(affine ? { affine } : {}),
              contentVersion: l.contentVersion + 1,
            }
          : l),
      contentVersion: panel.contentVersion + 1,
    }));
  };
  // Live drag write (keim 2026-12-31): rebuild from
  // the drag-start page so a cross-panel transfer is
  // atomic with the move / resize. The destination is
  // judged by the layer midpoint, not the drag point
  // (keim 2026-12-31): the topmost panel at the
  // midpoint of the layer bbox in page space. Outside
  // every panel the layer stays in its current panel.
  // A destination at the layer cap keeps the layer in
  // its current panel (judgment).
  const applyDragSpec = (
    drag: NonNullable<typeof balloonDragRef.current>,
    spec: DrawTextSpec,
    affine: TextLayer["affine"] | undefined,
    crossPanel: boolean,
  ) => {
    if (!drag.origLayer || !drag.layerId) return;
    // Every live write rebuilds from the drag-start
    // page, so a plain +1 version is identical on
    // every move and the composite scheduler stops
    // after the first render (keim 2026-12-31:
    // dragging barely updated). Advance versions by
    // the application count instead.
    drag.applyCount = (drag.applyCount ?? 0) + 1;
    const count = drag.applyCount;
    const layer: TextLayer = {
      ...drag.origLayer,
      params: spec.params,
      rect: spec.rect,
      x: spec.x,
      y: spec.y,
      balloon: spec.balloon,
      extraBalloons: spec.extraBalloons ?? [],
      ...(affine ? { affine } : {}),
      contentVersion: drag.origLayer.contentVersion + count,
    };
    // Layer midpoint in page space: the center of the
    // layer bbox quad (all lobes + tails; the text
    // block for plain text), through the placement
    // affine so rotation is followed.
    const quad = lobePageQuad(layer, balloonLayerBBox(spec));
    const midpoint = {
      x: (quad[0]!.x + quad[2]!.x) / 2,
      y: (quad[0]!.y + quad[2]!.y) / 2,
    };
    const dest = crossPanel
      ? panelAtPoint(drag.origPage, midpoint.x, midpoint.y)?.id ??
        drag.currentPanelId
      : drag.currentPanelId;
    const movedPage =
      moveLayerToPanel(drag.origPage, drag.panelId, layer, dest) ??
      moveLayerToPanel(
        drag.origPage, drag.panelId, layer, drag.currentPanelId);
    if (!movedPage) return;
    const nextPage: MangaPage = {
      ...movedPage,
      panels: movedPage.panels.map((pn) => {
        const orig = drag.origPage.panels.find((o) => o.id === pn.id);
        return orig && pn.contentVersion !== orig.contentVersion
          ? { ...pn, contentVersion: orig.contentVersion + count }
          : pn;
      }),
    };
    const landed = nextPage.panels.some(
      (pn) => pn.id === dest &&
        pn.layers.some((l) => l.id === layer.id))
      ? dest
      : drag.currentPanelId;
    if (landed !== drag.currentPanelId) {
      drag.currentPanelId = landed;
      setBalloonSelection({
        panelId: landed, layerId: layer.id,
        index: drag.lobeIndex,
      });
      setSelectedPanelId(landed);
    }
    balloonTargetRef.current = {
      panelId: drag.currentPanelId, layerId: layer.id,
    };
    updatePage(nextPage);
  };
  const openBalloonText = (
    panelId: string,
    layer: TextLayer,
    lobeIndex: number,
  ) => {
    const spec = balloonSpecOf(layer);
    const lobe = balloonLobes(spec)[lobeIndex + 1];
    balloonTargetRef.current = { panelId, layerId: layer.id };
    setBalloonSelection({ panelId, layerId: layer.id, index: lobeIndex });
    setBalloonText({
      panelId,
      layerId: layer.id,
      lobeIndex,
      text: spec.variant === "text"
        ? spec.params.text
        : lobe?.text ?? "",
    });
    setBalloonMessage(null);
  };
  const updateBalloonText = (text: string) => {
    if (!page || !balloonText) return;
    setBalloonText({ ...balloonText, text });
    const panel = page.panels.find((pn) => pn.id === balloonText.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === balloonText.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    const next: DrawTextSpec =
      balloonText.lobeIndex < 0 || spec.variant === "text"
        ? { ...spec, params: { ...spec.params, text } }
        : {
              ...spec,
              extraBalloons: (spec.extraBalloons ?? []).map((b, i) =>
                i === balloonText.lobeIndex ? { ...b, text } : b),
            };
    applyBalloonSpec(panel.id, layer.id, next);
  };
  // Tail-tip grab (しっぽ tool): a press within the
  // common 40 display px of a tail apex moves the apex
  // only, like the process pane.
  const balloonTipAt = (pt: { x: number; y: number }) => {
    if (!page) return null;
    const tol = 40 / Math.max(displayScale(), 0.01);
    const ordered = paintOrderPanels(page);
    for (let i = ordered.length - 1; i >= 0; i--) {
      const panel = ordered[i] as PanelGroup;
      if (panel.frame.style === "none") continue;
      for (let j = panel.layers.length - 1; j >= 0; j--) {
        const layer = panel.layers[j] as Layer;
        if (
          layer.kind !== "text" ||
          (layer.variant ?? "balloon") !== "balloon" ||
          !layer.balloon ||
          !layer.visible ||
          layer.locked
        )
          continue;
        const specPt = specPointOf(layer, pt);
        if (!specPt) continue;
        const lobes = balloonLobes(balloonSpecOf(layer));
        for (let k = lobes.length - 1; k >= 0; k--) {
          const tail = lobes[k]?.tail;
          if (
            tail &&
            Math.abs(specPt.x - tail.x) <= tol &&
            Math.abs(specPt.y - tail.y) <= tol
          )
            return { panel, layer, lobeIndex: k - 1, specPt };
        }
      }
    }
    return null;
  };
  // 種類 / サイズ (judgment): the creation defaults, and
  // shared-property changes on the balloon layer last
  // touched in this function when there is one.
  const applyBalloonKind = (shape: BalloonSpec["shape"]) => {
    setBalloonShape(shape);
    setBalloonAdjust(balloonAdjustSettings(shape));
    setBalloonPopup(null);
    const target = balloonTargetRef.current;
    if (!page || !target) return;
    const panel = page.panels.find((pn) => pn.id === target.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === target.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    applyBalloonSpec(panel.id, layer.id, {
      ...spec,
      balloon: {
        shape,
        ...balloonAdjustSettings(shape),
        seed: spec.balloon?.seed ?? newBalloonSeed(),
        tail: spec.balloon?.tail ?? null,
        fill: spec.balloon?.fill ?? lastBalloonSettings().fill,
      },
    });
  };
  const applyBalloonFontSize = (fontSize: number) => {
    setBalloonFontSize(fontSize);
    const last = lastBalloonSettings();
    recordLastBalloonSettings({ ...last, fontSize });
    const target = balloonTargetRef.current;
    if (!page || !target) return;
    const panel = page.panels.find((pn) => pn.id === target.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === target.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    applyBalloonSpec(panel.id, layer.id, {
      ...spec,
      params: { ...spec.params, fontSize },
    });
  };

  const applyBalloonSpacing = (patch: {
    letterSpacing?: number;
    lineHeight?: number;
  }) => {
    if (patch.letterSpacing != null)
      setBalloonLetterSpacing(patch.letterSpacing);
    if (patch.lineHeight != null) setBalloonLineHeight(patch.lineHeight);
    const target = balloonTargetRef.current;
    const panel =
      page && target
        ? page.panels.find((pn) => pn.id === target.panelId)
        : undefined;
    const layer =
      panel && target
        ? (panel.layers.find(
            (l) => l.id === target.layerId && l.kind === "text",
          ) as TextLayer | undefined)
        : undefined;
    // Record into the touched layer's own last-used set
    // (plain text vs balloon), or the balloon set when
    // nothing is touched yet (creation default).
    if (layer?.variant === "text") {
      recordLastTextSettings({ ...lastTextSettings(), ...patch });
    } else {
      recordLastBalloonSettings({ ...lastBalloonSettings(), ...patch });
    }
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    applyBalloonSpec(panel.id, layer.id, {
      ...spec,
      params: { ...spec.params, ...patch },
    });
  };

  const balloonTargetLayer = () => {
    const target = balloonTargetRef.current;
    if (!page || !target) return null;
    const panel = page.panels.find((pn) => pn.id === target.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === target.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    return panel && layer ? { panel, layer } : null;
  };
  const applyBalloonFontFamily = (fontFamily: string) => {
    setBalloonFontFamily(fontFamily);
    setBalloonPopup(null);
    const found = balloonTargetLayer();
    if (found?.layer.variant === "text") {
      recordLastTextSettings({ ...lastTextSettings(), fontFamily });
    } else {
      recordLastBalloonSettings({ ...lastBalloonSettings(), fontFamily });
    }
    if (!found) return;
    const spec = balloonSpecOf(found.layer);
    applyBalloonSpec(found.panel.id, found.layer.id, {
      ...spec,
      params: { ...spec.params, fontFamily },
    });
  };
  const applyBalloonWritingMode = (
    writingMode: "vertical-rl" | "horizontal-tb",
  ) => {
    setBalloonWritingMode(writingMode);
    const found = balloonTargetLayer();
    if (!found) return;
    const spec = balloonSpecOf(found.layer);
    applyBalloonSpec(found.panel.id, found.layer.id, {
      ...spec,
      params: { ...spec.params, writingMode },
    });
  };
  const applyBalloonOutlineWidth = (width: number) => {
    setBalloonOutlineWidth(width);
    const found = balloonTargetLayer();
    if (!found) {
      const last = lastBalloonSettings();
      recordLastBalloonSettings({
        ...last,
        outline: { ...last.outline, enabled: width > 0, width },
      });
      return;
    }
    const outline = {
      ...(found.layer.outline ?? lastBalloonSettings().outline),
      enabled: width > 0,
      width,
    };
    if (found.layer.variant === "text") {
      recordLastTextSettings({ ...lastTextSettings(), outline });
    } else {
      recordLastBalloonSettings({ ...lastBalloonSettings(), outline });
    }
    updatePage(replacePanel(page!, {
      ...found.panel,
      layers: found.panel.layers.map((l) =>
        l.id === found.layer.id
          ? { ...l, outline, contentVersion: l.contentVersion + 1 }
          : l),
      contentVersion: found.panel.contentVersion + 1,
    }));
  };

  const applyBalloonAdjust = (patch: Partial<typeof balloonAdjust>) => {
    const next = { ...balloonAdjust, ...patch };
    setBalloonAdjust(next);
    recordBalloonAdjustSettings(balloonShape, next);
    const target = balloonTargetRef.current;
    if (!page || !target) return;
    const panel = page.panels.find((pn) => pn.id === target.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === target.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    if (!spec.balloon) return;
    applyBalloonSpec(panel.id, layer.id, {
      ...spec,
      balloon: { ...spec.balloon, ...next },
    });
  };

  const applyBalloonSeedRandom = () => {
    const seed = newBalloonSeed();
    setBalloonSeed(seed);
    const target = balloonTargetRef.current;
    if (!page || !target) return;
    const panel = page.panels.find((pn) => pn.id === target.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === target.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer) return;
    const spec = balloonSpecOf(layer);
    if (!spec.balloon) return;
    applyBalloonSpec(panel.id, layer.id, {
      ...spec,
      balloon: { ...spec.balloon, seed },
    });
  };

  // Delete the selected layer (keim 2026-12-30 delete
  // cell; layer unit 2026-12-31): the whole balloon /
  // text layer goes, selection cleared.
  const deleteSelectedBalloon = () => {
    if (!page || !balloonSelection) return;
    const panel = page.panels.find(
      (pn) => pn.id === balloonSelection.panelId);
    const layer = panel?.layers.find(
      (l) => l.id === balloonSelection.layerId && l.kind === "text",
    ) as TextLayer | undefined;
    if (!panel || !layer || layer.locked) return;
    updatePage(replacePanel(page, {
      ...panel,
      layers: panel.layers.filter((l) => l.id !== layer.id),
      contentVersion: panel.contentVersion + 1,
    }));
    if (balloonTargetRef.current?.layerId === layer.id)
      balloonTargetRef.current = null;
    setBalloonSelection(null);
    setBalloonText(null);
  };

  // Panel long-press (keim 2026-12-23; also in the
  // balloon function 2026-12-31): 500ms held still on
  // a panel opens that panel frame's process edit.
  const startPanelLongPress = (
    panel: PanelGroup, pointerId: number,
    clientX: number, clientY: number,
  ) => {
    // Long-press opens the panel's process edit at the
    // same position and magnification (keim 2026-12-23).
    // A move drag starting first (past the arm distance)
    // or a pinch cancels it in onPointerMove /
    // cancelDragForPinch.
    clearLongPress();
    
    longPressRef.current = {
      pointerId,
      startX: clientX,
      startY: clientY,
      timer: window.setTimeout(() => {
        if (longPressRef.current?.pointerId !== pointerId) return;
        const pressX = longPressRef.current.startX;
        const pressY = longPressRef.current.startY;
        longPressRef.current = null;
        if (!activePointersRef.current.has(pointerId)) return;
        const currentDoc = docRef.current;
        if (!currentDoc) return;
        dragRef.current = null;
        balloonDragRef.current = null;
        setBalloonDragRect(null);
        // The finger is still down when the process pane
        // replaces this pane (keim 2026-12-30): without
        // suppression the browser's own long-press
        // defaults (context menu / callout / selection /
        // drag) fire on the new pane, and the release
        // click can hit whatever is under the finger.
        // Swallow them at window capture until the
        // pointer is released and its click consumed.
        const suppress = (ev: Event) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        const cleanup = () => {
          window.removeEventListener("contextmenu", suppress, true);
          window.removeEventListener("selectstart", suppress, true);
          window.removeEventListener("dragstart", suppress, true);
          window.removeEventListener("click", onClick, true);
          window.removeEventListener("pointerup", onRelease, true);
          window.removeEventListener("pointercancel", onRelease, true);
        };
        const onClick = (ev: Event) => {
          // Only the release click at the long-press
          // point is swallowed; a deliberate tap
          // elsewhere (e.g. the back button) passes.
          const me = ev as MouseEvent;
          const near =
            Math.hypot(me.clientX - pressX, me.clientY - pressY) <=
              DRAG_HIT_HALF_PX * 2;
          if (near) suppress(ev);
          cleanup();
        };
        const onRelease = () => {
          // The click follows the release; keep the
          // suppressors until it is consumed, with a
          // timeout so they never linger.
          window.setTimeout(cleanup, 50);
        };
        window.addEventListener("contextmenu", suppress, true);
        window.addEventListener("selectstart", suppress, true);
        window.addEventListener("dragstart", suppress, true);
        window.addEventListener("click", onClick, true);
        window.addEventListener("pointerup", onRelease, true);
        window.addEventListener("pointercancel", onRelease, true);
        flushPendingSave();
        props.onEditPanel(currentDoc, panel, captureView());
      }, 500),
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.add(e.pointerId);
    zoom.handlers.onPointerDown(e);
    // Second finger: pinch takes over (drag already cancelled
    // and reverted via onPinchStart); never start a panel drag.
    if (activePointersRef.current.size > 1) {
      return;
    }
    if (!page) return;
    if (tool === "balloon") {
      // Balloon function (keim 2026-12-30, layer unit
      // 2026-12-31): drags operate balloon / text
      // layers / create one in the pointerdown panel;
      // pinch still zooms. New creation is フキダシ mode
      // only, and drag-only (a tap creates nothing).
      // A panel long-press opens that panel frame's
      // process edit, like the other functions.
      const pt = pagePointAt(e.clientX, e.clientY);
      if (!pt) return;
      // The guideline point is always draggable (keim
      // 2026-12-31, button deleted): press within the
      // common 40 display px square around it.
      const guideTol =
        DRAG_HIT_HALF_PX / Math.max(displayScale(), 0.01);
      if (Math.abs(pt.x - guidelinePoint.x) <= guideTol &&
          Math.abs(pt.y - guidelinePoint.y) <= guideTol) {
        balloonDragRef.current = {
          wasSelected: false,
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPage: pt,
          origPage: page,
          shiftY: 0,
          armed: true,
          kind: "guideline",
          panelId: "",
          currentPanelId: "",
          guidelineStart: guidelinePoint,
          layerId: null,
          lobeIndex: -1,
          startSpec: null,
          origLayer: null,
        };
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Synthetic / already-released pointer.
        }
        return;
      }
      const hit = balloonHitAt(pt);
      const longPanel = panelAtPoint(page, pt.x, pt.y) ?? hit?.panel;
      if (longPanel)
        startPanelLongPress(longPanel, e.pointerId, e.clientX, e.clientY);
      const wasSelected = !!hit && !!balloonSelection &&
        balloonSelection.panelId === hit.panel.id &&
        balloonSelection.layerId === hit.layer.id;
      if (hit) {
        setBalloonSelection({
          panelId: hit.panel.id, layerId: hit.layer.id,
          index: hit.lobeIndex,
        });
        balloonTargetRef.current = {
          panelId: hit.panel.id, layerId: hit.layer.id,
        };
        setSelectedPanelId(hit.panel.id);
      }
      const base = {
        wasSelected,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPage: pt,
        origPage: page,
        shiftY: 0,
        armed: false,
        currentPanelId: hit?.panel.id ?? "",
      };
      if (balloonTool === "balloon") {
        // Vertex (red) resizes the layer, blue square
        // rotates plain text, green zone and inside
        // drag move the whole layer (keim 2026-12-31).
        const vertexHit = balloonVertexHitAt(pt);
        const vertexCorner = vertexHit?.corner;
        const rotateHit = vertexHit ? null : textRotateHitAt(pt);
        const zoneHit = vertexHit ?? rotateHit;
        if (zoneHit) {
          setBalloonSelection({
            panelId: zoneHit.panel.id, layerId: zoneHit.layer.id,
            index: hit?.layer.id === zoneHit.layer.id
              ? hit.lobeIndex : zoneHit.lobeIndex,
          });
          balloonTargetRef.current = {
            panelId: zoneHit.panel.id, layerId: zoneHit.layer.id,
          };
          setSelectedPanelId(zoneHit.panel.id);
          balloonDragRef.current = {
            ...base, wasSelected: false,
            kind: vertexHit ? "vertex" : "rotate",
            corner: vertexCorner,
            panelId: zoneHit.panel.id,
            currentPanelId: zoneHit.panel.id,
            layerId: zoneHit.layer.id,
            lobeIndex: hit?.layer.id === zoneHit.layer.id
              ? hit.lobeIndex : zoneHit.lobeIndex,
            startSpec: zoneHit.specPt, origLayer: zoneHit.layer,
          };
        } else if (balloonMoveHitAt(pt)) {
          const moveHit = balloonMoveHitAt(pt)!;
          setBalloonSelection({
            panelId: moveHit.panel.id, layerId: moveHit.layer.id,
            index: hit?.layer.id === moveHit.layer.id
              ? hit.lobeIndex : moveHit.lobeIndex,
          });
          balloonTargetRef.current = {
            panelId: moveHit.panel.id, layerId: moveHit.layer.id,
          };
          setSelectedPanelId(moveHit.panel.id);
          balloonDragRef.current = {
            ...base, wasSelected: false,
            kind: (moveHit.layer.variant ?? "balloon") === "text"
              ? "textItem" : "move",
            panelId: moveHit.panel.id,
            currentPanelId: moveHit.panel.id,
            layerId: moveHit.layer.id,
            lobeIndex: hit?.layer.id === moveHit.layer.id
              ? hit.lobeIndex : moveHit.lobeIndex,
            startSpec: moveHit.specPt, origLayer: moveHit.layer,
          };
        } else if (hit) {
          balloonDragRef.current = {
            ...base,
            kind: (hit.layer.variant ?? "balloon") === "text"
              ? "textItem" : "move",
            panelId: hit.panel.id,
            currentPanelId: hit.panel.id,
            layerId: hit.layer.id, lobeIndex: hit.lobeIndex,
            startSpec: hit.specPt, origLayer: hit.layer,
          };
        } else {
          const panel = panelAtPoint(page, pt.x, pt.y);
          if (!panel) {
            setBalloonMessage("コマの中をドラッグしてください。");
            return;
          }
          balloonDragRef.current = {
            ...base, kind: "create", panelId: panel.id,
            currentPanelId: panel.id,
            layerId: null, lobeIndex: -1,
            startSpec: null, origLayer: null,
          };
        }
      } else {
        const tip = balloonTipAt(pt);
        const target = tip ?? hit;
        if (!target) return;
        if (tip) {
          setBalloonSelection({
            panelId: tip.panel.id, layerId: tip.layer.id,
            index: tip.lobeIndex,
          });
          balloonTargetRef.current = {
            panelId: tip.panel.id, layerId: tip.layer.id,
          };
          setSelectedPanelId(tip.panel.id);
        }
        balloonDragRef.current = {
          ...base,
          kind: tip ? "tailTip"
            : (target.layer.variant ?? "balloon") === "text" ||
              !target.layer.balloon ? "tap" : "tail",
          panelId: target.panel.id,
          currentPanelId: target.panel.id,
          layerId: target.layer.id,
          lobeIndex: target.lobeIndex, startSpec: target.specPt,
          origLayer: target.layer,
        };
      }
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic / already-released pointer.
      }
      return;
    }
    const target = e.target as Element;
    const vertexAttr = target.getAttribute("data-manga-vertex");
    const edgeAttr = target.getAttribute("data-manga-edge");
    const panelAttr = target.getAttribute("data-manga-panel");
    const badgeAttr = target.getAttribute("data-manga-badge-hit");
    const splitLineAttr = target.getAttribute("data-manga-split-line");
    const splitRotateAttr = target.getAttribute("data-manga-split-rotate");
    if (badgeAttr) {
      // Number badge tap selects the panel (keim
      // 2026-12-23): the only selection route for hidden
      // panels, which have no panel tap判定 of their own.
      clearLongPress();
      dragRef.current = null;
      setSelectedPanelId(badgeAttr);
      return;
    }
    if (splitLineAttr || splitRotateAttr) {
      const nodeId = (splitLineAttr ?? splitRotateAttr) as string;
      const line = computeSplitTree(page).lines.find(
        (l) => l.nodeId === nodeId,
      );
      if (!line) return;
      setSelectedSplitId(nodeId);
      const bb = frameBBox({ points: line.parent, style: "normal" });
      dragRef.current = {
        pointerId: e.pointerId,
        kind: splitRotateAttr ? "splitRotate" : "splitLine",
        panelId: selectedPanelId ?? "",
        index: 0,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origPanel: selectedPanel ?? (page.panels[0] as PanelGroup),
        armed: false,
        splitNodeId: nodeId,
        origPage: page,
        splitDir: line.dir,
        origRatio: line.ratio,
        splitCenter: line.center,
        splitExtent:
          line.dir === "vertical" ? bb.maxX - bb.minX : bb.maxY - bb.minY,
        splitHandleVec: (() => {
          const rad = (line.angle * Math.PI) / 180;
          const dist = ROT_HANDLE_DIST_PX / Math.max(displayScale(), 0.01);
          return line.dir === "vertical"
            ? { x: -Math.sin(rad) * dist, y: Math.cos(rad) * dist }
            : { x: Math.cos(rad) * dist, y: Math.sin(rad) * dist };
        })(),
      };
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic / already-released pointer.
      }
      return;
    }
    if (vertexAttr != null || edgeAttr != null) {
      if (!selectedPanel) return;
      dragRef.current = {
        pointerId: e.pointerId,
        kind: vertexAttr != null ? "vertex" : "edge",
        panelId: selectedPanel.id,
        index: Number(vertexAttr ?? edgeAttr ?? 0),
        startClientX: e.clientX,
        startClientY: e.clientY,
        origPanel: selectedPanel,
        armed: true,
      };
    } else if (panelAttr) {
      const panel = page.panels.find((p) => p.id === panelAttr);
      if (!panel) return;
      setSelectedPanelId(panel.id);
      startPanelLongPress(panel, e.pointerId, e.clientX, e.clientY);
      // Split-tree leaves are placed by the tree: selecting
      // only, no move drag (keim 2026-12-22).
      if (isTreePanel(page, panel.id)) return;
      dragRef.current = {
        pointerId: e.pointerId,
        kind: "move",
        panelId: panel.id,
        index: 0,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origPanel: panel,
        armed: false,
      };
    } else {
      // Outside panels and drag points: no selection
      // (keim 2026-12-23).
      clearLongPress();
      dragRef.current = null;
      clearSelection();
      return;
    }
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic / already-released pointer.
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    zoom.handlers.onPointerMove(e);
    const balloonDrag = balloonDragRef.current;
    if (balloonDrag && balloonDrag.pointerId === e.pointerId) {
      if (
        !balloonDrag.armed &&
        Math.hypot(
          e.clientX - balloonDrag.startClientX,
          e.clientY - balloonDrag.startClientY,
        ) >= DRAG_ARM_PX
      )
        balloonDrag.armed = true;
      if (balloonDrag.armed && activePointersRef.current.size <= 1) {
        const pt = pagePointAt(e.clientX, e.clientY);
        if (pt) {
          if (balloonDrag.kind === "guideline") {
            const g0 = balloonDrag.guidelineStart ?? pt;
            // Drag range is inside the manga page
            // (keim 2027-01-01).
            setGuidelinePoint({
              x: Math.min(
                balloonDrag.origPage.width,
                Math.max(0, g0.x + pt.x - balloonDrag.startPage.x),
              ),
              y: Math.min(
                balloonDrag.origPage.height,
                Math.max(0, g0.y + pt.y - balloonDrag.startPage.y),
              ),
            });
          } else if (balloonDrag.kind === "create") {
            setBalloonDragRect({
              minX: Math.min(balloonDrag.startPage.x, pt.x),
              minY: Math.min(balloonDrag.startPage.y, pt.y),
              maxX: Math.max(balloonDrag.startPage.x, pt.x),
              maxY: Math.max(balloonDrag.startPage.y, pt.y),
            });
          } else if (balloonDrag.origLayer && balloonDrag.startSpec) {
            const orig = balloonDrag.origLayer;
            const spec = balloonSpecOf(orig);
            const cur = specPointOf(orig, pt);
            if (cur) {
              const dx = cur.x - balloonDrag.startSpec.x;
              const dy = cur.y - balloonDrag.startSpec.y;
              const lobe =
                balloonLobes(spec)[balloonDrag.lobeIndex + 1];
              let next: DrawTextSpec | null = null;
              let nextAffine: TextLayer["affine"] | undefined;
              if (balloonDrag.kind === "vertex" &&
                  balloonDrag.corner != null) {
                if (spec.variant === "text") {
                  // Vertex scale changes the font size
                  // itself, opposite corner fixed in page
                  // space (keim 2026-12-30).
                  const quad = lobePageQuad(
                    orig, textBlockBBox(spec, -1));
                  const opp = quad[(balloonDrag.corner + 2) % 4]!;
                  const d0 = Math.hypot(
                    balloonDrag.startPage.x - opp.x,
                    balloonDrag.startPage.y - opp.y) || 1;
                  const d1 = Math.hypot(pt.x - opp.x, pt.y - opp.y);
                  // 2px steps; the panel value follows
                  // the drag live (keim 2026-12-31).
                  const fontSize = steppedTextFontSize(
                    spec.params.fontSize * d1 / d0);
                  setBalloonFontSize(fontSize);
                  next = {
                    ...spec,
                    params: { ...spec.params, fontSize },
                  };
                  const rect = textBlockBBox(next, -1);
                  next = { ...next, rect };
                  const oppSpec = [
                    { x: rect.minX, y: rect.minY },
                    { x: rect.maxX, y: rect.minY },
                    { x: rect.maxX, y: rect.maxY },
                    { x: rect.minX, y: rect.maxY },
                  ][(balloonDrag.corner + 2) % 4]!;
                  const lx = oppSpec.x - rect.minX;
                  const ly = oppSpec.y - rect.minY;
                  nextAffine = {
                    ...orig.affine,
                    e: opp.x - (orig.affine.a * lx + orig.affine.c * ly),
                    f: opp.y - (orig.affine.b * lx + orig.affine.d * ly),
                  };
                } else {
                  next = balloonLayerResized(
                    spec, balloonDrag.corner, cur);
                  // The placement affine maps rect-local
                  // to page, so a spec-space shift alone
                  // leaves the layer where it was (keim
                  // 2026-12-31 bug: top / left resize only
                  // changed the size). Re-anchor the
                  // affine so the opposite bbox corner
                  // keeps its page position.
                  const bb = balloonLayerBBox(spec);
                  const opp = [
                    { x: bb.maxX, y: bb.maxY },
                    { x: bb.minX, y: bb.maxY },
                    { x: bb.minX, y: bb.minY },
                    { x: bb.maxX, y: bb.minY },
                  ][balloonDrag.corner]!;
                  const oppPage = affineApply(
                    orig.affine,
                    opp.x - orig.rect.minX,
                    opp.y - orig.rect.minY);
                  const lx = opp.x - next.rect.minX;
                  const ly = opp.y - next.rect.minY;
                  nextAffine = {
                    ...orig.affine,
                    e: oppPage.x -
                      (orig.affine.a * lx + orig.affine.c * ly),
                    f: oppPage.y -
                      (orig.affine.b * lx + orig.affine.d * ly),
                  };
                }
              } else if (balloonDrag.kind === "rotate") {
                const quad = lobePageQuad(
                  orig, textBlockBBox(spec, -1));
                const center = {
                  x: (quad[0]!.x + quad[2]!.x) / 2,
                  y: (quad[0]!.y + quad[2]!.y) / 2,
                };
                const a0 = Math.atan2(
                  balloonDrag.startPage.y - center.y,
                  balloonDrag.startPage.x - center.x);
                const a1 = Math.atan2(pt.y - center.y, pt.x - center.x);
                const base = Math.atan2(orig.affine.b, orig.affine.a);
                const radius = Math.hypot(pt.x - center.x, pt.y - center.y);
                // Detent, not snap (keim 2026-12-31):
                // 45-degree steps plus the other text
                // layers' angles in the same panel.
                const panel0 = balloonDrag.origPage.panels.find(
                  (pn) => pn.id === balloonDrag.panelId);
                const otherAngles = (panel0?.layers ?? [])
                  .filter((l) =>
                    l.kind === "text" &&
                    (l.variant ?? "balloon") === "text" &&
                    l.id !== orig.id)
                  .map((l) =>
                    Math.atan2(
                      (l as TextLayer).affine.b,
                      (l as TextLayer).affine.a));
                const deltaAngle = Math.atan2(
                  Math.sin(a1 - a0), Math.cos(a1 - a0));
                const caught = detentRotationAngle(
                  base + deltaAngle, base, radius,
                  1 / Math.max(displayScale(), 0.01),
                  otherAngles);
                const delta = caught - base;
                const cos = Math.cos(delta);
                const sin = Math.sin(delta);
                const m = orig.affine;
                next = spec;
                nextAffine = {
                  a: cos * m.a - sin * m.b,
                  b: sin * m.a + cos * m.b,
                  c: cos * m.c - sin * m.d,
                  d: sin * m.c + cos * m.d,
                  e: center.x + cos * (m.e - center.x) -
                    sin * (m.f - center.y),
                  f: center.y + sin * (m.e - center.x) +
                    cos * (m.f - center.y),
                };
              } else if (balloonDrag.kind === "textItem") {
                const anchor = textAnchorOf(spec, balloonDrag.lobeIndex);
                // Guideline detent (keim 2026-12-31):
                // the anchor catches on the guideline
                // point's x / y lines in page space.
                const toPage = (a: { x: number; y: number }) =>
                  affineApply(
                    orig.affine,
                    a.x - orig.rect.minX,
                    a.y - orig.rect.minY);
                const rawAnchor = {
                  x: anchor.x + dx, y: anchor.y + dy,
                };
                const caughtPage = detentGuidelinePoint(
                  toPage(rawAnchor),
                  toPage(anchor),
                  guidelinePoint,
                  LETTERING_DETENT_BAND_PX /
                    Math.max(displayScale(), 0.01));
                const inv = affineInvert(orig.affine);
                const caughtSpec = inv
                  ? {
                      x: orig.rect.minX +
                        inv.a * caughtPage.x + inv.c * caughtPage.y + inv.e,
                      y: orig.rect.minY +
                        inv.b * caughtPage.x + inv.d * caughtPage.y + inv.f,
                    }
                  : rawAnchor;
                next = { ...spec, x: Math.round(caughtSpec.x),
                      y: Math.round(caughtSpec.y) };
              } else if (balloonDrag.kind === "move") {
                next = balloonLayerMoved(spec, dx, dy);
                // Same rect-local affine anchoring as
                // the vertex resize: shifting the spec
                // rect alone does not move the layer on
                // the page, so translate the affine by
                // the drag delta in page space.
                nextAffine = {
                  ...orig.affine,
                  e: orig.affine.e +
                    orig.affine.a * dx + orig.affine.c * dy,
                  f: orig.affine.f +
                    orig.affine.b * dx + orig.affine.d * dy,
                };
              } else if (balloonDrag.kind === "tail" && lobe) {
                const tail = tailFromDrag(
                  lobe, balloonDrag.startSpec, cur);
                if (tail) {
                  next =
                    balloonDrag.lobeIndex < 0
                      ? {
                          ...spec,
                          balloon: spec.balloon
                            ? { ...spec.balloon, tail }
                            : null,
                        }
                      : {
                          ...spec,
                          extraBalloons: (spec.extraBalloons ?? []).map(
                            (b, i) =>
                              i === balloonDrag.lobeIndex
                                ? { ...b, tail }
                                : b),
                        };
                }
              } else if (
                balloonDrag.kind === "tailTip" && lobe?.tail
              ) {
                const tail = {
                  ...lobe.tail,
                  x: lobe.tail.x + dx,
                  y: lobe.tail.y + dy,
                };
                next =
                  balloonDrag.lobeIndex < 0
                    ? {
                        ...spec,
                        balloon: spec.balloon
                          ? { ...spec.balloon, tail }
                          : null,
                      }
                    : {
                        ...spec,
                        extraBalloons: (spec.extraBalloons ?? []).map(
                          (b, i) =>
                            i === balloonDrag.lobeIndex
                              ? { ...b, tail }
                              : b),
                      };
              }
              if (next && balloonDrag.layerId) {
                applyDragSpec(
                  balloonDrag, next, nextAffine,
                  balloonDrag.kind === "move" ||
                    balloonDrag.kind === "textItem" ||
                    balloonDrag.kind === "vertex" ||
                    balloonDrag.kind === "rotate");
              }
            }
          }
        }
      }
    }
    const lp = longPressRef.current;
    if (
      lp &&
      lp.pointerId === e.pointerId &&
      Math.hypot(e.clientX - lp.startX, e.clientY - lp.startY) >=
        DRAG_ARM_PX
    ) {
      clearLongPress();
    }
    if (activePointersRef.current.size > 1) return;
    const drag = dragRef.current;
    const currentDoc = docRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !currentDoc) return;
    const currentPage =
      currentDoc.pages.find((pg) => pg.panels.some((pn) => pn.id === drag.panelId)) ??
      currentDoc.pages[0];
    if (!currentPage) return;
    const scale = displayScale();
    const dxDisplay = e.clientX - drag.startClientX;
    const dyDisplay = e.clientY - drag.startClientY;
    if (!drag.armed) {
      if (Math.hypot(dxDisplay, dyDisplay) < DRAG_ARM_PX) return;
      drag.armed = true;
    }
    const dx = dxDisplay / scale;
    const dy = dyDisplay / scale;
    if (
      (drag.kind === "splitLine" || drag.kind === "splitRotate") &&
      drag.splitNodeId &&
      drag.origPage
    ) {
      if (drag.kind === "splitLine") {
        // Parallel move: ratio follows the drag along the
        // split axis, clamped dynamically in the model.
        const along =
          drag.splitDir === "vertical" ? dx : dy;
        const ratio =
          (drag.origRatio ?? 0.5) +
          along / Math.max(1, drag.splitExtent ?? 1);
        updatePage(
          updateSplitNode(currentPage, drag.splitNodeId, { ratio }),
        );
      } else if (drag.splitCenter) {
        // Rotation handle: angle of center->pointer against
        // the split axis, clockwise on screen; snaps to 0.
        const vx = (drag.splitHandleVec?.x ?? 0) + dx;
        const vy = (drag.splitHandleVec?.y ?? 0) + dy;
        const base =
          drag.splitDir === "vertical" ? { x: 0, y: 1 } : { x: 1, y: 0 };
        let angle =
          (Math.atan2(
            base.x * vy - base.y * vx,
            base.x * vx + base.y * vy,
          ) *
            180) /
          Math.PI;
        if (Math.abs(angle) < 2) angle = 0;
        updatePage(
          updateSplitNode(currentPage, drag.splitNodeId, { angle }),
        );
      }
      return;
    }
    const orig = drag.origPanel;
    // Same constant-version trap as the balloon drag:
    // rebuilding from the drag-start panel gives every
    // move version orig+1, so the composite renders
    // once and then sees no change. Advance by count.
    drag.applyCount = (drag.applyCount ?? 0) + 1;
    const dragVersion = orig.contentVersion + drag.applyCount;
    if (drag.kind === "move") {
      updatePage(
        replacePanel(currentPage, {
          ...translatePanel(orig, Math.round(dx), Math.round(dy)),
          contentVersion: dragVersion,
        }),
      );
      return;
    }
    // Frame 8-point editing, same rules as the process pane's
    // panel mask: a vertex never crosses the other vertices'
    // range; edge midpoints move both vertices on one axis;
    // vertex detent snaps to neighbour edge positions within
    // SNAP_PX display px.
    const points = orig.frame.points;
    const clampVertex = (
      i: number,
      nx: number,
      ny: number,
      pts: LayerQuad,
    ) => {
      const left = i === 0 || i === 3;
      const top = i === 0 || i === 1;
      const xs = pts
        .filter((_, k) => (left ? k === 1 || k === 2 : k === 0 || k === 3))
        .map((pt) => pt.x);
      const ys = pts
        .filter((_, k) => (top ? k === 2 || k === 3 : k === 0 || k === 1))
        .map((pt) => pt.y);
      return {
        x: left ? Math.min(nx, Math.min(...xs)) : Math.max(nx, Math.max(...xs)),
        y: top ? Math.min(ny, Math.min(...ys)) : Math.max(ny, Math.max(...ys)),
      };
    };
    let nextPoints: LayerQuad;
    if (drag.kind === "edge") {
      const i = drag.index;
      const j = (i + 1) % 4;
      const vertical = i === 1 || i === 3;
      let d = vertical ? dx : dy;
      // Independent-panel edge drag points snap to the page
      // edges (keim 2026-12-24), within the common SNAP_PX
      // display-px detent.
      const snap = SNAP_PX / scale;
      const midCoord =
        (vertical
          ? (points[i]!.x + points[j]!.x) / 2
          : (points[i]!.y + points[j]!.y) / 2);
      for (const target of vertical
        ? [0, currentPage.width]
        : [0, currentPage.height]) {
        if (Math.abs(midCoord + d - target) <= snap) {
          d = target - midCoord;
        }
      }
      for (const k of [i, j]) {
        const moved = clampVertex(
          k,
          points[k]!.x + (vertical ? d : 0),
          points[k]!.y + (vertical ? 0 : d),
          points,
        );
        const allowed = vertical
          ? moved.x - points[k]!.x
          : moved.y - points[k]!.y;
        if (Math.abs(allowed) < Math.abs(d)) d = allowed;
      }
      nextPoints = points.map((pt, k) =>
        k === i || k === j
          ? {
              x: Math.round(pt.x + (vertical ? d : 0)),
              y: Math.round(pt.y + (vertical ? 0 : d)),
            }
          : pt,
      ) as LayerQuad;
    } else {
      const i = drag.index;
      let nx = points[i]!.x + dx;
      let ny = points[i]!.y + dy;
      const snap = SNAP_PX / scale;
      for (const j of [(i + 1) % 4, (i + 3) % 4]) {
        if (Math.abs(nx - points[j]!.x) <= snap) nx = points[j]!.x;
        if (Math.abs(ny - points[j]!.y) <= snap) ny = points[j]!.y;
      }
      // Vertex drag points also snap to the page edges
      // (keim 2026-12-24).
      for (const target of [0, currentPage.width]) {
        if (Math.abs(nx - target) <= snap) nx = target;
      }
      for (const target of [0, currentPage.height]) {
        if (Math.abs(ny - target) <= snap) ny = target;
      }
      const clamped = clampVertex(i, nx, ny, points);
      nextPoints = points.map((pt, k) =>
        k === i
          ? { x: Math.round(clamped.x), y: Math.round(clamped.y) }
          : pt,
      ) as LayerQuad;
    }
    updatePage(replacePanel(currentPage, {
      ...withFramePoints(orig, nextPoints),
      contentVersion: dragVersion,
    }));
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.type === "pointercancel") zoom.handlers.onPointerCancel(e);
    else zoom.handlers.onPointerUp(e);
    const balloonDrag = balloonDragRef.current;
    if (balloonDrag && balloonDrag.pointerId === e.pointerId) {
      balloonDragRef.current = null;
      setBalloonDragRect(null);
      if (e.type === "pointercancel") {
        if (balloonDrag.armed) updatePage(balloonDrag.origPage);
      } else if (!balloonDrag.armed) {
        // Tap selects one balloon / text (keim
        // 2026-12-30); re-tapping the selected one opens
        // its text input. In the しっぽ tool a re-tap
        // removes the tail instead (judgment, keeping
        // the tail-removal route). A create tap adds
        // nothing (drag-only generation).
        if (balloonDrag.layerId && balloonDrag.origLayer && page &&
            balloonDrag.wasSelected) {
          if (balloonTool === "tail" &&
              (balloonDrag.kind === "tail" ||
               balloonDrag.kind === "tailTip")) {
            const spec = balloonSpecOf(balloonDrag.origLayer);
            const settled = balloonDrag.kind === "tailTip"
              ? balloonTailDropSettled(spec, balloonDrag.lobeIndex)
              : balloonTailRemoved(spec, balloonDrag.lobeIndex);
            if (settled !== spec)
              applyBalloonSpec(
                balloonDrag.panelId, balloonDrag.layerId, settled);
          } else {
            openBalloonText(
              balloonDrag.panelId,
              balloonDrag.origLayer,
              balloonDrag.lobeIndex,
            );
          }
        }
      } else if (
        (balloonDrag.kind === "tail" ||
          balloonDrag.kind === "tailTip") &&
        balloonDrag.layerId && balloonDrag.origLayer && page
      ) {
        // Dropping the tail tip inside the balloon
        // removes the tail (keim 2026-12-30). The live
        // drag already applied the tail; settle from the
        // current layer state.
        const panel = page.panels.find(
          (pn) => pn.id === balloonDrag.panelId);
        const layer = panel?.layers.find(
          (l) => l.id === balloonDrag.layerId && l.kind === "text",
        ) as TextLayer | undefined;
        if (layer) {
          const spec = balloonSpecOf(layer);
          const settled = balloonTailDropSettled(
            spec, balloonDrag.lobeIndex);
          if (settled !== spec)
            applyBalloonSpec(
              balloonDrag.panelId, balloonDrag.layerId, settled);
        }
      } else if (balloonDrag.kind === "create" && page) {
        const pt = pagePointAt(e.clientX, e.clientY);
        const panel = page.panels.find(
          (pn) => pn.id === balloonDrag.panelId);
        if (pt && panel) {
          const placed = createBalloonLayerInPanel(
            panel, balloonDrag.startPage, pt,
            balloonShape, balloonFontSize, undefined,
            {
              ...balloonAdjust,
              seed: balloonSeed,
              fontFamily: balloonFontFamily,
              writingMode: balloonWritingMode,
              letterSpacing: balloonLetterSpacing,
              lineHeight: balloonLineHeight,
              outlineWidth: balloonOutlineWidth,
            });
          if (!placed) {
            setBalloonMessage("レイヤー上限（10枚）に達しています。");
          } else {
            updatePage(replacePanel(page, placed.panel));
            setBalloonSeed(newBalloonSeed());
            setSelectedPanelId(panel.id);
            // A new balloon is blank and selected only;
            // the text input does not open (keim
            // 2026-12-31). Re-tapping the selected
            // balloon opens it.
            balloonTargetRef.current = {
              panelId: panel.id, layerId: placed.layer.id,
            };
            setBalloonSelection({
              panelId: panel.id, layerId: placed.layer.id,
              index: -1,
            });
            setBalloonText(null);
            setBalloonMessage(null);
          }
        }
      }
    }
    if (longPressRef.current?.pointerId === e.pointerId) {
      clearLongPress();
    }
    activePointersRef.current.delete(e.pointerId);
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
    }
  };

  // View handed back from the process pane (keim
  // 2026-12-23): returning via the manga button or the
  // back button reproduces the exact position and
  // magnification the process pane had.
  const initialAppliedRef = useRef(false);
  useEffect(() => {
    if (initialAppliedRef.current || !loaded) return;
    initialAppliedRef.current = true;
    const view = props.initialView;
    if (view && doc && page) {
      const area = zoom.areaRef.current;
      if (area) {
        const rect = area.getBoundingClientRect();
        const fit = Math.min(rect.width / page.width, rect.height / page.height);
        const fittedW = Math.floor(page.width * fit);
        const fittedH = Math.floor(page.height * fit);
        const fitScale = Math.min(
          fittedW / page.width,
          fittedH / page.height,
        );
        if (fitScale > 0) {
          const zoomScale = view.scale / fitScale;
          zoom.applyView({
            scale: zoomScale,
            tx:
              view.originX -
              (rect.left + rect.width / 2) +
              (view.scale * page.width) / 2,
            ty:
              view.originY -
              (rect.top + rect.height / 2) +
              (view.scale * page.height) / 2,
          });
        }
      }
    }
    props.onInitialConsumed?.();
    // Runs once after load; props are the mount-time
    // transfer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, doc, page]);

  const currentDirty = dirty;

  // Whole-page composite JPEGs for an archive page save:
  // display.jpg (max 1280) + thumb.jpg (128), the same
  // shapes the backend derives for a plain image archive.
  const pageCompositeJpegs = async (): Promise<{
    displayBase64?: string;
    thumbBase64?: string;
  }> => {
    if (!doc || !page) return {};
    try {
      const flat = await renderPageExport(doc, page);
      const encode = async (maxPx: number, quality: number) => {
        const scale = Math.min(1, maxPx / Math.max(flat.width, flat.height));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(flat.width * scale));
        c.height = Math.max(1, Math.round(flat.height * scale));
        const ctx = c.getContext("2d");
        if (!ctx) return undefined;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(flat, 0, 0, c.width, c.height);
        const blob = await new Promise<Blob | null>((resolve) =>
          c.toBlob(resolve, "image/jpeg", quality),
        );
        if (!blob) return undefined;
        return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
      };
      return {
        displayBase64: await encode(1280, 0.82),
        thumbBase64: await encode(128, 0.8),
      };
    } catch {
      return {};
    }
  };

  // Archive save (keim 2026-12-28): the capsule サーバ保存
  // button (save icon; red dot = unsaved edits) opens a
  // two-row popup — 上書き保存 / 別名で保存 on top,
  // download name / jpg / png below. 上書き保存 runs
  // immediately, no confirmation (keim 2026-12-28), and
  // is enabled only for a page bound to an archive folder
  // (opened from the archive list, or the page a save-as
  // just created) WITH unsaved edits; unedited and a new
  // page both disable it.
  // 別名で保存 writes a new numbered archive page and
  // then lands on the archive list (keim 2027-01-02);
  // 上書き保存 stays in the pane with a notice. Both
  // clear the edit flag.
  // A multi-page document archives the current page as
  // a new page only and stays unbound.
  // A new manga archive page (keim 2026-12-27) takes the
  // next save index: title = the index, folder id =
  // page-<index>-<random>, archive meta counter=index /
  // seed=0 / sourceKind="page" / sourceId=0 / params={}.
  // Overwrite keeps the existing title / folder / meta.
  const boundArchiveId =
    doc && doc.pages.length === 1 && doc.storage === "page"
      ? doc.id
      : null;
  const saveToArchive = async (mode: "new" | "overwrite") => {
    if (!doc || !page || saveState === "saving") return;
    if (mode === "overwrite" && (!boundArchiveId || !dirty)) return;
    saveModeRef.current = mode;
    flushPendingSave();
    setSaveState("saving");
    setSaveError(null);
    setSaveNotice(null);
    window.clearTimeout(saveNoticeTimerRef.current);
    try {
      const single = doc.pages.length === 1;
      const archiveDoc: MangaDocument =
        mode === "overwrite"
          ? doc
          : (() => {
              const counter = props.nextSaveIndex();
              return {
                ...doc,
                id: `page-${counter}-${Math.random()
                  .toString(36)
                  .slice(2, 8)}`,
                title: String(counter),
                storage: "page" as const,
                pages: [page],
                // A new archive page is a fresh identity
                // (keim 2026-12-27): numbered by the save
                // index, sourceKind "page", seed / sourceId
                // fixed 0, empty params. The source
                // archive's meta does not carry over.
                archive: {
                  counter,
                  seed: 0,
                  sourceKind: "page",
                  sourceId: 0,
                  params: {},
                  createdAt: new Date().toISOString(),
                },
                updatedAt: Date.now(),
              };
            })();
      const result = await savePageToArchive(
        archiveDoc,
        uploadedAssetIdsRef.current,
        {
          ...(await pageCompositeJpegs()),
          overwrite: mode === "overwrite",
        },
      );
      uploadedAssetIdsRef.current = result.uploadedAssetIds;
      if (single) {
        if (mode === "new") {
          persistedJsonRef.current = JSON.stringify(archiveDoc);
          setDoc(archiveDoc);
          if (!downloadNameEdited) {
            setDownloadName(`s-${archiveDoc.title.trim()}`);
          }
        }
        await saveDocumentLocal(archiveDoc, false).catch(() => {});
        await markDocumentServerSaved(
          archiveDoc.id,
          result.uploadedAssetIds,
        ).catch(() => {});
        setDirty(false);
      }
      setSaveState("saved");
      setSaveNotice(
        mode === "overwrite"
          ? "上書き保存しました"
          : "サーバに保存しました",
      );
      window.clearTimeout(saveNoticeTimerRef.current);
      saveNoticeTimerRef.current = window.setTimeout(
        () => setSaveNotice(null),
        5000,
      );
      // Refresh the archive list (keim 2026-12-26): the
      // process-pane archive invalidates archivePages, the
      // manga pane did not, so a manga archive only appeared
      // after some other archive invalidated the query.
      void queryClient.invalidateQueries({ queryKey: ["archivePages"] });
      if (mode === "new") props.onSaveAsDone?.();
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  };

  // 統合登録 (keim 2027-01-02), left of 上書き保存 in
  // the save popup: flatten the current page and register
  // it as a new completed job (same end state as the
  // process pane's 統合登録 — App selects the job and
  // lands on the main pane). The manga document itself
  // is untouched (not archived, edit flag unchanged).
  const registerPageJob = async () => {
    if (!doc || !page || registering) return;
    setRegistering(true);
    setSaveError(null);
    try {
      flushPendingSave();
      const flat = await renderPageExport(doc, page);
      const blob = await new Promise<Blob | null>((resolve) =>
        flat.toBlob(resolve, "image/png"),
      );
      if (!blob) throw new Error("encode failed");
      const res = await api.createEditedJob({
        sourceKind: "page",
        brightness: 0,
        saturation: 0,
        contrast: 0,
        temperature: 0,
        drawing: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
        drawingFull: true,
      });
      if (!res.ok || res.jobId == null) {
        throw new Error(res.error ?? "統合登録に失敗しました。");
      }
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      props.onRegisteredJob?.(res.jobId);
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setRegistering(false);
    }
  };

  const undo = () => {
    const prev = undoStackRef.current.pop();
    if (!prev || !doc) return;
    redoStackRef.current.push(JSON.stringify(doc));
    setDoc(JSON.parse(prev) as MangaDocument);
    clearSelection();
    setHistoryTick((t) => t + 1);
  };
  const redo = () => {
    const next = redoStackRef.current.pop();
    if (!next || !doc) return;
    undoStackRef.current.push(JSON.stringify(doc));
    setDoc(JSON.parse(next) as MangaDocument);
    clearSelection();
    setHistoryTick((t) => t + 1);
  };


  const exportPage = async (format: "png" | "jpg") => {
    if (!doc || !page || exporting) return;
    setExporting(true);
    try {
      const flat = await renderPageExport(doc, page);
      const blob = await new Promise<Blob | null>((resolve) =>
        flat.toBlob(
          resolve,
          format === "jpg" ? "image/jpeg" : "image/png",
          format === "jpg" ? 0.95 : undefined,
        ),
      );
      if (!blob) return;
      const base =
        (downloadName.trim() || `s-${(doc.title || "manga").trim()}`)
          .replace(/[/\\]/g, "_")
          .replace(/\.(png|jpe?g)$/i, "");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${base}.${format}`;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      // Same downloaded-history recording as the process
      // pane download (phase 5 judgment).
      const buf = await blob.arrayBuffer();
      await api
        .recordDownload({
          dataBase64: bytesToBase64(new Uint8Array(buf)),
          fileName: `${base}.${format}`,
        })
        .catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ["downloaded"] });
    } finally {
      setExporting(false);
    }
  };

  const toolbarButton =
    "flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] disabled:opacity-40";
  const scale = page ? displayScale() : 1;
  const handleVisible = 24 / Math.max(scale, 0.01);
  const handleHit = (DRAG_HIT_HALF_PX * 2) / Math.max(scale, 0.01);
  const fittedPageSize =
    page && areaSize && areaSize.w > 0 && areaSize.h > 0
      ? (() => {
          const s = Math.min(areaSize.w / page.width, areaSize.h / page.height);
          return { w: Math.floor(page.width * s), h: Math.floor(page.height * s) };
        })()
      : null;

  // Balloon panel display values (keim 2026-12-31):
  // the selected layer's own font / settings when one
  // is selected, otherwise the creation defaults.
  const selectedBalloonLayer =
    page && balloonSelection
      ? (page.panels
          .find((pn) => pn.id === balloonSelection.panelId)
          ?.layers.find(
            (l) => l.id === balloonSelection.layerId && l.kind === "text",
          ) as TextLayer | undefined)
      : undefined;
  const balloonDisplayFontFamily =
    selectedBalloonLayer?.params.fontFamily ?? balloonFontFamily;
  const balloonDisplayFontSize =
    selectedBalloonLayer?.params.fontSize ?? balloonFontSize;
  const balloonDisplayWritingMode =
    selectedBalloonLayer?.params.writingMode ?? balloonWritingMode;
  const balloonDisplayLetterSpacing =
    selectedBalloonLayer?.params.letterSpacing ?? balloonLetterSpacing;
  const balloonDisplayLineHeight =
    selectedBalloonLayer?.params.lineHeight ?? balloonLineHeight;
  const balloonDisplayOutlineWidth =
    selectedBalloonLayer?.outline?.width ?? balloonOutlineWidth;

  return (
    <section
      aria-label="漫画"
      className="relative grid h-full min-h-0 min-w-0"
      style={{
        gridTemplateRows: "1fr auto auto auto",
        gridTemplateColumns: "minmax(0, 1fr)",
      }}
    >
      {/* Back button: same position and dress as the process
          pane's (keim 2026-12-21) — top-right floating round
          chevron. It lands on the Editor, except while
          editing a page opened from the archive list
          (keim 2026-12-28), when it returns to the archive
          list; unsaved edits ask first there (judgment:
          picking another archive page would replace the
          temporary local slot and drop them). The toolbar
          reserves right padding so nothing runs under it. */}
      <button
        type="button"
        aria-label={props.backToArchive ? "アーカイブ一覧に戻る" : "Editorに戻る"}
        onClick={() => {
          if (
            props.backToArchive &&
            dirty &&
            !window.confirm(
              "未保存の編集があります。アーカイブ一覧に戻りますか？",
            )
          ) {
            return;
          }
          props.onBack();
        }}
        className="absolute right-2 top-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow-lg"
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
      {/* New page: top-left floating round button (page +
          plus), mirror of the back button (keim 2026-12-22).
          Replaces the single temporary local page. */}
      <button
        type="button"
        aria-label="新規ページ"
        onClick={openNewPageModal}
        className="absolute left-2 top-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow-lg"
        style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
      >
        <svg
          width="26"
          height="26"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3h8l4 4v14H6z" />
          <path d="M14 3v4h4" />
          <path d="M12 11v6M9 14h6" />
        </svg>
      </button>
      {saveNotice && (
        <p
          role="status"
          data-manga-save-notice="true"
          className="pointer-events-none absolute left-2 z-20 max-w-[calc(100%-1rem)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
          style={{ top: "calc(3.375rem + 1rem)" }}
        >
          {saveNotice}
        </p>
      )}
      <div
        ref={zoom.areaRef}
        data-manga-zoom-area="true"
        data-manga-zoom-scale={zoom.scale}
        className="relative flex min-h-0 items-center justify-center overflow-hidden bg-[var(--surface-alt)]"
        style={{
          touchAction: "none",
          userSelect: "none",
          WebkitUserSelect: "none",
          WebkitTouchCallout: "none",
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onDoubleClick={zoom.handlers.onDoubleClick}
        onContextMenu={(e) => e.preventDefault()}
      >
        {page ? (
          <svg
            ref={svgRef}
            data-manga-page="true"
            aria-label="漫画ページ"
            viewBox={`0 0 ${page.width} ${page.height}`}
            preserveAspectRatio="xMidYMid meet"
            className="max-h-full max-w-full"
            style={{
              // Box fitted to the page aspect inside the area,
              // so the white ground equals the page size.
              width: fittedPageSize?.w,
              height: fittedPageSize?.h ?? "100%",
              touchAction: "none",
              background: "#ffffff",
              boxShadow: "0 1px 6px rgba(0,0,0,0.25)",
              // Zoom transform, origin at the element center
              // (= area center: the page is centered in the
              // area), matching the process pane's focal math.
              transform: zoom.transform,
              transformOrigin: "center",
            }}
          >
            <rect
              x={0}
              y={0}
              width={page.width}
              height={page.height}
              fill="#ffffff"
            />
            {paintOrderPanels(page).map((panel, panelIndex) => {
              const composite = composites[panel.id];
              const pts = panel.frame.points
                .map((p) => `${p.x},${p.y}`)
                .join(" ");
              const selected = panel.id === selectedPanelId;
              const hidden = panel.frame.style === "none";
              // Hidden panel (keim 2026-12-23): area and
              // layers are kept but nothing is drawn; no
              // tap判定 either, so taps reach the panel
              // below. Selected (via its number badge) it
              // shows a red dashed outline only (judgment),
              // still without tap判定.
              if (hidden && !selected) return null;
              // Drag preview (keim 2026-12-26): the composite
              // stays at its generation rect (picture fixed in
              // page coordinates) and the current frame polygon
              // clips it, so frame / split-line micro-adjustment
              // shows the re-cut live instead of stretching the
              // old picture to the new bbox. A pure frame
              // translation (panel move) shifts the image by
              // the same delta, matching the layer translation.
              const clipId = `manga-panel-clip-${panelIndex}`;
              let shiftX = 0;
              let shiftY = 0;
              if (composite && composite.points.length === 4) {
                const dx =
                  (panel.frame.points[0]?.x ?? 0) -
                  (composite.points[0]?.x ?? 0);
                const dy =
                  (panel.frame.points[0]?.y ?? 0) -
                  (composite.points[0]?.y ?? 0);
                const pureTranslation = panel.frame.points.every(
                  (pt, i) =>
                    Math.abs(pt.x - (composite.points[i]?.x ?? 0) - dx) <
                      0.001 &&
                    Math.abs(pt.y - (composite.points[i]?.y ?? 0) - dy) <
                      0.001,
                );
                if (pureTranslation) {
                  shiftX = dx;
                  shiftY = dy;
                }
              }
              return (
                <g key={panel.id}>
                  {!hidden && composite && (
                    <>
                      <clipPath id={clipId}>
                        <polygon
                          data-manga-composite-clip={panel.id}
                          points={pts}
                        />
                      </clipPath>
                      <image
                        data-manga-composite={panel.id}
                        data-manga-composite-version={composite.version}
                        data-manga-composite-rect={`${composite.rect.minX + shiftX},${composite.rect.minY + shiftY},${composite.rect.w},${composite.rect.h}`}
                        href={composite.url}
                        x={composite.rect.minX + shiftX}
                        y={composite.rect.minY + shiftY}
                        width={composite.rect.w}
                        height={composite.rect.h}
                        preserveAspectRatio="none"
                        clipPath={`url(#${clipId})`}
                        pointerEvents="none"
                      />
                    </>
                  )}
                  <polygon
                    data-manga-panel={hidden ? undefined : panel.id}
                    data-manga-hidden-panel={hidden ? panel.id : undefined}
                    data-manga-draw-layer={drawLayerOf(page, panel)}
                    data-manga-selected={selected ? "true" : "false"}
                    points={pts}
                    fill={
                      hidden
                        ? "transparent"
                        : composite
                          ? "transparent"
                          : "rgba(128,128,128,0.08)"
                    }
                    stroke={
                      selected
                        ? "#ff0000"
                        : panel.frame.style === "frameless"
                          ? "transparent"
                          : "#000000"
                    }
                    strokeWidth={
                      selected
                        ? Math.max(frameWidthOf(page, panel) * 2, 2)
                        : frameWidthOf(page, panel)
                    }
                    strokeDasharray={
                      hidden
                        ? `${12 / Math.max(scale, 0.01)} ${8 / Math.max(scale, 0.01)}`
                        : undefined
                    }
                    pointerEvents={hidden ? "none" : undefined}
                  />
                </g>
              );
            })}
            {tool === "balloon" && (
              <g pointerEvents="none" data-manga-guideline="true">
                <line
                  x1={guidelinePoint.x} y1={0}
                  x2={guidelinePoint.x} y2={page.height}
                  stroke="rgba(0,0,0,0.5)"
                  strokeWidth={2 / Math.max(scale, 0.01)}
                  strokeDasharray={`${6 / Math.max(scale, 0.01)} ${6 / Math.max(scale, 0.01)}`}
                />
                <line
                  x1={0} y1={guidelinePoint.y}
                  x2={page.width} y2={guidelinePoint.y}
                  stroke="rgba(0,0,0,0.5)"
                  strokeWidth={2 / Math.max(scale, 0.01)}
                  strokeDasharray={`${6 / Math.max(scale, 0.01)} ${6 / Math.max(scale, 0.01)}`}
                />
                <rect
                  data-manga-guideline-point="true"
                  x={guidelinePoint.x - 6 / Math.max(scale, 0.01)}
                  y={guidelinePoint.y - 6 / Math.max(scale, 0.01)}
                  width={12 / Math.max(scale, 0.01)}
                  height={12 / Math.max(scale, 0.01)}
                  fill="none"
                  stroke="rgba(0,0,0,0.5)"
                  strokeWidth={2 / Math.max(scale, 0.01)}
                />
              </g>
            )}
            {balloonDragRect && (
              <rect
                data-manga-balloon-drag-rect="true"
                x={balloonDragRect.minX}
                y={balloonDragRect.minY}
                width={Math.max(0, balloonDragRect.maxX - balloonDragRect.minX)}
                height={Math.max(0, balloonDragRect.maxY - balloonDragRect.minY)}
                fill="rgba(255,0,0,0.12)"
                stroke="#ff0000"
                strokeWidth={2 / Math.max(scale, 0.01)}
                strokeDasharray={`${8 / Math.max(scale, 0.01)} ${6 / Math.max(scale, 0.01)}`}
                pointerEvents="none"
              />
            )}
            {/* Selected balloon / text layer (keim
                2026-12-30, layer unit 2026-12-31): 1px
                dashed frame around the layer bbox + red
                vertex zones (outer 40 / inner 0) and the
                green move zone below the bottom edge.
                Plain text also shows the blue rotation
                square. */}
            {tool === "balloon" && balloonSelection && (() => {
              const panel = page.panels.find(
                (pn) => pn.id === balloonSelection.panelId);
              const layer = panel?.layers.find(
                (l) => l.id === balloonSelection.layerId &&
                  l.kind === "text") as TextLayer | undefined;
              if (!panel || !layer || !layer.visible) return null;
              const spec = balloonSpecOf(layer);
              const isBalloon = spec.variant !== "text" && !!spec.balloon;
              const lobes = isBalloon ? balloonLobes(spec) : [];
              const lobe = isBalloon
                ? lobes[Math.min(Math.max(0, balloonSelection.index + 1),
                    lobes.length - 1)] : undefined;
              const rect = balloonLayerBBox(spec);
              const quad = lobePageQuad(layer, rect);
              const ptsOf = (pts: { x: number; y: number }[]) =>
                pts.map((c) => `${c.x},${c.y}`).join(" ");
              const tol = VERTEX_OUTWARD_HIT_PX / Math.max(scale, 0.01);
              const blue = 40 / Math.max(scale, 0.01);
              const tailPt = lobe
                ? lobePageQuad(layer, {
                    minX: (lobe.tail?.x ?? (lobe.rect.minX + lobe.rect.maxX) / 2),
                    minY: (lobe.tail?.y ?? (lobe.rect.minY + lobe.rect.maxY) / 2),
                    maxX: (lobe.tail?.x ?? (lobe.rect.minX + lobe.rect.maxX) / 2),
                    maxY: (lobe.tail?.y ?? (lobe.rect.minY + lobe.rect.maxY) / 2),
                  })[0]!
                : null;
              const isText = spec.variant === "text";
              const rotTip = (() => {
                const topMid = {
                  x: (quad[0]!.x + quad[1]!.x) / 2,
                  y: (quad[0]!.y + quad[1]!.y) / 2,
                };
                const vx = quad[3]!.x - quad[0]!.x;
                const vy = quad[3]!.y - quad[0]!.y;
                const len = Math.hypot(vx, vy) || 1;
                const dist = ROT_HANDLE_DIST_PX / Math.max(scale, 0.01);
                return {
                  x: topMid.x - (vx / len) * dist,
                  y: topMid.y - (vy / len) * dist,
                };
              })();
              return (
                <g pointerEvents="none">
                  <polygon
                    data-manga-balloon-selection="true"
                    points={ptsOf(quad)}
                    fill="none"
                    stroke="#000000"
                    strokeWidth={1 / Math.max(scale, 0.01)}
                    strokeDasharray={`${4 / Math.max(scale, 0.01)} ${4 / Math.max(scale, 0.01)}`}
                  />
                  {balloonTool === "balloon" && (
                    <>
                      {[0, 1, 2, 3].map((corner) => (
                        <polygon
                          key={corner}
                          data-manga-balloon-vertex-zone="true"
                          data-manga-text-vertex-zone={isText ? "true" : undefined}
                          points={ptsOf(outwardCornerHitZone(
                            quad, corner, tol,
                            VERTEX_INWARD_HIT_PX / Math.max(scale, 0.01)))}
                          fill="rgba(220,38,38,0.18)"
                          stroke="rgba(220,38,38,0.9)"
                          strokeWidth={1 / Math.max(scale, 0.01)}
                        />
                      ))}
                      <polygon
                        data-manga-balloon-move-zone="true"
                        data-manga-text-move-zone={isText ? "true" : undefined}
                        points={ptsOf(balloonMoveHitZone(
                          quad,
                          BALLOON_MOVE_HIT_PX / Math.max(scale, 0.01)))}
                        fill="rgba(22,163,74,0.18)"
                        stroke="rgba(22,163,74,0.9)"
                        strokeWidth={1 / Math.max(scale, 0.01)}
                      />
                    </>
                  )}
                  {isText && balloonTool === "balloon" && (
                    <rect
                      data-manga-text-rotate-zone="true"
                      x={rotTip.x - blue / 2}
                      y={rotTip.y - blue / 2}
                      width={blue}
                      height={blue}
                      fill="rgba(37,99,235,0.18)"
                      stroke="rgba(37,99,235,0.95)"
                      strokeWidth={1 / Math.max(scale, 0.01)}
                    />
                  )}
                  {isBalloon && balloonTool === "tail" && tailPt && (
                    <rect
                      data-manga-balloon-tail-zone="true"
                      x={tailPt.x - blue / 2}
                      y={tailPt.y - blue / 2}
                      width={blue}
                      height={blue}
                      fill="rgba(37,99,235,0.18)"
                      stroke="rgba(37,99,235,0.95)"
                      strokeWidth={1 / Math.max(scale, 0.01)}
                    />
                  )}
                </g>
              );
            })()}
            {page.pageLayers.map((layer) =>
              layer.kind === "text" && layer.visible ? (
                <text
                  key={layer.id}
                  x={affineApply(layer.affine, (layer.rect.maxX - layer.rect.minX) / 2, (layer.rect.maxY - layer.rect.minY) / 2).x}
                  y={affineApply(layer.affine, (layer.rect.maxX - layer.rect.minX) / 2, (layer.rect.maxY - layer.rect.minY) / 2).y}
                  fontSize={layer.params.fontSize}
                  fill={layer.params.color}
                  textAnchor="middle"
                  pointerEvents="none"
                >
                  {layer.params.text}
                </text>
              ) : null,
            )}
            {/* Reading-order badges (keim 2026-12-22):
                split-tree leaves numbered by traversal.
                Hidden panels keep only this badge, and its
                tap is their selection route (keim
                2026-12-23); the hit circle follows the
                common 40 display px drag rule. Hidden free
                panels have no reading order, so they show a
                非 badge instead (judgment). */}
            {[
              ...(page.splitTree
                ? computeSplitTree(page).leaves.map(
                    ({ leaf, points, order }) => ({
                      panelId: leaf.panelId,
                      points,
                      label: String(order),
                      orderBadge: true,
                    }),
                  )
                : []),
              ...page.panels
                .filter(
                  (panel) =>
                    panel.frame.style === "none" &&
                    !isTreePanel(page, panel.id),
                )
                .map((panel) => ({
                  panelId: panel.id,
                  points: panel.frame.points,
                  label: "非",
                  orderBadge: false,
                })),
            ].map(({ panelId, points, label, orderBadge }) => {
              // Relative to the top-right vertex (not the
              // bbox corner), 0.6x the former size
              // (keim 2026-12-22).
              const tr = points[1] as { x: number; y: number };
              const r = (13 * 0.6) / Math.max(scale, 0.01);
              const cx = tr.x - r - 4 / Math.max(scale, 0.01);
              const cy = tr.y + r + 4 / Math.max(scale, 0.01);
              const badgeSelected = panelId === selectedPanelId;
              return (
                <g key={panelId}>
                  <circle
                    data-manga-order-badge={
                      orderBadge ? panelId : undefined
                    }
                    data-manga-hidden-badge={
                      orderBadge ? undefined : panelId
                    }
                    cx={cx}
                    cy={cy}
                    r={r}
                    fill={
                      badgeSelected
                        ? "rgba(255,0,0,0.85)"
                        : "rgba(0,0,0,0.65)"
                    }
                    pointerEvents="none"
                  />
                  <text
                    data-manga-order={orderBadge ? panelId : undefined}
                    x={cx}
                    y={cy}
                    fontSize={(15 * 0.6) / Math.max(scale, 0.01)}
                    fill="#ffffff"
                    textAnchor="middle"
                    dominantBaseline="central"
                    pointerEvents="none"
                  >
                    {label}
                  </text>
                  <circle
                    data-manga-badge-hit={panelId}
                    cx={cx}
                    cy={cy}
                    r={handleHit / 2}
                    fill="transparent"
                  />
                </g>
              );
            })}
            {/* Split-line editing (keim 2026-12-22): shown
                while the split tool is open. Drag the line
                to move it in parallel; drag the round handle
                offset from its center to rotate. Hit zones
                follow the common drag rule (40 display px). */}
            {tool === "split" &&
              page.splitTree &&
              computeSplitTree(page).lines.map((line) => {
                const rad = (line.angle * Math.PI) / 180;
                const dist = ROT_HANDLE_DIST_PX / Math.max(scale, 0.01);
                const handle =
                  line.dir === "vertical"
                    ? {
                        x: line.center.x - Math.sin(rad) * dist,
                        y: line.center.y + Math.cos(rad) * dist,
                      }
                    : {
                        x: line.center.x + Math.cos(rad) * dist,
                        y: line.center.y + Math.sin(rad) * dist,
                      };
                const selectedLine = line.nodeId === selectedSplitId;
                return (
                  <g key={line.nodeId}>
                    <line
                      data-manga-split-dash={line.nodeId}
                      x1={line.a.x}
                      y1={line.a.y}
                      x2={line.b.x}
                      y2={line.b.y}
                      stroke={selectedLine ? "#ff0000" : "var(--accent)"}
                      strokeOpacity={selectedLine ? 1 : 0.5}
                      strokeWidth={
                        (selectedLine ? 4 : 2.5) / Math.max(scale, 0.01)
                      }
                      strokeDasharray={`${8 / Math.max(scale, 0.01)} ${6 / Math.max(scale, 0.01)}`}
                      pointerEvents="none"
                    />
                    <line
                      data-manga-split-line={line.nodeId}
                      x1={line.a.x}
                      y1={line.a.y}
                      x2={line.b.x}
                      y2={line.b.y}
                      stroke="transparent"
                      strokeWidth={handleHit}
                      style={{ cursor: line.dir === "vertical" ? "ew-resize" : "ns-resize" }}
                    />
                    <circle
                      data-manga-split-center={line.nodeId}
                      cx={line.center.x}
                      cy={line.center.y}
                      r={handleVisible / (selectedLine ? 2 : 4)}
                      fill={selectedLine ? "#ff0000" : "var(--accent)"}
                      stroke="#ffffff"
                      strokeWidth={2 / Math.max(scale, 0.01)}
                      pointerEvents="none"
                    />
                    <circle
                      data-manga-split-rotate={line.nodeId}
                      cx={handle.x}
                      cy={handle.y}
                      r={handleHit / 2}
                      fill="transparent"
                      style={{ cursor: "grab" }}
                    />
                    <circle
                      data-manga-split-rotate-visible={line.nodeId}
                      cx={handle.x}
                      cy={handle.y}
                      r={handleVisible / (selectedLine ? 2 : 4)}
                      // Selected angle point: white circle
                      // with a red rim, same size as the
                      // move (center) point (keim
                      // 2026-12-24).
                      fill="#ffffff"
                      stroke={selectedLine ? "#ff0000" : "var(--accent)"}
                      strokeWidth={2 / Math.max(scale, 0.01)}
                      pointerEvents="none"
                    />
                  </g>
                );
              })}
            {selectedPanel &&
              !isTreePanel(page, selectedPanel.id) &&
              selectedPanel.frame.points.map((p, i) => {
                const next =
                  selectedPanel.frame.points[(i + 1) % 4] as { x: number; y: number };
                const mid = { x: (p.x + next.x) / 2, y: (p.y + next.y) / 2 };
                return (
                  <g key={i}>
                    <circle
                      data-manga-edge={i}
                      cx={mid.x}
                      cy={mid.y}
                      r={handleHit / 2}
                      fill="transparent"
                    />
                    <circle
                      cx={mid.x}
                      cy={mid.y}
                      r={handleVisible / 2}
                      fill="#ffffff"
                      stroke="#000000"
                      strokeWidth={2 / Math.max(scale, 0.01)}
                      pointerEvents="none"
                    />
                    <circle
                      data-manga-vertex={i}
                      cx={p.x}
                      cy={p.y}
                      r={handleHit / 2}
                      fill="transparent"
                    />
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={handleVisible / 2}
                      fill="var(--accent)"
                      stroke="#ffffff"
                      strokeWidth={2 / Math.max(scale, 0.01)}
                      pointerEvents="none"
                    />
                  </g>
                );
              })}
          </svg>
        ) : (
          <span className="px-4 text-center text-sm text-[var(--dim)]">
            ページがありません。左上の新規ページボタンから作成してください。
          </span>
        )}
      </div>

      {saveState === "error" && saveError && (
        <div
          role="alert"
          className="flex items-center gap-2 px-2 pb-2 text-sm text-[var(--text)]"
        >
          <span className="min-w-0 flex-1">アーカイブ保存に失敗しました: {saveError}</span>
          <button
            type="button"
            aria-label="アーカイブ保存を再試行"
            onClick={() => void saveToArchive(saveModeRef.current)}
            className={toolbarButton}
            style={{ height: "2.75rem", minHeight: "2.75rem" }}
          >
            再試行
          </button>
        </div>
      )}
      {noticeMessage && (
        <div role="status" data-manga-notice-message="true" className="px-2 pb-2 text-sm text-[var(--text)]">
          {noticeMessage}
        </div>
      )}

      {/* Undo row (kept above the capsule, approved plan):
          undo / redo / page navigation / dirty state. */}
      <div className="flex flex-wrap items-center gap-2 px-2 py-2">
        <button
          type="button"
          aria-label="元に戻す"
          disabled={undoStackRef.current.length === 0}
          onClick={undo}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          元に戻す
        </button>
        <button
          type="button"
          aria-label="やり直す"
          disabled={redoStackRef.current.length === 0}
          onClick={redo}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          やり直す
        </button>
        {doc && doc.pages.length > 1 && (
          <>
            <button
              type="button"
              aria-label="前のページ"
              disabled={pageIndex <= 0}
              onClick={() => { setPageIndex((i) => Math.max(0, i - 1)); clearSelection(); }}
              className={toolbarButton}
              style={{ height: "2.75rem", minHeight: "2.75rem" }}
            >
              前ページ
            </button>
            <span data-manga-page-indicator="true" className="text-xs text-[var(--dim)]">
              {pageIndex + 1} / {doc.pages.length}
            </span>
            <button
              type="button"
              aria-label="次のページ"
              disabled={pageIndex >= doc.pages.length - 1}
              onClick={() => { setPageIndex((i) => i + 1); clearSelection(); }}
              className={toolbarButton}
              style={{ height: "2.75rem", minHeight: "2.75rem" }}
            >
              次ページ
            </button>
          </>
        )}
        <span
          data-manga-dirty="true"
          className="shrink-0 text-xs text-[var(--dim)]"
        >
          {!doc
            ? ""
            : currentDirty
              ? "未送信（ローカル保持）"
              : "アーカイブ保存済み"}
        </span>
        <span data-manga-panel-count="true" className="ml-auto text-xs text-[var(--dim)]">
          {page ? `${page.panels.length}コマ` : ""}
        </span>
      </div>

      {/* Bottom capsule (keim 2026-12-22, reordered
          2026-12-27, save rework 2026-12-28, json読込
          deleted 2027-01-02): 1 row x 6
          columns, no blanks — 分割 / 画像挿入 /
          フキダシ / ページ設定
          (page + gear; replaced the 保存 button) /
          コマ編集 / サーバ保存 (save icon; opens the
          two-row save popup; red dot = unsaved edits).
          Same floating-pill format as the process pane;
          popups above it in the process popup format. */}
      <div className="relative" style={{ height: "4.25rem" }}>
        {tool === "split" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="分割パネル"
            style={{ bottom: "4.25rem" }}
          >
            {/* Split popup (keim 2026-12-22, labels renamed
                2026-12-23): upper row 左右分割 / 上下分割 /
                断ち切り (or the background/foreground toggle
                for a free panel) / コマ設定 / コマ生成 or
                コマ複製 / コマ削除 (keim 2026-12-24). The
                bleed sides and the panel settings (display
                type toggle, gap / frame-width sliders) live
                in sub-popups opened by their buttons. Every
                button is icon + label at the process popup
                size (3.25rem rows). The popup stays open
                until another tool is selected. */}
            <div className="grid" style={{ gridTemplateColumns: "repeat(6, 1fr)" }}>
              {(
                [
                  ["コマを左右分割", "左右分割", "M4 4h16v16H4zM12 4v16", !selectedPanel,
                    () => void splitSelectedPanel("vertical")],
                  ["コマを上下分割", "上下分割", "M4 4h16v16H4zM4 12h16", !selectedPanel,
                    () => void splitSelectedPanel("horizontal")],
                  ...((): [string, string, string, boolean, () => void][] => {
                    // Slot left of コマ生成 (keim 2026-12-24):
                    // a free (independent) panel swaps the
                    // 断ち切り button for a background /
                    // foreground toggle showing the current
                    // layer; a main (tree) panel shows the
                    // 断ち切り button, enabled only then.
                    if (page && selectedPanel && !selectedTreePanel) {
                      const current = drawLayerOf(page, selectedPanel);
                      const next =
                        current === "background" ? "foreground" : "background";
                      return [[
                        "背景前景切り替え",
                        current === "background" ? "背景コマ" : "前景コマ",
                        current === "background"
                          ? "M7 4h13v13H7zM4 7v13h13"
                          : "M7 7h13v13H7zM4 17V4h13",
                        false,
                        () => updatePage(
                          setPanelDrawLayer(page, selectedPanel.id, next)),
                      ]];
                    }
                    return [[
                      "断ち切り",
                      "断ち切り",
                      "M6 6h12v12H6zM12 2v3M12 19v3M2 12h3M19 12h3",
                      !selectedTreePanel,
                      () => {
                        setPanelSettingsOpen(false);
                        setBleedOpen((o) => !o);
                      },
                    ]];
                  })(),
                  // コマ設定 (keim 2026-12-24): left of the
                  // generate/duplicate slot; opens the
                  // panel-settings sub-popup. Enabled when
                  // a panel or a split line is selected
                  // (judgment: the sliders/toggle act on
                  // the selection).
                  ["コマ設定", "コマ設定",
                    "M4 8h10M18 8h2M4 16h4M12 16h8M14 5v6M8 13v6",
                    !selectedPanel && !selectedSplitId,
                    () => {
                      setBleedOpen(false);
                      setPanelSettingsOpen((o) => !o);
                    }],
                  // Generate / duplicate swap by selection
                  // (keim 2026-12-24): no selection, a split
                  // line, or an independent panel shows
                  // コマ生成; a main (tree) panel shows
                  // コマ複製 instead.
                  ...(selectedTreePanel
                    ? [[
                        "コマを複製", "コマ複製",
                        "M8 8h12v12H8zM4 16V4h12", false,
                        () => void duplicateSelectedPanel(),
                      ] as [string, string, string, boolean, () => void]]
                    : [[
                        "コマを生成", "コマ生成",
                        "M4 4h16v16H4zM12 9v6M9 12h6", false,
                        addNewPanel,
                      ] as [string, string, string, boolean, () => void]]),
                  ["コマを削除", "コマ削除",
                    "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
                    !selectedPanel, deleteSelectedPanel],
                ] as [string, string, string, boolean, () => void][]
              ).map(([label, text, d, disabled, onClick]) => (
                <button key={label} type="button" aria-label={label}
                  aria-pressed={
                    label === "断ち切り" ? bleedOpen
                    : label === "コマ設定" ? panelSettingsOpen
                    : undefined}
                  aria-expanded={
                    label === "断ち切り" ? bleedOpen
                    : label === "コマ設定" ? panelSettingsOpen
                    : undefined}
                  disabled={disabled}
                  onClick={onClick}
                  className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-40"
                  style={{
                    minHeight: "3.25rem",
                    ...((label === "断ち切り" && bleedOpen) ||
                        (label === "コマ設定" && panelSettingsOpen)
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={d} />
                  </svg>
                  <span className="text-[10px] font-semibold leading-none">{text}</span>
                </button>
              ))}
            </div>
            {bleedOpen && selectedTreePanel && (
            <div
              className="absolute inset-x-0 z-30 grid border-t bg-[var(--surface)]"
              role="group"
              aria-label="断ち切りパネル"
              style={{ bottom: "100%", gridTemplateColumns: "repeat(4, 1fr)" }}
            >
              {(
                [
                  ["top", "断ち切り上", "M4 3h16M6 7h12v14H6z"],
                  ["bottom", "断ち切り下", "M4 21h16M6 3h12v14H6z"],
                  ["left", "断ち切り左", "M3 4v16M7 6h14v12H7z"],
                  ["right", "断ち切り右", "M21 4v16M3 6h14v12H3z"],
                ] as [keyof BleedSides, string, string][]
              ).map(([side, label, d]) => {
                const computed =
                  page?.splitTree && selectedPanel
                    ? computeSplitTree(page).leaves.find(
                        (l) => l.leaf.panelId === selectedPanel.id,
                      )
                    : undefined;
                const leaf = computed?.leaf;
                const on = !!leaf?.bleed?.[side];
                // Only sides adjacent to the page edge are
                // enabled (keim 2026-12-24). A stored bleed
                // on a non-adjacent side is left as data;
                // the button just cannot toggle it here.
                const available = !!computed?.bleedAvailable[side];
                return (
                  <button key={side} type="button" aria-label={label}
                    aria-pressed={on}
                    disabled={!leaf || !available}
                    onClick={() =>
                      page && selectedPanel &&
                      updatePage(setLeafBleed(page, selectedPanel.id, side, !on))
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-40"
                    style={{
                      minHeight: "3.25rem",
                      ...(on
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                        : {}),
                    }}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d={d} />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">{label}</span>
                  </button>
                );
              })}
            </div>
            )}
            {/* Panel settings sub-popup (keim 2026-12-24):
                1 row x 3 columns, width ratio 1:3:3 —
                display-type toggle (normal / frameless /
                hidden cycle), panel-gap slider (discrete
                stops MANGA_GAP_SLIDER_STOPS, index-based;
                the selected split line's gap), frame-width
                slider (0-20, step 2; the selected panel's
                frame width — 0 is the preset, i.e. no
                per-panel override, shown as
                プリセット(Npx) with the page settings
                value). This replaces the former type
                three-way row and the px override inputs. */}
            {panelSettingsOpen && (
            <div
              className="absolute inset-x-0 z-30 grid items-stretch border-t bg-[var(--surface)]"
              role="group"
              aria-label="コマ設定パネル"
              style={{ bottom: "100%", gridTemplateColumns: "1fr 3fr 3fr" }}
            >
              {(() => {
                const styles: [PanelFrameStyle, string, string][] = [
                  ["normal", "通常", "M4 4h16v16H4z"],
                  ["frameless", "枠無し", "M4 4h16v16H4zM4 12h16"],
                  ["none", "非表示",
                    "M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6zM4 4l16 16"],
                ];
                const idx = Math.max(0, styles.findIndex(
                  ([style]) => style === selectedPanel?.frame.style));
                const [style, text, d] = styles[idx]!;
                const next = styles[(idx + 1) % styles.length]![0];
                return (
                  <button type="button" aria-label="コマ表示切り替え"
                    data-manga-panel-style={style}
                    disabled={!selectedPanel}
                    onClick={() =>
                      page && selectedPanel &&
                      updatePage(setPanelStyle(page, selectedPanel.id, next))
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-40"
                    style={{ minHeight: "3.25rem" }}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d={d} />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">{text}</span>
                  </button>
                );
              })()}
              {(() => {
                const line =
                  page?.splitTree && selectedSplitId
                    ? computeSplitTree(page).lines.find(
                        (l) => l.nodeId === selectedSplitId,
                      )
                    : undefined;
                const value = line ? gapSliderIndex(line.gapPx) : 0;
                return (
                  <label className="flex flex-col justify-center gap-1 px-2 py-1 text-[var(--text)]">
                    <span className="flex items-baseline justify-between text-[10px] leading-none">
                      <span>コマ間隔</span>
                      <span>{line ? `${line.gapPx}px` : "—"}</span>
                    </span>
                    <input
                      type="range"
                      aria-label="コマ間隔スライダー"
                      min={0}
                      max={MANGA_GAP_SLIDER_STOPS.length - 1}
                      step={1}
                      value={value}
                      disabled={!line}
                      onChange={(e) =>
                        page && selectedSplitId &&
                        updatePage(updateSplitNode(
                          page, selectedSplitId,
                          { gapPx: MANGA_GAP_SLIDER_STOPS[
                              Number(e.target.value)]! }))
                      }
                      className="w-full disabled:opacity-40"
                    />
                  </label>
                );
              })()}
              {(() => {
                // Slider 0 = preset (keim 2026-12-24): no
                // per-panel override, the page settings
                // value applies — shown as プリセット(Npx).
                // A stored override of 0 reads as preset too
                // (frameWidthOf falls back the same way).
                const override =
                  selectedPanel &&
                  typeof selectedPanel.frame.widthPx === "number" &&
                  selectedPanel.frame.widthPx > 0
                    ? selectedPanel.frame.widthPx
                    : null;
                const preset = page
                  ? pageSettingsOf(page).frameWidthPx
                  : null;
                const value = override === null
                  ? 0
                  : Math.min(20, Math.max(0, Math.round(override / 2) * 2));
                return (
                  <label className="flex flex-col justify-center gap-1 px-2 py-1 text-[var(--text)]">
                    <span className="flex items-baseline justify-between text-[10px] leading-none">
                      <span>枠線幅</span>
                      <span>{!selectedPanel || preset === null
                        ? "—"
                        : override === null
                          ? `プリセット(${preset}px)`
                          : `${override}px`}</span>
                    </span>
                    <input
                      type="range"
                      aria-label="枠線幅スライダー"
                      min={0}
                      max={20}
                      step={2}
                      value={value}
                      disabled={!selectedPanel}
                      onChange={(e) =>
                        page && selectedPanel &&
                        updatePage(setPanelFrameWidth(
                          page, selectedPanel.id,
                          Number(e.target.value)))
                      }
                      className="w-full disabled:opacity-40"
                    />
                  </label>
                );
              })()}
            </div>
            )}
          </div>
        )}
        {tool === "image" && (
          <ImageCandidateGrid
            candidates={props.imageCandidates ?? []}
            ariaLabel="画像挿入パネル"
            pickLabelPrefix="画像を配置"
            disabled={!page}
            onPick={(candidate) => void placeCandidateImage(candidate)}
            onFile={(f) => void placeImageFile(f)}
            editThumbUrl={props.editThumbUrl ?? null}
            onPickEdit={() => void placeEditLayers()}
          />
        )}
        {tool === "balloon" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="フキダシパネル"
            style={{ bottom: "4.25rem" }}
          >
            {/* Balloon function (keim 2026-12-30,
                panel reworked 2026-12-31): operation
                panel ツール / 種類 / 調整値 / フォント /
                設定 / 削除. New creation is フキダシ tool
                only, by dragging on a panel, always black
                text / white fill / black line. */}
            {balloonText && (
              /* Text edit popup (keim 2026-12-31): the
                 same text input area as the process
                 pane's balloon-layer draw, overlaid on
                 the operation panel (and the capsule
                 below it); round ✕ close at top-right,
                 rows 5. Opened only by re-tapping the
                 selected balloon / text, never by
                 creating one. */
              <div
                className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] px-2 py-2"
                role="group"
                aria-label="テキスト編集"
                style={{ bottom: "-4.25rem" }}
              >
                <button
                  type="button"
                  aria-label="テキスト編集を閉じる"
                  onClick={() => setBalloonText(null)}
                  className="absolute right-1 top-1 z-10 flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-sm font-semibold"
                  style={{ width: "2rem", height: "2rem", minHeight: "2rem" }}
                >
                  ✕
                </button>
                <textarea
                  aria-label="テキストレイヤーの文字列"
                  value={balloonText.text}
                  rows={5}
                  autoFocus
                  onChange={(e) => updateBalloonText(e.target.value)}
                  className="w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 pr-10 text-sm text-[var(--text)]"
                />
              </div>
            )}
            {balloonMessage && (
              <p
                role="status"
                data-manga-balloon-message="true"
                className="px-2 pt-2 text-sm text-[var(--text)]"
              >
                {balloonMessage}
              </p>
            )}
            {balloonPopup === "kind" && (
              <div
                className="grid"
                role="group"
                aria-label="吹き出しの種類の選択"
                style={{ gridTemplateColumns: "repeat(5, minmax(0, 1fr))" }}
              >
                {BALLOON_SHAPE_OPTIONS.map(({ value: shape, label }) => (
                  <button
                    key={label}
                    type="button"
                    aria-label={`吹き出し種類${label}`}
                    aria-pressed={balloonShape === shape}
                    onClick={() => applyBalloonKind(shape)}
                    className="flex items-center justify-center px-1 py-0 text-xs font-semibold whitespace-nowrap"
                    style={{
                      minHeight: "3.25rem",
                      ...(balloonShape === shape
                        ? {
                            backgroundColor: "var(--accent)",
                            color: "var(--accent-text)",
                          }
                        : {}),
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {balloonPopup === "adjust" && (
              <div className="grid gap-1 px-2 py-1" role="group" aria-label="フキダシの調整値">
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "6.5rem 1fr" }}>
                  <span className="text-xs font-semibold">形状値 {balloonShape === "rect" ? `角丸${BALLOON_RECT_CORNER_PX[balloonAdjust.shapeValue]}px` : balloonShape === "spike" || balloonShape === "cloud" ? `高低差${BALLOON_HEIGHT_SCALE[balloonAdjust.shapeValue]}` : `n${BALLOON_ELLIPSE_N[balloonAdjust.shapeValue]}`}</span>
                  <input type="range" min={0} max={6} step={1} aria-label="フキダシ形状値" value={balloonAdjust.shapeValue} onChange={(e) => applyBalloonAdjust({ shapeValue: Number(e.target.value) })} className="w-full" />
                </label>
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "6.5rem 1fr" }}>
                  <span className="text-xs font-semibold">太さゆれ {balloonAdjust.widthWobble}</span>
                  <input type="range" min={0} max={4} step={1} aria-label="フキダシ太さゆれ" value={balloonAdjust.widthWobble} onChange={(e) => applyBalloonAdjust({ widthWobble: Number(e.target.value) })} className="w-full" />
                </label>
                <div className="grid items-center gap-1" style={{ gridTemplateColumns: "auto 1fr" }}>
                  <span className="text-xs font-semibold whitespace-nowrap">シード値 {balloonSeed}</span>
                  <button type="button" aria-label="フキダシシードをランダム変更" onClick={applyBalloonSeedRandom} className="flex items-center justify-center border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "1.5rem" }}>ランダム変更</button>
                </div>
              </div>
            )}
            {balloonPopup === "font" && (
              <div className="max-h-[50vh] overflow-y-auto" role="group" aria-label="フォントの選択">
                {[
                  { name: "sans-serif", label: "sans-serif（標準）" },
                  ...installedFonts.map((f) => ({ name: f.name, label: f.name })),
                  ...(balloonDisplayFontFamily !== "sans-serif" &&
                  !installedFonts.some((f) => f.name === balloonDisplayFontFamily)
                    ? [{ name: balloonDisplayFontFamily, label: balloonDisplayFontFamily }]
                    : []),
                ].map((f) => (
                  <button
                    key={f.name}
                    type="button"
                    aria-label={`フォント ${f.name}`}
                    aria-pressed={balloonDisplayFontFamily === f.name}
                    onClick={() => applyBalloonFontFamily(f.name)}
                    className="flex w-full items-center px-2 py-0 text-left text-sm"
                    style={{
                      minHeight: "2.5rem",
                      fontFamily: `"${f.name.replace(/["\\]/g, "\\$&")}"`,
                      backgroundColor:
                        balloonDisplayFontFamily === f.name
                          ? "var(--surface-alt)"
                          : undefined,
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            )}
            {balloonPopup === "settings" && (
              <div className="grid gap-1 px-2 py-1" role="group" aria-label="設定の調整">
                <button
                  type="button"
                  aria-label="縦書き横書き切替"
                  aria-pressed={balloonDisplayWritingMode === "vertical-rl"}
                  onClick={() => applyBalloonWritingMode(
                    balloonDisplayWritingMode === "vertical-rl"
                      ? "horizontal-tb"
                      : "vertical-rl")}
                  className="border border-[var(--border)] px-1 text-xs font-semibold"
                  style={{ minHeight: "2.25rem" }}
                >
                  方向：{balloonDisplayWritingMode === "vertical-rl" ? "縦書き" : "横書き"}
                </button>
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                  <span className="text-xs font-semibold">文字サイズ {balloonDisplayFontSize}px</span>
                  <input
                    type="range"
                    aria-label="テキストの文字サイズ"
                    min={0}
                    max={BALLOON_FONT_SIZE_STOPS.length - 1}
                    step={1}
                    value={fontSizeStopIndex(
                      BALLOON_FONT_SIZE_STOPS, balloonDisplayFontSize)}
                    onChange={(e) =>
                      applyBalloonFontSize(
                        BALLOON_FONT_SIZE_STOPS[Number(e.target.value)] ??
                          balloonDisplayFontSize)}
                    className="w-full"
                  />
                </label>
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                  <span className="text-xs font-semibold">文字間 {balloonDisplayLetterSpacing.toFixed(1)}em</span>
                  <input type="range" min={0} max={SPACING_STEPS.length - 1} step={1} aria-label="文字間" value={letterSpacingStopIndex(balloonDisplayLetterSpacing)} onChange={(e) => applyBalloonSpacing({ letterSpacing: SPACING_STEPS[Number(e.target.value)] as number })} className="w-full" />
                </label>
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                  <span className="text-xs font-semibold">行間 {balloonDisplayLineHeight.toFixed(1)}</span>
                  <input type="range" min={0} max={SPACING_STEPS.length - 1} step={1} aria-label="行間" value={lineHeightStopIndex(balloonDisplayLineHeight)} onChange={(e) => applyBalloonSpacing({ lineHeight: 1 + (SPACING_STEPS[Number(e.target.value)] as number) })} className="w-full" />
                </label>
                <label className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                  <span className="text-xs font-semibold">
                    {selectedBalloonLayer?.variant === "text" ? "輪郭線太さ" : "フキダシ太さ"} {balloonDisplayOutlineWidth}px
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={selectedBalloonLayer?.variant === "text" ? 24 : 20}
                    step={1}
                    aria-label={selectedBalloonLayer?.variant === "text" ? "輪郭線太さ" : "フキダシ太さ"}
                    value={balloonDisplayOutlineWidth}
                    onChange={(e) => applyBalloonOutlineWidth(Number(e.target.value))}
                    className="w-full"
                  />
                </label>
              </div>
            )}
            {/* Operation panel (keim 2026-12-31): six
                cells ツール / 種類 / 調整値 / フォント /
                設定 / 削除. 種類・調整値・設定 are top
                label + bottom value, フォント is top
                label + あA１ in the selected font, and
                ツール・削除 are top icon + bottom label. */}
            <div
              className="grid"
              style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}
            >
              <button
                type="button"
                aria-label="フキダシ・しっぽ切替"
                aria-pressed={balloonTool === "tail"}
                disabled={!page}
                onClick={() => {
                  setBalloonTool(
                    balloonTool === "balloon" ? "tail" : "balloon");
                  setBalloonMessage(null);
                }}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{
                  minHeight: "3.25rem",
                  backgroundColor: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={balloonTool === "balloon"
                    ? "M4 4h16v12H9l-5 4z"
                    : "M4 4h13v10H9l-5 5zM17 14l4 6"} />
                </svg>
                {balloonTool === "balloon" ? "フキダシ" : "しっぽ"}
              </button>
              <button
                type="button"
                aria-label="吹き出しの種類"
                aria-pressed={balloonPopup === "kind"}
                disabled={!page}
                onClick={() =>
                  setBalloonPopup(balloonPopup === "kind" ? null : "kind")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                種類
                <span className="text-xs">
                  {balloonShapeLabel(balloonShape)}
                </span>
              </button>
              <button
                type="button"
                aria-label="調整値"
                aria-pressed={balloonPopup === "adjust"}
                disabled={!page}
                onClick={() =>
                  setBalloonPopup(balloonPopup === "adjust" ? null : "adjust")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                調整値
                <span className="text-xs">
                  {balloonAdjust.shapeValue}/{balloonAdjust.widthWobble}
                </span>
              </button>
              <button
                type="button"
                aria-label="テキストのフォント"
                aria-pressed={balloonPopup === "font"}
                disabled={!page}
                onClick={() =>
                  setBalloonPopup(balloonPopup === "font" ? null : "font")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                フォント
                <span
                  className="text-base leading-tight"
                  style={{
                    fontFamily: `"${balloonDisplayFontFamily.replace(/["\\]/g, "\\$&")}"`,
                  }}
                >
                  あA１
                </span>
              </button>
              <button
                type="button"
                aria-label="テキストの設定"
                aria-pressed={balloonPopup === "settings"}
                disabled={!page}
                onClick={() =>
                  setBalloonPopup(
                    balloonPopup === "settings" ? null : "settings")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                設定
                <span className="text-xs">{balloonDisplayFontSize}px</span>
              </button>
              <button
                type="button"
                aria-label="選択フキダシ・テキストを削除"
                disabled={!page || !balloonSelection}
                onClick={deleteSelectedBalloon}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
                </svg>
                削除
              </button>
            </div>
          </div>
        )}
        {tool === "save" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="保存パネル"
            style={{ bottom: "4.25rem" }}
          >
            {/* Save popup (keim 2026-12-28), opened by the
                capsule サーバ保存 button: two rows. Top:
                統合登録 (keim 2027-01-02, left of
                上書き保存) / 上書き保存 (immediate, no confirmation;
                enabled only when bound to an archive page
                with unsaved edits) / 別名で
                保存 (new numbered archive page). Bottom:
                download name / jpg / png (the download
                moved here from the deleted 保存 button).
                The name input applies to jpg/png only.
                Save-as lands on the archive list (keim
                2027-01-02); overwrite stays with a notice. */}
            <div
              className="grid"
              style={{ gridTemplateColumns: "1fr 1fr 1fr" }}
            >
              <button
                type="button"
                aria-label="統合登録"
                disabled={!doc || registering || saveState === "saving"}
                onClick={() => void registerPageJob()}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polygon points="12 2 2 7 12 12 22 7 12 2" />
                  <polyline points="2 17 12 22 22 17" />
                  <polyline points="2 12 12 17 22 12" />
                </svg>
                {registering ? "登録中…" : "統合登録"}
              </button>
              <button
                type="button"
                aria-label="上書き保存"
                disabled={!boundArchiveId || !dirty || saveState === "saving"}
                onClick={() => void saveToArchive("overwrite")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 3h11l3 3v15H5z" />
                  <path d="M8 3v5h7V3" />
                  <path d="M8 21v-7h8v7" />
                </svg>
                {saveState === "saving" ? "保存中…" : "上書き保存"}
              </button>
              <button
                type="button"
                aria-label="別名で保存"
                disabled={!doc || saveState === "saving"}
                onClick={() => void saveToArchive("new")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 3h11l3 3v15H5z" />
                  <path d="M8 3v5h7V3" />
                  <path d="M12 13v6M9 16h6" />
                </svg>
                {saveState === "saving" ? "保存中…" : "別名で保存"}
              </button>
            </div>
            <div
              className="grid"
              style={{ gridTemplateColumns: "3fr 1fr 1fr" }}
            >
              <input
                type="text"
                aria-label="ダウンロード名"
                value={downloadName}
                onChange={(e) => {
                  setDownloadName(e.target.value);
                  setDownloadNameEdited(true);
                }}
                className="min-w-0 border border-[var(--border)] bg-[var(--surface)] px-2 text-sm rounded-[var(--radius)]"
                style={{ minHeight: "2.25rem", margin: "0.5rem 0.25rem 0.5rem 0.5rem" }}
              />
              <button
                type="button"
                aria-label="JPGでダウンロード"
                disabled={!doc || exporting}
                onClick={() => void exportPage("jpg")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v11" />
                  <path d="M7 11l5 5 5-5" />
                  <path d="M4 20h16" />
                </svg>
                jpg
              </button>
              <button
                type="button"
                aria-label="PNGでダウンロード"
                disabled={!doc || exporting}
                onClick={() => void exportPage("png")}
                className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                style={{ minHeight: "3.25rem" }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v11" />
                  <path d="M7 11l5 5 5-5" />
                  <path d="M4 20h16" />
                </svg>
                png
              </button>
            </div>
          </div>
        )}
        <div
          role="group"
          aria-label="漫画メニュー"
          className="absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-1 shadow-lg"
          style={{
            bottom: "calc(0.5rem + env(safe-area-inset-bottom))",
            height: "3.375rem",
          }}
        >
          {(
            [
              ["split", "分割", "M4 4h16v16H4zM12 4v16"],
              ["image", "画像挿入", "M4 5h16v14H4zM4 16l5-5 3 3 3-3 5 5M9 9h.01"],
              ["balloon", "フキダシ", "M4 4h16v12H9l-5 4z"],
            ] as const
          ).map(([key, label, d]) => (
            <button
              key={key}
              type="button"
              aria-label={label}
              aria-pressed={tool === key}
              onClick={() => selectTool(key)}
              className="flex items-center justify-center rounded-full disabled:opacity-50"
              style={{
                width: "3rem",
                height: "3rem",
                ...(tool === key
                  ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                  : {}),
              }}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={d} />
              </svg>
            </button>
          ))}
          <button
            type="button"
            aria-label="ページ設定"
            aria-pressed={pageSettingsOpen}
            disabled={!page}
            onClick={openPageSettings}
            className="flex items-center justify-center rounded-full disabled:opacity-50"
            style={{
              width: "3rem",
              height: "3rem",
              ...(pageSettingsOpen
                ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                : {}),
            }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 3h9l4 4v14H6z" />
              <path d="M15 3v4h4" />
              <circle cx="12.5" cy="14.5" r="2.2" />
              <path d="M12.5 9.8v1.6M12.5 17.6v1.6M7.8 14.5h1.6M15.6 14.5h1.6M9.2 11.2l1.1 1.1M14.7 16.7l1.1 1.1M15.8 11.2l-1.1 1.1M10.3 16.7l-1.1 1.1" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="コマ編集"
            aria-pressed={false}
            disabled={!selectedPanel || !doc}
            onClick={() => {
              if (doc && selectedPanel) {
                flushPendingSave();
                props.onEditPanel(doc, selectedPanel, captureView());
              }
            }}
            className="flex items-center justify-center rounded-full disabled:opacity-50"
            style={{ width: "3rem", height: "3rem" }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
              <path d="m15 5 4 4" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="サーバ保存"
            aria-pressed={tool === "save"}
            disabled={!doc || saveState === "saving"}
            onClick={() => selectTool("save")}
            className="relative flex items-center justify-center rounded-full disabled:opacity-50"
            style={{
              width: "3rem",
              height: "3rem",
              ...(tool === "save"
                ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                : {}),
            }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 3h11l3 3v15H5z" />
              <path d="M8 3v5h7V3" />
              <path d="M8 21v-7h8v7" />
            </svg>
            {doc && currentDirty && (
              <span
                data-manga-edit-dot="true"
                aria-hidden="true"
                className="absolute rounded-full"
                style={{
                  top: "0.3rem",
                  right: "0.3rem",
                  width: "0.625rem",
                  height: "0.625rem",
                  backgroundColor: "#dc2626",
                }}
              />
            )}
          </button>
        </div>
      </div>

      {pageSettingsOpen && pageSettingsForm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.45)" }}
          onClick={() => setPageSettingsOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="ページ設定モーダル"
            className="grid w-full max-w-md gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Page settings (keim 2026-12-28): the new-page
                modal fields minus the template row, editing
                the current page. Size change keeps tree
                ratios and scales free panels by the page
                change rates (model applyPageSettings). */}
            <div className="flex items-center justify-center gap-2">
              <input
                type="number"
                inputMode="numeric"
                aria-label="ページ横ピクセル数"
                value={pageSettingsForm.width}
                onChange={(e) => updatePageSettingsForm({
                  width: e.target.value, longSide: null, aspectLabel: null })}
                className="w-24 border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-base text-[var(--text)] rounded-[var(--radius)]"
              />
              <span aria-hidden="true" className="text-[var(--dim)]">×</span>
              <input
                type="number"
                inputMode="numeric"
                aria-label="ページ縦ピクセル数"
                value={pageSettingsForm.height}
                onChange={(e) => updatePageSettingsForm({
                  height: e.target.value, longSide: null, aspectLabel: null })}
                className="w-24 border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-base text-[var(--text)] rounded-[var(--radius)]"
              />
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="ページ長辺ピクセル数">
              {MANGA_LONG_SIDE_OPTIONS.map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-label={`ページ長辺${v}px`}
                  aria-pressed={pageSettingsForm.longSide === v}
                  onClick={() => {
                    const aspectLabel = pageSettingsForm.aspectLabel ?? MANGA_DEFAULT_ASPECT_LABEL;
                    const aspect = MANGA_ASPECT_OPTIONS.find((a) => a.label === aspectLabel)
                      ?? MANGA_ASPECT_OPTIONS[MANGA_ASPECT_OPTIONS.length - 1]!;
                    const size = computePageSize(v, aspect);
                    updatePageSettingsForm({
                      longSide: v, aspectLabel,
                      width: String(size.width), height: String(size.height) });
                  }}
                  className="rounded-full border border-[var(--border)] px-1 py-2 text-sm font-semibold text-[var(--text)]"
                  style={pageSettingsForm.longSide === v ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" } : {}}
                >
                  {v}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="ページアスペクト比">
              {MANGA_ASPECT_OPTIONS.map((a) => (
                <button
                  key={a.label}
                  type="button"
                  aria-label={`ページアスペクト比${a.label}`}
                  aria-pressed={pageSettingsForm.aspectLabel === a.label}
                  onClick={() => {
                    const longSide = pageSettingsForm.longSide ?? MANGA_DEFAULT_LONG_SIDE;
                    const size = computePageSize(longSide, a);
                    updatePageSettingsForm({
                      aspectLabel: a.label, longSide,
                      width: String(size.width), height: String(size.height) });
                  }}
                  className="rounded-full border border-[var(--border)] px-1 py-2 text-sm font-semibold text-[var(--text)]"
                  style={pageSettingsForm.aspectLabel === a.label ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" } : {}}
                >
                  {a.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  ["余白", "ページ余白パーセント", pageSettingsForm.marginPercent,
                    (v: string) => updatePageSettingsForm({ marginPercent: v }), "%", "decimal"],
                  ["コマ間縦", "ページコマ間縦パーセント", pageSettingsForm.gapVerticalPercent,
                    (v: string) => updatePageSettingsForm({ gapVerticalPercent: v }), "%", "decimal"],
                  ["コマ間横", "ページコマ間横パーセント", pageSettingsForm.gapHorizontalPercent,
                    (v: string) => updatePageSettingsForm({ gapHorizontalPercent: v }), "%", "decimal"],
                  ["枠線幅", "ページ枠線幅ピクセル", pageSettingsForm.frameWidthPx,
                    (v: string) => updatePageSettingsForm({ frameWidthPx: v }), "px", "numeric"],
                ] as [string, string, string, (v: string) => void, string, string][]
              ).map(([label, ariaLabel, value, setter, unit, inputMode]) => (
                <label key={ariaLabel} className="flex flex-col items-start gap-0.5 text-[var(--text)]">
                  <span className="text-[10px] leading-none">{label}</span>
                  <span className="flex items-center gap-1 text-sm">
                    <input
                      type="number"
                      inputMode={inputMode as "decimal" | "numeric"}
                      aria-label={ariaLabel}
                      value={value}
                      onChange={(e) => setter(e.target.value)}
                      className="h-7 w-full min-w-0 border border-[var(--border)] bg-[var(--surface)] px-1 py-0 text-center text-base leading-none text-[var(--text)] rounded-[var(--radius)]"
                    />
                    {unit}
                  </span>
                </label>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-label="ページ設定キャンセル"
                onClick={() => setPageSettingsOpen(false)}
                className="rounded-full border border-[var(--border)] px-3 py-3 text-sm font-semibold text-[var(--text)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                aria-label="ページ設定適用"
                disabled={
                  !(Number(pageSettingsForm.width) >= 20) || !(Number(pageSettingsForm.height) >= 20) ||
                  !(Number(pageSettingsForm.marginPercent) >= 0 && Number(pageSettingsForm.marginPercent) <= 40) ||
                  !(Number(pageSettingsForm.gapVerticalPercent) >= 0 && Number(pageSettingsForm.gapVerticalPercent) <= 40) ||
                  !(Number(pageSettingsForm.gapHorizontalPercent) >= 0 && Number(pageSettingsForm.gapHorizontalPercent) <= 40) ||
                  !(Number(pageSettingsForm.frameWidthPx) >= 0 && Number(pageSettingsForm.frameWidthPx) <= 64)
                }
                onClick={applyPageSettingsForm}
                className="rounded-full border border-[var(--border)] px-3 py-3 text-sm font-semibold disabled:opacity-40"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-text)" }}
              >
                適用
              </button>
            </div>
          </div>
        </div>
      )}

      {newPageOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.45)" }}
          onClick={() => setNewPageOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="新規ページモーダル"
            className="grid w-full max-w-md gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-center gap-2">
              <input
                type="number"
                inputMode="numeric"
                aria-label="横ピクセル数"
                value={newWidthText}
                onChange={(e) => freeSizeInput(setNewWidthText)(e.target.value)}
                className="w-24 border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-base text-[var(--text)] rounded-[var(--radius)]"
              />
              <span aria-hidden="true" className="text-[var(--dim)]">×</span>
              <input
                type="number"
                inputMode="numeric"
                aria-label="縦ピクセル数"
                value={newHeightText}
                onChange={(e) => freeSizeInput(setNewHeightText)(e.target.value)}
                className="w-24 border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-center text-base text-[var(--text)] rounded-[var(--radius)]"
              />
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="長辺ピクセル数">
              {MANGA_LONG_SIDE_OPTIONS.map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-label={`長辺${v}px`}
                  aria-pressed={newLongSide === v}
                  onClick={() => selectLongSide(v)}
                  className="rounded-full border border-[var(--border)] px-1 py-2 text-sm font-semibold text-[var(--text)]"
                  style={newLongSide === v ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" } : {}}
                >
                  {v}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="アスペクト比">
              {MANGA_ASPECT_OPTIONS.map((a) => (
                <button
                  key={a.label}
                  type="button"
                  aria-label={`アスペクト比${a.label}`}
                  aria-pressed={newAspectLabel === a.label}
                  onClick={() => selectAspect(a.label)}
                  className="rounded-full border border-[var(--border)] px-1 py-2 text-sm font-semibold text-[var(--text)]"
                  style={newAspectLabel === a.label ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" } : {}}
                >
                  {a.label}
                </button>
              ))}
            </div>
            {/* Margin row, 4 columns (keim 2026-12-23):
                余白 / コマ間縦 / コマ間横 / 枠線幅. */}
            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  ["余白", "余白パーセント", newMarginText, setNewMarginText, "%", "decimal"],
                  ["コマ間縦", "コマ間縦パーセント", newGapVerticalText, setNewGapVerticalText, "%", "decimal"],
                  ["コマ間横", "コマ間横パーセント", newGapHorizontalText, setNewGapHorizontalText, "%", "decimal"],
                  ["枠線幅", "枠線幅ピクセル", newFrameWidthText, setNewFrameWidthText, "px", "numeric"],
                ] as [string, string, string, (v: string) => void, string, string][]
              ).map(([label, ariaLabel, value, setter, unit, inputMode]) => (
                <label key={ariaLabel} className="flex flex-col items-start gap-0.5 text-[var(--text)]">
                  <span className="text-[10px] leading-none">{label}</span>
                  <span className="flex items-center gap-1 text-sm">
                    <input
                      type="number"
                      inputMode={inputMode as "decimal" | "numeric"}
                      aria-label={ariaLabel}
                      value={value}
                      onChange={(e) => setter(e.target.value)}
                      className="h-7 w-full min-w-0 border border-[var(--border)] bg-[var(--surface)] px-1 py-0 text-center text-base leading-none text-[var(--text)] rounded-[var(--radius)]"
                    />
                    {unit}
                  </span>
                </label>
              ))}
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="コマ割りテンプレート">
              {NEW_PAGE_TEMPLATES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  aria-label={`テンプレート${t.label}`}
                  aria-pressed={newTemplate === t.key}
                  onClick={() => setNewTemplate(t.key)}
                  className="flex flex-col items-center gap-1 rounded-xl border border-[var(--border)] px-1 py-2 text-[10px] font-semibold text-[var(--text)]"
                  style={newTemplate === t.key ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" } : {}}
                >
                  <svg width="30" height="42" viewBox="0 0 30 42" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                    {t.key === "none" && <rect x="1" y="1" width="28" height="40" strokeDasharray="3 3" />}
                    {t.key === "one" && <rect x="4" y="4" width="22" height="34" />}
                    {t.key === "split13" && (<><rect x="4" y="4" width="22" height="8" /><rect x="4" y="14" width="22" height="24" /></>)}
                    {t.key === "split22" && (<><rect x="4" y="4" width="22" height="16" /><rect x="4" y="22" width="22" height="16" /></>)}
                    {t.key === "split31" && (<><rect x="4" y="4" width="22" height="24" /><rect x="4" y="30" width="22" height="8" /></>)}
                  </svg>
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-label="キャンセル"
                onClick={() => setNewPageOpen(false)}
                className="rounded-full border border-[var(--border)] px-3 py-3 text-sm font-semibold text-[var(--text)]"
              >
                キャンセル
              </button>
              <button
                type="button"
                aria-label="新規作成"
                disabled={
                  !(Number(newWidthText) >= 20) || !(Number(newHeightText) >= 20) ||
                  !(Number(newMarginText) >= 0 && Number(newMarginText) <= 40) ||
                  !(Number(newGapVerticalText) >= 0 && Number(newGapVerticalText) <= 40) ||
                  !(Number(newGapHorizontalText) >= 0 && Number(newGapHorizontalText) <= 40) ||
                  !(Number(newFrameWidthText) >= 0 && Number(newFrameWidthText) <= 64)
                }
                onClick={createNewPage}
                className="rounded-full border border-[var(--border)] px-3 py-3 text-sm font-semibold disabled:opacity-40"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-text)" }}
              >
                新規作成
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
