import { describe, expect, it } from "vitest";
import { textBitmapBBox } from "./textRender";
import { DEFAULT_BALLOON_PARAMS, DEFAULT_TEXT_PARAMS, expandStoredDocument, createDocument, createPanel, createTextLayer } from "./model";
import type { DrawTextSpec } from "../geometry";

const base: DrawTextSpec = {
  params: { ...DEFAULT_BALLOON_PARAMS, text: "セリフ" },
  rect: { minX: 400, minY: 200, maxX: 600, maxY: 500 },
  balloon: { shape: "normal", tail: null, fill: "#ffffff" },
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
