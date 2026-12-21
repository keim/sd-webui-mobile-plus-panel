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
  SNAP_PX,
  type LayerQuad,
} from "../geometry";
import {
  addPanel,
  createDocument,
  createDocumentFromServerImage,
  createPanel,
  duplicatePanel,
  frameBBox,
  removePanel,
  replacePage,
  replacePanel,
  translatePanel,
  withFramePoints,
  type Layer,
  type MangaDocument,
  type MangaPage,
  type PanelGroup,
  type ServerImageRef,
} from "./model";
import {
  getAssetLocal,
  listDocumentsLocal,
  markDocumentServerSaved,
  putAssetLocal,
  requestPersistentStorage,
  saveDocumentLocal,
  type StoredDocument,
} from "./localStore";
import { api } from "../api";
import type { MangaDocumentListItem } from "../types";
import { loadDocumentFromServer, saveDocumentToServer } from "./serverSync";
import { outlineBitmap, renderTextBitmap } from "./textRender";
import { renderEffectBitmap } from "./effectRender";
import { effectSpecOf } from "./model";
import { importGenerationJson } from "./importJson";
import { bytesToBase64 } from "../api";
import { useImageZoom } from "../imageZoom";

export type MangaCurrentImage = {
  ref: ServerImageRef;
  imageUrl: string | null;
  name: string;
} | null;

type Composite = { url: string; version: number };

