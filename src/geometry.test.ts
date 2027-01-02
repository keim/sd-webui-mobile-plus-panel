// Unit tests for layer geometry (src/geometry.ts), added
// with the phase-1 extraction from App.tsx (keim 2026-12-21).
import { describe, expect, it } from "vitest";
import {
  affineApply,
  affineCompose,
  affineFromQuads,
  affineIdentity,
  affineInvert,
  panelCapacityNeeded,
  panelLogicalSize,
  panelMaskBBox,
  pointInQuad,
  quadBBox,
  quadFromBBox,
  rotateQuad,
  scaleQuad,
  translateQuad,
  LAYER_HIT_TEST,
  drawLayerKindOf,
  TEXT_FONT_SIZE_STOPS,
  BALLOON_FONT_SIZE_STOPS,
  fontSizeStopsOf,
  fontSizeStopIndex,
  layerHandleDragQuad,
  snapRotationAngle,
  detentRotationAngle,
  detentGuidelinePoint,
  steppedTextFontSize,
  imageSpecOf,
  DEFAULT_IMAGE_SPEC,
  outwardCornerHit,
  outwardCornerHitZone,
  detentLetteringOffset,
  LETTERING_DETENT_BAND_PX,
  balloonMoveHit,
  balloonMoveHitZone,
  BALLOON_MOVE_HIT_PX,
  VERTEX_OUTWARD_HIT_PX,
  VERTEX_INWARD_HIT_PX,
  STAMP_SIZE_STOPS,
  quantizeStampDragSize,
} from "./geometry";

describe("quad basics", () => {
  it("quadFromBBox / quadBBox round-trip", () => {
    const b = { minX: 10, minY: 20, maxX: 110, maxY: 70 };
    expect(quadBBox(quadFromBBox(b))).toEqual(b);
  });
  it("translateQuad shifts every corner", () => {
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 10, maxY: 10 });
    expect(quadBBox(translateQuad(q, 5, -3))).toEqual({
      minX: 5, minY: -3, maxX: 15, maxY: 7,
    });
  });
  it("scaleQuad scales around the anchor", () => {
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 10, maxY: 20 });
    expect(quadBBox(scaleQuad(q, { x: 0, y: 0 }, 2, 0.5))).toEqual({
      minX: 0, minY: 0, maxX: 20, maxY: 10,
    });
  });
  it("rotateQuad by 90 degrees swaps extents", () => {
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 20, maxY: 10 });
    const bb = quadBBox(rotateQuad(q, { x: 10, y: 5 }, Math.PI / 2));
    expect(bb.maxX - bb.minX).toBeCloseTo(10);
    expect(bb.maxY - bb.minY).toBeCloseTo(20);
  });
  it("rotation snaps to 45-degree steps from 0 (keim 2026-12-25)", () => {
    // Radius 200 image px at scale 1: SNAP_PX 12 display px
    // is 0.06 rad of catch range.
    expect(snapRotationAngle(0.05, 200)).toBe(0);
    expect(snapRotationAngle(Math.PI / 4 - 0.05, 200)).toBeCloseTo(Math.PI / 4);
    expect(snapRotationAngle(Math.PI / 2 + 0.05, 200)).toBeCloseTo(Math.PI / 2);
    expect(snapRotationAngle(0.2, 200)).toBe(0.2);
    // A rotate drag ending near 45 degrees lands exactly on it.
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 200, maxY: 100 });
    const center = { x: 100, y: 50 };
    const start = { x: center.x, y: center.y - 200 };
    const near = Math.PI / 4 - 0.04;
    const point = {
      x: center.x + 200 * Math.sin(near),
      y: center.y - 200 * Math.cos(near),
    };
    const out = layerHandleDragQuad(q, "rotate", start, point, 1);
    const topEdgeAngle = Math.atan2(
      (out[1] as { y: number }).y - (out[0] as { y: number }).y,
      (out[1] as { x: number }).x - (out[0] as { x: number }).x,
    );
    expect(topEdgeAngle).toBeCloseTo(Math.PI / 4);
  });
  it("pointInQuad inside / outside", () => {
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 100, maxY: 50 });
    expect(pointInQuad(q, { x: 50, y: 25 })).toBe(true);
    expect(pointInQuad(q, { x: 150, y: 25 })).toBe(false);
    expect(pointInQuad(q, { x: 50, y: -1 })).toBe(false);
  });
});

