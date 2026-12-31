import { describe, expect, it } from "vitest";
import { balloonItemFromPress, balloonOutlinePoints, balloonOutlineWidthScale, balloonOvershoot, pointInBalloon, balloonLayerBBox, balloonLayerMoved, balloonLayerResized, balloonLobeMoved, balloonLobeRemoved, balloonLobeResized, balloonLobes, balloonTailDropSettled, balloonTailRemoved, lobeIndexAt, lobeParams, tailFromDrag, textBitmapBBox, textBlockBBox, textItemIndexAt, textItemRemoved, normalizeTextSpec, textScaleDrag } from "./textRender";
import {
  BALLOON_ELLIPSE_N,
  BALLOON_HEIGHT_SCALE,
  BALLOON_UNEASY_NOISE_SCALE,
  affineApply,
  affineCompose,
  affineFromQuads,
  layerHandleDragQuad,
  textBlockSizeOf,
  verticalGlyphKind,
  verticalTextCells,
  type LayerQuad,
} from "../geometry";
import { DEFAULT_BALLOON_PARAMS, DEFAULT_TEXT_PARAMS, expandStoredDocument, createDocument, createPanel, createTextLayer } from "./model";
import type { DrawTextSpec } from "../geometry";

const base: DrawTextSpec = {
  params: { ...DEFAULT_BALLOON_PARAMS, text: "セリフ" },
  rect: { minX: 400, minY: 200, maxX: 600, maxY: 500 },
  balloon: { shape: "ellipse", tail: null, fill: "#ffffff" },
  outline: null,
};

describe("textBitmapBBox", () => {
  it("is the layer rect itself (no padding concept)", () => {
    expect(textBitmapBBox(base)).toEqual({
      minX: 398,
      minY: 198,
      maxX: 602,
      maxY: 502,
    });
  });
  it("extends to cover the tail tip", () => {
    const spec: DrawTextSpec = {
      ...base,
      balloon: { ...base.balloon!, tail: { x: 300, y: 700 } },
    };
    expect(textBitmapBBox(spec)).toEqual({
      minX: 300,
      minY: 198,
      maxX: 602,
      maxY: 700,
    });
  });
  it("covers a text block overflowing a shrunken balloon (font absolute)", () => {
    const spec: DrawTextSpec = {
      ...base,
      rect: { minX: 480, minY: 320, maxX: 520, maxY: 380 },
    };
    const bb = textBitmapBBox(spec);
    // 3 chars vertical at default fontSize: block taller than rect.
    expect(bb.maxY - bb.minY).toBeGreaterThan(60);
    expect(bb.minY).toBeLessThan(320);
  });
});

describe("text offset (keim 2026-12-28)", () => {
  it("bitmap bbox covers lettering shifted from the balloon", () => {
    const spec: DrawTextSpec = {
      ...base,
      params: { ...base.params, offsetX: 300, offsetY: -200 },
    };
    const bb = textBitmapBBox(spec);
    expect(bb.maxX).toBeGreaterThan(700);
    expect(bb.minY).toBeLessThanOrEqual(100);
  });
});

describe("textBlockBBox (keim 2026-12-28)", () => {
  it("frames the vertical lettering block, offset shifts it", () => {
    const bb = textBlockBBox(base);
    // 1 column x 3 chars at 32px, advance 41.6 (lineHeight 1.3), centered x.
    expect(bb.minX).toBeCloseTo(479.2);
    expect(bb.maxX).toBeCloseTo(520.8);
    // Center difference 0,0 (keim 2026-12-30): text
    // center = balloon center (500,350).
    expect(bb.minY).toBe(302);
    expect(bb.maxY).toBe(398);
    const shifted = textBlockBBox({
      ...base,
      params: { ...base.params, offsetX: 50, offsetY: -20 },
    });
    expect(shifted.minX).toBeCloseTo(bb.minX + 50);
    expect(shifted.minY).toBe(bb.minY - 20);
  });
  it("frames horizontal lines around the balloon center", () => {
    const bb = textBlockBBox({
      ...base,
      params: { ...DEFAULT_TEXT_PARAMS, text: "あい\nう" },
    });
    expect(bb.minX).toBe(440);
    expect(bb.maxX).toBe(560);
    expect(bb.minY).toBeCloseTo(350 - 78);
    expect(bb.maxY).toBeCloseTo(350 + 78);
  });
  it("文字間 / 行間 expand the block around its center (keim 2026-12-30)", () => {
    // Vertical: 3 chars at 32px, letterSpacing 0.3em
    // adds 2 gaps x 9.6px; lineHeight 2.0 widens the
    // single column advance to 64. Center stays (500,350).
    const bb = textBlockBBox({
      ...base,
      params: { ...base.params, letterSpacing: 0.3, lineHeight: 2 },
    });
    expect(bb.maxX - bb.minX).toBeCloseTo(64);
    expect(bb.maxY - bb.minY).toBeCloseTo(96 + 19.2);
    expect((bb.minX + bb.maxX) / 2).toBeCloseTo(500);
    expect((bb.minY + bb.maxY) / 2).toBeCloseTo(350);
    // Horizontal: 2-char line at 60px, -0.1em tightens
    // by one 6px gap; lineHeight 1.0 halves the pair.
    const hb = textBlockBBox({
      ...base,
      params: {
        ...DEFAULT_TEXT_PARAMS,
        text: "あい\nう",
        letterSpacing: -0.1,
        lineHeight: 1,
      },
    });
    expect(hb.maxX - hb.minX).toBeCloseTo(120 - 6);
    expect(hb.maxY - hb.minY).toBeCloseTo(120);
    expect((hb.minX + hb.maxX) / 2).toBeCloseTo(500);
    expect((hb.minY + hb.maxY) / 2).toBeCloseTo(350);
    // Single character never grows from letter spacing.
    const one = textBlockBBox({
      ...base,
      params: { ...base.params, text: "あ", letterSpacing: 0.3 },
    });
    expect(one.maxY - one.minY).toBe(32);
  });
});

