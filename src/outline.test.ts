// Unit tests for the layer outline SDF (src/outline.ts).
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTLINE_EFFECT,
  outlineBandRGBA,
  outlineCoverage,
  signedDistanceField,
} from "./outline";

// 20x20 alpha with an opaque rect at x/y 5..14 inclusive.
function rectAlpha(): Uint8ClampedArray {
  const a = new Uint8ClampedArray(20 * 20);
  for (let y = 5; y <= 14; y++) {
    for (let x = 5; x <= 14; x++) a[y * 20 + x] = 255;
  }
  return a;
}

describe("signedDistanceField", () => {
  it("signs inside negative and outside positive, 0.5 at the boundary", () => {
    const sdf = signedDistanceField(rectAlpha(), 20, 20, 128);
    expect(sdf[10 * 20 + 4]).toBeCloseTo(0.5); // just outside left edge
    expect(sdf[10 * 20 + 5]).toBeCloseTo(-0.5); // just inside left edge
    expect(sdf[10 * 20 + 10]).toBeCloseTo(-4.5); // center-ish
    expect(sdf[10 * 20 + 1]).toBeCloseTo(3.5);
    // Diagonal corner distance is Euclidean, not chamfered.
    expect(sdf[4 * 20 + 4]).toBeCloseTo(Math.SQRT2 - 0.5);
  });

  it("treats semi-transparent pixels by threshold", () => {
    const a = rectAlpha();
    a[10 * 20 + 4] = 100;
    expect(signedDistanceField(a, 20, 20, 128)[10 * 20 + 4]).toBeCloseTo(0.5);
    expect(signedDistanceField(a, 20, 20, 64)[10 * 20 + 4]).toBeCloseTo(-0.5);
  });

  it("gives holes their own boundary", () => {
    const a = new Uint8ClampedArray(20 * 20).fill(255);
    for (let y = 8; y <= 11; y++) {
      for (let x = 8; x <= 11; x++) a[y * 20 + x] = 0;
    }
    const sdf = signedDistanceField(a, 20, 20, 128);
    expect(sdf[10 * 20 + 8]).toBeCloseTo(0.5); // hole interior edge
    expect(sdf[10 * 20 + 7]).toBeCloseTo(-0.5); // wall next to hole
  });

  it("empty alpha is all far outside", () => {
    const sdf = signedDistanceField(new Uint8ClampedArray(4 * 4), 4, 4, 128);
    for (const d of sdf) expect(d).toBeGreaterThan(64);
  });
});

describe("outlineCoverage", () => {
  it("outside band covers width px from the boundary", () => {
    expect(outlineCoverage(0.5, "outside", 4)).toBe(1);
    expect(outlineCoverage(3.5, "outside", 4)).toBe(1);
    expect(outlineCoverage(4.5, "outside", 4)).toBe(0);
    expect(outlineCoverage(-0.5, "outside", 4)).toBe(0);
  });

  it("inside band mirrors outside", () => {
    expect(outlineCoverage(-0.5, "inside", 4)).toBe(1);
    expect(outlineCoverage(-3.5, "inside", 4)).toBe(1);
    expect(outlineCoverage(-4.5, "inside", 4)).toBe(0);
    expect(outlineCoverage(0.5, "inside", 4)).toBe(0);
  });

  it("center band straddles the boundary", () => {
    expect(outlineCoverage(0.5, "center", 4)).toBe(1);
    expect(outlineCoverage(-0.5, "center", 4)).toBe(1);
    expect(outlineCoverage(1.5, "center", 4)).toBe(1);
    expect(outlineCoverage(2.5, "center", 4)).toBe(0);
  });

  it("fractional width antialiases", () => {
    expect(outlineCoverage(0.5, "outside", 0.5)).toBeCloseTo(0.5);
    expect(outlineCoverage(0.5, "outside", 1)).toBe(1);
    expect(outlineCoverage(1.5, "outside", 1)).toBe(0);
  });
});

describe("outlineBandRGBA", () => {
  it("outside band bounds expand the subject by the width", () => {
    const sdf = signedDistanceField(rectAlpha(), 20, 20, 128);
    const { bounds } = outlineBandRGBA(sdf, 20, 20, {
      ...DEFAULT_OUTLINE_EFFECT,
      width: 3,
      color: "#ffffff",
    });
    expect(bounds).toEqual({ minX: 2, minY: 2, maxX: 17, maxY: 17 });
  });

  it("inside band stays within the subject", () => {
    const sdf = signedDistanceField(rectAlpha(), 20, 20, 128);
    const { rgba, bounds } = outlineBandRGBA(sdf, 20, 20, {
      ...DEFAULT_OUTLINE_EFFECT,
      position: "inside",
      width: 2,
    });
    expect(bounds).toEqual({ minX: 5, minY: 5, maxX: 14, maxY: 14 });
    // Deep interior is not covered.
    expect(rgba[(10 * 20 + 10) * 4 + 3]).toBe(0);
    // Edge pixel is covered in the effect color.
    expect(rgba[(10 * 20 + 5) * 4 + 3]).toBe(255);
  });
});
