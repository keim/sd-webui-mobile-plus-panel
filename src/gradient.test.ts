// Unit tests for the alpha gradient filter (src/gradient.ts,
// keim 2026-12-23).
import { describe, expect, it } from "vitest";
import {
  applyGradientAlpha,
  gradientValueAt,
  snapGradientPoint,
} from "./gradient";

describe("gradientValueAt", () => {
  const black = { x: 10, y: 10 };
  const white = { x: 110, y: 10 };
  it("0 at black, 1 at white, linear between", () => {
    expect(gradientValueAt(10, 10, black, white)).toBe(0);
    expect(gradientValueAt(110, 10, black, white)).toBe(1);
    expect(gradientValueAt(60, 10, black, white)).toBeCloseTo(0.5);
    expect(gradientValueAt(35, 99, black, white)).toBeCloseTo(0.25);
  });
  it("clamps beyond both ends", () => {
    expect(gradientValueAt(-50, 10, black, white)).toBe(0);
    expect(gradientValueAt(500, 10, black, white)).toBe(1);
  });
  it("diagonal axis projects onto the segment", () => {
    const b = { x: 0, y: 0 };
    const w = { x: 100, y: 100 };
    expect(gradientValueAt(50, 50, b, w)).toBeCloseTo(0.5);
    expect(gradientValueAt(100, 0, b, w)).toBeCloseTo(0.5);
    expect(gradientValueAt(0, 100, b, w)).toBeCloseTo(0.5);
  });
  it("coincident points stay defined", () => {
    const p = { x: 5, y: 5 };
    expect(gradientValueAt(5, 5, p, p)).toBe(0);
    expect(gradientValueAt(6, 5, p, p)).toBe(1);
  });
});

describe("applyGradientAlpha", () => {
  it("multiplies alpha by the gradient", () => {
    const w = 5;
    const h = 1;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let x = 0; x < w; x++) data[x * 4 + 3] = 200;
    applyGradientAlpha(data, w, h, { x: 0, y: 0 }, { x: 4, y: 0 });
    expect(data[3]).toBe(0);
    expect(data[1 * 4 + 3]).toBe(50);
    expect(data[2 * 4 + 3]).toBe(100);
    expect(data[4 * 4 + 3]).toBe(200);
  });
  it("selection mask scopes the effect", () => {
    const w = 2;
    const h = 1;
    const data = new Uint8ClampedArray(w * h * 4);
    data[3] = 200;
    data[7] = 200;
    const mask = new Uint8ClampedArray([0, 255]);
    applyGradientAlpha(data, w, h, { x: 2, y: 0 }, { x: 2, y: 10 }, mask);
    // x=0 is unselected: untouched even though gradient is 0.
    expect(data[3]).toBe(200);
    // x=1 selected, gradient value 0 at y=0: erased.
    expect(data[7]).toBe(0);
  });
});

describe("snapGradientPoint", () => {
  it("snaps x and y independently within range", () => {
    const other = { x: 100, y: 50 };
    expect(snapGradientPoint({ x: 105, y: 90 }, other, 12)).toEqual({
      x: 100,
      y: 90,
    });
    expect(snapGradientPoint({ x: 130, y: 44 }, other, 12)).toEqual({
      x: 130,
      y: 50,
    });
    expect(snapGradientPoint({ x: 112, y: 38 }, other, 12)).toEqual({
      x: 100,
      y: 50,
    });
    expect(snapGradientPoint({ x: 113, y: 37 }, other, 12)).toEqual({
      x: 113,
      y: 37,
    });
  });
});