describe("affine", () => {
  it("identity leaves points unchanged", () => {
    expect(affineApply(affineIdentity(), 3, 4)).toEqual({ x: 3, y: 4 });
  });
  it("compose then invert round-trips", () => {
    const m = affineCompose(
      { a: 2, b: 0, c: 0, d: 2, e: 10, f: 20 },
      { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 },
    );
    const inv = affineInvert(m);
    expect(inv).not.toBeNull();
    const q = affineApply(m, 7, -2);
    const p = affineApply(inv!, q.x, q.y);
    expect(p.x).toBeCloseTo(7);
    expect(p.y).toBeCloseTo(-2);
  });
  it("affineFromQuads maps source corners to destination", () => {
    const src = quadFromBBox({ minX: 0, minY: 0, maxX: 10, maxY: 10 });
    const dst = translateQuad(src, 100, 50);
    const m = affineFromQuads(src, dst);
    expect(m).not.toBeNull();
    expect(affineApply(m!, 0, 0)).toEqual({ x: 100, y: 50 });
    expect(affineApply(m!, 10, 10)).toEqual({ x: 110, y: 60 });
  });
});

describe("panel mask / capacity", () => {
  it("panelMaskBBox falls back to origin + size", () => {
    expect(panelMaskBBox(null, { w: 800, h: 600 }, { x: 5, y: 7 })).toEqual({
      minX: 5, minY: 7, maxX: 805, maxY: 607,
    });
  });
  it("panelLogicalSize is the bbox size, no 512 floor (keim 2026-12-26)", () => {
    expect(panelLogicalSize(null, { w: 100, h: 2000 })).toEqual({
      w: 100, h: 2000,
    });
    expect(
      panelLogicalSize(
        [
          { x: 10, y: 20 },
          { x: 310, y: 20 },
          { x: 310, y: 220 },
          { x: 10, y: 220 },
        ],
        { w: 800, h: 600 },
      ),
    ).toEqual({ w: 300, h: 200 });
  });
  it("panelCapacityNeeded rounds up to 512 units", () => {
    expect(panelCapacityNeeded({ w: 513, h: 512 })).toEqual({
      w: 1024, h: 512,
    });
    expect(panelCapacityNeeded({ w: 10, h: 10 })).toEqual({ w: 512, h: 512 });
  });
});

describe("layer hit test flag (keim 2026-12-25)", () => {
  it("effect / gradient / text pick by full rect, others by alpha", () => {
    expect(LAYER_HIT_TEST.effect).toBe("full");
    expect(LAYER_HIT_TEST.gradient).toBe("full");
    expect(LAYER_HIT_TEST.normal).toBe("alpha");
    expect(LAYER_HIT_TEST.text).toBe("full");
    expect(LAYER_HIT_TEST.balloon).toBe("alpha");
  });
  it("font size stops per variant (keim 2026-12-25)", () => {
    expect(TEXT_FONT_SIZE_STOPS).toEqual([
      12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 88, 96,
      112, 128, 144, 160, 176, 192, 208, 224, 240, 256,
    ]);
    expect(BALLOON_FONT_SIZE_STOPS[0]).toBe(12);
    expect(BALLOON_FONT_SIZE_STOPS).toContain(48);
    expect(BALLOON_FONT_SIZE_STOPS).toContain(52);
    expect(BALLOON_FONT_SIZE_STOPS[BALLOON_FONT_SIZE_STOPS.length - 1]).toBe(96);
    expect(BALLOON_FONT_SIZE_STOPS).not.toContain(50);
    expect(fontSizeStopsOf("text")).toBe(TEXT_FONT_SIZE_STOPS);
    expect(fontSizeStopsOf("balloon")).toBe(BALLOON_FONT_SIZE_STOPS);
    expect(fontSizeStopsOf(undefined)).toBe(BALLOON_FONT_SIZE_STOPS);
    // Off-ladder size (text default 60) sits at nearest stop.
    expect(TEXT_FONT_SIZE_STOPS[fontSizeStopIndex(TEXT_FONT_SIZE_STOPS, 60)]).toBe(56);
    expect(BALLOON_FONT_SIZE_STOPS[fontSizeStopIndex(BALLOON_FONT_SIZE_STOPS, 32)]).toBe(32);
  });
  it("drawLayerKindOf classifies by spec presence", () => {
    expect(drawLayerKindOf({})).toBe("normal");
    expect(drawLayerKindOf({ effect: {} as never })).toBe("effect");
    expect(drawLayerKindOf({ gradient: {} as never })).toBe("gradient");
    // Absent variant = balloon layer; variant text = TXT.
    expect(drawLayerKindOf({ text: {} as never })).toBe("balloon");
    expect(drawLayerKindOf({ text: { variant: "text" } as never })).toBe("text");
  });
});