describe("expandStoredDocument", () => {
  it("stored layer without variant reads as balloon; text variant drops background", () => {
    const ids = (p: string) => `${p}-x`;
    const doc = createDocument("t", ids, 0);
    const panel = createPanel({ minX: 0, minY: 0, maxX: 500, maxY: 500 }, ids);
    const stored = createTextLayer(DEFAULT_BALLOON_PARAMS, base.rect, base.balloon, ids);
    delete (stored as { variant?: unknown }).variant;
    const txt = createTextLayer(DEFAULT_TEXT_PARAMS, base.rect, base.balloon, ids, "テキスト", "text");
    panel.layers = [stored, txt];
    doc.pages[0]!.panels = [panel];
    const layers = expandStoredDocument(doc).pages[0]!.panels[0]!.layers;
    const [l0, l1] = layers as [typeof stored, typeof txt];
    expect(l0.variant).toBe("balloon");
    expect(l1.variant).toBe("text");
    expect(l1.balloon).toBeNull();
    expect(l1.outline).toEqual({
      enabled: true, position: "outside", width: 6,
      color: "#ffffff", opacity: 100, threshold: 128,
    });
    // Balloon default outline: outside / black / 100% / 6px,
    // threshold 128 (keim 2026-12-27).
    expect(l0.outline).toEqual({
      enabled: true, position: "outside", width: 6,
      color: "#000000", opacity: 100, threshold: 128,
    });
    expect(l0.balloon?.fill).toBe("#ffffff");
  });
});

describe("textScaleDrag", () => {
  // Rotate first, then scale: the center must follow the
  // drag transform exactly (keim 2026-12-28 — the old math
  // added the translation delta without the rotation and
  // shifted the center by ~95px at 30 degrees).
  it("keeps the center on the drag transform after rotation", () => {
    const spec0: DrawTextSpec = {
      ...base,
      balloon: { shape: "ellipse", tail: { x: 320, y: 640 }, fill: "#ffffff" },
    };
    const bb0 = textBitmapBBox(spec0);
    const th = Math.PI / 6;
    const cos = Math.cos(th);
    const sin = Math.sin(th);
    const affine0 = { a: cos, b: sin, c: -sin, d: cos, e: 500, f: 300 };
    const corner = (x: number, y: number) =>
      affineApply(affine0, x - bb0.minX, y - bb0.minY);
    const quad0: LayerQuad = [
      corner(bb0.minX, bb0.minY),
      corner(bb0.maxX, bb0.minY),
      corner(bb0.maxX, bb0.maxY),
      corner(bb0.minX, bb0.maxY),
    ];
    const se = quad0[2];
    const quad = layerHandleDragQuad(
      quad0, "se", se,
      { x: se.x + 120 * cos, y: se.y + 120 * sin },
      1,
    );
    const m = affineFromQuads(quad0, quad)!;
    const live = affineCompose(m, affine0);
    const { spec, affine } = textScaleDrag(spec0, affine0, quad0, quad, m, live);
    // Rect center = drag transform of the rotated rect center.
    const rectC0 = corner(
      (spec0.rect.minX + spec0.rect.maxX) / 2,
      (spec0.rect.minY + spec0.rect.maxY) / 2,
    );
    const wantC = affineApply(m, rectC0.x, rectC0.y);
    expect((spec.rect.minX + spec.rect.maxX) / 2).toBeCloseTo(wantC.x, 6);
    expect((spec.rect.minY + spec.rect.maxY) / 2).toBeCloseTo(wantC.y, 6);
    // Bitmap center likewise, through the new affine.
    const bb1 = textBitmapBBox(spec);
    const bmpC1 = affineApply(
      affine,
      (bb1.maxX - bb1.minX) / 2,
      (bb1.maxY - bb1.minY) / 2,
    );
    const bmpC0 = corner(
      (bb0.minX + bb0.maxX) / 2,
      (bb0.minY + bb0.maxY) / 2,
    );
    const wantBmp = affineApply(m, bmpC0.x, bmpC0.y);
    expect(bmpC1.x).toBeCloseTo(wantBmp.x, 6);
    expect(bmpC1.y).toBeCloseTo(wantBmp.y, 6);
    // Tail follows the same transform.
    const tail0 = corner(320, 640);
    const wantTail = affineApply(m, tail0.x, tail0.y);
    expect(spec.balloon?.tail?.x).toBeCloseTo(wantTail.x, 6);
    expect(spec.balloon?.tail?.y).toBeCloseTo(wantTail.y, 6);
    // Rotation is preserved, no scale baked into the affine.
    expect(Math.atan2(affine.b, affine.a)).toBeCloseTo(th, 6);
    expect(Math.hypot(affine.a, affine.b)).toBeCloseTo(1, 6);
  });
});

