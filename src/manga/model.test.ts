// Unit tests for the manga document model (phase 0,
// keim 2026-12-21).
import { describe, expect, it } from "vitest";
import {
  MANGA_LAYER_MAX,
  addPanel,
  canAddLayer,
  placeMangaImageInPanel,
  placeEditLayersInPanel,
  editLayersForNewPanel,
  createBalloonLayerInPanel,
  balloonAdjustSettings,
  recordBalloonAdjustSettings,
  initialBalloonLettering,
  initialTextLettering,
  lastStampSettings,
  recordLastBalloonSettings,
  recordLastStampSettings,
  recordLastTextSettings,
  duplicateLayer,
  coverAffine,
  createDocument,
  createDocumentFromServerImage,
  createPanel,
  createGradientLayer,
  isWhiteGradientLayer,
  withWhiteUnderlay,
  createServerImageLayer,
  createTextLayer,
  duplicatePanel,
  frameBBox,
  frameWidthOf,
  gapForDirection,
  gapSliderIndex,
  MANGA_GAP_SLIDER_STOPS,
  setPanelFrameWidth,
  isServerReferenceLayer,
  markLayerPixelEdited,
  panelAtPoint,
  moveLayerToPanel,
  referencedAssetIds,
  splitPanel,
  splitPanelInPage,
  computePageSize,
  defaultPageSettings,
  expandStoredDocument,
  stripDerivableDocument,
  archivedStampPatternsOf,
  createEffectLinesLayer,
  DEFAULT_EFFECT_SPEC,
  pageSettingsOf,
  percentOfLongSide,
  templatePanels,
  applyBleedToQuad,
  clampSplitParams,
  computeSplitTree,
  drawLayerOf,
  isTreePanel,
  paintOrderPanels,
  setPanelDrawLayer,
  readingOrderOf,
  removeLeafInPage,
  setLeafBleed,
  setPanelStyle,
  splitLeafInPage,
  splitLineGeometry,
  syncSplitTree,
  applyPageSettings,
  updateSplitNode,
  MANGA_ASPECT_OPTIONS,
  removePanel,
  translatePanel,
  withTextParams,
  DEFAULT_BALLOON_PARAMS,
  DEFAULT_TEXT_PARAMS,
  type IdGen,
} from "./model";
import { DirtyTracker } from "./localStore";

const seqIds = (): IdGen => {
  let n = 0;
  return (prefix) => `${prefix}-${++n}`;
};

const rect = { minX: 100, minY: 100, maxX: 500, maxY: 400 };

describe("document construction", () => {
  it("creates one 1700x2400 rtl page with no panels", () => {
    const doc = createDocument("t", seqIds(), 123);
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]?.width).toBe(1700);
    expect(doc.pages[0]?.height).toBe(2400);
    expect(doc.pages[0]?.direction).toBe("rtl");
    expect(doc.pages[0]?.panels).toHaveLength(0);
    expect(doc.updatedAt).toBe(123);
  });

  it("creates a one-panel document from a server image", () => {
    const doc = createDocumentFromServerImage(
      "t",
      { kind: "job", id: 3 },
      "files/jobs/3.png",
      768,
      768,
      seqIds(),
      1,
    );
    const panel = doc.pages[0]?.panels[0];
    expect(panel).toBeDefined();
    // Frame insets by the page margin setting (8% of 2400).
    expect(frameBBox(panel!.frame)).toEqual({
      minX: 192,
      minY: 192,
      maxX: 1508,
      maxY: 2208,
    });
    // White gradient underlay at the bottom (keim
    // 2026-12-24), image layer above it.
    expect(panel!.layers[0]?.kind).toBe("gradient");
    expect(isWhiteGradientLayer(panel!.layers[0]!)).toBe(true);
    const layer = panel!.layers[1];
    expect(layer?.kind).toBe("image");
    expect(isServerReferenceLayer(layer!)).toBe(true);
    // Cover fit: 1316x2016 frame, square image scaled to height.
    if (layer?.kind === "image") {
      expect(layer.affine.a).toBeCloseTo(2016 / 768);
      expect(layer.affine.f).toBeCloseTo(192);
    }
  });

  it("coverAffine centers the overflow", () => {
    const m = coverAffine(100, 100, { minX: 0, minY: 0, maxX: 200, maxY: 100 });
    expect(m.a).toBe(2);
    expect(m.e).toBe(0);
    expect(m.f).toBe(-50);
  });
});

describe("panel translation (page coordinates shared)", () => {
  it("moves frame and every layer together", () => {
    const ids = seqIds();
    const panel = createPanel(rect, ids);
    const layer = createServerImageLayer(
      { kind: "upload", id: 1 },
      null,
      400,
      300,
      { a: 1, b: 0, c: 0, d: 1, e: 100, f: 100 },
      ids,
    );
    const text = createTextLayer(
      { ...DEFAULT_TEXT_PARAMS, text: "hi" },
      { minX: 150, minY: 150, maxX: 250, maxY: 300 },
      { shape: "ellipse", tail: { x: 200, y: 350 }, fill: "#fff" },
      ids,
    );
    const filled = { ...panel, layers: [layer, text] };
    const moved = translatePanel(filled, 30, -20);
    expect(frameBBox(moved.frame)).toEqual({
      minX: 130,
      minY: 80,
      maxX: 530,
      maxY: 380,
    });
    const movedLayer = moved.layers[0];
    if (movedLayer?.kind === "image") {
      expect(movedLayer.affine.e).toBe(130);
      expect(movedLayer.affine.f).toBe(80);
    }
    const movedText = moved.layers[1];
    if (movedText?.kind === "text") {
      // Placement rides on the affine (keim 2026-12-26);
      // rect / tail stay in spec coordinates.
      expect(movedText.rect.minX).toBe(150);
      expect(movedText.affine.e).toBe(180);
      expect(movedText.affine.f).toBe(130);
      expect(movedText.balloon?.tail).toEqual({ x: 200, y: 350 });
    }
    expect(moved.contentVersion).toBe(filled.contentVersion + 1);
    // Zero move is identity (no version bump).
    expect(translatePanel(filled, 0, 0)).toBe(filled);
  });
});

describe("server reference -> local asset transition", () => {
  it("pixel edit keeps provenance and drops the reference", () => {
    const layer = createServerImageLayer(
      { kind: "job", id: 7 },
      "files/jobs/7.png",
      100,
      100,
      { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      seqIds(),
    );
    const edited = markLayerPixelEdited(layer, "asset-1");
    expect(edited.source).toEqual({
      type: "local",
      assetId: "asset-1",
      sourceRef: { kind: "job", id: 7 },
    });
    expect(edited.contentVersion).toBe(layer.contentVersion + 1);
    expect(isServerReferenceLayer(edited)).toBe(false);
  });
});

describe("text layer defaults", () => {
  it("balloon/text defaults and variant creation (keim 2026-12-25)", () => {
    expect(DEFAULT_BALLOON_PARAMS).toMatchObject({
      fontSize: 32,
      writingMode: "vertical-rl",
    });
    expect(DEFAULT_TEXT_PARAMS).toMatchObject({
      fontSize: 60,
      writingMode: "horizontal-tb",
    });
    const bal = createTextLayer(DEFAULT_BALLOON_PARAMS, rect, null, seqIds());
    expect(bal.variant).toBe("balloon");
    expect(bal.balloon).toBeNull(); // no-balloon setting kept
    const txt = createTextLayer(
      DEFAULT_TEXT_PARAMS,
      rect,
      { shape: "ellipse", tail: null, fill: "#fff" },
      seqIds(),
      "テキスト",
      "text",
    );
    expect(txt.variant).toBe("text");
    expect(txt.balloon).toBeNull(); // background forced off
    expect("stroke" in txt).toBe(false); // unified into outline
    // Balloon outline default: outside / black / 100% / 6px.
    expect(bal.outline).toEqual({
      enabled: true,
      position: "outside",
      width: 6,
      color: "#000000",
      opacity: 100,
      threshold: 128,
    });
    expect(txt.outline).toEqual({
      enabled: true,
      position: "outside",
      width: 6,
      color: "#ffffff",
      opacity: 100,
      threshold: 128,
    });
    expect("align" in DEFAULT_BALLOON_PARAMS).toBe(false);
    // No stored html anymore (keim 2026-12-26).
    expect("html" in bal).toBe(false);
  });

  it("withTextParams replaces params and bumps version", () => {
    const layer = createTextLayer(DEFAULT_TEXT_PARAMS, rect, null, seqIds());
    const next = withTextParams(layer, { ...DEFAULT_TEXT_PARAMS, text: "x" });
    expect(next.params.text).toBe("x");
    expect(next.contentVersion).toBe(layer.contentVersion + 1);
  });
});

describe("derivable-value stripping (keim 2026-12-26)", () => {
  it("stored JSON omits defaults and expansion restores them", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, { width: 800, height: 1000, template: "none" });
    const page = doc.pages[0]!;
    const img = {
      ...createServerImageLayer({ kind: "job", id: 1 }, "files/jobs/1.png", 100, 80,
        { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, ids),
      raster: true,
    };
    const eff = createEffectLinesLayer(
      { ...DEFAULT_EFFECT_SPEC, rect, center: { x: 300, y: 250 } }, ids);
    const txt = createTextLayer(DEFAULT_BALLOON_PARAMS, rect,
      { shape: "ellipse", tail: null, fill: "#ffffff" }, ids);
    const withLayers = {
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [img, eff, txt] } : pn) }],
    };
    const stored = stripDerivableDocument(withLayers);
    const layers = stored.pages[0]!.panels[0]!.layers as unknown as Record<string, unknown>[];
    // Base defaults gone; raster (non-derivable) kept.
    expect(layers[0]).not.toHaveProperty("visible");
    expect(layers[0]).not.toHaveProperty("blend");
    expect(layers[0]).not.toHaveProperty("alpha");
    expect(layers[0]).not.toHaveProperty("outline");
    expect(layers[0]).not.toHaveProperty("painted");
    expect(layers[0]!.raster).toBe(true);
    // Effect default-equal values and rect-center center gone.
    expect(layers[1]).not.toHaveProperty("density");
    expect(layers[1]).not.toHaveProperty("center");
    expect(layers[1]).not.toHaveProperty("color");
    // Text balloon variant / align / tail null gone.
    expect(layers[2]).not.toHaveProperty("variant");
    expect(layers[2]).not.toHaveProperty("html");
    expect((layers[2]!.params as Record<string, unknown>)).not.toHaveProperty("align");
    expect((layers[2]!.balloon as Record<string, unknown>)).not.toHaveProperty("tail");
    // Balloon color white and the default balloon outline
    // are derivable: omitted stored, restored on expand.
    expect((layers[2]!.balloon as Record<string, unknown>)).not.toHaveProperty("fill");
    expect(layers[2]).not.toHaveProperty("outline");
    // Effect / fill / IMG carry no outline parameter at all.
    expect(layers[1]).not.toHaveProperty("outline");
    // Round trip restores the in-memory shape.
    const back = expandStoredDocument(stored);
    const bl = back.pages[0]!.panels[0]!.layers;
    expect(bl[0]).toMatchObject({ visible: true, blend: "source-over", alpha: 100, outline: null, raster: true });
    expect(bl[1]).toMatchObject({ kind: "effect_lines" });
    expect(bl[2]).toMatchObject({ kind: "text", variant: "balloon" });
    const bt = bl[2] as Extract<typeof bl[number], { kind: "text" }>;
    expect("align" in bt.params).toBe(false);
    expect(bt.balloon?.tail).toBeNull();
    expect(bt.balloon?.fill).toBe("#ffffff");
    expect(bt.outline).toEqual({
      enabled: true, position: "outside", width: 6,
      color: "#000000", opacity: 100, threshold: 128,
    });
    expect("outline" in bl[1]!).toBe(false);
  });

});