describe("image layer (keim 2026-12-26)", () => {
  it("kind + hit test", () => {
    expect(drawLayerKindOf({ image: DEFAULT_IMAGE_SPEC })).toBe("image");
    expect(LAYER_HIT_TEST.image).toBe("alpha");
  });
  it("edge drag keeps aspect with keepAspect, anchored at opposite edge midpoint", () => {
    const q = quadFromBBox({ minX: 0, minY: 0, maxX: 200, maxY: 100 });
    // East edge dragged +100: uniform 1.5x around west midpoint.
    const out = layerHandleDragQuad(q, "e", { x: 200, y: 50 }, { x: 300, y: 50 }, 1, true);
    expect(quadBBox(out)).toEqual({ minX: 0, minY: -25, maxX: 300, maxY: 125 });
    // Without keepAspect only the width changes.
    const flat = layerHandleDragQuad(q, "e", { x: 200, y: 50 }, { x: 300, y: 50 }, 1);
    expect(quadBBox(flat)).toEqual({ minX: 0, minY: 0, maxX: 300, maxY: 100 });
    // South edge dragged +50: uniform 1.5x around north midpoint.
    const south = layerHandleDragQuad(q, "s", { x: 100, y: 100 }, { x: 100, y: 150 }, 1, true);
    expect(quadBBox(south)).toEqual({ minX: -50, minY: 0, maxX: 250, maxY: 150 });
  });
  it("imageSpecOf defaults absent parameters", () => {
    expect(imageSpecOf({})).toEqual(DEFAULT_IMAGE_SPEC);
    expect(imageSpecOf({ flipX: true, tile: true })).toEqual({
      flipX: true,
      flipY: false,
      tile: true,
    });
  });
});

describe("outward vertex hit (keim trial 2026-12-29, inward 0 since 2026-12-30)", () => {
  const q = quadFromBBox({ minX: 100, minY: 100, maxX: 300, maxY: 260 });
  const hit = (x: number, y: number) =>
    outwardCornerHit(q, { x, y }, VERTEX_OUTWARD_HIT_PX, VERTEX_INWARD_HIT_PX);
  it("reaches 40px outside the corner, 0px inside", () => {
    expect(VERTEX_INWARD_HIT_PX).toBe(0);
    // SE corner (300,260): 39px outside both axes hits.
    expect(hit(339, 299)?.corner).toBe(2);
    expect(hit(340, 300)?.corner).toBe(2);
    // On the corner / on the outward edge extension hits.
    expect(hit(300, 260)?.corner).toBe(2);
    expect(hit(300, 290)?.corner).toBe(2);
    expect(hit(330, 260)?.corner).toBe(2);
    // 41px outside misses.
    expect(hit(341, 260)).toBeNull();
    expect(hit(300, 301)).toBeNull();
    // Any inward component misses, however small: a press
    // inside the bbox never resizes.
    expect(hit(299, 260)).toBeNull();
    expect(hit(300, 259)).toBeNull();
    expect(hit(290, 250)).toBeNull();
    expect(hit(281, 241)).toBeNull();
    // NW corner outward is up-left.
    expect(hit(61, 61)?.corner).toBe(0);
    expect(hit(59, 100)).toBeNull();
    expect(hit(101, 100)).toBeNull();
  });
  it("hit zone polygon is the 40px outward square", () => {
    // SE corner (300,260): zone spans x 300..340,
    // y 260..300 exactly (outward 40, inward 0).
    const zone = outwardCornerHitZone(q, 2, 40, 0);
    const xs = zone.map((p) => p.x);
    const ys = zone.map((p) => p.y);
    expect(Math.min(...xs)).toBe(300);
    expect(Math.max(...xs)).toBe(340);
    expect(Math.min(...ys)).toBe(260);
    expect(Math.max(...ys)).toBe(300);
    // NW corner zone extends up-left from (100,100).
    const nw = outwardCornerHitZone(q, 0, 40, 0);
    expect(Math.min(...nw.map((p) => p.x))).toBe(60);
    expect(Math.max(...nw.map((p) => p.x))).toBe(100);
    expect(Math.min(...nw.map((p) => p.y))).toBe(60);
    expect(Math.max(...nw.map((p) => p.y))).toBe(100);
  });
  it("follows rotation (outward is edge-relative)", () => {
    const rq = rotateQuad(q, { x: 200, y: 180 }, Math.PI / 2);
    // Rotated SE corner lands at bottom-left area; a press
    // further along its outward diagonal still hits it.
    const c = rq[2] as { x: number; y: number };
    const out = { x: c.x + (c.x - 200) * 0.2, y: c.y + (c.y - 180) * 0.2 };
    expect(outwardCornerHit(rq, out, 40, 0)?.corner).toBe(2);
  });
});