describe("multiple balloon lobes (keim 2026-12-28)", () => {
  const multi: DrawTextSpec = {
    ...base,
    extraBalloons: [
      { tail: { x: 900, y: 900 },
        rect: { minX: 550, minY: 400, maxX: 750, maxY: 650 } },
    ],
  };
  it("lobes are primary plus extras; none without balloon", () => {
    expect(balloonLobes(multi)).toHaveLength(2);
    expect(balloonLobes(base)).toHaveLength(1);
    expect(balloonLobes({ ...base, balloon: null })).toEqual([]);
    expect(balloonLobes({ ...multi, variant: "text" })).toEqual([]);
  });
  it("bitmap bbox covers extra lobe rect and tail", () => {
    const bb = textBitmapBBox(multi);
    expect(bb.maxX).toBeGreaterThanOrEqual(900);
    expect(bb.maxY).toBeGreaterThanOrEqual(900);
    expect(bb.minX).toBeLessThanOrEqual(398);
  });
  it("extra lobes survive strip/expand with shorthand", () => {
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = {
      ...createTextLayer(DEFAULT_BALLOON_PARAMS, base.rect, base.balloon, ids),
      extraBalloons: multi.extraBalloons,
    };
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const back = expandStoredDocument(withLayer).pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.extraBalloons).toHaveLength(1);
    expect(back.extraBalloons![0]!.tail).toEqual({ x: 900, y: 900 });
    expect(back.extraBalloons![0]!.text).toBe("");
  });
});

describe("tailFromDrag (keim 2026-12-28)", () => {
  const lobe = { shape: "ellipse" as const, tail: null, fill: "#ffffff", rect: base.rect, text: "", offsetX: 0, offsetY: 0 };
  it("apex at 60% toward drag point, base midpoint = start, base = 8% long side", () => {
    // rect 200x300, long side 300 -> base 24. Start center
    // (500,350), drag to (700,550): apex = start + 0.6*delta.
    const tail = tailFromDrag(lobe, { x: 500, y: 350 }, { x: 700, y: 550 });
    expect(tail).toEqual({
      x: 620, y: 470, base: { x: 500, y: 350 }, baseWidth: 24,
    });
  });
  it("start outside the balloon adds nothing", () => {
    expect(tailFromDrag(lobe, { x: 100, y: 100 }, { x: 700, y: 550 })).toBeNull();
    // Inside the rect corner but outside the ellipse.
    expect(tailFromDrag(lobe, { x: 410, y: 210 }, { x: 700, y: 550 })).toBeNull();
    const rectLobe = { ...lobe, shape: "rect" as const };
    expect(tailFromDrag(rectLobe, { x: 410, y: 210 }, { x: 700, y: 550 })).not.toBeNull();
  });
  it("drag tail survives strip/expand", () => {
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const tail = tailFromDrag(lobe, { x: 500, y: 350 }, { x: 700, y: 550 });
    const layer = createTextLayer(DEFAULT_BALLOON_PARAMS, base.rect,
      { shape: "ellipse", tail, fill: "#ffffff" }, ids);
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const back = expandStoredDocument(withLayer).pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.balloon?.tail).toEqual(tail);
  });
});

describe("tail removal (keim 2026-12-30)", () => {
  const withTail: DrawTextSpec = {
    ...base,
    balloon: { shape: "ellipse", tail: { x: 620, y: 470, base: { x: 500, y: 350 }, baseWidth: 24 }, fill: "#ffffff" },
    extraBalloons: [
      { tail: { x: 900, y: 900 },
        rect: { minX: 550, minY: 400, maxX: 750, maxY: 650 },
        text: "追加", offsetX: 0, offsetY: 0 },
    ],
  };
  it("tap removal clears only that lobe's tail", () => {
    expect(balloonTailRemoved(withTail, -1).balloon?.tail).toBeNull();
    expect(balloonTailRemoved(withTail, -1).extraBalloons![0]!.tail)
      .toEqual({ x: 900, y: 900 });
    expect(balloonTailRemoved(withTail, 0).extraBalloons![0]!.tail).toBeNull();
    expect(balloonTailRemoved(withTail, 0).balloon?.tail).not.toBeNull();
  });
  it("drop with apex inside the balloon removes, outside keeps", () => {
    const inside: DrawTextSpec = {
      ...withTail,
      balloon: { ...withTail.balloon!, tail: { x: 500, y: 350 } },
    };
    expect(balloonTailDropSettled(inside, -1).balloon?.tail).toBeNull();
    // Apex outside the ellipse: kept as-is.
    expect(balloonTailDropSettled(withTail, -1)).toBe(withTail);
    // Extra lobe apex inside its own rect ellipse.
    const extraInside: DrawTextSpec = {
      ...withTail,
      extraBalloons: [{ ...withTail.extraBalloons![0]!, tail: { x: 650, y: 525 } }],
    };
    expect(balloonTailDropSettled(extraInside, 0)
      .extraBalloons![0]!.tail).toBeNull();
  });
});