describe("per-kind outline (keim 2026-12-27)", () => {
  it("explicit null and custom balloon outline/color survive; fill/effect/IMG have none", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, { width: 800, height: 1000, template: "none" });
    const page = doc.pages[0]!;
    const custom = {
      enabled: true, position: "center" as const, width: 10,
      color: "#ff0000", opacity: 50, threshold: 200,
    };
    const bal = {
      ...createTextLayer(DEFAULT_BALLOON_PARAMS, rect,
        { shape: "ellipse" as const, tail: null, fill: "#ffeecc" }, ids),
      outline: custom,
    };
    const txt = {
      ...createTextLayer(DEFAULT_TEXT_PARAMS, rect, null, ids, "テキスト", "text" as const),
      outline: null,
    };
    const grad = createGradientLayer(rect, "#ff0000", "#0000ff", ids);
    const img = createServerImageLayer({ kind: "job", id: 2 }, "files/jobs/2.png", 10, 10,
      { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, ids);
    expect("outline" in grad).toBe(false);
    expect("outline" in img).toBe(false);
    const withLayers = {
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [bal, txt, grad, img] } : pn) }],
    };
    const stored = stripDerivableDocument(withLayers);
    const layers = stored.pages[0]!.panels[0]!.layers as unknown as Record<string, unknown>[];
    expect(layers[0]!.outline).toEqual(custom);
    expect((layers[0]!.balloon as Record<string, unknown>).fill).toBe("#ffeecc");
    expect(layers[1]!.outline).toBeNull(); // explicit null kept
    expect(layers[2]).not.toHaveProperty("outline");
    expect(layers[3]).not.toHaveProperty("outline");
    const back = expandStoredDocument(stored).pages[0]!.panels[0]!.layers;
    const bb = back[0] as Extract<typeof back[number], { kind: "text" }>;
    expect(bb.outline).toEqual(custom);
    expect(bb.balloon?.fill).toBe("#ffeecc");
    const bt = back[1] as Extract<typeof back[number], { kind: "text" }>;
    expect(bt.outline).toBeNull();
    expect("outline" in back[2]!).toBe(false);
    expect("outline" in back[3]!).toBe(false);
  });
});

describe("layer affine complete reproduction (keim 2026-12-26)", () => {
  it("non-default affine survives strip/expand for text/effect/gradient", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, { width: 800, height: 1000, template: "none" });
    const page = doc.pages[0]!;
    const rot = { a: 0, b: 1, c: -1, d: 0, e: 500, f: 100 };
    const txt = { ...createTextLayer(DEFAULT_BALLOON_PARAMS, rect, null, ids), affine: rot };
    const eff = { ...createEffectLinesLayer({ ...DEFAULT_EFFECT_SPEC, rect }, ids), affine: { ...rot, e: 600 } };
    const grad = { ...createGradientLayer(rect, "#ff0000", "#0000ff", ids), affine: { ...rot, e: 700 } };
    const withLayers = {
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [txt, eff, grad] } : pn) }],
    };
    const stored = stripDerivableDocument(withLayers);
    const layers = stored.pages[0]!.panels[0]!.layers as unknown as Record<string, unknown>[];
    expect(layers[0]!.affine).toEqual(rot);
    expect(layers[1]!.affine).toEqual({ ...rot, e: 600 });
    expect(layers[2]!.affine).toEqual({ ...rot, e: 700 });
    const back = expandStoredDocument(stored);
    const bl = back.pages[0]!.panels[0]!.layers;
    expect(bl[0]).toMatchObject({ kind: "text", affine: rot });
    expect(bl[1]).toMatchObject({ kind: "effect_lines", affine: { ...rot, e: 600 } });
    expect(bl[2]).toMatchObject({ kind: "gradient", affine: { ...rot, e: 700 } });
    // Default placement affine is omitted in stored form.
    const plain = stripDerivableDocument({
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [createGradientLayer(rect, "#fff", "#fff", ids)] } : pn) }],
    });
    expect(plain.pages[0]!.panels[0]!.layers[0]).not.toHaveProperty("affine");
  });
});

describe("stamp layer (keim 2026-12-28 multi-stamp)", () => {
  it("pattern set / placement ids / active round-trip; outline never stored", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, { width: 800, height: 1000, template: "none" });
    const page = doc.pages[0]!;
    const placement = {
      patternId: "heart",
      matrix: { a: 0.25, b: 0, c: 0, d: 0.25, e: 100, f: 120 },
    };
    const stamp = {
      id: "layer-stamp", name: "スタンプ", visible: true, locked: false,
      blend: "source-over" as const, alpha: 100, contentVersion: 1,
      kind: "stamp" as const,
      patterns: [
        { id: "star", width: 256, height: 256 },
        { id: "heart", width: 256, height: 256, enabled: false },
      ],
      activePatternId: "random",
      color: "#ff0000", outlineColor: "#ffffff",
      size: 60, outlineWidth: 4,
      rect: { minX: 100, minY: 120, maxX: 164, maxY: 184 },
      affine: { a: 1, b: 0, c: 0, d: 1, e: 100, f: 120 },
      placements: [placement],
    };
    const withLayers = {
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [stamp] } : pn) }],
    };
    const stored = stripDerivableDocument(withLayers);
    const layer = stored.pages[0]!.panels[0]!.layers[0] as unknown as Record<string, unknown>;
    expect(layer.kind).toBe("stamp");
    expect(layer.patterns).toEqual([
      { id: "star", width: 256, height: 256 },
      { id: "heart", width: 256, height: 256, enabled: false },
    ]);
    expect(layer.activePatternId).toBe("random");
    expect(layer.placements).toEqual([placement]);
    expect(layer).not.toHaveProperty("outline");
    const back = expandStoredDocument(stored).pages[0]!.panels[0]!.layers[0]!;
    expect(back).toMatchObject({
      kind: "stamp", activePatternId: "random", color: "#ff0000",
      outlineColor: "#ffffff", size: 60, outlineWidth: 4,
      placements: [placement],
    });
    expect("outline" in back).toBe(false);
  });

  it("archive pattern files stored; archived list dedupes by file", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, { width: 800, height: 1000, template: "none" });
    const page = doc.pages[0]!;
    const base = {
      name: "スタンプ", visible: true, locked: false,
      blend: "source-over" as const, alpha: 100, contentVersion: 1,
      kind: "stamp" as const,
      activePatternId: "stamp-layer-stamp-0",
      color: "#ff0000", outlineColor: "#ffffff",
      size: 60, outlineWidth: 4,
      rect: { minX: 100, minY: 120, maxX: 164, maxY: 184 },
      affine: { a: 1, b: 0, c: 0, d: 1, e: 100, f: 120 },
      placements: [{
        patternId: "stamp-layer-stamp-0",
        matrix: { a: 0.25, b: 0, c: 0, d: 0.25, e: 100, f: 120 },
      }],
    };
    const archived = {
      ...base, id: "layer-stamp",
      patterns: [{
        id: "stamp-layer-stamp-0", width: 256, height: 256,
        file: "stamp-layer-stamp-0.png",
        url: "files/pages/page-1/panel-1/stamp-layer-stamp-0.png",
      }],
    };
    const globalOnly = {
      ...base, id: "layer-stamp-2",
      patterns: [{ id: "star", width: 256, height: 256 }],
    };
    const withLayers = {
      ...doc,
      pages: [{ ...page, panels: page.panels.map((pn, i) =>
        i === 0 ? { ...pn, layers: [archived, globalOnly] } : pn) }],
    };
    const stored = stripDerivableDocument(withLayers);
    const layers = stored.pages[0]!.panels[0]!.layers as unknown as Record<string, unknown>[];
    const pats0 = layers[0]!.patterns as Record<string, unknown>[];
    expect(pats0[0]!.file).toBe("stamp-layer-stamp-0.png");
    // url rides the local slot like source.imageUrl; the
    // backend drops it from page.json.
    expect(pats0[0]!.url).toContain("stamp-layer-stamp-0.png");
    const pats1 = layers[1]!.patterns as Record<string, unknown>[];
    expect(pats1[0]).not.toHaveProperty("file");
    const list = archivedStampPatternsOf(withLayers);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "stamp-layer-stamp-0",
      patternFile: "stamp-layer-stamp-0.png", archived: true,
    });
    expect(archivedStampPatternsOf(null)).toEqual([]);
  });
});

