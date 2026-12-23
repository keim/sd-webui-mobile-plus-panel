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
import {
  DRAG_ARM_PX,
  DRAG_HIT_HALF_PX,
  ROT_HANDLE_DIST_PX,
  SNAP_PX,
  type LayerQuad,
} from "../geometry";
import {
  addPanel,
  computePageSize,
  MANGA_ASPECT_OPTIONS,
  MANGA_DEFAULT_ASPECT_LABEL,
  MANGA_DEFAULT_LONG_SIDE,
  MANGA_LONG_SIDE_OPTIONS,
  MANGA_PAGE_DEFAULT_H,
  MANGA_PAGE_DEFAULT_W,
  NEW_PAGE_TEMPLATES,
  canAddLayer,
  coverAffine,
  createDocument,
  createLocalImageLayer,
  createPanel,
  createServerImageLayer,
  duplicateLayer,
  duplicatePanel,
  frameBBox,
  frameWidthOf,
  pageSettingsOf,
  setPanelFrameWidth,
  computeSplitTree,
  drawLayerOf,
  isTreePanel,
  paintOrderPanels,
  setPanelDrawLayer,
  mergeSplitInPage,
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
  type FreePanelDrawLayer,
  type Layer,
  type MangaDocument,
  type MangaPage,
  type NewPageTemplate,
  type PanelFrameStyle,
  type PanelGroup,
  type PanelSplitDirection,
  type ServerImageRef,
} from "./model";
import {
  getAssetLocal,
  loadTemporaryDocumentLocal,
  markDocumentServerSaved,
  putAssetLocal,
  requestPersistentStorage,
  saveDocumentLocal,
} from "./localStore";
import { api } from "../api";
import { savePageToArchive } from "./serverSync";
import { outlineBitmap, renderTextBitmap } from "./textRender";
import { renderEffectBitmap } from "./effectRender";
import { effectSpecOf } from "./model";
import { importGenerationJson } from "./importJson";
import { bytesToBase64 } from "../api";
import { useImageZoom, type PageViewTransfer } from "../imageZoom";

// A split-line drag handed over from the process pane
// (keim 2026-12-23): pressing an adjacent split point
// there returns here as that control's pointerdown, so
// the drag continues from the original press position.
export type MangaSplitDragTransfer = {
  nodeId: string;
  kind: "line" | "rotate";
  pointerId: number;
  clientX: number;
  clientY: number;
};

export type MangaCurrentImage = {
  ref: ServerImageRef;
  imageUrl: string | null;
  name: string;
} | null;

// Image-placement candidate (keim 2026-12-22): the same
// merged generation + upload list as the Editor side
// thumbnail column, newest first, capped at 200 by App.
export type MangaImageCandidate = {
  ref: ServerImageRef;
  imageUrl: string | null;
  thumbUrl: string | null;
  name: string;
  width: number | null;
  height: number | null;
};

type Composite = { url: string; version: number };