describe("per-lobe lettering + add balloon (keim 2026-12-28)", () => {
  const multi: DrawTextSpec = {
    ...base,
    extraBalloons: [
      { tail: null,
        rect: { minX: 550, minY: 400, maxX: 750, maxY: 650 },
        text: "追加", offsetX: 10, offsetY: 0 },
    ],
  };
  it("lobeIndexAt picks topmost lobe, null outside", () => {
    expect(lobeIndexAt(multi, { x: 500, y: 300 })).toBe(-1);
    // Overlap region: extra paints over primary.
    expect(lobeIndexAt(multi, { x: 580, y: 450 })).toBe(0);
    expect(lobeIndexAt(multi, { x: 700, y: 600 })).toBe(0);
    expect(lobeIndexAt(multi, { x: 100, y: 100 })).toBeNull();
  });
  it("lobeParams: primary, extra own, extra without params inherits empty", () => {
    expect(lobeParams(multi, -1).text).toBe("セリフ");
    expect(lobeParams(multi, 0).text).toBe("追加");
    const bare: DrawTextSpec = { ...base, extraBalloons: [
      { tail: null, rect: { minX: 0, minY: 0, maxX: 100, maxY: 100 } },
    ] };
    expect(lobeParams(bare, 0)).toMatchObject({ text: "", fontSize: 32, offsetY: 0 });
  });
  it("textBlockBBox follows the lobe rect + offset", () => {
    const tb = textBlockBBox(multi, 0);
    expect(tb.minY).toBe(493);
    expect((tb.minX + tb.maxX) / 2).toBeCloseTo(660, 6);
  });
  it("drag defines rect, sides at least 40px (tap generation deleted)", () => {
    const drag = balloonItemFromPress(base, { x: 100, y: 100 }, { x: 400, y: 500 });
    expect(drag.rect).toEqual({ minX: 100, minY: 100, maxX: 400, maxY: 500 });
    expect(drag).toMatchObject({ text: "", offsetX: 0, offsetY: 0 });
    // A short side expands to 40px in the drag direction.
    const small = balloonItemFromPress(base, { x: 100, y: 100 }, { x: 130, y: 300 });
    expect(small.rect).toEqual({ minX: 100, minY: 100, maxX: 140, maxY: 300 });
    const back = balloonItemFromPress(base, { x: 400, y: 500 }, { x: 390, y: 480 });
    expect(back.rect).toEqual({ minX: 360, minY: 460, maxX: 400, maxY: 500 });
  });
  it("eraser removal: extra drops, primary promotes first extra, last leaves balloon-none", () => {
    const dropped = balloonLobeRemoved(multi, 0);
    expect(dropped.extraBalloons).toEqual([]);
    expect(dropped.rect).toEqual(multi.rect);
    const promoted = balloonLobeRemoved(multi, -1);
    expect(promoted.rect).toEqual(multi.extraBalloons![0]!.rect);
    expect(promoted.params.text).toBe("追加");
    expect(promoted.extraBalloons).toEqual([]);
    const none = balloonLobeRemoved(base, -1);
    expect(none.balloon).toBeNull();
    expect(none.params.text).toBe(base.params.text);
  });
  it("extra params survive strip/expand, offset 0 omitted", async () => {
    const { stripDerivableDocument } = await import("./model");
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = {
      ...createTextLayer(DEFAULT_BALLOON_PARAMS, base.rect, base.balloon, ids),
      extraBalloons: multi.extraBalloons,
    };
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const stripped = stripDerivableDocument(withLayer);
    const sl = stripped.pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(sl.extraBalloons![0]!.text).toBe("追加");
    expect(sl.extraBalloons![0]!.offsetX).toBe(10);
    const back = expandStoredDocument(stripped).pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.extraBalloons![0]!.text).toBe("追加");
  });
});

describe("independent lobe move / resize (keim 2026-12-28)", () => {
  const multi: DrawTextSpec = {
    ...base,
    balloon: { shape: "ellipse", fill: "#ffffff",
      tail: { x: 700, y: 650, base: { x: 500, y: 350 }, baseWidth: 24 } },
    extraBalloons: [
      { tail: null,
        rect: { minX: 550, minY: 400, maxX: 750, maxY: 650 },
        text: "追加" },
    ],
  };
  it("move translates only that lobe, tail follows", () => {
    const moved = balloonLobeMoved(multi, 0, 30, -20);
    expect(moved.rect).toEqual(multi.rect);
    expect(moved.extraBalloons![0]!.rect).toEqual(
      { minX: 580, minY: 380, maxX: 780, maxY: 630 });
    const movedPrimary = balloonLobeMoved(multi, -1, 10, 20);
    expect(movedPrimary.rect).toEqual(
      { minX: 410, minY: 220, maxX: 610, maxY: 520 });
    expect(movedPrimary.balloon?.tail).toEqual(
      { x: 710, y: 670, base: { x: 510, y: 370 }, baseWidth: 24 });
    expect(movedPrimary.extraBalloons![0]!.rect).toEqual(multi.extraBalloons![0]!.rect);
  });
  it("vertex resize keeps opposite vertex fixed, no rotation", () => {
    // SE vertex of primary 200x300 -> point (700,650):
    // rect 300x450, NW fixed.
    const resized = balloonLobeResized(multi, -1, 2, { x: 700, y: 650 });
    expect(resized.rect).toEqual(
      { minX: 400, minY: 200, maxX: 700, maxY: 650 });
    // Tail maps proportionally: tip (700,650) is at
    // (1.5, 1.5) of the old rect -> (850, 875); base center
    // stays center; baseWidth scales by mean axis scale.
    expect(resized.balloon?.tail?.x).toBeCloseTo(850);
    expect(resized.balloon?.tail?.y).toBeCloseTo(875);
    expect(resized.balloon?.tail?.base).toEqual({ x: 550, y: 425 });
    expect(resized.balloon?.tail?.baseWidth).toBeCloseTo(36);
    expect(resized.extraBalloons![0]!.rect).toEqual(multi.extraBalloons![0]!.rect);
  });
  it("resize clamps at 40px per side", () => {
    const shrunk = balloonLobeResized(multi, 0, 0, { x: 900, y: 900 });
    expect(shrunk.extraBalloons![0]!.rect).toEqual(
      { minX: 710, minY: 610, maxX: 750, maxY: 650 });
  });
});