describe("panel collection edits", () => {
  it("add / remove / hit-test topmost", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0);
    let page = doc.pages[0]!;
    const a = createPanel(rect, ids);
    const b = createPanel({ minX: 200, minY: 200, maxX: 600, maxY: 500 }, ids);
    page = addPanel(addPanel(page, a), b);
    expect(page.panels).toHaveLength(2);
    // Overlap region picks the later (top) panel.
    expect(panelAtPoint(page, 300, 300)?.id).toBe(b.id);
    expect(panelAtPoint(page, 120, 120)?.id).toBe(a.id);
    expect(panelAtPoint(page, 900, 900)).toBeNull();
    page = removePanel(page, b.id);
    expect(page.panels.map((p) => p.id)).toEqual([a.id]);
  });

  it("moveLayerToPanel crosses panels, cap rejects", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0);
    let page = doc.pages[0]!;
    const a = createPanel(rect, ids);
    const b = createPanel({ minX: 200, minY: 200, maxX: 600, maxY: 500 }, ids);
    const layer = createTextLayer(
      DEFAULT_BALLOON_PARAMS,
      { minX: 100, minY: 100, maxX: 300, maxY: 300 }, null, ids);
    page = addPanel(addPanel(page,
      { ...a, layers: [layer] }), b);
    const moved = moveLayerToPanel(page, a.id, layer, b.id)!;
    expect(moved.panels.find((p) => p.id === a.id)?.layers).toHaveLength(0);
    expect(moved.panels.find((p) => p.id === b.id)?.layers[0]?.id)
      .toBe(layer.id);
    const full = {
      ...b,
      layers: Array.from({ length: 10 }, () => layer),
    };
    const capped = addPanel(addPanel(doc.pages[0]!,
      { ...a, layers: [layer] }), full);
    expect(moveLayerToPanel(capped, a.id, layer, b.id)).toBeNull();
  });

  it("duplicatePanel assigns fresh ids and offsets", () => {
    const ids = seqIds();
    const panel = createPanel(rect, ids);
    const layer = createServerImageLayer(
      { kind: "job", id: 1 },
      null,
      10,
      10,
      { a: 1, b: 0, c: 0, d: 1, e: 100, f: 100 },
      ids,
    );
    const copy = duplicatePanel({ ...panel, layers: [layer] }, 24, 24, ids);
    expect(copy.id).not.toBe(panel.id);
    expect(copy.layers[0]?.id).not.toBe(layer.id);
    expect(frameBBox(copy.frame).minX).toBe(124);
  });

  it("layer cap is 10 per panel", () => {
    const ids = seqIds();
    const panel = createPanel(rect, ids);
    const layers = Array.from({ length: MANGA_LAYER_MAX }, () =>
      createTextLayer(DEFAULT_TEXT_PARAMS, rect, null, ids),
    );
    expect(canAddLayer({ ...panel, layers: layers.slice(0, 9) })).toBe(true);
    expect(canAddLayer({ ...panel, layers })).toBe(false);
  });

  it("referencedAssetIds collects local assets only", () => {
    const doc = createDocumentFromServerImage(
      "t",
      { kind: "job", id: 1 },
      null,
      10,
      10,
      seqIds(),
      0,
    );
    expect(referencedAssetIds(doc)).toEqual([]);
    const panel = doc.pages[0]!.panels[0]!;
    const layer = panel.layers[0]!;
    if (layer.kind === "image") {
      const edited = markLayerPixelEdited(layer, "asset-9");
      const next = {
        ...doc,
        pages: [
          {
            ...doc.pages[0]!,
            panels: [{ ...panel, layers: [edited] }],
          },
        ],
      };
      expect(referencedAssetIds(next)).toEqual(["asset-9"]);
    }
  });
});

describe("DirtyTracker", () => {
  it("marks, clears and lists", () => {
    const t = new DirtyTracker();
    t.mark("a");
    t.mark("b");
    t.mark("a");
    expect(t.has("a")).toBe(true);
    expect(t.ids().sort()).toEqual(["a", "b"]);
    t.clear("a");
    expect(t.has("a")).toBe(false);
  });
});

describe("splitPanel (keim 2026-12-22)", () => {
  const rect = { minX: 100, minY: 200, maxX: 500, maxY: 800 };
  it("vertical split halves left/right with independent layers", () => {
    const ids = seqIds();
    const panel = createPanel(rect, ids);
    const layer = createServerImageLayer(
      { kind: "job", id: 7 }, null, 400, 600,
      { a: 1, b: 0, c: 0, d: 1, e: 100, f: 200 }, ids,
    );
    const [a, b] = splitPanel({ ...panel, layers: [layer] }, "vertical", ids);
    expect(frameBBox(a.frame)).toEqual({ minX: 100, minY: 200, maxX: 300, maxY: 800 });
    expect(frameBBox(b.frame)).toEqual({ minX: 300, minY: 200, maxX: 500, maxY: 800 });
    expect(a.id).toBe(panel.id);
    expect(b.id).not.toBe(panel.id);
    expect(a.layers).toHaveLength(1);
    expect(b.layers).toHaveLength(1);
    expect(a.layers[0]?.id).not.toBe(layer.id);
    expect(b.layers[0]?.id).not.toBe(a.layers[0]?.id);
    // Page coordinates unchanged: picture continues across cut.
    const la = a.layers[0];
    if (la?.kind === "image") expect(la.affine.e).toBe(100);
  });
  it("horizontal split halves top/bottom", () => {
    const ids = seqIds();
    const panel = createPanel(rect, ids);
    const [a, b] = splitPanel(panel, "horizontal", ids);
    expect(frameBBox(a.frame)).toEqual({ minX: 100, minY: 200, maxX: 500, maxY: 500 });
    expect(frameBBox(b.frame)).toEqual({ minX: 100, minY: 500, maxX: 500, maxY: 800 });
  });
  it("splitPanelInPage inserts halves in place", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0);
    const page = doc.pages[0]!;
    const p1 = createPanel(rect, ids);
    const p2 = createPanel({ minX: 0, minY: 900, maxX: 100, maxY: 1000 }, ids);
    const withPanels = { ...page, panels: [p1, p2] };
    const next = splitPanelInPage(withPanels, p1.id, "vertical", ids);
    expect(next.panels).toHaveLength(3);
    expect(next.panels[0]?.id).toBe(p1.id);
    expect(next.panels[2]?.id).toBe(p2.id);
    expect(splitPanelInPage(withPanels, "missing", "vertical", ids)).toBe(withPanels);
  });
});

describe("new page size + templates (keim 2026-12-22)", () => {
  const aspect = (label: string) =>
    MANGA_ASPECT_OPTIONS.find((a) => a.label === label)!;

  it("computes size from long side + aspect, 20px rounding", () => {
    expect(computePageSize(2400, aspect("1:√2"))).toEqual({ width: 1700, height: 2400 });
    expect(computePageSize(2400, aspect("√2:1"))).toEqual({ width: 2400, height: 1700 });
    expect(computePageSize(1200, aspect("4:3"))).toEqual({ width: 1200, height: 900 });
    expect(computePageSize(1600, aspect("1:1"))).toEqual({ width: 1600, height: 1600 });
    expect(computePageSize(3200, aspect("3:4"))).toEqual({ width: 2400, height: 3200 });
    // 1200/sqrt(2)=848.5 -> 840 (20px unit).
    expect(computePageSize(1200, aspect("1:√2"))).toEqual({ width: 840, height: 1200 });
  });

  it("none template is one frameless full-page panel", () => {
    const panels = templatePanels(1700, 2400, "none", seqIds());
    expect(panels).toHaveLength(1);
    expect(panels[0]!.frame.style).toBe("frameless");
    expect(frameBBox(panels[0]!.frame)).toEqual({ minX: 0, minY: 0, maxX: 1700, maxY: 2400 });
  });

  it("one template insets by 8% of the long side", () => {
    const panels = templatePanels(1700, 2400, "one", seqIds());
    expect(panels).toHaveLength(1);
    // margin = 2400*0.08 = 192
    expect(frameBBox(panels[0]!.frame)).toEqual({ minX: 192, minY: 192, maxX: 1508, maxY: 2208 });
  });

  it("split templates divide remaining height by ratio with 2% gap", () => {
    // inner height 2016, gap 48, available 1968.
    const s22 = templatePanels(1700, 2400, "split22", seqIds());
    expect(s22).toHaveLength(2);
    expect(frameBBox(s22[0]!.frame)).toEqual({ minX: 192, minY: 192, maxX: 1508, maxY: 1176 });
    expect(frameBBox(s22[1]!.frame)).toEqual({ minX: 192, minY: 1224, maxX: 1508, maxY: 2208 });
    const s13 = templatePanels(1700, 2400, "split13", seqIds());
    expect(frameBBox(s13[0]!.frame).maxY).toBe(192 + 492);
    expect(frameBBox(s13[1]!.frame).minY).toBe(192 + 492 + 48);
    const s31 = templatePanels(1700, 2400, "split31", seqIds());
    expect(frameBBox(s31[0]!.frame).maxY).toBe(192 + 1476);
    expect(frameBBox(s31[1]!.frame).maxY).toBe(2208);
  });

  it("margin/gap percents parameterize templates (keim 2026-12-22)", () => {
    // margin 5% of 2400 = 120, gap 4% = 96.
    const panels = templatePanels(1700, 2400, "split22", seqIds(), 5, 4);
    expect(frameBBox(panels[0]!.frame).minX).toBe(120);
    expect(frameBBox(panels[0]!.frame).minY).toBe(120);
    const gap = frameBBox(panels[1]!.frame).minY - frameBBox(panels[0]!.frame).maxY;
    expect(gap).toBe(96);
    // 0% margin/gap: panels touch page edges and each other.
    const zero = templatePanels(1700, 2400, "split22", seqIds(), 0, 0);
    expect(frameBBox(zero[0]!.frame)).toEqual({ minX: 0, minY: 0, maxX: 1700, maxY: 1200 });
    expect(frameBBox(zero[1]!.frame).minY).toBe(1200);
    // none ignores margin/gap.
    const none = templatePanels(1700, 2400, "none", seqIds(), 20, 20);
    expect(frameBBox(none[0]!.frame)).toEqual({ minX: 0, minY: 0, maxX: 1700, maxY: 2400 });
  });

  it("createDocument accepts a new-page spec", () => {
    const doc = createDocument("t", seqIds(), 1, { width: 1200, height: 900, template: "split22" });
    expect(doc.pages[0]?.width).toBe(1200);
    expect(doc.pages[0]?.height).toBe(900);
    expect(doc.pages[0]?.panels).toHaveLength(2);
  });
});

