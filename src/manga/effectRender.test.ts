import { describe, expect, it } from "vitest";
import { effectLinePolygon, effectLineSegments } from "./effectRender";
import { DEFAULT_EFFECT_SPEC } from "./model";

const rect = { minX: 0, minY: 0, maxX: 1000, maxY: 800 };

describe("effectLinePolygon", () => {
  it("is a pentagon: pointed tip, full width at the shoulder, uniform to the far end", () => {
    const pts = effectLinePolygon({
      x1: 100,
      y1: 50,
      x2: 0,
      y2: 50,
      width: 10,
      taperLength: 40,
    });
    expect(pts).toHaveLength(5);
    // Tip at the right end.
    expect(pts[0]!).toEqual({ x: 100, y: 50 });
    // Shoulder 40px left of the tip at full width.
    expect(pts[1]!.x).toBeCloseTo(60);
    expect(Math.abs(pts[1]!.y - pts[4]!.y)).toBeCloseTo(10);
    // Far end keeps the full width (uniform part).
    expect(pts[2]!.x).toBeCloseTo(0);
    expect(Math.abs(pts[2]!.y - pts[3]!.y)).toBeCloseTo(10);
  });

  it("a line shorter than its taper never reaches full width", () => {
    const pts = effectLinePolygon({
      x1: 100,
      y1: 50,
      x2: 80,
      y2: 50,
      width: 10,
      taperLength: 40,
    });
    // Half the taper distance -> half the full width.
    expect(Math.abs(pts[2]!.y - pts[3]!.y)).toBeCloseTo(5);
    expect(pts[1]!).toEqual(pts[2]!);
    expect(pts[4]!).toEqual(pts[3]!);
  });
});

describe("effect line taper geometry (keim 2026-12-25)", () => {
  it("concentration: tip at the inner radius, full width at the midpoint to the long-side end", () => {
    const segs = effectLineSegments({
      ...DEFAULT_EFFECT_SPEC,
      rect,
      center: { x: 500, y: 400 },
      density: 40,
      innerRadius: 100,
    });
    for (const s of segs) {
      const tipR = Math.hypot(s.x1 - 500, s.y1 - 400);
      // Long-side end radius from the center is 500 (w=1000).
      const shoulderR = tipR + s.taperLength;
      expect(shoulderR).toBeCloseTo((tipR + 500) / 2);
      expect(s.taperLength).toBeGreaterThan(0);
    }
  });

  it("speed: tip at the right, taper over half the layer width", () => {
    const segs = effectLineSegments({
      ...DEFAULT_EFFECT_SPEC,
      effect: "speed",
      rect,
      density: 30,
    });
    for (const s of segs) {
      expect(s.x1).toBeGreaterThan(s.x2);
      expect(s.y1).toBe(s.y2);
      expect(s.taperLength).toBe(500);
    }
  });
});