describe("whole-layer move / resize (keim 2026-12-31)", () => {
  const multi: DrawTextSpec = {
    ...base,
    balloon: { shape: "ellipse", fill: "#ffffff",
      tail: { x: 700, y: 650, base: { x: 500, y: 350 }, baseWidth: 24 } },
    extraBalloons: [
      { tail: null,
        rect: { minX: 550, minY: 400, maxX: 750, maxY: 650 },
        text: "追加", offsetX: 10, offsetY: -5 },
    ],
  };
  it("layer bbox unions lobes and tail", () => {
    expect(balloonLayerBBox(multi)).toEqual(
      { minX: 400, minY: 200, maxX: 750, maxY: 650 });
  });
  it("move translates every lobe and tail together", () => {
    const moved = balloonLayerMoved(multi, 30, -20);
    expect(moved.rect).toEqual(
      { minX: 430, minY: 180, maxX: 630, maxY: 480 });
    expect(moved.extraBalloons![0]!.rect).toEqual(
      { minX: 580, minY: 380, maxX: 780, maxY: 630 });
    expect(moved.balloon?.tail).toEqual(
      { x: 730, y: 630, base: { x: 530, y: 330 }, baseWidth: 24 });
  });
  it("vertex resize maps every lobe through the bbox change", () => {
    // Layer bbox 350x450, SE vertex -> (1100,1100):
    // sx=2, sy=2, NW fixed.
    const resized = balloonLayerResized(multi, 2, { x: 1100, y: 1100 });
    expect(balloonLayerBBox(resized)).toEqual(
      { minX: 400, minY: 200, maxX: 1100, maxY: 1100 });
    expect(resized.rect).toEqual(
      { minX: 400, minY: 200, maxX: 800, maxY: 800 });
    expect(resized.extraBalloons![0]!.rect).toEqual(
      { minX: 700, minY: 600, maxX: 1100, maxY: 1100 });
    expect(resized.extraBalloons![0]!.offsetX).toBe(20);
    expect(resized.balloon?.tail?.baseWidth).toBeCloseTo(48);
  });
});

describe("shared balloon properties + single text (keim 2026-12-30)", () => {
  it("every lobe shares shape / fill / lettering properties", () => {
    const spec: DrawTextSpec = {
      ...base,
      params: { ...base.params, fontSize: 44, color: "#ff0000" },
      balloon: { shape: "cloud", tail: null, fill: "#ffee00" },
      extraBalloons: [
        { tail: null, rect: { minX: 0, minY: 0, maxX: 100, maxY: 100 }, text: "追加" },
      ],
    };
    const lobes = balloonLobes(spec);
    expect(lobes[1]).toMatchObject({ shape: "cloud", fill: "#ffee00", text: "追加" });
    expect(lobeParams(spec, 0)).toMatchObject({
      text: "追加", fontSize: 44, color: "#ff0000",
    });
  });
  const textSpec: DrawTextSpec = {
    variant: "text",
    params: { ...DEFAULT_TEXT_PARAMS, text: "主" },
    x: 100,
    y: 160,
    rect: { minX: 100, minY: 100, maxX: 460, maxY: 220 },
    balloon: null,
    outline: null,
  };
  it("one placement: block follows its xy anchor; hit test", () => {
    const bb = textBlockBBox(textSpec, -1);
    expect(bb.minX).toBe(100);
    expect((bb.minY + bb.maxY) / 2).toBe(160);
    expect(textItemIndexAt(textSpec, { x: 120, y: 160 })).toBe(-1);
    expect(textItemIndexAt(textSpec, { x: 620, y: 500 })).toBeNull();
    expect(lobeParams(textSpec, -1).text).toBe("主");
  });
  it("deleting the single text leaves an empty layer", () => {
    const empty = textItemRemoved(textSpec, -1);
    expect(empty.params.text).toBe("");
    expect(empty.x).toBe(100);
    expect(empty.y).toBe(160);
  });
  it("legacy extraTexts in stored JSON are dropped", async () => {
    const { stripDerivableDocument } = await import("./model");
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = {
      ...createTextLayer(DEFAULT_TEXT_PARAMS, textSpec.rect, null, ids, "テキスト", "text"),
      extraTexts: [{ text: "追加", x: 600, y: 500 }],
    } as unknown as ReturnType<typeof createTextLayer>;
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const stored = stripDerivableDocument(withLayer)
      .pages[0]!.panels[0]!.layers[0] as unknown as Record<string, unknown>;
    expect(stored.extraTexts).toBeUndefined();
    const back = expandStoredDocument(withLayer)
      .pages[0]!.panels[0]!.layers[0] as unknown as Record<string, unknown>;
    expect(back.extraTexts).toBeUndefined();
  });
  it("layer enlargement scales font size, clamped to ladder range", () => {
    const quad0: LayerQuad = [
      { x: 100, y: 100 }, { x: 220, y: 100 },
      { x: 220, y: 220 }, { x: 100, y: 220 },
    ];
    const quad: LayerQuad = [
      { x: 100, y: 100 }, { x: 340, y: 100 },
      { x: 340, y: 340 }, { x: 100, y: 340 },
    ];
    const m = affineFromQuads(quad0, quad)!;
    const affine0 = { a: 1, b: 0, c: 0, d: 1, e: 98, f: 98 };
    const live = affineCompose(m, affine0);
    const { spec } = textScaleDrag(textSpec, affine0, quad0, quad, m, live);
    expect(spec.params.fontSize).toBe(DEFAULT_TEXT_PARAMS.fontSize * 2);
    // Balloon enlargement keeps font size absolute.
    const b = textScaleDrag(base, affine0, quad0, quad, m, live);
    expect(b.spec.params.fontSize).toBe(base.params.fontSize);
  });
});

