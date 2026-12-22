// Unit tests for the manga document model (phase 0,
// keim 2026-12-21).
import { describe, expect, it } from "vitest";
import {
  MANGA_LAYER_MAX,
  addPanel,
  buildTextHtml,
  canAddLayer,
  coverAffine,
  createDocument,
  createDocumentFromServerImage,
  createPanel,
  createServerImageLayer,
  createTextLayer,
  duplicatePanel,
  frameBBox,
  isServerReferenceLayer,
  markLayerPixelEdited,
  panelAtPoint,
  referencedAssetIds,
  splitPanel,
  splitPanelInPage,
  removePanel,
  translatePanel,
  withTextParams,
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
  it("creates one 1088x1472 rtl page with no panels", () => {
    const doc = createDocument("t", seqIds(), 123);
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]?.width).toBe(1088);
    expect(doc.pages[0]?.height).toBe(1472);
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
    expect(frameBBox(panel!.frame)).toEqual({
      minX: 48,
      minY: 48,
      maxX: 1040,
      maxY: 1424,
    });
    const layer = panel!.layers[0];
    expect(layer?.kind).toBe("image");
    expect(isServerReferenceLayer(layer!)).toBe(true);
    // Cover fit: 992x1376 frame, square image scaled to height.
    if (layer?.kind === "image") {
      expect(layer.affine.a).toBeCloseTo(1376 / 768);
      expect(layer.affine.f).toBeCloseTo(48);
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
      { shape: "normal", tail: { x: 200, y: 350 }, fill: "#fff" },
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
      expect(movedText.rect.minX).toBe(180);
      expect(movedText.balloon?.tail).toEqual({ x: 230, y: 330 });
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

describe("text layer params -> HTML", () => {
  it("escapes text and embeds structured params", () => {
    const html = buildTextHtml({
      ...DEFAULT_TEXT_PARAMS,
      text: "<b>&\nnext",
      fontSize: 40,
    });
    expect(html).toContain("&lt;b&gt;&amp;<br>next");
    expect(html).toContain("font-size:40px");
    expect(html).toContain("writing-mode:vertical-rl");
  });

  it("withTextParams regenerates html and bumps version", () => {
    const layer = createTextLayer(DEFAULT_TEXT_PARAMS, rect, null, seqIds());
    const next = withTextParams(layer, { ...DEFAULT_TEXT_PARAMS, text: "x" });
    expect(next.html).toContain(">x<");
    expect(next.contentVersion).toBe(layer.contentVersion + 1);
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