type DragState = {
  pointerId: number;
  kind: "move" | "vertex" | "edge";
  panelId: string;
  index: number;
  startClientX: number;
  startClientY: number;
  origPanel: PanelGroup;
  armed: boolean;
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
  storage?: "page" | "document",
): Promise<HTMLImageElement | null> {
  if (layer.kind !== "image") return null;
  if (layer.source.type === "server") {
    return layer.source.imageUrl ? loadImage(layer.source.imageUrl) : null;
  }
  if (layer.source.type === "file") {
    // Materialized in the server document folder; fetched
    // lazily when a composite actually needs the pixels.
    const url =
      layer.source.imageUrl ??
      `files/${storage === "page" ? "pages" : "manga"}/${docId}/${group}/${layer.source.file}` +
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
      const img = await layerBitmap(docId, panel.id, layer, doc.storage);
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
// in paint order (composite + frame line; frameless panels
// draw no line), then pageLayers on top.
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
  for (const panel of page.panels) {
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
    if (panel.frame.style !== "none") {
      ctx.beginPath();
      panel.frame.points.forEach((pt, i) => {
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 3;
      ctx.stroke();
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
      const img = await layerBitmap(doc.id, "_page", layer, doc.storage);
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

export function MangaPane(props: {
  onBack: () => void;
  currentImage: MangaCurrentImage;
  // Phase 2: expand the selected PanelGroup into the
  // process pane (App owns the mapping / write-back).
  onEditPanel: (doc: MangaDocument, panel: PanelGroup) => void;
  initialDocId?: string | null;
  initialPanelId?: string | null;
}) {
  const [docs, setDocs] = useState<StoredDocument[]>([]);
  const [doc, setDoc] = useState<MangaDocument | null>(null);
  const [selectedPanelId, setSelectedPanelId] = useState<string | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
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
  // Server save / open (phase 4): explicit actions only, no
  // automatic traffic while editing.
  const [serverDocs, setServerDocs] = useState<MangaDocumentListItem[]>([]);
  const [serverDocId, setServerDocId] = useState("");
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  // Serialized document as last persisted locally / loaded;
  // an unchanged document must not flip back to dirty (unsent)
  // just by being opened.
  const persistedJsonRef = useRef<string | null>(null);
  const dragRef = useRef<DragState | null>(null);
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
    const drag = dragRef.current;
    dragRef.current = null;
    const currentDoc = docRef.current;
    if (!drag?.armed || !currentDoc) return;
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

  const page: MangaPage | null =
    doc?.pages[Math.min(pageIndex, Math.max(0, doc.pages.length - 1))] ?? null;
  const selectedPanel =
    page?.panels.find((p) => p.id === selectedPanelId) ?? null;

  // Initial load: open the most recently edited local
  // document, if any. No server traffic.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await requestPersistentStorage();
      const stored = await listDocumentsLocal().catch(() => []);
      if (cancelled) return;
      setDocs(stored);
      const initial =
        stored.find((d) => d.doc.id === props.initialDocId) ?? stored[0];
      if (initial) {
        persistedJsonRef.current = JSON.stringify(initial.doc);
        setDoc(initial.doc);
        if (props.initialPanelId) setSelectedPanelId(props.initialPanelId);
      }
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Local persistence: every document change is written to
  // IndexedDB (debounced) and marked dirty (newer than the
  // server snapshot; explicit save is phase 4). Switching
  // documents or leaving the pane flushes the pending write
  // immediately, so a change inside the debounce window is
  // never lost.
  const pendingSaveRef = useRef<MangaDocument | null>(null);
  const flushPendingSave = () => {
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    void saveDocumentLocal(pending, true).catch(() => {});
    setDocs((prev) => {
      const rest = prev.filter((d) => d.doc.id !== pending.id);
      return [{ doc: pending, dirty: true, savedAt: Date.now() }, ...rest];
    });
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

  const newEmptyDocument = () => {
    const next = createDocument("無題の漫画");
    setDoc(next);
    setSelectedPanelId(null);
  };

  const newDocumentFromCurrentImage = async () => {
    const current = props.currentImage;
    if (!current) return;
    let naturalWidth = 768;
    let naturalHeight = 768;
    if (current.imageUrl) {
      const img = await loadImage(current.imageUrl);
      if (img && img.naturalWidth > 0) {
        naturalWidth = img.naturalWidth;
        naturalHeight = img.naturalHeight;
      }
    }
    const next = createDocumentFromServerImage(
      current.name || "無題の漫画",
      current.ref,
      current.imageUrl,
      naturalWidth,
      naturalHeight,
    );
    setDoc(next);
    setSelectedPanelId(next.pages[0]?.panels[0]?.id ?? null);
  };

  const addNewPanel = () => {
    if (!page) return;
    const n = page.panels.length;
    const offset = (n % 4) * 40;
    const panel = createPanel({
      minX: 144 + offset,
      minY: 144 + offset,
      maxX: page.width - 144 + offset,
      maxY: 640 + offset,
    });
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
    updatePage(removePanel(page, selectedPanel.id));
    setSelectedPanelId(null);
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
      setSelectedPanelId(null);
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
    activePointersRef.current.delete(e.pointerId);
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
    }
  };

  const currentDirty =
    docs.find((d) => d.doc.id === doc?.id)?.dirty ?? true;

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

  const saveToServer = async () => {
    if (!doc || saveState === "saving") return;
    flushPendingSave();
    setSaveState("saving");
    setSaveError(null);
    try {
      const stored = docs.find((d) => d.doc.id === doc.id);
      // An archive page writes back to its page folder while
      // it stays one page; growing it to multiple pages saves
      // as a manga document instead (keim 2026-12-22).
      const asPage = doc.storage === "page" && doc.pages.length === 1;
      const result = await saveDocumentToServer(
        doc,
        stored?.uploadedAssetIds ?? [],
        asPage
          ? { target: "page", ...(await pageCompositeJpegs()) }
          : {},
      );
      await markDocumentServerSaved(doc.id, result.uploadedAssetIds);
      persistedJsonRef.current = JSON.stringify(doc);
      setDocs((prev) =>
        prev.map((d) =>
          d.doc.id === doc.id
            ? {
                ...d,
                dirty: false,
                uploadedAssetIds: result.uploadedAssetIds,
              }
            : d,
        ),
      );
      setSaveState("saved");
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  };

  const refreshServerList = async () => {
    try {
      const res = await api.listMangaDocuments({});
      setServerDocs(res.items);
      if (res.items[0]) setServerDocId(res.items[0].id);
      setSaveError(null);
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  };

  const openFromServer = async () => {
    if (!serverDocId) return;
    try {
      const { doc: opened, composites: seeded } =
        await loadDocumentFromServer(serverDocId);
      await saveDocumentLocal(opened, false);
      await markDocumentServerSaved(opened.id, []);
      persistedJsonRef.current = JSON.stringify(opened);
      setDocs((prev) => [
        { doc: opened, dirty: false, savedAt: Date.now(), uploadedAssetIds: [] },
        ...prev.filter((d) => d.doc.id !== opened.id),
      ]);
      setDoc(opened);
      setSelectedPanelId(null);
      // Composite-first paint: seeded server composites match
      // the panel contentVersions, so layer assets stay lazy
      // until a panel is actually edited.
      setComposites((prev) => ({
        ...prev,
        ...Object.fromEntries(
          seeded.map((c) => [c.panelId, { url: c.url, version: c.version }]),
        ),
      }));
      setSaveState("saved");
      setSaveError(null);
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  };

  const deleteFromServer = async () => {
    if (!serverDocId) return;
    try {
      const res = await api.deleteMangaDocument({ id: serverDocId });
      if (!res.ok) throw new Error(res.error ?? "削除に失敗しました。");
      setServerDocs((prev) => prev.filter((d) => d.id !== serverDocId));
      setServerDocId("");
      setSaveError(null);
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
    setSelectedPanelId(null);
    setHistoryTick((t) => t + 1);
  };
  const redo = () => {
    const next = redoStackRef.current.pop();
    if (!next || !doc) return;
    undoStackRef.current.push(JSON.stringify(doc));
    setDoc(JSON.parse(next) as MangaDocument);
    setSelectedPanelId(null);
    setHistoryTick((t) => t + 1);
  };

  const doImport = () => {
    try {
      const { doc: imported, warnings } = importGenerationJson(importText);
      setDoc(imported);
      setPageIndex(0);
      setSelectedPanelId(null);
      setImportOpen(false);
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
        (doc.title || "manga").trim().replace(/[/\\]/g, "_") +
        `-p${pageIndex + 1}`;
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

  return (
    <section
      aria-label="漫画"
      className="relative grid h-full min-h-0 min-w-0"
      style={{
        gridTemplateRows: "auto 1fr auto auto",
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
      <div className="flex items-center gap-2 py-2 pl-2 pr-[4.25rem]">
        <select
          aria-label="ドキュメント選択"
          className="min-w-0 flex-1 border border-[var(--border)] bg-[var(--surface)] px-2 text-sm text-[var(--text)]"
          style={{ height: "2.75rem" }}
          value={doc?.id ?? ""}
          onChange={(e) => {
            const found = docs.find((d) => d.doc.id === e.target.value);
            if (found) {
              persistedJsonRef.current = JSON.stringify(found.doc);
              setDoc(found.doc);
              setSelectedPanelId(null);
            }
          }}
        >
          {doc == null && <option value="">ドキュメントなし</option>}
          {docs.map((d) => (
            <option key={d.doc.id} value={d.doc.id}>
              {d.doc.title}
            </option>
          ))}
          {doc != null && !docs.some((d) => d.doc.id === doc.id) && (
            <option value={doc.id}>{doc.title}</option>
          )}
        </select>
        <span
          data-manga-dirty="true"
          className="shrink-0 text-xs text-[var(--dim)]"
        >
          {!doc
            ? ""
            : currentDirty
              ? "未送信（ローカル保持）"
              : "サーバ保存済み"}
        </span>
      </div>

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
              height: "100%",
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
            {page.panels.map((panel) => {
              const bbox = frameBBox(panel.frame);
              const composite = composites[panel.id];
              const pts = panel.frame.points
                .map((p) => `${p.x},${p.y}`)
                .join(" ");
              const selected = panel.id === selectedPanelId;
              return (
                <g key={panel.id}>
                  {composite && (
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
                    data-manga-panel={panel.id}
                    data-manga-selected={selected ? "true" : "false"}
                    points={pts}
                    fill={composite ? "transparent" : "rgba(128,128,128,0.08)"}
                    stroke={
                      panel.frame.style === "none"
                        ? "transparent"
                        : selected
                          ? "var(--accent)"
                          : "#000000"
                    }
                    strokeWidth={selected ? 5 : 3}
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
            {selectedPanel &&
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
            ドキュメントがありません。下のボタンから新規作成してください。
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 px-2 py-2">
        <button
          type="button"
          aria-label="サーバへ保存"
          disabled={!doc || saveState === "saving"}
          onClick={() => void saveToServer()}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          {saveState === "saving" ? "保存中…" : "サーバ保存"}
        </button>
        <button
          type="button"
          aria-label="サーバ一覧を更新"
          onClick={() => void refreshServerList()}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          サーバ一覧
        </button>
        <select
          aria-label="サーバドキュメント選択"
          className="min-w-0 flex-1 border border-[var(--border)] bg-[var(--surface)] px-2 text-sm text-[var(--text)]"
          style={{ height: "2.75rem" }}
          value={serverDocId}
          onChange={(e) => setServerDocId(e.target.value)}
        >
          {serverDocs.length === 0 && <option value="">サーバ: なし</option>}
          {serverDocs.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title || d.id}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label="サーバから開く"
          disabled={!serverDocId}
          onClick={() => void openFromServer()}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          開く
        </button>
        <button
          type="button"
          aria-label="サーバドキュメントを削除"
          disabled={!serverDocId}
          onClick={() => void deleteFromServer()}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          サーバ削除
        </button>
      </div>
      {saveState === "error" && saveError && (
        <div
          role="alert"
          className="flex items-center gap-2 px-2 pb-2 text-sm text-[var(--text)]"
        >
          <span className="min-w-0 flex-1">保存に失敗しました: {saveError}</span>
          <button
            type="button"
            aria-label="サーバ保存を再試行"
            onClick={() => void saveToServer()}
            className={toolbarButton}
            style={{ height: "2.75rem", minHeight: "2.75rem" }}
          >
            再試行
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 px-2 pb-2">
        <button
          type="button"
          aria-label="生成JSONを取り込む"
          onClick={() => setImportOpen((v) => !v)}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          JSON取り込み
        </button>
        <button
          type="button"
          aria-label="ページをPNGで書き出し"
          disabled={!doc || exporting}
          onClick={() => void exportPage("png")}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          PNG書き出し
        </button>
        <button
          type="button"
          aria-label="ページをJPGで書き出し"
          disabled={!doc || exporting}
          onClick={() => void exportPage("jpg")}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          JPG書き出し
        </button>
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
              onClick={() => { setPageIndex((i) => Math.max(0, i - 1)); setSelectedPanelId(null); }}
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
              onClick={() => { setPageIndex((i) => i + 1); setSelectedPanelId(null); }}
              className={toolbarButton}
              style={{ height: "2.75rem", minHeight: "2.75rem" }}
            >
              次ページ
            </button>
          </>
        )}
      </div>
      {importOpen && (
        <div className="grid gap-2 px-2 pb-2">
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
      {importMessage && (
        <div role="status" data-manga-import-message="true" className="px-2 pb-2 text-sm text-[var(--text)]">
          {importMessage}
        </div>
      )}

      <div className="flex items-center gap-2 px-2 py-2">
        <button
          type="button"
          aria-label="新規ドキュメント（空）"
          onClick={newEmptyDocument}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          新規（空）
        </button>
        <button
          type="button"
          aria-label="現在の画像から新規"
          disabled={!props.currentImage}
          onClick={() => void newDocumentFromCurrentImage()}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          現在の画像から
        </button>
        <button
          type="button"
          aria-label="コマを追加"
          disabled={!page}
          onClick={addNewPanel}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          コマ追加
        </button>
        <button
          type="button"
          aria-label="コマ編集"
          disabled={!selectedPanel || !doc}
          onClick={() => {
            if (doc && selectedPanel) {
              flushPendingSave();
              props.onEditPanel(doc, selectedPanel);
            }
          }}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          コマ編集
        </button>
        <button
          type="button"
          aria-label="コマを複写"
          disabled={!selectedPanel}
          onClick={duplicateSelectedPanel}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          複写
        </button>
        <button
          type="button"
          aria-label="コマを削除"
          disabled={!selectedPanel}
          onClick={deleteSelectedPanel}
          className={toolbarButton}
          style={{ height: "2.75rem", minHeight: "2.75rem" }}
        >
          削除
        </button>
        <span data-manga-panel-count="true" className="ml-auto text-xs text-[var(--dim)]">
          {page ? `${page.panels.length}コマ` : ""}
        </span>
      </div>
    </section>
  );
}