describe("plain text has no rect (keim 2026-12-29)", () => {
  const spec: DrawTextSpec = {
    variant: "text",
    params: { ...DEFAULT_TEXT_PARAMS, text: "主" },
    x: 100,
    y: 160,
    rect: { minX: 0, minY: 0, maxX: 999, maxY: 999 },
    balloon: null,
    outline: null,
  };
  it("layer range is the single text block only", () => {
    const n = normalizeTextSpec(spec);
    expect(n.rect.minX).toBe(100);
    expect(n.rect.maxX).toBe(100 + DEFAULT_TEXT_PARAMS.fontSize);
    expect((n.rect.minY + n.rect.maxY) / 2).toBe(160);
    const moved = normalizeTextSpec({ ...spec, x: 300, y: 160 });
    expect(moved.rect.minX).toBe(300);
    expect(textBitmapBBox(moved).minX).toBe(298);
  });
  it("stored form carries x/y and no rect; expand derives it", async () => {
    const { stripDerivableDocument } = await import("./model");
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = {
      ...createTextLayer(DEFAULT_TEXT_PARAMS, spec.rect, null, ids, "テキスト", "text"),
      x: 100,
      y: 160,
    };
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const stored = stripDerivableDocument(withLayer)
      .pages[0]!.panels[0]!.layers[0] as unknown as Record<string, unknown>;
    expect(stored.rect).toBeUndefined();
    expect(stored.x).toBe(100);
    expect(stored.y).toBe(160);
    const back = expandStoredDocument(stripDerivableDocument(withLayer))
      .pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.x).toBe(100);
    expect(back.rect.minX).toBe(100);
    expect(back.rect.maxX).toBe(100 + DEFAULT_TEXT_PARAMS.fontSize);
  });
});