type DragState = {
  pointerId: number;
  kind: "move" | "vertex" | "edge" | "splitLine" | "splitRotate";
  panelId: string;
  index: number;
  startClientX: number;
  startClientY: number;
  origPanel: PanelGroup;
  armed: boolean;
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

// Local composite generation: layers painted in order, cut
// out by the frame polygon last (overall mask, keim
// 2026-12-18). Text layers render formally (phase 3).
async function renderPanelComposite(
  doc: MangaDocument,
  panel: PanelGroup,
): Promise<Blob | null> {
  const docId = doc.id;
  const bbox = frameBBox(panel.frame);
  const w = Math.max(1, Math.round(bbox.maxX - bbox.minX));
  const h = Math.max(1, Math.round(bbox.maxY - bbox.minY));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.translate(-bbox.minX, -bbox.minY);
  ctx.beginPath();
  panel.frame.points.forEach((p, i) => {
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  });
  ctx.closePath();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(bbox.minX, bbox.minY, w, h);
  for (const layer of panel.layers) {
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = layer.alpha / 100;
    ctx.globalCompositeOperation = layer.blend as GlobalCompositeOperation;
    if (layer.kind === "image") {
      const img = await layerBitmap(docId, panel.id, layer);
      if (img) {
        const m = layer.affine;
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
        ctx.drawImage(img, 0, 0);
      }
    } else if (layer.kind === "text") {
      // Formal rendering (phase 3): balloon shapes + tail +
      // vertical/horizontal text; outline fringes the
      // composite alpha.
      const { canvas: bmp, bbox: tb } = renderTextBitmap({
        params: layer.params,
        html: layer.html,
        rect: layer.rect,
        balloon: layer.balloon,
      });
      if (layer.outline?.enabled) {
        const { canvas: outlined, dx, dy } = outlineBitmap(bmp, layer.outline);
        ctx.drawImage(outlined, tb.minX + dx, tb.minY + dy);
      } else {
        ctx.drawImage(bmp, tb.minX, tb.minY);
      }
    } else if (layer.kind === "effect_lines") {
      const { canvas: bmp, bbox: eb } = renderEffectBitmap(
        effectSpecOf(layer, bbox),
      );
      if (layer.outline?.enabled) {
        const { canvas: outlined, dx, dy } = outlineBitmap(bmp, layer.outline);
        ctx.drawImage(outlined, eb.minX + dx, eb.minY + dy);
      } else {
        ctx.drawImage(bmp, eb.minX, eb.minY);
      }
    }
    ctx.restore();
  }
  ctx.restore();
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

// Whole-page export composite (phase 5): white page, panels
// in draw-layer paint order (background -> main ->
// foreground, keim 2026-12-23; composite + frame line,
// frameless panels draw no line, hidden panels are not
// drawn at all), then pageLayers on top.
// The archive display.jpg / thumb.jpg come from this same
// composite, so they follow the same order.
async function renderPageExport(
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
        params: layer.params,
        html: layer.html,
        rect: layer.rect,
        balloon: layer.balloon,
      });
      ctx.drawImage(bmp, tb.minX, tb.minY);
    } else if (layer.kind === "effect_lines") {
      const { canvas: bmp, bbox: eb } = renderEffectBitmap(
        effectSpecOf(layer, { minX: 0, minY: 0, maxX: page.width, maxY: page.height }),
      );
      ctx.drawImage(bmp, eb.minX, eb.minY);
    } else if (layer.kind === "image") {
      const img = await layerBitmap(doc.id, "_page", layer);
      if (img) {
        const m = layer.affine;
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
        ctx.drawImage(img, 0, 0);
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
    const parsed = JSON.parse(raw) as Partial<NewPageSettings> & {
      // Legacy single gap (pre-2026-12-23) copies to both.
      gapPercent?: string;
    };
    const { gapPercent: legacyGap, ...rest } = parsed;
    return {
      ...NEW_PAGE_SETTINGS_DEFAULT,
      ...(legacyGap !== undefined
        ? { gapVerticalPercent: legacyGap, gapHorizontalPercent: legacyGap }
        : {}),
      ...rest,
    };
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

// Per-item px override input (keim 2026-12-23): shows the
// effective value (override or page default); typing a
// number sets the override, the 既定 button clears it back
// to the page default. Local text state so the field can
// be emptied while typing.
function OverrideInput(props: {
  label: string;
  ariaLabel: string;
  resetAriaLabel: string;
  value: number | null;
  overridden: boolean;
  selectionKey: string | null;
  onApply: (value: number | null) => void;
}) {
  const [text, setText] = useState("");
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusedRef.current) {
      setText(props.value === null ? "" : String(props.value));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value, props.selectionKey]);
  const disabled = props.value === null;
  return (
    <div className="flex items-end justify-center gap-1 px-1 py-1">
      <label className="flex flex-col items-start gap-0.5 text-[var(--text)]">
        <span className="text-[10px] leading-none">{props.label}</span>
        <span className="flex items-center gap-1 text-sm">
          <input
            type="number"
            inputMode="numeric"
            aria-label={props.ariaLabel}
            disabled={disabled}
            value={text}
            onFocus={() => { focusedRef.current = true; }}
            onBlur={() => {
              focusedRef.current = false;
              setText(props.value === null ? "" : String(props.value));
            }}
            onChange={(e) => {
              setText(e.target.value);
              const v = Number(e.target.value);
              if (e.target.value.trim() !== "" && Number.isFinite(v) && v >= 0) {
                props.onApply(Math.round(v));
              }
            }}
            className="h-7 w-16 border border-[var(--border)] bg-[var(--surface)] px-2 py-0 text-center text-base leading-none text-[var(--text)] rounded-[var(--radius)] disabled:opacity-40"
          />
          px
        </span>
      </label>
      <button
        type="button"
        aria-label={props.resetAriaLabel}
        disabled={disabled || !props.overridden}
        onClick={() => props.onApply(null)}
        className="flex items-center justify-center px-1 text-[10px] font-semibold disabled:opacity-40"
        style={{ minHeight: "1.75rem" }}
      >
        既定
      </button>
    </div>
  );
}