describe("page settings (keim 2026-12-22)", () => {
  it("converts margin/gap percent of the long side to px", () => {
    expect(percentOfLongSide(1700, 2400, 8)).toBe(192);
    expect(percentOfLongSide(1700, 2400, 2)).toBe(48);
    expect(percentOfLongSide(2400, 1700, 8)).toBe(192);
    // Defaults (keim 2026-12-23): margin 8%, vertical gap
    // 2% (48), horizontal gap 0.8% (19), frame width 10px.
    expect(defaultPageSettings(1700, 2400)).toEqual({
      marginPx: 192,
      gapVerticalPx: 48,
      gapHorizontalPx: 19,
      frameWidthPx: 10,
    });
    expect(defaultPageSettings(1700, 2400, 5, 4, 1, 10)).toEqual({
      marginPx: 120,
      gapVerticalPx: 96,
      gapHorizontalPx: 24,
      frameWidthPx: 10,
    });
    const settings = defaultPageSettings(1700, 2400);
    // 左右分割 (vertical cut) uses the horizontal gap,
    // 上下分割 (horizontal cut) the vertical gap.
    expect(gapForDirection(settings, "vertical")).toBe(19);
    expect(gapForDirection(settings, "horizontal")).toBe(48);
  });

  it("createDocument stores px settings from the spec", () => {
    const doc = createDocument("t", seqIds(), 1, {
      width: 1700, height: 2400, template: "one",
      marginPercent: 5, gapVerticalPercent: 4,
      gapHorizontalPercent: 1, frameWidthPx: 10,
    });
    expect(doc.pages[0]?.settings).toEqual({
      marginPx: 120, gapVerticalPx: 96, gapHorizontalPx: 24,
      frameWidthPx: 10,
    });
  });

  it("expandStoredDocument fills omitted settings with page defaults", () => {
    const doc = createDocument("t", seqIds(), 1);
    const stored = {
      ...doc,
      pages: doc.pages.map(({ settings: _dropped, ...page }) => page),
    };
    const expanded = expandStoredDocument(stored as typeof doc);
    expect(expanded.pages[0]?.settings).toEqual({
      marginPx: 192, gapVerticalPx: 48, gapHorizontalPx: 19,
      frameWidthPx: 10,
    });
    expect(pageSettingsOf(expanded.pages[0]!)).toEqual(
      expanded.pages[0]?.settings,
    );
  });

  it("split retreats each half by gapPx/2", () => {
    const ids = seqIds();
    const panel = createPanel(
      { minX: 100, minY: 200, maxX: 500, maxY: 800 }, ids,
    );
    const [a, b] = splitPanel(panel, "vertical", ids, undefined, 48);
    expect(frameBBox(a.frame).maxX).toBe(276);
    expect(frameBBox(b.frame).minX).toBe(324);
    const [c, d] = splitPanel(panel, "horizontal", ids, undefined, 48);
    expect(frameBBox(c.frame).maxY).toBe(476);
    expect(frameBBox(d.frame).minY).toBe(524);
  });

  it("slanted free-panel split vertices stay on the parent edges", () => {
    // Same intersection rule as the split tree (keim
    // 2026-12-22): offset cut line x parent edge.
    const ids = seqIds();
    const panel = createPanel(
      { minX: 0, minY: 0, maxX: 1000, maxY: 800 }, ids,
    );
    const slanted = {
      ...panel,
      frame: {
        ...panel.frame,
        points: [
          { x: 0, y: 100 }, { x: 1000, y: 0 },
          { x: 1000, y: 800 }, { x: 0, y: 800 },
        ] as typeof panel.frame.points,
      },
    };
    const [a, b] = splitPanel(slanted, "vertical", ids, undefined, 48);
    const cross = (p: { x: number; y: number }) =>
      1000 * (p.y - 100) + 100 * p.x;
    expect(Math.abs(cross(a.frame.points[1]!))).toBeLessThan(1005);
    expect(Math.abs(cross(b.frame.points[0]!))).toBeLessThan(1005);
    expect(a.frame.points[2]!.y).toBe(800);
    expect(b.frame.points[3]!.y).toBe(800);
  });

  it("splitPanelInPage uses the page gap setting by default", () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, {
      width: 1700, height: 2400, template: "one",
      marginPercent: 8, gapVerticalPercent: 2,
      gapHorizontalPercent: 0.8, frameWidthPx: 10,
    });
    const page = doc.pages[0]!;
    // 上下分割: vertical gap 2% of 2400 = 48.
    const next = splitPanelInPage(page, page.panels[0]!.id, "horizontal", ids);
    const gap =
      frameBBox(next.panels[1]!.frame).minY -
      frameBBox(next.panels[0]!.frame).maxY;
    expect(gap).toBe(48);
    // 左右分割: horizontal gap 0.8% of 2400 = 19.
    const side = splitPanelInPage(page, page.panels[0]!.id, "vertical", ids);
    const sideGap =
      frameBBox(side.panels[1]!.frame).minX -
      frameBBox(side.panels[0]!.frame).maxX;
    expect(sideGap).toBe(19);
  });

});

