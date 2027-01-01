import { describe, expect, it } from "vitest";
import {
  effectClusterKept,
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

describe("effect spacing variance toggle + clustering (keim 2026-12-29)", () => {
  const gaps = (ys: number[]) =>
    ys.slice(1).map((y, i) => y - ys[i]!);
  const spread = (xs: number[]) =>
    Math.max(...xs) - Math.min(...xs);

  it("speed: variance なし is equal spacing, あり disperses the gaps, deterministic", () => {
    const base = {
      ...DEFAULT_EFFECT_SPEC,
      effect: "speed" as const,
      rect,
      density: 30,
    };
    const equal = effectLineSegments({ ...base, variance: false });
    const ys = equal.map((s) => s.y1);
    expect(spread(gaps(ys))).toBeCloseTo(0);
    const varied = effectLineSegments({ ...base, variance: true });
    const vy = varied.map((s) => s.y1);
    // Gaps disperse well beyond the equal spacing (800/30).
    expect(spread(gaps(vy))).toBeGreaterThan(800 / 30 / 2);
    // Same spec renders identically (fixed seeds).
    expect(effectLineSegments({ ...base, variance: true })).toEqual(varied);
    // Default is あり.
    expect(effectLineSegments(base)).toEqual(varied);
  });

  it("concentration: variance なし is equal angular spacing, あり disperses it", () => {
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
    const equal = angles(effectLineSegments({ ...base, variance: false }));
    expect(spread(gaps(equal))).toBeCloseTo(0);
    const varied = angles(effectLineSegments({ ...base, variance: true }));
    expect(spread(gaps(varied))).toBeGreaterThan((Math.PI * 2) / 40 / 2);
  });

  it("clustering thins consecutive runs: density is 8 periods, blurred randomly", () => {
    // まとまり10, density 60: half thinned overall (30 of
    // 60), split into 8 short runs. The per-period counts
    // and run offsets blur randomly (keim 2026-12-29), so
    // runs are uneven but the block total stays exact.
    const kept10 = Array.from({ length: 60 }, (_, i) =>
      effectClusterKept(i, 60, 10));
    expect(kept10.filter(Boolean)).toHaveLength(30);
    // Not one long run: kept and thinned alternate in
    // every eighth of the block, and the thinned counts
    // per period are not all equal (the blur).
    const thinnedPerPeriod: number[] = [];
    for (let k = 0; k < 8; k++) {
      const slice = kept10.slice(
        Math.floor((k * 60) / 8), Math.floor(((k + 1) * 60) / 8));
      expect(slice.some(Boolean)).toBe(true);
      expect(slice.some((v) => !v)).toBe(true);
      // Thinned lines form one consecutive run per period.
      const firstThinned = slice.indexOf(false);
      const lastThinned = slice.lastIndexOf(false);
      expect(
        slice.slice(firstThinned, lastThinned + 1).every((v) => !v),
      ).toBe(true);
      thinnedPerPeriod.push(slice.filter((v) => !v).length);
    }
    expect(spread(thinnedPerPeriod)).toBeGreaterThan(0);
    // Density divisible by 8 (density 64, まとまり10):
    // still half overall, but periods differ from the
    // regular 4 drawn / 4 thinned.
    const kept64 = Array.from({ length: 64 }, (_, i) =>
      effectClusterKept(i, 64, 10));
    expect(kept64.filter(Boolean)).toHaveLength(32);
    const thinned64 = Array.from({ length: 8 }, (_, k) =>
      kept64.slice(k * 8, k * 8 + 8).filter((v) => !v).length);
    expect(spread(thinned64)).toBeGreaterThan(0);
    // まとまり2, density 60: thinned = 60 * 0.1 = 6 total.
    const kept2 = Array.from({ length: 60 }, (_, i) =>
      effectClusterKept(i, 60, 2));
    expect(kept2.filter(Boolean)).toHaveLength(54);
    // Small density still thins proportionally.
    const kept8 = Array.from({ length: 8 }, (_, i) =>
      effectClusterKept(i, 8, 10));
    expect(kept8.filter(Boolean)).toHaveLength(4);
    // 0 thins none. Deterministic for the same index, but
    // the next density block blurs differently (no exact
    // repetition under an affine).
    expect(Array.from({ length: 120 }, (_, i) =>
      effectClusterKept(i, 60, 0)).every(Boolean)).toBe(true);
    expect(Array.from({ length: 60 }, (_, i) =>
      effectClusterKept(i, 60, 10))).toEqual(kept10);
    const nextBlock = Array.from({ length: 60 }, (_, i) =>
      effectClusterKept(60 + i, 60, 10));
    expect(nextBlock.filter(Boolean)).toHaveLength(30);
    expect(nextBlock).not.toEqual(kept10);
  });

  it("clustering applies to both speed and concentration segments", () => {
    const speed = {
      ...DEFAULT_EFFECT_SPEC,
      effect: "speed" as const,
      rect,
      density: 60,
      variance: false,
    };
    expect(effectLineSegments({ ...speed, cluster: 0 })).toHaveLength(60);
    expect(effectLineSegments({ ...speed, cluster: 10 })).toHaveLength(30);
    expect(effectLineSegments({ ...speed, cluster: 2 })).toHaveLength(54);
    const conc = {
      ...DEFAULT_EFFECT_SPEC,
      rect,
      center: { x: 500, y: 400 },
      density: 60,
      innerRadius: 100,
      variance: false,
    };
    expect(effectLineSegments({ ...conc, cluster: 10 })).toHaveLength(30);
  });
});

describe("effectLineSegments", () => {
  it("concentration lines radiate from the center outside the inner radius", () => {
    const segs = effectLineSegments({ ...DEFAULT_EFFECT_SPEC, rect, center: { x: 500, y: 400 }, density: 40, innerRadius: 100 });
    expect(segs).toHaveLength(40);
    for (const s of segs) {
      expect(Math.hypot(s.x1 - 500, s.y1 - 400)).toBeGreaterThanOrEqual(70);
      expect(Math.hypot(s.x2 - 500, s.y2 - 400)).toBeGreaterThan(500);
    }
  });
  it("speed lines are parallel streaks inside the rect", () => {
    const segs = effectLineSegments({ ...DEFAULT_EFFECT_SPEC, effect: "speed", rect, density: 30 });
    expect(segs).toHaveLength(30);
    for (const s of segs) {
      expect(s.y1).toBe(s.y2);
      expect(s.x1).toBeGreaterThanOrEqual(0);
      expect(s.x2).toBeLessThanOrEqual(1000);
    }
  });
  it("is deterministic for the same spec", () => {
    const spec = { ...DEFAULT_EFFECT_SPEC, rect };
    expect(effectLineSegments(spec)).toEqual(effectLineSegments(spec));
  });
});