export function MangaPane(props: {
  onBack: () => void;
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
  // View / split drag handed back from the process pane;
  // applied once after the document loads, then consumed.
  initialView?: PageViewTransfer | null;
  initialSplitDrag?: MangaSplitDragTransfer | null;
  onInitialConsumed?: () => void;
}) {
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
  const [tool, setTool] = useState<
    "newPanel" | "split" | "image" | "json" | "save" | null
  >(null);
  const [downloadName, setDownloadName] = useState("");
  // Draw layer for newly created standalone panels (keim
  // 2026-12-23): background or foreground, chosen in the
  // new-panel popup; foreground matches the former paint
  // position of free panels. Existing panels are changed
  // from the split popup instead.
  const [newPanelDrawLayer, setNewPanelDrawLayer] =
    useState<FreePanelDrawLayer>("foreground");
  const [importText, setImportText] = useState("");
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  // Page-wide undo (phase 5): document snapshots taken in
  // this pane, coalesced so a drag is one step. Process-pane
  // (in-panel) edits write back as a fresh document load and
  // are outside this history.
  const undoStackRef = useRef<string[]>([]);
  const redoStackRef = useRef<string[]>([]);
  const lastSnapshotAtRef = useRef(0);
  const [, setHistoryTick] = useState(0);
  const [composites, setComposites] = useState<Record<string, Composite>>({});
  const [loaded, setLoaded] = useState(false);
  // Archive save: explicit action only, no automatic traffic
  // while editing.
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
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
  const selectedPanel =
    page?.panels.find((p) => p.id === selectedPanelId) ?? null;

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
  useEffect(() => {
    if (!doc || !page) return;
    let cancelled = false;
    void (async () => {
      for (const panel of page.panels) {
        const existing = composites[panel.id];
        if (existing && existing.version === panel.contentVersion) continue;
        const blob = await renderPanelComposite(doc, panel);
        if (cancelled || !blob) continue;
        // Regenerable cache, kept locally (design: composite
        // cache is never part of the document).
        void putAssetLocal(`composite:${doc.id}:${panel.id}`, blob).catch(
          () => {},
        );
        const url = URL.createObjectURL(blob);
        setComposites((prev) => {
          const old = prev[panel.id];
          if (old) URL.revokeObjectURL(old.url);
          return {
            ...prev,
            [panel.id]: { url, version: panel.contentVersion },
          };
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // composites intentionally excluded: version check inside.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page]);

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
    setNewPageOpen(false);
  };

  const addNewPanel = () => {
    if (!page) {
      // No page yet: the popup's コマ追加 creates the
      // temporary document with one panel (the capsule
      // button itself only opens the popup, keim 2026-12-22).
      const fresh = createDocument("無題の漫画");
      const freshPage = fresh.pages[0]!;
      const margin = pageSettingsOf(freshPage).marginPx;
      const panel = createPanel({
        minX: margin, minY: margin,
        maxX: freshPage.width - margin,
        maxY: Math.min(freshPage.height - margin, margin + 496),
      }, undefined, newPanelDrawLayer);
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
    }, undefined, newPanelDrawLayer);
    updatePage(addPanel(page, panel));
    setSelectedPanelId(panel.id);
  };

  const duplicateSelectedPanel = () => {
    if (!page || !selectedPanel) return;
    const copy = duplicatePanel(selectedPanel, 40, 40);
    updatePage(addPanel(page, copy));
    setSelectedPanelId(copy.id);
  };

  const deleteSelectedPanel = () => {
    if (!page || !selectedPanel) return;
    // Tree leaf: sibling promoted, leaf layers discarded.
    updatePage(removeLeafInPage(page, selectedPanel.id));
    setSelectedPanelId(null);
  };

  // Overall frame (keim 2026-12-22): a frame-only free panel
  // over the margin inset. Its draw layer is the new-panel
  // popup's background / foreground choice (keim
  // 2026-12-23; foreground keeps the former on-top position).
  const addOverallFrame = () => {
    if (!page) return;
    const margin = pageSettingsOf(page).marginPx;
    const panel = createPanel({
      minX: margin,
      minY: margin,
      maxX: page.width - margin,
      maxY: page.height - margin,
    }, undefined, newPanelDrawLayer);
    updatePage(addPanel(page, panel));
    setSelectedPanelId(panel.id);
  };

  // Capsule tool selection, process-pane format: selecting
  // opens its popup, selecting again closes it. 新規コマ
  // only opens its popup (keim 2026-12-22); panel creation
  // is the popup's コマ追加 button.
  const selectTool = (next: typeof tool) => {
    if (tool === next) {
      setTool(null);
      return;
    }
    if (next === "save" && doc && !downloadName) {
      setDownloadName(
        `${(doc.title || "manga").trim()}-p${pageIndex + 1}`,
      );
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

  // Split deletion = merge (keim 2026-12-22): layers of the
  // whole subtree are kept; over the cap it is refused.
  const mergeSelectedSplit = () => {
    if (!page || !selectedSplitId) return;
    const merged = mergeSplitInPage(page, selectedSplitId);
    if (!merged) {
      setImportMessage("レイヤー上限（10枚）を超えるため分割を削除できません。");
      return;
    }
    updatePage(merged);
    setSelectedSplitId(null);
  };

  // Image placement (approved plan): into the selected panel
  // as a new top layer, or a fresh panel when none selected.
  const placeImageLayer = (layer: Layer) => {
    if (!page) return;
    if (selectedPanel && canAddLayer(selectedPanel)) {
      updatePage(replacePanel(page, {
        ...selectedPanel,
        layers: [...selectedPanel.layers, layer],
        contentVersion: selectedPanel.contentVersion + 1,
      }));
    } else if (selectedPanel) {
      setImportMessage("レイヤー上限（10枚）に達しています。");
      return;
    } else {
      const margin = pageSettingsOf(page).marginPx;
      const panel = createPanel({
        minX: margin, minY: margin,
        maxX: page.width - margin, maxY: page.height - margin,
      }, undefined, newPanelDrawLayer);
      updatePage(addPanel(page, { ...panel, layers: [layer] }));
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

  const placeImageFile = async (file: File) => {
    if (!page) return;
    const url = URL.createObjectURL(file);
    const img = await loadImage(url);
    const naturalWidth = img?.naturalWidth || 768;
    const naturalHeight = img?.naturalHeight || 768;
    const assetId = `asset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await putAssetLocal(assetId, file).catch(() => {});
    placeImageLayer(createLocalImageLayer(
      assetId, naturalWidth, naturalHeight,
      coverAffine(naturalWidth, naturalHeight, targetRect()),
      undefined, file.name || "画像",
    ));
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

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.add(e.pointerId);
    zoom.handlers.onPointerDown(e);
    // Second finger: pinch takes over (drag already cancelled
    // and reverted via onPinchStart); never start a panel drag.
    if (activePointersRef.current.size > 1) return;
    if (!page) return;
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
      // Long-press opens the panel's process edit at the
      // same position and magnification (keim 2026-12-23).
      // A move drag starting first (past the arm distance)
      // or a pinch cancels it in onPointerMove /
      // cancelDragForPinch.
      clearLongPress();
      const pointerId = e.pointerId;
      longPressRef.current = {
        pointerId,
        startX: e.clientX,
        startY: e.clientY,
        timer: window.setTimeout(() => {
          if (longPressRef.current?.pointerId !== pointerId) return;
          longPressRef.current = null;
          if (!activePointersRef.current.has(pointerId)) return;
          const currentDoc = docRef.current;
          if (!currentDoc) return;
          dragRef.current = null;
          flushPendingSave();
          props.onEditPanel(currentDoc, panel, captureView());
        }, 500),
      };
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
    // A transferred split drag (keim 2026-12-23) seeds the
    // active set on mount; a stale drag whose pointer is
    // not active must never move anything.
    if (!activePointersRef.current.has(e.pointerId)) return;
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
    if (drag.kind === "move") {
      updatePage(
        replacePanel(
          currentPage,
          translatePanel(orig, Math.round(dx), Math.round(dy)),
        ),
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
      const clamped = clampVertex(i, nx, ny, points);
      nextPoints = points.map((pt, k) =>
        k === i
          ? { x: Math.round(clamped.x), y: Math.round(clamped.y) }
          : pt,
      ) as LayerQuad;
    }
    updatePage(replacePanel(currentPage, withFramePoints(orig, nextPoints)));
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.type === "pointercancel") zoom.handlers.onPointerCancel(e);
    else zoom.handlers.onPointerUp(e);
    if (longPressRef.current?.pointerId === e.pointerId) {
      clearLongPress();
    }
    activePointersRef.current.delete(e.pointerId);
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
    }
  };

  // View / split drag handed back from the process pane
  // (keim 2026-12-23): reproduce the exact position and
  // magnification, and continue the split-line drag from
  // the press that happened over there. The split tool
  // opens first so its popup layout settles before the
  // view math reads the area size.
  const onPointerMoveRef = useRef(onPointerMove);
  onPointerMoveRef.current = onPointerMove;
  const onPointerEndRef = useRef(onPointerEnd);
  onPointerEndRef.current = onPointerEnd;
  const initialAppliedRef = useRef(false);
  const initialCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => initialCleanupRef.current?.(), []);
  useEffect(() => {
    if (initialAppliedRef.current || !loaded) return;
    if (!doc || !page) {
      // Nothing to apply to; still consume so a stale
      // transfer never replays on a later entry.
      initialAppliedRef.current = true;
      props.onInitialConsumed?.();
      return;
    }
    if (props.initialSplitDrag && tool !== "split") {
      setTool("split");
      return;
    }
    initialAppliedRef.current = true;
    const view = props.initialView;
    if (view) {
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
    const transfer = props.initialSplitDrag;
    if (transfer) {
      const line = computeSplitTree(page).lines.find(
        (l) => l.nodeId === transfer.nodeId,
      );
      if (line && page.panels[0]) {
        setSelectedSplitId(line.nodeId);
        const bb = frameBBox({ points: line.parent, style: "normal" });
        const handleScale = Math.max(view?.scale ?? displayScale(), 0.01);
        const rad = (line.angle * Math.PI) / 180;
        const dist = ROT_HANDLE_DIST_PX / handleScale;
        dragRef.current = {
          pointerId: transfer.pointerId,
          kind: transfer.kind === "rotate" ? "splitRotate" : "splitLine",
          panelId: "",
          index: 0,
          startClientX: transfer.clientX,
          startClientY: transfer.clientY,
          origPanel: page.panels[0],
          armed: false,
          splitNodeId: line.nodeId,
          origPage: page,
          splitDir: line.dir,
          origRatio: line.ratio,
          splitCenter: line.center,
          splitExtent:
            line.dir === "vertical" ? bb.maxX - bb.minX : bb.maxY - bb.minY,
          splitHandleVec:
            line.dir === "vertical"
              ? { x: -Math.sin(rad) * dist, y: Math.cos(rad) * dist }
              : { x: Math.cos(rad) * dist, y: Math.sin(rad) * dist },
        };
        activePointersRef.current.add(transfer.pointerId);
        zoom.handlers.onPointerDown({
          pointerId: transfer.pointerId,
          clientX: transfer.clientX,
          clientY: transfer.clientY,
          preventDefault: () => {},
        } as React.PointerEvent);
        // The press began on an element in the other pane,
        // so move/up may not target this area; forward them
        // from the window while this drag lives. Forwarding
        // is idempotent (deltas are computed from the drag
        // start), so double delivery is harmless.
        const forwardMove = (ev: PointerEvent) => {
          if (dragRef.current?.pointerId === ev.pointerId) {
            onPointerMoveRef.current(
              ev as unknown as React.PointerEvent<HTMLDivElement>,
            );
          }
        };
        const forwardEnd = (ev: PointerEvent) => {
          if (dragRef.current?.pointerId === ev.pointerId) {
            onPointerEndRef.current(
              ev as unknown as React.PointerEvent<HTMLDivElement>,
            );
          }
        };
        window.addEventListener("pointermove", forwardMove);
        window.addEventListener("pointerup", forwardEnd);
        window.addEventListener("pointercancel", forwardEnd);
        initialCleanupRef.current = () => {
          window.removeEventListener("pointermove", forwardMove);
          window.removeEventListener("pointerup", forwardEnd);
          window.removeEventListener("pointercancel", forwardEnd);
        };
      }
    }
    props.onInitialConsumed?.();
    // Runs once after load (+ split-tool layout); props are
    // the mount-time transfer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, doc, page, tool]);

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

  // Archive save (keim 2026-12-22): server save is unified
  // into the archive — the current page is written as a
  // standalone archive page. A page already bound to an
  // archive folder writes back there; an unarchived single
  // page gets a fresh page id and becomes bound; with
  // multiple pages (JSON import) only the current page is
  // archived as a new page and the temporary local copy keeps
  // every page (still dirty).
  const saveToArchive = async () => {
    if (!doc || !page || saveState === "saving") return;
    flushPendingSave();
    setSaveState("saving");
    setSaveError(null);
    try {
      const single = doc.pages.length === 1;
      const bound = single && doc.storage === "page";
      const archiveDoc: MangaDocument = bound
        ? doc
        : {
            ...doc,
            id: `page-${Date.now().toString(36)}`,
            storage: "page",
            pages: [page],
          };
      const result = await savePageToArchive(
        archiveDoc,
        uploadedAssetIdsRef.current,
        await pageCompositeJpegs(),
      );
      uploadedAssetIdsRef.current = result.uploadedAssetIds;
      if (single) {
        if (!bound) {
          persistedJsonRef.current = JSON.stringify(archiveDoc);
          setDoc(archiveDoc);
        }
        await saveDocumentLocal(archiveDoc, false).catch(() => {});
        await markDocumentServerSaved(
          archiveDoc.id,
          result.uploadedAssetIds,
        ).catch(() => {});
        setDirty(false);
      }
      setSaveState("saved");
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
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

  const doImport = () => {
    try {
      const { doc: imported, warnings } = importGenerationJson(importText);
      setDoc(imported);
      setPageIndex(0);
      clearSelection();
      setTool(null);
      setImportText("");
      setImportMessage(
        warnings.length > 0
          ? `取り込みました。注意: ${warnings.join(" / ")}`
          : "取り込みました。",
      );
    } catch (e) {
      setImportMessage(e instanceof Error ? e.message : String(e));
    }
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
        (downloadName.trim() ||
          `${(doc.title || "manga").trim()}-p${pageIndex + 1}`)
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
          chevron, lands on the Editor. The toolbar reserves
          right padding so nothing runs under it. */}
      <button
        type="button"
        aria-label="Editorに戻る"
        onClick={props.onBack}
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
      <div
        ref={zoom.areaRef}
        data-manga-zoom-area="true"
        data-manga-zoom-scale={zoom.scale}
        className="relative flex min-h-0 items-center justify-center overflow-hidden bg-[var(--surface-alt)]"
        style={{ touchAction: "none" }}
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
            {paintOrderPanels(page).map((panel) => {
              const bbox = frameBBox(panel.frame);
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
              return (
                <g key={panel.id}>
                  {!hidden && composite && (
                    <image
                      href={composite.url}
                      x={bbox.minX}
                      y={bbox.minY}
                      width={bbox.maxX - bbox.minX}
                      height={bbox.maxY - bbox.minY}
                      preserveAspectRatio="none"
                      pointerEvents="none"
                    />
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
            {page.pageLayers.map((layer) =>
              layer.kind === "text" && layer.visible ? (
                <text
                  key={layer.id}
                  x={(layer.rect.minX + layer.rect.maxX) / 2}
                  y={(layer.rect.minY + layer.rect.maxY) / 2}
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
                      fill={selectedLine ? "#ff0000" : "#ffffff"}
                      stroke={selectedLine ? "#ff0000" : "var(--accent)"}
                      strokeWidth={2.5 / Math.max(scale, 0.01)}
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
            onClick={() => void saveToArchive()}
            className={toolbarButton}
            style={{ height: "2.75rem", minHeight: "2.75rem" }}
          >
            再試行
          </button>
        </div>
      )}
      {importMessage && (
        <div role="status" data-manga-import-message="true" className="px-2 pb-2 text-sm text-[var(--text)]">
          {importMessage}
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

      {/* Bottom capsule (keim 2026-12-22): 1 row x 7 columns,
          same format as the process pane's bottom capsule —
          floating pill, 3rem round icon buttons, exclusive
          toggle, popups above it in the process popup format
          (full-width bar at bottom 4.25rem). Columns:
          コマ分割 / 新規コマ / 画像設置 / 空白 /
          json読み込み / ファイル保存 / コマ編集. */}
      <div className="relative" style={{ height: "4.25rem" }}>
        {tool === "newPanel" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="新規コマパネル"
            style={{ bottom: "4.25rem" }}
          >
            <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr 1fr" }}>
            <button type="button" aria-label="コマを追加"
              onClick={addNewPanel}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}>コマ追加</button>
            <button type="button" aria-label="全体枠を追加" disabled={!page}
              onClick={addOverallFrame}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}>全体枠</button>
            <button type="button" aria-label="コマを複写" disabled={!selectedPanel}
              onClick={duplicateSelectedPanel}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}>複写</button>
            <button type="button" aria-label="コマを削除" disabled={!selectedPanel}
              onClick={deleteSelectedPanel}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}>削除</button>
            </div>
            {/* Draw layer for panels created from here (and
                by image placement with no selection): a
                standalone panel is background or foreground
                only (keim 2026-12-23). Changing an existing
                panel is in the split popup. */}
            <div className="grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
              {(
                [
                  ["background", "生成するコマを背景コマにする", "背景コマで生成"],
                  ["foreground", "生成するコマを前景コマにする", "前景コマで生成"],
                ] as [FreePanelDrawLayer, string, string][]
              ).map(([layer, label, text]) => (
                <button key={layer} type="button" aria-label={label}
                  aria-pressed={newPanelDrawLayer === layer}
                  onClick={() => setNewPanelDrawLayer(layer)}
                  className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                  style={{
                    minHeight: "3.25rem",
                    ...(newPanelDrawLayer === layer
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}>{text}</button>
              ))}
            </div>
          </div>
        )}
        {tool === "split" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="コマ分割パネル"
            style={{ bottom: "4.25rem" }}
          >
            {/* Split popup (keim 2026-12-22, labels renamed
                2026-12-23): upper row
                左右分割 / 上下分割 / 分割解除 / コマ削除, then
                断ち切り上・下・左・右, then the panel type
                three-way choice 通常 / 枠無し / 非表示 (keim
                2026-12-23). Every button is icon + label at
                the process popup size (3.25rem rows). The
                popup stays open until another tool is
                selected. */}
            <div className="grid" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
              {(
                [
                  ["コマを左右分割", "左右分割", "M4 4h16v16H4zM12 4v16", !selectedPanel,
                    () => void splitSelectedPanel("vertical")],
                  ["コマを上下分割", "上下分割", "M4 4h16v16H4zM4 12h16", !selectedPanel,
                    () => void splitSelectedPanel("horizontal")],
                  ["分割解除", "分割解除",
                    "M4 4h16v16H4zM9 9l3 3-3 3M15 9l-3 3 3 3", !selectedSplitId,
                    mergeSelectedSplit],
                  ["コマを削除", "コマ削除",
                    "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
                    !selectedPanel, deleteSelectedPanel],
                ] as [string, string, string, boolean, () => void][]
              ).map(([label, text, d, disabled, onClick]) => (
                <button key={label} type="button" aria-label={label}
                  disabled={disabled}
                  onClick={onClick}
                  className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-40"
                  style={{ minHeight: "3.25rem" }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={d} />
                  </svg>
                  <span className="text-[10px] font-semibold leading-none">{text}</span>
                </button>
              ))}
            </div>
            <div className="grid" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
              {(
                [
                  ["top", "断ち切り上", "M4 3h16M6 7h12v14H6z"],
                  ["bottom", "断ち切り下", "M4 21h16M6 3h12v14H6z"],
                  ["left", "断ち切り左", "M3 4v16M7 6h14v12H7z"],
                  ["right", "断ち切り右", "M21 4v16M3 6h14v12H3z"],
                ] as [keyof BleedSides, string, string][]
              ).map(([side, label, d]) => {
                const leaf =
                  page?.splitTree && selectedPanel
                    ? computeSplitTree(page).leaves.find(
                        (l) => l.leaf.panelId === selectedPanel.id,
                      )?.leaf
                    : undefined;
                const on = !!leaf?.bleed?.[side];
                return (
                  <button key={side} type="button" aria-label={label}
                    aria-pressed={on}
                    disabled={!leaf}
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
            {/* Panel type three-way choice (keim
                2026-12-23): normal / frameless / hidden.
                Applies to tree leaves and free panels
                alike (judgment: the style is common). */}
            <div className="grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
              {(
                [
                  ["normal", "コマタイプ通常", "通常", "M4 4h16v16H4z"],
                  ["frameless", "コマタイプ枠無し", "枠無し",
                    "M4 4h16v16H4zM4 12h16"],
                  ["none", "コマタイプ非表示", "非表示",
                    "M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6zM4 4l16 16"],
                ] as [PanelFrameStyle, string, string, string][]
              ).map(([style, label, text, d]) => {
                const current = selectedPanel?.frame.style ?? null;
                const on = current === style;
                return (
                  <button key={style} type="button" aria-label={label}
                    aria-pressed={on}
                    disabled={!selectedPanel}
                    onClick={() =>
                      page && selectedPanel &&
                      updatePage(setPanelStyle(page, selectedPanel.id, style))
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
                    <span className="text-[10px] font-semibold leading-none">{text}</span>
                  </button>
                );
              })}
            </div>
            {/* Per-item overrides (keim 2026-12-23): gap of
                the selected split line / frame width of the
                selected panel, px, page settings as default. */}
            <div className="grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
              {(() => {
                const line =
                  page?.splitTree && selectedSplitId
                    ? computeSplitTree(page).lines.find(
                        (l) => l.nodeId === selectedSplitId,
                      )
                    : undefined;
                return (
                  <OverrideInput
                    label="分割線のコマ間隔"
                    ariaLabel="分割線のコマ間隔ピクセル"
                    resetAriaLabel="分割線のコマ間隔を既定に戻す"
                    value={line ? line.gapPx : null}
                    overridden={!!line?.gapOverridden}
                    selectionKey={selectedSplitId}
                    onApply={(v) =>
                      page && selectedSplitId &&
                      updatePage(updateSplitNode(page, selectedSplitId, { gapPx: v }))
                    }
                  />
                );
              })()}
              <OverrideInput
                label="コマの枠線幅"
                ariaLabel="コマの枠線幅ピクセル"
                resetAriaLabel="コマの枠線幅を既定に戻す"
                value={page && selectedPanel ? frameWidthOf(page, selectedPanel) : null}
                overridden={selectedPanel?.frame.widthPx !== undefined}
                selectionKey={selectedPanelId}
                onApply={(v) =>
                  page && selectedPanel &&
                  updatePage(setPanelFrameWidth(page, selectedPanel.id, v))
                }
              />
            </div>
            {/* Selected panel's draw layer (keim 2026-12-23):
                background / main / foreground. Tree panels
                are main only and free panels cannot become
                main, so the impossible choices are disabled;
                the pressed button shows the current layer. */}
            <div className="grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
              {(
                [
                  ["background", "選択コマを背景コマにする", "背景コマ",
                    "M4 6h13v13H4zM8 3h13v13"],
                  ["main", "選択コマをメインコマにする", "メインコマ",
                    "M6 6h12v12H6zM3 3h18v18H3z"],
                  ["foreground", "選択コマを前景コマにする", "前景コマ",
                    "M7 7h13v13H7zM4 4h13v13"],
                ] as const
              ).map(([layer, label, text, d]) => {
                const treePanel =
                  !!page && !!selectedPanel && isTreePanel(page, selectedPanel.id);
                const current =
                  page && selectedPanel ? drawLayerOf(page, selectedPanel) : null;
                const disabled =
                  !selectedPanel || treePanel || layer === "main";
                return (
                  <button key={layer} type="button" aria-label={label}
                    aria-pressed={current === layer}
                    disabled={disabled}
                    onClick={() =>
                      page && selectedPanel &&
                      updatePage(setPanelDrawLayer(page, selectedPanel.id, layer))
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-40"
                    style={{
                      minHeight: "3.25rem",
                      ...(current === layer
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                        : {}),
                    }}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d={d} />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">{text}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {tool === "image" && (
          <div
            className="absolute inset-x-0 z-20 border-t bg-[var(--surface)]"
            role="group"
            aria-label="画像設置パネル"
            style={{ bottom: "4.25rem" }}
          >
            {/* Thumbnail list (keim 2026-12-22): generation +
                upload images, same source/order as the Editor
                side column. 5 rows x 4 columns visible, scroll
                beyond 20, at most 200 (capped in App). Tap
                places the image into the selected panel. The
                file route stays as a slim row above the grid
                (judgment: keep the existing local-file path). */}
            <label className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
              style={{ minHeight: "2.5rem" }}>
              ファイルから配置
              <input
                type="file"
                accept="image/*"
                aria-label="画像ファイル選択"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void placeImageFile(f);
                }}
              />
            </label>
            <div
              data-manga-image-grid="true"
              className="grid overflow-y-auto"
              style={{
                gridTemplateColumns: "repeat(4, 1fr)",
                // 5 rows of square cells (cell = 100vw/4).
                maxHeight: "calc(100vw / 4 * 5)",
              }}
            >
              {(props.imageCandidates ?? []).map((candidate) => (
                <button
                  key={`${candidate.ref.kind}-${candidate.ref.id}`}
                  type="button"
                  aria-label={`画像を配置 ${candidate.name}`}
                  disabled={!page}
                  onClick={() => void placeCandidateImage(candidate)}
                  className="relative block aspect-square w-full overflow-hidden p-0 disabled:opacity-40"
                  style={{ minHeight: 0 }}
                >
                  <img
                    src={(candidate.thumbUrl ?? candidate.imageUrl) ?? undefined}
                    loading="lazy"
                    alt=""
                    className="block h-full w-full object-cover"
                  />
                  {candidate.ref.kind === "upload" && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-1 left-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[10px] font-semibold leading-tight text-[var(--text)]"
                      style={{ minHeight: "1rem" }}
                    >
                      UP
                    </span>
                  )}
                </button>
              ))}
              {(props.imageCandidates ?? []).length === 0 && (
                <div className="col-span-4 flex items-center justify-center px-2 text-xs text-[var(--dim)]"
                  style={{ minHeight: "3.25rem" }}>
                  配置できる画像がありません
                </div>
              )}
            </div>
          </div>
        )}
        {tool === "json" && (
          <div
            className="absolute inset-x-0 z-20 grid gap-2 border-t bg-[var(--surface)] px-2 py-2"
            role="group"
            aria-label="json読み込みパネル"
            style={{ bottom: "4.25rem" }}
          >
            <textarea
              aria-label="生成JSON入力"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              rows={6}
              placeholder="生成JSON v1を貼り付け"
              className="w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--text)]"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="生成JSONを取り込み実行"
                disabled={!importText.trim()}
                onClick={doImport}
                className={toolbarButton}
                style={{ height: "2.75rem", minHeight: "2.75rem" }}
              >
                取り込む
              </button>
              <label className={toolbarButton} style={{ height: "2.75rem", minHeight: "2.75rem" }}>
                ファイル選択
                <input
                  type="file"
                  accept="application/json,.json"
                  aria-label="生成JSONファイル選択"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void f.text().then(setImportText);
                  }}
                />
              </label>
            </div>
          </div>
        )}
        {tool === "save" && (
          <div
            className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
            role="group"
            aria-label="ファイル保存パネル"
            style={{
              bottom: "4.25rem",
              gridTemplateColumns: "3fr 1fr 1fr 1.4fr",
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
              aria-label="ページをPNGで書き出し"
              disabled={!doc || exporting}
              onClick={() => void exportPage("png")}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}
            >
              PNG
            </button>
            <button
              type="button"
              aria-label="ページをJPGで書き出し"
              disabled={!doc || exporting}
              onClick={() => void exportPage("jpg")}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}
            >
              JPG
            </button>
            <button
              type="button"
              aria-label="アーカイブへ保存"
              disabled={!doc || saveState === "saving"}
              onClick={() => void saveToArchive()}
              className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-40"
              style={{ minHeight: "3.25rem" }}
            >
              {saveState === "saving" ? "保存中…" : "アーカイブ"}
            </button>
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
              ["split", "コマ分割", "M4 4h16v16H4zM12 4v16"],
              ["newPanel", "新規コマ", "M4 4h16v16H4zM12 9v6M9 12h6"],
              ["image", "画像設置", "M4 5h16v14H4zM4 16l5-5 3 3 3-3 5 5M9 9h.01"],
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
          <div aria-hidden="true" style={{ width: "3rem", height: "3rem" }} />
          {(
            [
              ["json", "json読み込み", "M8 4c-2 0-3 1-3 3v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 2 1 3 3 3M16 4c2 0 3 1 3 3v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 2-1 3-3 3"],
              ["save", "ファイル保存", "M12 4v11M7 11l5 5 5-5M4 20h16"],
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
        </div>
      </div>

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