describe("split tree (keim 2026-12-22)", () => {
  const treePage = () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, {
      width: 1700, height: 2400, template: "split22",
      marginPercent: 8, gapVerticalPercent: 2, gapHorizontalPercent: 0.8, frameWidthPx: 10,
    });
    return { ids, page: doc.pages[0]! };
  };

  it("template split22 builds a tree with the old geometry", () => {
    const { page } = treePage();
    expect(page.splitTree?.kind).toBe("split");
    expect(page.panels).toHaveLength(2);
    expect(frameBBox(page.panels[0]!.frame)).toEqual({
      minX: 192, minY: 192, maxX: 1508, maxY: 1176,
    });
    expect(frameBBox(page.panels[1]!.frame)).toEqual({
      minX: 192, minY: 1224, maxX: 1508, maxY: 2208,
    });
    expect(isTreePanel(page, page.panels[0]!.id)).toBe(true);
  });

  it("none template stays a free frameless panel", () => {
    const doc = createDocument("t", seqIds(), 0, {
      width: 1700, height: 2400, template: "none",
    });
    expect(doc.pages[0]!.splitTree ?? null).toBeNull();
    expect(doc.pages[0]!.panels[0]!.frame.style).toBe("frameless");
  });

  it("reading order is right-first for vertical splits in rtl", () => {
    const { ids, page } = treePage();
    const top = page.panels[0]!;
    const next = splitLeafInPage(page, top.id, "vertical", ids);
    expect(next.panels).toHaveLength(3);
    const order = readingOrderOf(next);
    // Top row split vertically: right half reads first.
    const topRow = next.panels.filter(
      (p) => frameBBox(p.frame).minY === 192,
    );
    const right = topRow.reduce((a, b) =>
      frameBBox(a.frame).minX > frameBBox(b.frame).minX ? a : b,
    );
    const left = topRow.reduce((a, b) =>
      frameBBox(a.frame).minX < frameBBox(b.frame).minX ? a : b,
    );
    expect(order.get(right.id)).toBe(1);
    expect(order.get(left.id)).toBe(2);
    expect(order.get(page.panels[1]!.id)).toBe(3);
    // Gap between the halves is the page gap setting.
    const gap =
      frameBBox(right.frame).minX - frameBBox(left.frame).maxX;
    // 左右分割 gap = horizontal 0.8% of 2400 = 19 (keim 2026-12-23).
    expect(gap).toBe(19);
  });

  it("angle clamps to quadrilateral children (dynamic limit)", () => {
    const parent = [
      { x: 0, y: 0 }, { x: 1000, y: 0 },
      { x: 1000, y: 800 }, { x: 0, y: 800 },
    ] as const;
    const quad = [...parent] as unknown as Parameters<
      typeof splitLineGeometry
    >[0];
    // Center split tolerates a large angle; near-edge split
    // tolerates much less (keim 2026-12-22).
    expect(splitLineGeometry(quad, "vertical", 0.5, 40, 48)).not.toBeNull();
    expect(splitLineGeometry(quad, "vertical", 0.08, 40, 48)).toBeNull();
    const clamped = clampSplitParams(quad, "vertical", 0.08, 40, 48);
    expect(clamped.angle).toBeLessThan(40);
    expect(clamped.angle).toBeGreaterThan(0);
    expect(
      splitLineGeometry(quad, "vertical", clamped.ratio, clamped.angle, 48),
    ).not.toBeNull();
    // Ratio clamps to the minimum panel size.
    const r = clampSplitParams(quad, "vertical", 0.001, 0, 48);
    expect(r.ratio).toBeGreaterThan(0.03);
    expect(
      splitLineGeometry(quad, "vertical", r.ratio, r.angle, 48),
    ).not.toBeNull();
  });

  it("angled split children stay quadrilaterals with gap", () => {
    const { ids, page } = treePage();
    const split = splitLeafInPage(page, page.panels[0]!.id, "vertical", ids);
    const line = computeSplitTree(split).lines.find(
      (l) => l.dir === "vertical",
    )!;
    const angled = updateSplitNode(split, line.nodeId, { angle: 20 });
    const leaves = computeSplitTree(angled).leaves;
    expect(leaves).toHaveLength(3);
    for (const leaf of leaves) expect(leaf.points).toHaveLength(4);
    const topRow = angled.panels.filter(
      (p) => frameBBox(p.frame).minY <= 192,
    );
    expect(topRow).toHaveLength(2);
    // Slanted cut: top edge endpoints differ in y from bottom.
    const left = topRow.reduce((a, b) =>
      frameBBox(a.frame).minX < frameBBox(b.frame).minX ? a : b,
    );
    expect(left.frame.points[1]!.x).not.toBe(left.frame.points[2]!.x);
  });

  it("angled split vertices are intersections with the parent edges", () => {
    // keim 2026-12-22: the vertex is where the gap-offset
    // split line meets the parent frame edge, so the outer
    // edge stays straight instead of bending at the cut.
    const parent = [
      { x: 0, y: 0 }, { x: 1000, y: 0 },
      { x: 1000, y: 800 }, { x: 0, y: 800 },
    ] as unknown as Parameters<typeof splitLineGeometry>[0];
    const geo = splitLineGeometry(parent, "vertical", 0.5, 20, 48)!;
    // Both children keep their top vertices on y=0 and their
    // bottom vertices on y=800 (the parent's straight edges).
    expect(geo.first[0]).toEqual({ x: 0, y: 0 });
    expect(geo.first[1].y).toBe(0);
    expect(geo.first[2].y).toBe(800);
    expect(geo.first[3]).toEqual({ x: 0, y: 800 });
    expect(geo.second[0].y).toBe(0);
    expect(geo.second[1]).toEqual({ x: 1000, y: 0 });
    expect(geo.second[2]).toEqual({ x: 1000, y: 800 });
    expect(geo.second[3].y).toBe(800);
    // The gap along the top edge is wider than gapPx (the
    // angled line crosses it obliquely), while the
    // perpendicular distance between the cut edges is gapPx.
    expect(geo.second[0].x - geo.first[1].x).toBeGreaterThan(48);
    const cut = {
      x: geo.first[2].x - geo.first[1].x,
      y: geo.first[2].y - geo.first[1].y,
    };
    const cutLen = Math.hypot(cut.x, cut.y);
    const dist =
      Math.abs(
        cut.x * (geo.second[0].y - geo.first[1].y) -
          cut.y * (geo.second[0].x - geo.first[1].x),
      ) / cutLen;
    expect(dist).toBeCloseTo(48, 0);
    // Horizontal angled split: side vertices stay on x=0 /
    // x=1000.
    const h = splitLineGeometry(parent, "horizontal", 0.5, 20, 48)!;
    expect(h.first[0]).toEqual({ x: 0, y: 0 });
    expect(h.first[1]).toEqual({ x: 1000, y: 0 });
    expect(h.first[2].x).toBe(1000);
    expect(h.first[3].x).toBe(0);
    expect(h.second[0].x).toBe(0);
    expect(h.second[1].x).toBe(1000);
    expect(h.second[2]).toEqual({ x: 1000, y: 800 });
    expect(h.second[3]).toEqual({ x: 0, y: 800 });
  });

  it("angled split in a trapezoid parent keeps vertices on its edges", () => {
    // Nested split: the parent's top edge is itself slanted;
    // child vertices must lie on that slanted line.
    const parent = [
      { x: 0, y: 100 }, { x: 1000, y: 0 },
      { x: 1000, y: 800 }, { x: 0, y: 800 },
    ] as unknown as Parameters<typeof splitLineGeometry>[0];
    const geo = splitLineGeometry(parent, "vertical", 0.5, 15, 48)!;
    const cross = (p: { x: number; y: number }) =>
      (1000 - 0) * (p.y - 100) - (0 - 100) * (p.x - 0);
    // Collinear with the top edge within rounding (edge
    // length ~1005, so |cross| < ~1005 means <1px off).
    expect(Math.abs(cross(geo.first[1]))).toBeLessThan(1005);
    expect(Math.abs(cross(geo.second[0]))).toBeLessThan(1005);
    expect(geo.first[2].y).toBe(800);
    expect(geo.second[3].y).toBe(800);
  });

  it("bleed pushes vertices frameWidth/2 + 10px past the page border", () => {
    const { page } = treePage();
    const top = page.panels[0]!;
    // Page frame width 10px: out = 10/2 + 10 = 15.
    const bled = setLeafBleed(page, top.id, "top", true);
    const panel = bled.panels.find((p) => p.id === top.id)!;
    expect(panel.frame.points[0]!.y).toBe(-15);
    expect(panel.frame.points[1]!.y).toBe(-15);
    // Per-panel frame width drives the expansion.
    const wide = setLeafBleed(
      setPanelFrameWidth(page, top.id, 20), top.id, "left", true,
    );
    const widePanel = wide.panels.find((p) => p.id === top.id)!;
    expect(widePanel.frame.points[0]!.x).toBe(-20);
    expect(widePanel.frame.points[3]!.x).toBe(-20);
    const restored = setLeafBleed(bled, top.id, "top", false);
    expect(
      restored.panels.find((p) => p.id === top.id)!.frame.points[0]!.y,
    ).toBe(192);
  });

  it("bleed availability follows page-edge adjacency", () => {
    // keim 2026-12-24: the bleed buttons enable only the
    // sides adjacent to the page edge. treePage is a
    // top/bottom split: the top leaf touches top/left/
    // right, the bottom leaf bottom/left/right.
    const { ids, page } = treePage();
    const leaves = computeSplitTree(page).leaves;
    expect(leaves[0]!.bleedAvailable).toEqual({
      top: true, bottom: false, left: true, right: true,
    });
    expect(leaves[1]!.bleedAvailable).toEqual({
      top: false, bottom: true, left: true, right: true,
    });
    // After a left/right split of the top leaf, the right
    // half (reading order 1) no longer touches the left
    // edge; an angled cut keeps top adjacency.
    const split = splitLeafInPage(page, page.panels[0]!.id, "vertical", ids);
    const line = computeSplitTree(split).lines.find(
      (l) => l.dir === "vertical",
    )!;
    const angled = updateSplitNode(split, line.nodeId, { angle: 20 });
    const topRight = computeSplitTree(angled).leaves[0]!;
    expect(topRight.bleedAvailable).toEqual({
      top: true, bottom: false, left: false, right: true,
    });
    // A stored bleed on a non-adjacent side is kept as
    // data (no validation): the vertices still expand.
    const stored = setLeafBleed(page, page.panels[0]!.id, "bottom", true);
    const panel = stored.panels.find((p) => p.id === page.panels[0]!.id)!;
    expect(panel.frame.points[2]!.y).toBe(2400 + 15);
  });

  it("angled bleed vertices follow the frame extension lines", () => {
    // keim 2026-12-23: the vertex is the slanted frame
    // edge's extension meeting the pushed-out page border,
    // so the two frames sharing an angled split stay
    // parallel instead of bending at the border.
    const quad = [
      { x: 200, y: 200 }, { x: 800, y: 200 },
      { x: 900, y: 1000 }, { x: 200, y: 1000 },
    ] as Parameters<typeof applyBleedToQuad>[0];
    const bled = applyBleedToQuad(quad, { top: true }, 1700, 2400, 15);
    expect(bled[0]).toEqual({ x: 200, y: -15 });
    // Right edge direction (100, 800): extended from y=200
    // to y=-15 it shifts x by -100 * 215 / 800 = -26.875.
    expect(bled[1]!.y).toBe(-15);
    expect(bled[1]!.x).toBe(773);
    // The extended edge stays collinear with the original.
    const cross =
      (900 - 800) * (bled[1]!.y - 200) - (1000 - 200) * (bled[1]!.x - 800);
    expect(Math.abs(cross)).toBeLessThan(1000);
    // Corner bleed on two sides lands on the pushed-out
    // corner; the other vertices follow their extensions.
    const corner = applyBleedToQuad(
      quad, { top: true, right: true }, 1700, 2400, 15,
    );
    expect(corner[1]).toEqual({ x: 1715, y: -15 });
    expect(corner[2]!.x).toBe(1715);
    expect(corner[2]!.y).toBe(1000);
  });

  it("angled split bleed keeps the shared frames parallel", () => {
    const { ids, page } = treePage();
    const split = splitLeafInPage(page, page.panels[0]!.id, "vertical", ids);
    const line = computeSplitTree(split).lines.find(
      (l) => l.dir === "vertical",
    )!;
    const angled = updateSplitNode(split, line.nodeId, { angle: 20 });
    const topPanels = angled.panels
      .filter((p) => frameBBox(p.frame).minY === 192)
      .sort((x, y) => frameBBox(x.frame).minX - frameBBox(y.frame).minX);
    expect(topPanels).toHaveLength(2);
    let bled = angled;
    for (const p of topPanels) bled = setLeafBleed(bled, p.id, "top", true);
    const [a, b] = topPanels.map(
      (p) => bled.panels.find((q) => q.id === p.id)!.frame.points,
    );
    // Both top vertices sit on the pushed-out border.
    for (const pts of [a!, b!]) {
      expect(pts[0]!.y).toBe(-15);
      expect(pts[1]!.y).toBe(-15);
    }
    // The facing cut edges (a: TR->BR, b: TL->BL) stay
    // parallel: direction cross product ~0 relative to the
    // edge lengths (rounding only).
    const da = { x: a![2]!.x - a![1]!.x, y: a![2]!.y - a![1]!.y };
    const db = { x: b![3]!.x - b![0]!.x, y: b![3]!.y - b![0]!.y };
    const cross = Math.abs(da.x * db.y - da.y * db.x);
    expect(cross).toBeLessThan(
      Math.hypot(da.x, da.y) * Math.hypot(db.x, db.y) * 0.01,
    );
    // Extension, not axis projection: the cut vertices moved
    // sideways from their pre-bleed x.
    const before = topPanels.map((p) => p.frame.points);
    expect(a![1]!.x).not.toBe(before[0]![1]!.x);
    expect(b![0]!.x).not.toBe(before[1]![0]!.x);
  });

  it("leaf deletion promotes the sibling; settings resync frames", () => {
    const { page } = treePage();
    const removed = removeLeafInPage(page, page.panels[0]!.id);
    expect(removed.panels).toHaveLength(1);
    expect(frameBBox(removed.panels[0]!.frame)).toEqual({
      minX: 192, minY: 192, maxX: 1508, maxY: 2208,
    });
    const resynced = syncSplitTree({
      ...page,
      settings: {
        marginPx: 100, gapVerticalPx: 20, gapHorizontalPx: 20,
        frameWidthPx: 4,
      },
    });
    expect(frameBBox(resynced.panels[0]!.frame).minX).toBe(100);
    const gap =
      frameBBox(resynced.panels[1]!.frame).minY -
      frameBBox(resynced.panels[0]!.frame).maxY;
    expect(gap).toBe(20);
  });

  it("expandStoredDocument keeps a valid split tree", () => {
    const { page } = treePage();
    const doc = createDocument("t", seqIds(), 0);
    const expanded = expandStoredDocument(
      JSON.parse(JSON.stringify({ ...doc, pages: [page] })) as typeof doc,
    );
    expect(expanded.pages[0]!.splitTree?.kind).toBe("split");
    expect(expanded.pages[0]!.panels).toHaveLength(2);
  });
});