describe("balloon move green zone (keim 2026-12-30)", () => {
  const q = quadFromBBox({ minX: 100, minY: 100, maxX: 300, maxY: 260 });
  it("is the 40px strip below the bottom edge, between the red zones", () => {
    expect(BALLOON_MOVE_HIT_PX).toBe(40);
    expect(balloonMoveHit(q, { x: 200, y: 261 }, 40)).toBe(true);
    expect(balloonMoveHit(q, { x: 200, y: 300 }, 40)).toBe(true);
    expect(balloonMoveHit(q, { x: 100, y: 280 }, 40)).toBe(true);
    expect(balloonMoveHit(q, { x: 300, y: 280 }, 40)).toBe(true);
    // Inside, beyond 40, and in the red corner zones miss.
    expect(balloonMoveHit(q, { x: 200, y: 259 }, 40)).toBe(false);
    expect(balloonMoveHit(q, { x: 200, y: 301 }, 40)).toBe(false);
    expect(balloonMoveHit(q, { x: 99, y: 280 }, 40)).toBe(false);
    expect(balloonMoveHit(q, { x: 301, y: 280 }, 40)).toBe(false);
    const zone = balloonMoveHitZone(q, 40);
    expect(Math.min(...zone.map((p) => p.x))).toBe(100);
    expect(Math.max(...zone.map((p) => p.x))).toBe(300);
    expect(Math.min(...zone.map((p) => p.y))).toBe(260);
    expect(Math.max(...zone.map((p) => p.y))).toBe(300);
  });
});

describe("lettering offset detent at 0,0 (keim 2026-12-30)", () => {
  it("band matches the layer image-edge detent", () => {
    expect(LETTERING_DETENT_BAND_PX).toBe(20);
  });
  it("follows exactly until crossing 0, parks, then trails by the band", () => {
    // Start positive: no pull-in near 0, park across 0
    // for the band, then follow trailing by the band.
    expect(detentLetteringOffset(5, 30, 40, 40, 20))
      .toEqual({ offsetX: 5, offsetY: 30 });
    expect(detentLetteringOffset(0, -1, 40, 40, 20))
      .toEqual({ offsetX: 0, offsetY: 0 });
    expect(detentLetteringOffset(-20, -20, 40, 40, 20))
      .toEqual({ offsetX: 0, offsetY: 0 });
    expect(detentLetteringOffset(-21, -50, 40, 40, 20))
      .toEqual({ offsetX: -1, offsetY: -30 });
    // Coming back: park again, then exact past 0.
    expect(detentLetteringOffset(-5, 5, 40, 40, 20))
      .toEqual({ offsetX: 0, offsetY: 5 });
    // Start negative mirrors it, per axis independently.
    expect(detentLetteringOffset(-5, 5, -40, -40, 20))
      .toEqual({ offsetX: -5, offsetY: 0 });
    expect(detentLetteringOffset(50, 21, -40, -40, 20))
      .toEqual({ offsetX: 30, offsetY: 1 });
  });
  it("does not catch a raw offset that starts across 0", () => {
    // Start-beyond guard, like the layer detent: the
    // drag-point shift may put the raw offset across 0
    // before the pointer moves; it must not be pulled.
    expect(detentLetteringOffset(-5, 5, -40, 40, 20))
      .toEqual({ offsetX: -5, offsetY: 5 });
  });
  it("starting on 0 catches in either direction", () => {
    expect(detentLetteringOffset(20, -20, 0, 0, 20))
      .toEqual({ offsetX: 0, offsetY: 0 });
    expect(detentLetteringOffset(50, -50, 0, 0, 20))
      .toEqual({ offsetX: 30, offsetY: -30 });
  });
});

