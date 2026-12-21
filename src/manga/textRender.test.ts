import { describe, expect, it } from "vitest";
import { textBitmapBBox } from "./textRender";
import { DEFAULT_TEXT_PARAMS } from "./model";
import type { DrawTextSpec } from "../geometry";

const base: DrawTextSpec = {
  params: { ...DEFAULT_TEXT_PARAMS, text: "セリフ" },
  html: "",
  rect: { minX: 400, minY: 200, maxX: 600, maxY: 500 },
  balloon: { shape: "normal", tail: null, fill: "#ffffff", padding: 24 },
};

describe("textBitmapBBox", () => {
  it("inflates the rect by balloon padding", () => {
    expect(textBitmapBBox(base)).toEqual({
      minX: 376,
      minY: 176,
      maxX: 624,
      maxY: 524,
    });
  });
  it("extends to cover the tail tip", () => {
    const spec: DrawTextSpec = {
      ...base,
      balloon: { ...base.balloon!, tail: { x: 300, y: 700 } },
    };
    expect(textBitmapBBox(spec)).toEqual({
      minX: 300,
      minY: 176,
      maxX: 624,
      maxY: 700,
    });
  });
  it("uses a small margin without a balloon", () => {
    expect(textBitmapBBox({ ...base, balloon: null })).toEqual({
      minX: 392,
      minY: 192,
      maxX: 608,
      maxY: 508,
    });
  });
});