describe("per-item gap / frame width (keim 2026-12-23)", () => {
  const treePage = () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, {
      width: 1700, height: 2400, template: "split22",
      marginPercent: 8, gapVerticalPercent: 2,
      gapHorizontalPercent: 0.8, frameWidthPx: 10,
    });
    return { ids, page: doc.pages[0]! };
  };

  it("split line gap override beats the page default, null clears", () => {
    const { page } = treePage();
    const line = computeSplitTree(page).lines[0]!;
    expect(line.gapPx).toBe(48);
    expect(line.gapOverridden).toBe(false);
    const widened = updateSplitNode(page, line.nodeId, { gapPx: 100 });
    const gap =
      frameBBox(widened.panels[1]!.frame).minY -
      frameBBox(widened.panels[0]!.frame).maxY;
    expect(gap).toBe(100);
    expect(computeSplitTree(widened).lines[0]?.gapOverridden).toBe(true);
    // Page settings change does not move an overridden line.
    const resynced = syncSplitTree({
      ...widened,
      settings: {
        marginPx: 192, gapVerticalPx: 20, gapHorizontalPx: 20,
        frameWidthPx: 10,
      },
    });
    expect(
      frameBBox(resynced.panels[1]!.frame).minY -
        frameBBox(resynced.panels[0]!.frame).maxY,
    ).toBe(100);
    const cleared = updateSplitNode(widened, line.nodeId, { gapPx: null });
    expect(
      frameBBox(cleared.panels[1]!.frame).minY -
        frameBBox(cleared.panels[0]!.frame).maxY,
    ).toBe(48);
  });

  it("directional page gaps apply per split direction in the tree", () => {
    const { ids, page } = treePage();
    const split = splitLeafInPage(page, page.panels[0]!.id, "vertical", ids);
    const topRow = split.panels.filter(
      (p) => frameBBox(p.frame).minY === 192,
    );
    const [left, right] = [...topRow].sort(
      (a, b) => frameBBox(a.frame).minX - frameBBox(b.frame).minX,
    );
    // 左右分割 gap = horizontal 0.8% = 19.
    expect(frameBBox(right!.frame).minX - frameBBox(left!.frame).maxX).toBe(19);
  });

  it("per-panel frame width override, leaf and free, null clears", () => {
    const { page } = treePage();
    const panel = page.panels[0]!;
    expect(frameWidthOf(page, panel)).toBe(10);
    const thick = setPanelFrameWidth(page, panel.id, 24);
    const thickPanel = thick.panels.find((p) => p.id === panel.id)!;
    expect(frameWidthOf(thick, thickPanel)).toBe(24);
    // Survives a resync (held on the leaf).
    const resynced = syncSplitTree(thick);
    expect(
      frameWidthOf(resynced, resynced.panels.find((p) => p.id === panel.id)!),
    ).toBe(24);
    const cleared = setPanelFrameWidth(thick, panel.id, null);
    expect(
      frameWidthOf(cleared, cleared.panels.find((p) => p.id === panel.id)!),
    ).toBe(10);
    // Free panel carries it on the frame.
    const free = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const withFree = { ...page, panels: [...page.panels, free] };
    const freeThick = setPanelFrameWidth(withFree, free.id, 3);
    expect(
      frameWidthOf(freeThick, freeThick.panels.find((p) => p.id === free.id)!),
    ).toBe(3);
  });

  it("frame width 0 is the preset: clears override, stored 0 reads as preset (keim 2026-12-24)", () => {
    const { page } = treePage();
    const panel = page.panels[0]!;
    const thick = setPanelFrameWidth(page, panel.id, 24);
    // Slider 0 clears back to the page settings value and
    // leaves no override in the JSON.
    const preset = setPanelFrameWidth(thick, panel.id, 0);
    const presetPanel = preset.panels.find((p) => p.id === panel.id)!;
    expect(frameWidthOf(preset, presetPanel)).toBe(10);
    expect(presetPanel.frame.widthPx).toBeUndefined();
    // A stored override of 0 reads as the preset (slider 0).
    const stored = {
      ...page,
      panels: page.panels.map((p) =>
        p.id === panel.id
          ? { ...p, frame: { ...p.frame, widthPx: 0 } }
          : p),
    };
    expect(
      frameWidthOf(stored, stored.panels.find((p) => p.id === panel.id)!),
    ).toBe(10);
  });

  it("gap slider stops are the discrete keim values (2026-12-24)", () => {
    expect([...MANGA_GAP_SLIDER_STOPS]).toEqual(
      [0, 10, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300]);
    expect(gapSliderIndex(0)).toBe(0);
    expect(gapSliderIndex(19)).toBe(2); // nearest stop 20
    expect(gapSliderIndex(48)).toBe(5); // nearest stop 50
    expect(gapSliderIndex(100)).toBe(8);
    expect(gapSliderIndex(999)).toBe(MANGA_GAP_SLIDER_STOPS.length - 1);
  });
});

describe("panel draw layers (keim 2026-12-23)", () => {
  const layeredPage = () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, {
      width: 1700, height: 2400, template: "split22",
      marginPercent: 8, gapVerticalPercent: 2,
      gapHorizontalPercent: 0.8, frameWidthPx: 10,
    });
    const page = doc.pages[0]!;
    const whole = { minX: 0, minY: 0, maxX: 1700, maxY: 2400 };
    const fg1 = createPanel(whole, ids, "foreground");
    const bg1 = createPanel(whole, ids, "background");
    const fg2 = createPanel(whole, ids, "foreground");
    const bg2 = createPanel(whole, ids, "background");
    return {
      ids,
      page: { ...page, panels: [...page.panels, fg1, bg1, fg2, bg2] },
      fg1, bg1, fg2, bg2,
    };
  };

  it("paints background -> main -> foreground, stable within a layer", () => {
    const { page, fg1, bg1, fg2, bg2 } = layeredPage();
    const [leaf1, leaf2] = page.panels;
    expect(paintOrderPanels(page).map((p) => p.id)).toEqual([
      bg1.id, bg2.id, leaf1!.id, leaf2!.id, fg1.id, fg2.id,
    ]);
    // Array order itself is untouched (within-layer order).
    expect(page.panels.map((p) => p.id)).toEqual([
      leaf1!.id, leaf2!.id, fg1.id, bg1.id, fg2.id, bg2.id,
    ]);
    // Hit priority is the reverse paint order.
    expect(panelAtPoint(page, 850, 1200)?.id).toBe(fg2.id);
    const bgOnly = {
      ...page,
      panels: page.panels.filter((p) => p.id !== fg1.id && p.id !== fg2.id),
    };
    expect(panelAtPoint(bgOnly, 850, 300)?.id).toBe(leaf1!.id);
  });

  it("tree panels are main only, free panels background/foreground only", () => {
    const { page, fg1 } = layeredPage();
    const leaf = page.panels[0]!;
    expect(drawLayerOf(page, leaf)).toBe("main");
    expect(drawLayerOf(page, fg1)).toBe("foreground");
    // Stored values cannot break the constraint.
    const tampered = {
      ...page,
      panels: page.panels.map((p) =>
        p.id === leaf.id
          ? { ...p, drawLayer: "background" as const }
          : p.id === fg1.id
            ? { ...p, drawLayer: "main" as const }
            : p,
      ),
    };
    expect(drawLayerOf(tampered, tampered.panels[0]!)).toBe("main");
    expect(
      drawLayerOf(tampered, tampered.panels.find((p) => p.id === fg1.id)!),
    ).toBe("foreground");
    // Change requests: free bg/fg works, main and tree are no-ops.
    const moved = setPanelDrawLayer(page, fg1.id, "background");
    expect(moved.panels.find((p) => p.id === fg1.id)?.drawLayer).toBe(
      "background",
    );
    expect(setPanelDrawLayer(page, fg1.id, "main")).toBe(page);
    expect(setPanelDrawLayer(page, leaf.id, "background")).toBe(page);
    // A resync materializes main on leaves and foreground on
    // an invalid free value.
    const synced = syncSplitTree(tampered);
    expect(synced.panels[0]?.drawLayer).toBe("main");
    expect(synced.panels.find((p) => p.id === fg1.id)?.drawLayer).toBe(
      "foreground",
    );
  });

  it("shorthand: omitted drawLayer derives main / foreground", () => {
    const { page, bg1 } = layeredPage();
    const stored = {
      version: 0 as const,
      id: "doc-stored",
      title: "t",
      updatedAt: 0,
      pages: [
        {
          ...page,
          panels: page.panels.map((p) => {
            const { drawLayer: _dropped, ...rest } = p;
            // One free panel already carries background.
            return p.id === bg1.id
              ? { ...rest, drawLayer: "background" as const }
              : rest;
          }),
        },
      ],
    };
    const expanded = expandStoredDocument(stored);
    const mp = expanded.pages[0]!;
    expect(mp.panels[0]?.drawLayer).toBe("main");
    expect(mp.panels[1]?.drawLayer).toBe("main");
    expect(mp.panels.find((p) => p.id === bg1.id)?.drawLayer).toBe(
      "background",
    );
    for (const p of mp.panels.slice(2)) {
      if (p.id !== bg1.id) expect(p.drawLayer).toBe("foreground");
    }
    // No tree at all: every omitted value is foreground.
    const freeStored = expandStoredDocument({
      ...stored,
      pages: [{ ...stored.pages[0]!, splitTree: null }],
    });
    expect(
      freeStored.pages[0]!.panels.map((p) => p.drawLayer),
    ).toEqual([
      "foreground", "foreground", "foreground",
      "background", "foreground", "foreground",
    ]);
  });

  it("duplicate and free split keep the draw layer", () => {
    const ids = seqIds();
    const bg = createPanel(rect, ids, "background");
    expect(duplicatePanel(bg, 10, 10, ids).drawLayer).toBe("background");
    const [a, b] = splitPanel(bg, "vertical", ids);
    expect(a.drawLayer).toBe("background");
    expect(b.drawLayer).toBe("background");
    // Default standalone creation is foreground.
    expect(createPanel(rect, ids).drawLayer).toBe("foreground");
  });
});

describe("panel type three states (keim 2026-12-23)", () => {
  const treePage = () => {
    const ids = seqIds();
    const doc = createDocument("t", ids, 0, {
      width: 1700, height: 2400, template: "split22",
      marginPercent: 8, gapVerticalPercent: 2,
      gapHorizontalPercent: 0.8, frameWidthPx: 10,
    });
    return { ids, doc, page: doc.pages[0]! };
  };

  it("new documents are version 0 (under development)", () => {
    expect(treePage().doc.version).toBe(0);
  });

  it("style none (hidden) survives expansion", () => {
    const { doc, page } = treePage();
    const hidden = setPanelStyle(page, page.panels[0]!.id, "none");
    const expanded = expandStoredDocument(
      JSON.parse(JSON.stringify({ ...doc, pages: [hidden] })),
    );
    expect(expanded.pages[0]!.panels[0]!.frame.style).toBe("none");
  });

  it("setPanelStyle works for tree leaves and free panels", () => {
    const { ids, page } = treePage();
    const leaf = page.panels[0]!;
    const hidden = setPanelStyle(page, leaf.id, "none");
    expect(hidden.panels.find((p) => p.id === leaf.id)!.frame.style)
      .toBe("none");
    // Area is kept: same frame points, still in the tree.
    expect(hidden.panels.find((p) => p.id === leaf.id)!.frame.points)
      .toEqual(leaf.frame.points);
    expect(isTreePanel(hidden, leaf.id)).toBe(true);
    const free = createPanel(rect, ids);
    const withFree = { ...page, panels: [...page.panels, free] };
    const hiddenFree = setPanelStyle(withFree, free.id, "none");
    expect(hiddenFree.panels.find((p) => p.id === free.id)!.frame.style)
      .toBe("none");
    // Hidden panels have no tap判定: the panel below wins.
    const over = { ...page, panels: [...page.panels, free] };
    expect(panelAtPoint(over, 300, 250)?.id).toBe(free.id);
    const overHidden = setPanelStyle(over, free.id, "none");
    expect(panelAtPoint(overHidden, 300, 250)?.id).not.toBe(free.id);
    const back = setPanelStyle(hiddenFree, free.id, "frameless");
    expect(back.panels.find((p) => p.id === free.id)!.frame.style)
      .toBe("frameless");
  });
});