describe("balloon shapes (keim 2026-12-30 reorganization)", () => {
  const rect = { minX: 400, minY: 200, maxX: 600, maxY: 500 };
  const lobeOf = (shape: "ellipse" | "rect" | "spike" | "uneasy" | "cloud", seed = 42, shapeValue?: number) => ({
    shape, shapeValue, seed, tail: null, fill: "#ffffff", rect, text: "", offsetX: 0, offsetY: 0,
  });
  it("ellipse shape value n: n3 fuller than n2 at the corner", () => {
    // Normalized (0.75, 0.75): n2 1.125 > 1 outside,
    // n3 0.844 < 1 inside. The standard shape value
    // (stop 3, n2.75: 0.907) is inside too.
    const p = { x: 500 + 75, y: 350 + 112.5 };
    expect(pointInBalloon(lobeOf("ellipse", 42, 0), p)).toBe(false);
    expect(pointInBalloon(lobeOf("ellipse", 42, 4), p)).toBe(true);
    expect(pointInBalloon(lobeOf("ellipse"), p)).toBe(true);
    expect(pointInBalloon(lobeOf("ellipse"), { x: 500, y: 350 })).toBe(true);
    expect(pointInBalloon(lobeOf("rect"), { x: 405, y: 205 })).toBe(true);
  });
  it("random shapes are seed-deterministic and seed-sensitive", () => {
    for (const shape of ["spike", "uneasy", "cloud"] as const) {
      const a = balloonOutlinePoints(rect, shape, 42);
      const b = balloonOutlinePoints(rect, shape, 42);
      const c = balloonOutlinePoints(rect, shape, 43);
      expect(a).toEqual(b);
      expect(a).not.toEqual(c);
      expect(pointInBalloon(lobeOf(shape), { x: 500, y: 350 })).toBe(true);
    }
  });
  it("spike tips overshoot the rect; uneasy stays near n3", () => {
    const spike = balloonOutlinePoints(rect, "spike", 42);
    expect(Math.max(...spike.map((p) => p.x))).toBeGreaterThan(rect.maxX);
    expect(Math.min(...spike.map((p) => p.x))).toBeLessThan(rect.minX);
    const uneasy = balloonOutlinePoints(rect, "uneasy", 42);
    for (const p of uneasy) {
      expect(p.x).toBeGreaterThan(rect.minX - 6);
      expect(p.x).toBeLessThan(rect.maxX + 6);
    }
    expect(balloonOvershoot("spike")).toBeGreaterThan(balloonOvershoot("cloud"));
    expect(balloonOvershoot("ellipse")).toBe(0);
    const bb = textBitmapBBox({
      ...base, balloon: { shape: "spike", seed: 42, tail: null, fill: "#ffffff" },
    });
    expect(bb.minX).toBeLessThan(rect.minX - 20);
  });
  it("seeds survive strip/expand (primary + extra)", async () => {
    const { stripDerivableDocument } = await import("./model");
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = {
      ...createTextLayer(DEFAULT_BALLOON_PARAMS, rect,
        { shape: "spike", seed: 12345, tail: null, fill: "#ffffff" }, ids),
      extraBalloons: [{ tail: null, seed: 67890, rect, text: "追加" }],
    };
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const back = expandStoredDocument(stripDerivableDocument(withLayer))
      .pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.balloon?.seed).toBe(12345);
    expect(back.extraBalloons![0]!.seed).toBe(67890);
    // Promotion keeps the extra lobe's seed.
    const promoted = balloonLobeRemoved(
      { ...base, balloon: { shape: "cloud", seed: 1, tail: null, fill: "#ffffff" },
        extraBalloons: [{ tail: null, seed: 999, rect, text: "x" }] }, -1);
    expect(promoted.balloon?.seed).toBe(999);
    expect(typeof balloonItemFromPress(base, { x: 0, y: 0 }, { x: 100, y: 100 }).seed)
      .toBe("number");
  });
  it("shape value: spike/cloud height difference, uneasy n (keim 2026-12-30)", () => {
    const spread = (pts: { x: number; y: number }[]) =>
      Math.max(...pts.map((p) => p.x)) - Math.min(...pts.map((p) => p.x));
    // Spike height difference: taller tips at higher stops,
    // scatter fixed at width 1 (stop 0 still irregular).
    const low = balloonOutlinePoints(rect, "spike", 42, 0);
    const standard = balloonOutlinePoints(rect, "spike", 42, 3);
    const high = balloonOutlinePoints(rect, "spike", 42, 5);
    expect(spread(low)).toBeLessThan(spread(standard));
    expect(spread(standard)).toBeLessThan(spread(high));
    expect(low).not.toEqual(balloonOutlinePoints(rect, "spike", 43, 0));
    expect(balloonOvershoot("spike", 5)).toBeGreaterThan(balloonOvershoot("spike", 3));
    // Cloud height difference deepens the joints: the
    // innermost outline point moves toward the center.
    const innerR = (pts: { x: number; y: number }[]) =>
      Math.min(...pts.map((pt) =>
        Math.hypot((pt.x - 500) / 100, (pt.y - 350) / 150)));
    expect(innerR(balloonOutlinePoints(rect, "cloud", 42, 5)))
      .toBeLessThan(innerR(balloonOutlinePoints(rect, "cloud", 42, 0)));
    // Uneasy shape value is the superellipse n: n4 fuller
    // at the corner than n2, default n3, noise on top.
    // Seven stops 0-6 with n3.5 added (keim 2026-12-30).
    expect(BALLOON_ELLIPSE_N).toEqual([2, 2.25, 2.5, 2.75, 3, 3.5, 4]);
    expect(BALLOON_HEIGHT_SCALE).toHaveLength(7);
    expect(BALLOON_HEIGHT_SCALE[4]).toBe(1.3); // spike baseline
    const corner = { x: 500 + 78, y: 350 + 117 };
    expect(pointInBalloon(lobeOf("uneasy", 42, 0), corner)).toBe(false);
    expect(pointInBalloon(lobeOf("uneasy", 42, 6), corner)).toBe(true);
    // Uneasy width wobble scales the Perlin noise (keim
    // 2026-12-30): stop 0 = reported noise, stop 4 =
    // 1.2x, so the outline deviation from the plain
    // superellipse grows by that factor.
    expect(BALLOON_UNEASY_NOISE_SCALE).toEqual([1, 1.05, 1.1, 1.15, 1.2]);
    const plain = balloonOutlinePoints(rect, "ellipse", 42, 4);
    const dev = (pts: { x: number; y: number }[]) =>
      Math.max(...pts.map((p, i) =>
        Math.hypot(p.x - plain[i]!.x, p.y - plain[i]!.y)));
    const dev0 = dev(balloonOutlinePoints(rect, "uneasy", 42, 4, 0));
    const dev4 = dev(balloonOutlinePoints(rect, "uneasy", 42, 4, 4));
    expect(dev0).toBeGreaterThan(0);
    expect(dev4 / dev0).toBeCloseTo(1.2, 5);
    expect(balloonOutlinePoints(rect, "uneasy", 42))
      .not.toEqual(balloonOutlinePoints(rect, "ellipse", 42, 4));
  });
  it("width wobble modulates the SDF band width, seed-fixed", () => {
    const bbox = { minX: 380, minY: 180, maxX: 620, maxY: 520 };
    const specOf = (widthWobble: number): DrawTextSpec => ({
      ...base,
      balloon: { shape: "spike", seed: 42, shapeValue: 3, widthWobble, tail: null, fill: "#ffffff" },
    });
    expect(balloonOutlineWidthScale(specOf(0), 240, 340, bbox)).toBeNull();
    const a = balloonOutlineWidthScale(specOf(4), 240, 340, bbox)!;
    const b = balloonOutlineWidthScale(specOf(4), 240, 340, bbox)!;
    expect(a).toEqual(b);
    // Spike sharpening is NOT random (keim 2026-12-30):
    // another seed gives the identical modulation, and
    // the factor depends only on normalized radius.
    const otherSeed = balloonOutlineWidthScale(
      { ...base, balloon: { shape: "spike", seed: 999, shapeValue: 3, widthWobble: 4, tail: null, fill: "#ffffff" } },
      240, 340, bbox)!;
    expect(otherSeed).toEqual(a);
    const at = (x: number, y: number) => a[(y - bbox.minY) * 240 + (x - bbox.minX)]!;
    // Tip region (far right, normalized r ~1.15) is
    // thinner than the valley/root region (r ~0.86).
    expect(at(615, 350)).toBeLessThan(at(586, 350));
    expect(at(615, 350)).toBeLessThan(0.6);
    expect(Math.max(...a)).toBeGreaterThan(1.2);
    expect(Math.min(...a)).toBeGreaterThanOrEqual(0.25);
    // Cloud sharpening: inner joints thin, bulges thick,
    // also seed-independent.
    const cloud = balloonOutlineWidthScale(
      { ...base, balloon: { shape: "cloud", seed: 42, shapeValue: 3, widthWobble: 4, tail: null, fill: "#ffffff" } },
      240, 340, bbox)!;
    const cat = (x: number, y: number) => cloud[(y - bbox.minY) * 240 + (x - bbox.minX)]!;
    expect(cat(595, 350)).toBeLessThan(cat(610, 350)); // r .95 < r 1.10
    expect(cat(595, 350)).toBeLessThan(0.8);
    // Ellipse wobble is circumferential only: same radius,
    // different angle gives different factors somewhere.
    const ell = balloonOutlineWidthScale(
      { ...base, balloon: { shape: "ellipse", seed: 7, shapeValue: 4, widthWobble: 4, tail: null, fill: "#ffffff" } },
      240, 340, bbox)!;
    expect(Math.max(...ell)).toBeGreaterThan(1.3);
  });
  it("adjustment values survive strip/expand; defaults omitted", async () => {
    const { stripDerivableDocument } = await import("./model");
    const ids = (() => { let n = 0; return (k: string) => `${k}-${++n}`; })();
    const doc = createDocument("t", ids, 0, { width: 1000, height: 1200, template: "none" });
    const layer = createTextLayer(DEFAULT_BALLOON_PARAMS, rect,
      { shape: "ellipse", shapeValue: 5, widthWobble: 3, seed: 1, tail: null, fill: "#ffffff" }, ids);
    const withLayer = { ...doc, pages: [{ ...doc.pages[0]!, panels: doc.pages[0]!.panels.map((pn, i) => i === 0 ? { ...pn, layers: [layer] } : pn) }] };
    const stored = stripDerivableDocument(withLayer);
    const back = expandStoredDocument(stored)
      .pages[0]!.panels[0]!.layers[0] as typeof layer;
    expect(back.balloon?.shapeValue).toBe(5);
    expect(back.balloon?.widthWobble).toBe(3);
  });
});

