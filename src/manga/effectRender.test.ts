import { describe, expect, it } from "vitest";
import {
  effectDensityFactor,
  effectLinePolygon,
  effectLineSegments,
} from "./effectRender";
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

  it("speed: left edge start, tip scattered over the right half, taper over half the layer width", () => {
    const segs = effectLineSegments({
      ...DEFAULT_EFFECT_SPEC,
      effect: "speed",
      rect,
      density: 30,
    });
    expect(segs).toHaveLength(30);
    for (const s of segs) {
      // Far end starts at the left edge for every line.
      expect(s.x2).toBe(0);
      // Tip scatters over [width/2, width].
      expect(s.x1).toBeGreaterThanOrEqual(500);
      expect(s.x1).toBeLessThanOrEqual(1000);
      expect(s.y1).toBe(s.y2);
      expect(s.taperLength).toBe(500);
    }
    // The scatter actually spreads the tips.
    const tips = segs.map((s) => s.x1);
    expect(Math.max(...tips) - Math.min(...tips)).toBeGreaterThan(200);
  });
});

describe("transformed-rect density / width (keim 2026-12-25)", () => {
  const speedSpec = {
    ...DEFAULT_EFFECT_SPEC,
    effect: "speed" as const,
    rect,
    density: 40,
    lineWidth: 4,
  };
  const scaleY2 = { a: 1, b: 0, c: 0, d: 2, e: 0, f: 0 };

  it("speed: doubling the height doubles the count, width and spacing unchanged", () => {
    const base = effectLineSegments(speedSpec);
    const grown = effectLineSegments(speedSpec, scaleY2);
    expect(base).toHaveLength(40);
    expect(grown).toHaveLength(80);
    // Same absolute widths for the lines that already existed.
    for (let i = 0; i < base.length; i++) {
      expect(grown[i]!.width).toBe(base[i]!.width);
      // Anchored spacing: existing lines keep their
      // transformed-space y (local y halves under scaleY 2).
      expect(grown[i]!.y1 * 2).toBeCloseTo(base[i]!.y1);
    }
    // Nominal spacing is rect height / density = 20px.
    const ys = grown.map((s) => s.y1 * 2).sort((a, b) => a - b);
    expect(ys[ys.length - 1]!).toBeLessThan(1600);
    expect(ys[ys.length - 1]!).toBeGreaterThan(1500);
  });

  it("speed: shrinking the height reduces the count", () => {
    const shrunk = effectLineSegments(speedSpec, {
      a: 1, b: 0, c: 0, d: 0.5, e: 0, f: 0,
    });
    expect(shrunk).toHaveLength(20);
  });

  it("speed: rotation alone does not change count or width", () => {
    const rot = Math.PI / 4;
    const rotated = effectLineSegments(speedSpec, {
      a: Math.cos(rot), b: Math.sin(rot),
      c: -Math.sin(rot), d: Math.cos(rot), e: 0, f: 0,
    });
    expect(rotated).toHaveLength(40);
    const base = effectLineSegments(speedSpec);
    for (let i = 0; i < base.length; i++) {
      expect(rotated[i]!.width).toBe(base[i]!.width);
    }
  });

  it("concentration: uniform scale grows the count, inner radius and width stay absolute", () => {
    const spec = {
      ...DEFAULT_EFFECT_SPEC,
      rect,
      center: { x: 500, y: 400 },
      density: 40,
      innerRadius: 100,
      lineWidth: 4,
    };
    const base = effectLineSegments(spec);
    const grown = effectLineSegments(spec, {
      a: 2, b: 0, c: 0, d: 2, e: 0, f: 0,
    });
    expect(base).toHaveLength(40);
    expect(grown).toHaveLength(80);
    // Tip radius in transformed space: local distance from
    // the center times the scale stays around innerRadius.
    for (const s of grown) {
      const tipR = Math.hypot(s.x1 - 500, s.y1 - 400) * 2;
      expect(tipR).toBeGreaterThanOrEqual(75);
      expect(tipR).toBeLessThanOrEqual(125);
      expect(s.width).toBeGreaterThanOrEqual(0.5);
      expect(s.width).toBeLessThanOrEqual(4 * 1.5);
    }
  });

  it("density factor follows the transformed size", () => {
    expect(effectDensityFactor(speedSpec, scaleY2)).toBe(2);
    const conc = { ...DEFAULT_EFFECT_SPEC, rect, density: 40 };
    // Perimeter ratio for scale (2, 1): (2000+800)/(1000+800).
    expect(effectDensityFactor(conc, { a: 2, b: 0, c: 0, d: 1, e: 0, f: 0 }))
      .toBeCloseTo(2800 / 1800);
  });
});

describe("effect spacing variance (keim 2026-12-29)", () => {
  const gaps = (ys: number[]) =>
    ys.slice(1).map((y, i) => y - ys[i]!);
  const spread = (xs: number[]) =>
    Math.max(...xs) - Math.min(...xs);

  it("speed: variance 0 is equal spacing, 10 disperses the gaps, deterministic", () => {
    const base = {
      ...DEFAULT_EFFECT_SPEC,
      effect: "speed" as const,
      rect,
      density: 30,
    };
    const equal = effectLineSegments({ ...base, variance: 0 });
    const ys = equal.map((s) => s.y1);
    expect(spread(gaps(ys))).toBeCloseTo(0);
    const varied = effectLineSegments({ ...base, variance: 10 });
    const vy = varied.map((s) => s.y1);
    // Gaps disperse well beyond the equal spacing (800/30).
    expect(spread(gaps(vy))).toBeGreaterThan(800 / 30 / 2);
    // Same spec renders identically (fixed seeds).
    expect(effectLineSegments({ ...base, variance: 10 })).toEqual(varied);
    // Default (5) is between: some dispersion, less than 10.
    const mid = effectLineSegments(base).map((s) => s.y1);
    expect(spread(gaps(mid))).toBeGreaterThan(0);
    expect(spread(gaps(mid))).toBeLessThan(spread(gaps(vy)));
  });

  it("concentration: variance 0 is equal angular spacing, 10 disperses it", () => {
    const base = {
      ...DEFAULT_EFFECT_SPEC,
      rect,
      center: { x: 500, y: 400 },
      density: 40,
      innerRadius: 100,
    };
    const angles = (segs: ReturnType<typeof effectLineSegments>) =>
      segs
        .map((s) => Math.atan2(s.y1 - 400, s.x1 - 500))
        .sort((a, b) => a - b);
    const equal = angles(effectLineSegments({ ...base, variance: 0 }));
    expect(spread(gaps(equal))).toBeCloseTo(0);
    const varied = angles(effectLineSegments({ ...base, variance: 10 }));
    expect(spread(gaps(varied))).toBeGreaterThan((Math.PI * 2) / 40 / 2);
  });
});