describe("fill layer (keim 2026-12-24, renamed 2026-12-25)", () => {
  it("creates a two-color gradient layer; equal colors are solid", () => {
    const g = createGradientLayer(rect, "#ff0000", "#0000ff", seqIds());
    expect(g.kind).toBe("gradient");
    expect(g.leftColor).toBe("#ff0000");
    expect(g.rightColor).toBe("#0000ff");
    expect(g.rect).toEqual(rect);
    expect(isWhiteGradientLayer(g)).toBe(false);
    const solid = createGradientLayer(rect, "#ffffff", "#ffffff", seqIds());
    expect(isWhiteGradientLayer(solid)).toBe(true);
    expect(g.name).toBe("塗り");
    expect(g.fillType).toBe("horizontal");
  });

  it("shorthand: omitted fillType expands to horizontal", () => {
    const doc = createDocument("t", seqIds(), 123, {
      width: 1700,
      height: 2400,
      template: "none",
    });
    const stored = JSON.parse(JSON.stringify(doc));
    stored.pages[0].panels[0].layers = [
      {
        id: "l1", name: "塗り", visible: true,
        blend: "source-over", alpha: 100, outline: null,
        contentVersion: 1, kind: "gradient", rect,
        leftColor: "#ff0000", rightColor: "#0000ff",
      },
    ];
    const layer = expandStoredDocument(stored).pages[0]!.panels[0]!.layers[0]!;
    expect(layer.kind).toBe("gradient");
    if (layer.kind === "gradient") {
      expect(layer.name).toBe("塗り");
      expect(layer.fillType).toBe("horizontal");
    }
  });

  it("template main panels carry a white gradient underlay", () => {
    const doc = createDocument("t", seqIds(), 123, {
      width: 1700,
      height: 2400,
      template: "split22",
    });
    const panels = doc.pages[0]!.panels;
    expect(panels).toHaveLength(2);
    for (const panel of panels) {
      expect(panel.layers).toHaveLength(1);
      expect(isWhiteGradientLayer(panel.layers[0]!)).toBe(true);
      if (panel.layers[0]?.kind === "gradient") {
        expect(panel.layers[0].rect).toEqual({
          minX: 0,
          minY: 0,
          maxX: 1700,
          maxY: 2400,
        });
      }
    }
  });

  it("standalone template panel has no white underlay", () => {
    const doc = createDocument("t", seqIds(), 123, {
      width: 1700,
      height: 2400,
      template: "none",
    });
    expect(doc.pages[0]!.panels[0]!.layers).toHaveLength(0);
  });

  it("splitting a main panel puts the underlay in both children", () => {
    const doc = createDocument("t", seqIds(), 123, {
      width: 1700,
      height: 2400,
      template: "one",
    });
    const page = doc.pages[0]!;
    const split = splitLeafInPage(page, page.panels[0]!.id, "vertical", seqIds());
    expect(split.panels).toHaveLength(2);
    for (const panel of split.panels) {
      expect(isWhiteGradientLayer(panel.layers[0]!)).toBe(true);
    }
    // Independent copies: distinct layer ids.
    expect(split.panels[0]!.layers[0]!.id).not.toBe(
      split.panels[1]!.layers[0]!.id,
    );
  });

  it("withWhiteUnderlay respects the layer cap and existing underlay", () => {
    const ids = seqIds();
    const full = Array.from({ length: MANGA_LAYER_MAX }, () =>
      createGradientLayer(rect, "#ff0000", "#ff0000", ids),
    );
    expect(withWhiteUnderlay(full, 1700, 2400, ids)).toBe(full);
    const once = withWhiteUnderlay([], 1700, 2400, ids);
    expect(once).toHaveLength(1);
    // White underlay is a locked solid fill (keim 2026-12-25).
    expect(once[0]?.locked).toBe(true);
    expect(withWhiteUnderlay(once, 1700, 2400, ids)).toBe(once);
  });

  it("expansion does not retrofit existing main panels", () => {
    const doc = createDocument("t", seqIds(), 123, {
      width: 1700,
      height: 2400,
      template: "one",
    });
    const page = doc.pages[0]!;
    const stripped = {
      ...doc,
      pages: [
        {
          ...page,
          panels: page.panels.map((pn) => ({ ...pn, layers: [] })),
        },
      ],
    };
    const expanded = expandStoredDocument(JSON.parse(JSON.stringify(stripped)));
    expect(expanded.pages[0]!.panels[0]!.layers).toHaveLength(0);
  });
});

describe("manga-placed image insertion (keim 2026-12-25)", () => {
  const img = (id: number) =>
    createServerImageLayer({ kind: "job", id }, null, 100, 100,
      { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, seqIds());
  it("inserts flagged on top, then replaces in place", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const first = placeMangaImageInPanel(panel, img(1))!;
    expect(first.layers).toHaveLength(1);
    expect(first.layers[0]).toMatchObject({ kind: "image", mangaPlaced: true });
    const locked = { ...first, layers: first.layers.map((l) => ({ ...l, locked: true })) };
    const second = placeMangaImageInPanel(locked, img(2))!;
    expect(second.layers).toHaveLength(1);
    const layer = second.layers[0]!;
    expect(layer.id).toBe(first.layers[0]!.id);
    expect(layer.locked).toBe(true);
    expect(layer.kind === "image" && layer.source.type === "server" && layer.source.ref.id).toBe(2);
  });
  it("duplicate keeps the flag; insertion replaces the topmost flagged", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const placed = placeMangaImageInPanel(panel, img(1))!;
    const copy = duplicateLayer(placed.layers[0]!, seqIds());
    expect(copy.kind === "image" && copy.mangaPlaced).toBe(true);
    const two = { ...placed, layers: [...placed.layers, copy] };
    const replaced = placeMangaImageInPanel(two, img(2))!;
    expect(replaced.layers).toHaveLength(2);
    const bottom = replaced.layers[0]!;
    const top = replaced.layers[1]!;
    expect(bottom.kind === "image" && bottom.source.type === "server" && bottom.source.ref.id).toBe(1);
    expect(top.kind === "image" && top.source.type === "server" && top.source.ref.id).toBe(2);
    expect(top.id).toBe(copy.id);
  });
});

describe("EDIT structure placement (keim 2026-12-28)", () => {
  const img = (id: number) =>
    createServerImageLayer({ kind: "job", id }, null, 100, 100,
      { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, seqIds());
  const fill = () =>
    createGradientLayer({ minX: 0, minY: 0, maxX: 100, maxY: 100 },
      "#ff0000", "#ff0000", seqIds());
  it("replaces the flagged layer with the whole structure in its slot", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const placed = placeMangaImageInPanel(panel, img(1))!;
    const locked = {
      ...placed,
      layers: [
        fill(),
        { ...placed.layers[0]!, locked: true, alpha: 50 },
        fill(),
      ],
    };
    const next = placeEditLayersInPanel(locked, [img(2), fill()])!;
    // Flagged slot (index 1) now holds IMG + FIL; the
    // layers below and above it are untouched.
    expect(next.layers.map((l) => l.kind)).toEqual([
      "gradient", "image", "gradient", "gradient",
    ]);
    const bottom = next.layers[1]!;
    expect(bottom.id).toBe(placed.layers[0]!.id);
    expect(bottom.locked).toBe(true);
    expect(bottom.alpha).toBe(50);
    expect(bottom.kind === "image" && bottom.mangaPlaced).toBe(true);
    expect(bottom.kind === "image" && bottom.source.type === "server" && bottom.source.ref.id).toBe(2);
  });
  it("stacks on top without a flagged layer and flags the bottom image", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const withFill = { ...panel, layers: [fill()] };
    const next = placeEditLayersInPanel(withFill, [img(3), fill()])!;
    expect(next.layers.map((l) => l.kind)).toEqual([
      "gradient", "image", "gradient",
    ]);
    const bottom = next.layers[1]!;
    expect(bottom.kind === "image" && bottom.mangaPlaced).toBe(true);
    // A later plain image insertion replaces only that
    // image; the fill above it stays.
    const replaced = placeMangaImageInPanel(next, img(4))!;
    expect(replaced.layers).toHaveLength(3);
    const mid = replaced.layers[1]!;
    expect(mid.kind === "image" && mid.source.type === "server" && mid.source.ref.id).toBe(4);
  });
  it("refuses when the result would exceed the cap, replacement included", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const placed = placeMangaImageInPanel(panel, img(1))!;
    const full = {
      ...placed,
      layers: [...placed.layers, ...Array.from({ length: 9 }, () => fill())],
    };
    expect(placeEditLayersInPanel(full, [img(2), fill()])).toBeNull();
    expect(placeEditLayersInPanel(full, [img(2)])).not.toBeNull();
  });
  it("drops a bottom fill layer only for a fresh panel", () => {
    const structure = [fill(), img(5), fill()];
    const forNew = editLayersForNewPanel(structure);
    expect(forNew.map((l) => l.kind)).toEqual(["image", "gradient"]);
    const bottom = forNew[0]!;
    expect(bottom.kind === "image" && bottom.mangaPlaced).toBe(true);
    // No bottom fill: structure unchanged apart from flag.
    expect(editLayersForNewPanel([img(6), fill()]).map((l) => l.kind))
      .toEqual(["image", "gradient"]);
    // Fill only: nothing to carry into a new panel.
    expect(editLayersForNewPanel([fill()])).toEqual([]);
    // Selected-panel placement keeps the bottom fill.
    const panel = createPanel({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, seqIds());
    const next = placeEditLayersInPanel(panel, structure)!;
    expect(next.layers.map((l) => l.kind)).toEqual([
      "gradient", "image", "gradient",
    ]);
  });
});