describe("vertical glyph handling (keim 2026-12-31)", () => {
  it("classifies rotate / punct / ellipsis / halfwidth / upright", () => {
    for (const ch of ["ー", "〜", "―", "（", "）", "「", "」", "『", "』",
      "【", "】", "［", "］", "〈", "〉", "“", "”", "‘", "’"])
      expect(verticalGlyphKind(ch)).toBe("rotate90");
    expect(verticalGlyphKind("…")).toBe("ellipsis");
    expect(verticalGlyphKind("、")).toBe("punct");
    expect(verticalGlyphKind("。")).toBe("punct");
    for (const ch of ["A", "z", "1", "(", ")", "-", "/"])
      expect(verticalGlyphKind(ch)).toBe("rotate90");
    for (const ch of ["ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "っ", "ゃ", "ゅ",
      "ょ", "ゎ", "ァ", "ィ", "ゥ", "ェ", "ォ", "ッ", "ャ", "ュ",
      "ョ", "ヮ"])
      expect(verticalGlyphKind(ch)).toBe("smallKana");
    expect(verticalGlyphKind("あ")).toBe("upright");
    expect(verticalGlyphKind("？")).toBe("upright");
    expect(verticalGlyphKind("！")).toBe("upright");
  });
  it("? / ! runs group up to three per cell, longer chunks", () => {
    expect(verticalTextCells("あ!!!い")).toEqual(["あ", "!!!", "い"]);
    expect(verticalTextCells("!?")).toEqual(["!?"]);
    expect(verticalTextCells("!!!!")).toEqual(["!!!", "!"]);
    expect(verticalTextCells("?!?!?")).toEqual(["?!?", "!?"]);
    expect(verticalTextCells("あ?い!う")).toEqual(["あ", "?", "い", "!", "う"]);
  });
  it("block height counts cells, not characters", () => {
    const params = { ...DEFAULT_BALLOON_PARAMS };
    const grouped = textBlockSizeOf(params, "あ!!!い");
    expect(grouped.height).toBe(params.fontSize * 3);
    const plain = textBlockSizeOf(params, "あいう");
    expect(plain.height).toBe(params.fontSize * 3);
    // Horizontal keeps per-character extent.
    const horiz = textBlockSizeOf(
      { ...DEFAULT_TEXT_PARAMS }, "あ!!!い");
    expect(horiz.width).toBe(DEFAULT_TEXT_PARAMS.fontSize * 5);
  });
});
