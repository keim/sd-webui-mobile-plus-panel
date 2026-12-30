// Unit tests for generation-JSON v1 import + effect lines
// (manga phase 5, keim 2026-12-21).
import { describe, expect, it } from "vitest";
import { importGenerationJson, serverRefFromImagePath } from "./importJson";
import { effectLineSegments } from "./effectRender";
import { DEFAULT_EFFECT_SPEC, type IdGen } from "./model";

const seqIds = (): IdGen => {
  let n = 0;
  return (prefix) => `${prefix}-${++n}`;
};

const sample = JSON.stringify({
  version: 1,
  title: "テスト漫画",
  pages: [
    {
      panels: [
        { id: "p1c1", rect: [24, 24, 1040, 440], image: "files/jobs/123.png" },
        { id: "p1c2", points: [[24, 488], [1064, 488], [1064, 900], [24, 940]], frame: "none" },
      ],
      elements: [
        { type: "balloon", panel: "p1c1", text: "セリフ", rect: [800, 44, 220, 320] },
        { type: "sfx", panel: "p1c1", text: "ドン", rect: [100, 100, 200, 80] },
        { type: "text", text: "タイトル", rect: [48, 44, 420, 92], kind: "title" },
        { type: "effect_lines", panel: "p1c2", kind: "concentration", center: [544, 700] },
        { type: "effect_lines", panel: "p1c1", kind: "speed", direction: "up" },
      ],
    },
    { panels: [{ id: "p2c1", rect: [24, 24, 1040, 1424], image: "local/path.png" }], elements: [] },
  ],
});

describe("importGenerationJson", () => {
  it("maps panels, elements and server image references", () => {
    const { doc, warnings } = importGenerationJson(sample, seqIds(), 1000);
    expect(doc.title).toBe("テスト漫画");
    expect(doc.pages).toHaveLength(2);
    const page = doc.pages[0]!;
    expect(page.panels).toHaveLength(2);
    const [c1, c2] = page.panels as [typeof page.panels[0], typeof page.panels[0]];
    // image (server ref) + balloon + sfx + speed lines
    expect(c1.layers.map((l) => l.kind)).toEqual(["image", "text", "text", "effect_lines"]);
    const img = c1.layers[0]!;
    if (img.kind !== "image") throw new Error("kind");
    expect(img.source).toMatchObject({ type: "server", ref: { kind: "job", id: 123 } });
    const balloon = c1.layers[1]!;
    if (balloon.kind !== "text") throw new Error("kind");
    expect(balloon.balloon?.shape).toBe("ellipse");
    expect(balloon.variant).toBe("balloon");
    expect(balloon.params).toMatchObject({ text: "セリフ", fontSize: 32, writingMode: "vertical-rl" });
    const sfx = c1.layers[2]!;
    if (sfx.kind !== "text") throw new Error("kind");
    expect(sfx.balloon).toBeNull();
    expect(sfx.variant).toBe("text");
    expect(sfx.outline).toMatchObject({ color: "#ffffff", width: 6, position: "outside" });
    const title = page.pageLayers[0]!;
    if (title.kind !== "text") throw new Error("kind");
    expect(title.variant).toBe("text");
    expect(title.params).toMatchObject({ fontSize: 60, writingMode: "horizontal-tb" });
    // Speed lines are horizontal-only: the generation-JSON
    // direction is ignored and not retained (keim 2026-12-24).
    const speed = c1.layers[3]!;
    if (speed.kind !== "effect_lines") throw new Error("kind");
    expect(speed.effect).toBe("speed");
    expect("direction" in speed).toBe(false);
    expect(c2.frame.style).toBe("frameless");
    expect(c2.layers[0]?.kind).toBe("effect_lines");
    // title text without a panel lands in pageLayers
    expect(page.pageLayers).toHaveLength(1);
    // unknown image path: frame only + warning
    expect(doc.pages[1]!.panels[0]!.layers).toHaveLength(0);
    expect(warnings.some((w) => w.includes("local/path.png"))).toBe(true);
  });

  it("rejects non-generation JSON", () => {
    expect(() => importGenerationJson("not json")).toThrow();
    expect(() => importGenerationJson("{}")).toThrow();
  });

  it("parses server refs from paths", () => {
    expect(serverRefFromImagePath("files/uploads/45.jpg")).toEqual({ kind: "upload", id: 45 });
    expect(serverRefFromImagePath("saved/7.png")).toBeNull();
    expect(serverRefFromImagePath("panel1.png")).toBeNull();
  });
});

describe("effectLineSegments", () => {
  const rect = { minX: 0, minY: 0, maxX: 1000, maxY: 800 };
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