describe("manga-pane balloon drag creation (keim 2026-12-30)", () => {
  it("creates a balloon layer with the drag rect, shape and font size", () => {
    const panel = createPanel({ minX: 100, minY: 100, maxX: 900, maxY: 1300 }, seqIds());
    const placed = createBalloonLayerInPanel(
      panel, { x: 600, y: 800 }, { x: 400, y: 500 }, "cloud", 44, seqIds())!;
    expect(placed.panel.layers).toHaveLength(1);
    expect(placed.layer.rect).toEqual({ minX: 400, minY: 500, maxX: 600, maxY: 800 });
    expect(placed.layer.params).toMatchObject({ text: "", fontSize: 44, writingMode: "vertical-rl" });
    expect(placed.layer.balloon).toMatchObject({ shape: "cloud", tail: null, fill: "#ffffff" });
    // New manga balloon colors are always black text /
    // white fill / black line (keim 2026-12-31).
    expect(placed.layer.params.color).toBe("#000000");
    expect(placed.layer.outline?.color).toBe("#000000");
    expect(typeof placed.layer.balloon?.seed).toBe("number");
    // Default shape is ellipse 3/0 (keim 2026-12-30
    // defaults: 楕円30, 四角00, ギザ33, 不安32, 雲形32).
    const dflt = createBalloonLayerInPanel(
      panel, { x: 400, y: 500 }, { x: 600, y: 800 }, undefined, undefined, seqIds())!;
    expect(dflt.layer.balloon).toMatchObject({ shape: "ellipse", shapeValue: 3, widthWobble: 0 });
    // A side under 40px expands in the drag direction.
    const small = createBalloonLayerInPanel(
      panel, { x: 500, y: 700 }, { x: 490, y: 690 }, "ellipse", undefined, seqIds())!;
    expect(small.layer.rect).toEqual({ minX: 460, minY: 660, maxX: 500, maxY: 700 });
    // Five kinds only (keim 2026-12-30): no none kind;
    // every creation carries a balloon shape.
  });
  it("returns null at the layer cap", () => {
    const panel = createPanel({ minX: 0, minY: 0, maxX: 900, maxY: 1300 }, seqIds());
    const full = {
      ...panel,
      layers: Array.from({ length: MANGA_LAYER_MAX }, () =>
        createTextLayer({ ...DEFAULT_BALLOON_PARAMS }, { minX: 0, minY: 0, maxX: 10, maxY: 10 }, null, seqIds())),
    };
    expect(createBalloonLayerInPanel(
      full, { x: 100, y: 100 }, { x: 300, y: 300 }, "ellipse", undefined, seqIds())).toBeNull();
  });
});

describe("last-used lettering settings (keim 2026-12-29)", () => {
  it("initial balloon text at center difference 0,0; settings carry over via localStorage", () => {
    const store = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      const rect = { minX: 0, minY: 0, maxX: 236, maxY: 356 };
      const first = initialBalloonLettering(rect, "セリフ");
      expect(first.params).toMatchObject({ fontSize: 32, offsetY: 0 });
      expect(first.fill).toBe("#ffffff");
      recordLastBalloonSettings({
        fontFamily: "851マカポップ",
        fontSize: 44,
        color: "#112233",
        fill: "#ffeecc",
        outline: { ...first.outline, width: 12, color: "#445566" },
        letterSpacing: 0.15,
        lineHeight: 1.8,
      });
      const next = initialBalloonLettering(rect, "");
      expect(next.params).toMatchObject({
        fontFamily: "851マカポップ",
        fontSize: 44,
        color: "#112233",
        offsetY: 0,
        // Off-stop saved values snap to the nearest
        // shared spacing stop (keim 2026-12-30).
        letterSpacing: 0.1,
        lineHeight: 1.7,
      });
      expect(next.fill).toBe("#ffeecc");
      expect(next.outline).toMatchObject({ width: 12, color: "#445566" });
      // Text settings are a separate previous value.
      expect(initialTextLettering("テキスト").params.fontSize).toBe(60);
      recordLastTextSettings({
        fontFamily: "851マカポップ",
        fontSize: 96,
        color: "#778899",
        outline: { ...initialTextLettering("").outline, width: 0, enabled: false },
        letterSpacing: -0.05,
        lineHeight: 1.1,
      });
      const text = initialTextLettering("テキスト");
      expect(text.params).toMatchObject({ fontSize: 96, color: "#778899", letterSpacing: -0.1, lineHeight: 1.1 });
      expect(text.outline).toMatchObject({ width: 0, enabled: false });
      // Balloon previous value is untouched by the text one.
      expect(initialBalloonLettering(rect, "").params.fontSize).toBe(44);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});

describe("last-used stamp settings (keim 2027-01-02)", () => {
  it("defaults, then carry over via localStorage; outline width 0 kept", () => {
    const store = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      expect(lastStampSettings("#123456")).toEqual({
        color: "#123456", outlineColor: "#ffffff",
        size: 60, outlineWidth: 4,
      });
      recordLastStampSettings({
        color: "#aabbcc", outlineColor: "#ddeeff",
        size: 115, outlineWidth: 0,
      });
      expect(lastStampSettings("#123456")).toEqual({
        color: "#aabbcc", outlineColor: "#ddeeff",
        size: 115, outlineWidth: 0,
      });
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});

describe("per-shape balloon adjustment memory (keim 2026-12-30)", () => {
  it("each shape remembers independently; standards otherwise", () => {
    const store = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      // Standards (keim 2026-12-30 defaults): 楕円30,
      // 四角00, ギザ33, 不安32, 雲形32.
      expect(balloonAdjustSettings("ellipse")).toEqual({ shapeValue: 3, widthWobble: 0 });
      expect(balloonAdjustSettings("spike")).toEqual({ shapeValue: 3, widthWobble: 3 });
      expect(balloonAdjustSettings("cloud")).toEqual({ shapeValue: 3, widthWobble: 2 });
      expect(balloonAdjustSettings("rect")).toEqual({ shapeValue: 0, widthWobble: 0 });
      expect(balloonAdjustSettings("uneasy")).toEqual({ shapeValue: 3, widthWobble: 2 });
      recordBalloonAdjustSettings("spike", { shapeValue: 6, widthWobble: 4 });
      recordBalloonAdjustSettings("ellipse", { shapeValue: 5, widthWobble: 1 });
      expect(balloonAdjustSettings("spike")).toEqual({ shapeValue: 6, widthWobble: 4 });
      expect(balloonAdjustSettings("ellipse")).toEqual({ shapeValue: 5, widthWobble: 1 });
      // Other shapes untouched; out-of-range clamps.
      expect(balloonAdjustSettings("cloud")).toEqual({ shapeValue: 3, widthWobble: 2 });
      recordBalloonAdjustSettings("cloud", { shapeValue: 99, widthWobble: -1 });
      expect(balloonAdjustSettings("cloud")).toEqual({ shapeValue: 6, widthWobble: 0 });
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});

describe("page settings edit / resize (keim 2026-12-28)", () => {
  it("tree panels keep ratios, free panels and layers scale by page rates", () => {
    const doc = createDocument("t", seqIds(), 0, {
      width: 1000, height: 2000, template: "split22",
      marginPercent: 10, gapVerticalPercent: 0, gapHorizontalPercent: 0,
      frameWidthPx: 10,
    });
    const page0 = doc.pages[0]!;
    const free = createPanel({ minX: 100, minY: 200, maxX: 500, maxY: 600 }, seqIds());
    const freeWithLayer = { ...free, layers: [
      createGradientLayer({ minX: 100, minY: 200, maxX: 500, maxY: 600 }, "#000000", "#ffffff", seqIds()),
    ]};
    const page = { ...page0, panels: [...page0.panels, freeWithLayer] };
    const next = applyPageSettings(page, 500, 1000,
      defaultPageSettings(500, 1000, 10, 0, 0, 10));
    expect(next.width).toBe(500);
    expect(next.height).toBe(1000);
    // Tree leaves: margin 10% of long side 1000 = 100px inset,
    // split 1:1 with no gap -> halves of 800px inner height.
    const treePanels = next.panels.filter((pn) => isTreePanel(next, pn.id));
    expect(treePanels).toHaveLength(2);
    const boxes = treePanels.map((pn) => frameBBox(pn.frame))
      .sort((a, b) => a.minY - b.minY);
    expect(boxes[0]).toEqual({ minX: 100, minY: 100, maxX: 400, maxY: 500 });
    expect(boxes[1]).toEqual({ minX: 100, minY: 500, maxX: 400, maxY: 900 });
    // Free panel frame + layer affine scale by 0.5 / 0.5.
    const freeNext = next.panels.find((pn) => pn.id === free.id)!;
    expect(frameBBox(freeNext.frame))
      .toEqual({ minX: 50, minY: 100, maxX: 250, maxY: 300 });
    expect(freeNext.layers[0]!.affine)
      .toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 50, f: 100 });
    expect(pageSettingsOf(next).marginPx).toBe(100);
  });
  it("aspect change keeps layer aspect, short-side cover crop (keim 2027-01-01)", () => {
    const doc = createDocument("t", seqIds(), 0, {
      width: 1000, height: 2000, template: "none",
      marginPercent: 0, gapVerticalPercent: 0, gapHorizontalPercent: 0,
      frameWidthPx: 10,
    });
    const page0 = doc.pages[0]!;
    const panel = page0.panels[0]!;
    // Layer filling the old 1000x2000 frame.
    const layer = createGradientLayer(
      { minX: 0, minY: 0, maxX: 1000, maxY: 2000 },
      "#000000", "#ffffff", seqIds());
    const page = { ...page0, panels: [{ ...panel, layers: [layer] }] };
    // Page becomes square: frame 1000x1000. Cover rate is
    // max(1, 0.5) = 1, so the layer keeps its size/aspect
    // and the frame clips the vertical overflow, centered.
    const next = applyPageSettings(page, 1000, 1000,
      defaultPageSettings(1000, 1000, 0, 0, 0, 10));
    const affine = next.panels[0]!.layers[0]!.affine;
    expect(affine.a).toBe(1);
    expect(affine.d).toBe(1);
    expect(affine.e).toBe(0);
    expect(affine.f).toBe(-500);
    // Widening instead: 2000x2000 frame, cover rate
    // max(2, 1) = 2 uniformly (no horizontal stretch only).
    const wide = applyPageSettings(page, 2000, 2000,
      defaultPageSettings(2000, 2000, 0, 0, 0, 10));
    const wa = wide.panels[0]!.layers[0]!.affine;
    expect(wa.a).toBe(2);
    expect(wa.d).toBe(2);
    expect(wa.e).toBe(0);
    expect(wa.f).toBe(-1000);
  });
  it("settings-only change re-materializes tree frames, free panels untouched", () => {
    const doc = createDocument("t", seqIds(), 0, {
      width: 1000, height: 2000, template: "one",
      marginPercent: 10, gapVerticalPercent: 0, gapHorizontalPercent: 0,
      frameWidthPx: 10,
    });
    const page = doc.pages[0]!;
    const next = applyPageSettings(page, 1000, 2000,
      defaultPageSettings(1000, 2000, 5, 0, 0, 20));
    expect(frameBBox(next.panels[0]!.frame))
      .toEqual({ minX: 100, minY: 100, maxX: 900, maxY: 1900 });
    expect(pageSettingsOf(next).frameWidthPx).toBe(20);
  });
});