describe("text rotation detent (keim 2026-12-31)", () => {
  const deg = Math.PI / 180;
  // Radius 200 at scale 1: band = 20/200 = 0.1 rad.
  it("no pull-in before 45, parks across it, then catches up", () => {
    expect(detentRotationAngle(44 * deg, 10 * deg, 200)).toBeCloseTo(44 * deg);
    expect(detentRotationAngle(45 * deg, 10 * deg, 200)).toBeCloseTo(45 * deg);
    expect(detentRotationAngle(48 * deg, 10 * deg, 200)).toBeCloseTo(45 * deg);
    const mid = detentRotationAngle(70 * deg, 10 * deg, 200);
    expect(mid).toBeGreaterThan(45 * deg);
    expect(mid).toBeLessThan(70 * deg);
    // Meets the pointer at the next catch angle, parks again.
    expect(detentRotationAngle(90 * deg, 10 * deg, 200)).toBeCloseTo(90 * deg);
    expect(detentRotationAngle(93 * deg, 10 * deg, 200)).toBeCloseTo(90 * deg);
  });
  it("catches another text layer's angle", () => {
    expect(detentRotationAngle(32 * deg, 10 * deg, 200, 1, [30 * deg]))
      .toBeCloseTo(30 * deg);
    expect(detentRotationAngle(28 * deg, 10 * deg, 200, 1, [30 * deg]))
      .toBeCloseTo(28 * deg);
  });
  it("start beyond a catch angle is not pulled back; start on one parks", () => {
    expect(detentRotationAngle(50 * deg, 48 * deg, 200)).toBeCloseTo(50 * deg);
    expect(detentRotationAngle(3 * deg, 0, 200)).toBeCloseTo(0);
    expect(detentRotationAngle(-3 * deg, 0, 200)).toBeCloseTo(0);
  });
});

describe("guideline detent + font step (keim 2026-12-31)", () => {
  it("anchor parks on the guideline lines for the band", () => {
    expect(detentGuidelinePoint({ x: 95, y: 130 }, { x: 50, y: 50 }, { x: 100, y: 100 }, 20))
      .toEqual({ x: 95, y: 110 });
    expect(detentGuidelinePoint({ x: 110, y: 110 }, { x: 50, y: 50 }, { x: 100, y: 100 }, 20))
      .toEqual({ x: 100, y: 100 });
    expect(detentGuidelinePoint({ x: 130, y: 80 }, { x: 50, y: 50 }, { x: 100, y: 100 }, 20))
      .toEqual({ x: 110, y: 80 });
  });
  it("font size steps by 2px within 12..256", () => {
    expect(steppedTextFontSize(61)).toBe(62);
    expect(steppedTextFontSize(60.9)).toBe(60);
    expect(steppedTextFontSize(5)).toBe(12);
    expect(steppedTextFontSize(300)).toBe(256);
  });
});

describe("stamp size (keim 2027-01-02)", () => {
  it("slider stops are the 14 specified values", () => {
    expect(STAMP_SIZE_STOPS).toEqual([
      30, 40, 60, 80, 100, 120, 160, 200, 250, 300, 350,
      400, 500, 600,
    ]);
  });
  it("drag size quantizes to 5px steps", () => {
    expect(quantizeStampDragSize(62)).toBe(60);
    expect(quantizeStampDragSize(63)).toBe(65);
    expect(quantizeStampDragSize(1)).toBe(5);
    expect(quantizeStampDragSize(600)).toBe(600);
  });
});
