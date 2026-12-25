import { describe, expect, it } from "vitest";
import { textBitmapBBox } from "./textRender";
import { DEFAULT_BALLOON_PARAMS, DEFAULT_TEXT_PARAMS, migrateDocument, createDocument, createPanel, createTextLayer } from "./model";
import type { DrawTextSpec } from "../geometry";

const base: DrawTextSpec = {
  params: { ...DEFAULT_BALLOON_PARAMS, text: "セリフ" },
  html: "",
  rect: { minX: 400, minY: 200, maxX: 600, maxY: 500 },
  balloon: { shape: "normal", tail: null, fill: "#ffffff" },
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

describe("migrateDocument", () => {
  it("expands legacy balloon padding into the rect", () => {
    let n = 0;
    const ids = (p: string) => `${p}-${++n}`;
    const doc = createDocument("t", ids, 0);
    const panel = createPanel({ minX: 0, minY: 0, maxX: 500, maxY: 500 }, ids);
    const text = createTextLayer(
      { ...DEFAULT_TEXT_PARAMS, text: "hi" },
      { minX: 150, minY: 150, maxX: 250, maxY: 300 },
      { shape: "normal", tail: null, fill: "#fff", padding: 20 } as never,
      ids,
    );
    panel.layers = [text];
    doc.pages[0]!.panels = [panel];
    const migrated = migrateDocument(doc);
    const layer = migrated.pages[0]!.panels[0]!.layers[0]!;
    if (layer.kind !== "text") throw new Error("kind");
    expect(layer.rect).toEqual({ minX: 130, minY: 130, maxX: 270, maxY: 320 });
    expect(layer.balloon).toEqual({ shape: "normal", tail: null, fill: "#fff" });
    expect(layer.variant).toBe("balloon");
  });
  it("stored layer without variant reads as balloon; text variant drops background", () => {
    const ids = (p: string) => `${p}-x`;
    const doc = createDocument("t", ids, 0);
    const panel = createPanel({ minX: 0, minY: 0, maxX: 500, maxY: 500 }, ids);
    const legacy = createTextLayer(DEFAULT_BALLOON_PARAMS, base.rect, base.balloon, ids);
    delete (legacy as { variant?: unknown }).variant;
    const txt = createTextLayer(DEFAULT_TEXT_PARAMS, base.rect, base.balloon, ids, "テキスト", "text");
    panel.layers = [legacy, txt];
    doc.pages[0]!.panels = [panel];
    const layers = migrateDocument(doc).pages[0]!.panels[0]!.layers;
    const [l0, l1] = layers as [typeof legacy, typeof txt];
    expect(l0.variant).toBe("balloon");
    expect(l1.variant).toBe("text");
    expect(l1.balloon).toBeNull();
    expect(l1.stroke).toEqual({ color: "#ffffff", width: 6 });
  });
});
