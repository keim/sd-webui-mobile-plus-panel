// Generation-JSON v1 import (manga phase 5).
// Spec: ~/workspace/manga-knowhow/manga-json-format.md
// (keim adopted 2026-12-18). The generation JSON holds
// composition + references only; importing maps
//   panel    -> PanelGroup (rect/points frame)
//   balloon  -> balloon layer (BAL) with balloon background
//   sfx/text -> plain text layer (TXT, glyph border, no
//               background; text without a panel goes to
//               pageLayers: titles etc.)
//   effect_lines -> EffectLinesLayer (parameters only)
//   panel.image / breakout image -> bottom server-reference
//               ImageLayer when the path names a server
//               original (jobs/<id>, uploads/<id>);
//               otherwise the panel imports frame+text only
//               and a warning is reported (the image can be
//               placed later from the Editor image).
// Characters/scenes/style stay generation-side; the document
// keeps only the title and layout.
import {
  createDocument,
  createEffectLinesLayer,
  createPanel,
  createServerImageLayer,
  createTextLayer,
  DEFAULT_EFFECT_SPEC,
  DEFAULT_BALLOON_PARAMS,
  DEFAULT_TEXT_PARAMS,
  frameBBox,
  MANGA_LAYER_MAX,
  MANGA_PAGE_DEFAULT_H,
  MANGA_PAGE_DEFAULT_W,
  type BalloonSpec,
  type IdGen,
  type Layer,
  type MangaDocument,
  type MangaPage,
  type PanelGroup,
  type ServerImageRef,
} from "./model";
import { defaultIdGen } from "./model";
import {
  defaultBalloonShapeValue,
  defaultBalloonWidthWobble,
  newBalloonSeed,
} from "../geometry";
import type { DrawBBox, LayerQuad } from "../geometry";

export type ImportResult = {
  doc: MangaDocument;
  warnings: string[];
};

type Json = Record<string, unknown>;

function asRecord(v: unknown): Json | null {
  return v != null && typeof v === "object" && !Array.isArray(v)
    ? (v as Json)
    : null;
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function rectOf(v: unknown): DrawBBox | null {
  const a = asArray(v);
  if (a.length !== 4) return null;
  const [x, y, w, h] = a.map(asNumber);
  if (x == null || y == null || w == null || h == null || w <= 0 || h <= 0) {
    return null;
  }
  return { minX: x, minY: y, maxX: x + w, maxY: y + h };
}

// A generated-image path naming a server original, e.g.
// "files/jobs/123.png", "jobs/123", "uploads/45.jpg".
export function serverRefFromImagePath(path: string): ServerImageRef | null {
  const m = path.match(/(?:^|\/)(jobs|uploads)\/(\d+)(?:[._/-]|$)/);
  if (!m) return null;
  const kind = m[1] === "jobs" ? "job" : "upload";
  return { kind, id: Number(m[2]) };
}

function imageLayerFromPath(
  path: string,
  rect: DrawBBox,
  idGen: IdGen,
  warnings: string[],
  where: string,
): Layer | null {
  const ref = serverRefFromImagePath(path);
  if (!ref) {
    warnings.push(
      `${where}: 画像「${path}」はサーバ原画として特定できないため、枠とテキストのみ取り込みました。`,
    );
    return null;
  }
  const w = Math.max(1, Math.round(rect.maxX - rect.minX));
  const h = Math.max(1, Math.round(rect.maxY - rect.minY));
  // Natural size is unknown until the bitmap loads; the
  // panel rect stands in (affine identity onto the rect),
  // which the process pane re-fits from the real bitmap.
  return createServerImageLayer(
    ref,
    path.startsWith("files/") ? path : `files/${path.replace(/^\.?\//, "")}`,
    w,
    h,
    { a: 1, b: 0, c: 0, d: 1, e: rect.minX, f: rect.minY },
    idGen,
  );
}

function balloonOf(el: Json): BalloonSpec | null {
  const kind = asString(el.kind);
  const shapeRaw = asString(el.shape);
  const shape =
    shapeRaw === "ellipse" ||
    shapeRaw === "rect" ||
    shapeRaw === "spike" ||
    shapeRaw === "uneasy" ||
    shapeRaw === "cloud"
      ? shapeRaw
      : kind === "narration"
        ? "rect"
        : "ellipse";
  const tailArr = asArray(el.tail);
  const tail =
    tailArr.length === 2 && asNumber(tailArr[0]) != null && asNumber(tailArr[1]) != null
      ? { x: asNumber(tailArr[0]) as number, y: asNumber(tailArr[1]) as number }
      : null;
  return {
    shape,
    shapeValue: defaultBalloonShapeValue(shape),
    widthWobble: defaultBalloonWidthWobble(shape),
    seed: newBalloonSeed(),
    tail,
    fill: asString(el.fill) ?? "#ffffff",
  };
}

export function importGenerationJson(
  text: string,
  idGen: IdGen = defaultIdGen,
  now: number = Date.now(),
): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("JSONとして読み取れませんでした。");
  }
  const root = asRecord(parsed);
  if (!root) throw new Error("生成JSONの形式ではありません。");
  const pagesJson = asArray(root.pages);
  if (pagesJson.length === 0) {
    throw new Error("pages がありません。生成JSON v1を指定してください。");
  }
  const warnings: string[] = [];
  const doc = createDocument(asString(root.title) ?? "取り込んだ漫画", idGen, now);
  const pages: MangaPage[] = [];

  pagesJson.forEach((pageJsonRaw, pageIndex) => {
    const pageJson = asRecord(pageJsonRaw) ?? {};
    const pageSpec = asRecord(pageJson.page) ?? {};
    const page: MangaPage = {
      id: idGen("page"),
      width: asNumber(pageSpec.width) ?? MANGA_PAGE_DEFAULT_W,
      height: asNumber(pageSpec.height) ?? MANGA_PAGE_DEFAULT_H,
      direction: pageSpec.direction === "ltr" ? "ltr" : "rtl",
      panels: [],
      pageLayers: [],
    };
    const panelByGenId = new Map<string, PanelGroup>();

    for (const panelRaw of asArray(pageJson.panels)) {
      const p = asRecord(panelRaw);
      if (!p) continue;
      const genId = asString(p.id) ?? `p${pageIndex + 1}c${page.panels.length + 1}`;
      let panel: PanelGroup;
      const points = asArray(p.points)
        .map((pt) => {
          const a = asArray(pt);
          const x = asNumber(a[0]);
          const y = asNumber(a[1]);
          return x != null && y != null ? { x, y } : null;
        })
        .filter((pt): pt is { x: number; y: number } => pt != null);
      const rect = rectOf(p.rect);
      if (points.length === 4) {
        panel = createPanel(
          {
            minX: Math.min(...points.map((pt) => pt.x)),
            minY: Math.min(...points.map((pt) => pt.y)),
            maxX: Math.max(...points.map((pt) => pt.x)),
            maxY: Math.max(...points.map((pt) => pt.y)),
          },
          idGen,
        );
        panel.frame.points = points as LayerQuad;
      } else if (rect) {
        panel = createPanel(rect, idGen);
        if (points.length > 0) {
          warnings.push(`${genId}: points が4点でないため外接矩形の枠で取り込みました。`);
        }
      } else if (points.length >= 3) {
        panel = createPanel(
          {
            minX: Math.min(...points.map((pt) => pt.x)),
            minY: Math.min(...points.map((pt) => pt.y)),
            maxX: Math.max(...points.map((pt) => pt.x)),
            maxY: Math.max(...points.map((pt) => pt.y)),
          },
          idGen,
        );
        warnings.push(`${genId}: 多角形コマは外接矩形の枠で取り込みました。`);
      } else {
        warnings.push(`${genId}: rect/points がないためコマを飛ばしました。`);
        continue;
      }
      const frame = asString(p.frame);
      // Generation JSON frame values (keim 2026-12-23):
      // "none" / "frameless" import as frameless (the
      // generation side has no hidden panel); a "cloud"
      // frame imports as a normal frame.
      if (frame === "none" || frame === "frameless") {
        panel.frame.style = "frameless";
      }
      const bbox = frameBBox(panel.frame);
      const imagePath = asString(p.image);
      if (imagePath) {
        const layer = imageLayerFromPath(imagePath, bbox, idGen, warnings, genId);
        if (layer) panel.layers.push(layer);
      }
      page.panels.push(panel);
      panelByGenId.set(genId, panel);
      // Breakout: a frameless standalone panel above (keim
      // 2026-12-19), image only when it names a server file.
      for (const bRaw of asArray(p.breakout)) {
        const b = asRecord(bRaw);
        const bRect = b ? rectOf(b.rect) : null;
        if (!b || !bRect) continue;
        const breakout = createPanel(bRect, idGen);
        breakout.frame.style = "frameless";
        const bImage = asString(b.image);
        if (bImage) {
          const layer = imageLayerFromPath(bImage, bRect, idGen, warnings, `${genId} 飛び出し`);
          if (layer) breakout.layers.push(layer);
        } else {
          warnings.push(`${genId} 飛び出し: 画像がないため枠のみ取り込みました。`);
        }
        page.panels.push(breakout);
      }
    }

    for (const elRaw of asArray(pageJson.elements)) {
      const el = asRecord(elRaw);
      if (!el) continue;
      const type = asString(el.type);
      const panelGenId = asString(el.panel);
      const panel = panelGenId ? panelByGenId.get(panelGenId) : undefined;
      const rect = rectOf(el.rect);
      const pushLayer = (layer: Layer) => {
        if (panel) {
          if (panel.layers.length >= MANGA_LAYER_MAX) {
            warnings.push(`${panelGenId}: レイヤー上限${MANGA_LAYER_MAX}枚を超えた要素を飛ばしました。`);
            return;
          }
          panel.layers.push(layer);
        } else {
          page.pageLayers.push(layer);
        }
      };
      if (type === "balloon" || type === "sfx" || type === "text") {
        const body = asString(el.text) ?? "";
        const fallback: DrawBBox = panel
          ? frameBBox(panel.frame)
          : { minX: 48, minY: 48, maxX: 368, maxY: 368 };
        const fontSize =
          asNumber(el.fontSize) ??
          (type === "sfx" ? 64 : type === "text" ? 60 : 32);
        if (asNumber(el.rotate)) {
          warnings.push(`要素「${body}」の回転は未対応のため無視しました。`);
        }
        pushLayer(
          createTextLayer(
            {
              ...(type === "balloon" ? DEFAULT_BALLOON_PARAMS : DEFAULT_TEXT_PARAMS),
              text: body,
              fontSize,
              writingMode:
                el.writingMode === "horizontal-tb" ||
                el.writingMode === "vertical-rl"
                  ? el.writingMode
                  : type === "balloon"
                    ? "vertical-rl"
                    : "horizontal-tb",
              fontWeight: type === "sfx" ? 700 : DEFAULT_TEXT_PARAMS.fontWeight,
            },
            rect ?? fallback,
            type === "balloon" ? balloonOf(el) : null,
            idGen,
            type === "balloon" ? "セリフ" : type === "sfx" ? "描き文字" : "テキスト",
            type === "balloon" ? "balloon" : "text",
          ),
        );
      } else if (type === "effect_lines") {
        const kind = el.kind === "speed" ? "speed" : "concentration";
        const centerArr = asArray(el.center);
        const center =
          centerArr.length === 2 && asNumber(centerArr[0]) != null && asNumber(centerArr[1]) != null
            ? { x: asNumber(centerArr[0]) as number, y: asNumber(centerArr[1]) as number }
            : null;
        // Generation-JSON direction is ignored: speed lines
        // are always horizontal (keim 2026-12-24); angle is
        // edited by transforming the layer afterwards.
        pushLayer(
          createEffectLinesLayer(
            {
              ...DEFAULT_EFFECT_SPEC,
              effect: kind,
              rect: rect ?? (panel ? frameBBox(panel.frame) : { minX: 0, minY: 0, maxX: page.width, maxY: page.height }),
              center,
              density: asNumber(el.density) ?? DEFAULT_EFFECT_SPEC.density,
              variance:
                typeof el.variance === "boolean"
                  ? el.variance
                  : asNumber(el.variance) != null
                    ? (asNumber(el.variance) as number) > 0
                    : DEFAULT_EFFECT_SPEC.variance,
              cluster: asNumber(el.cluster) ?? DEFAULT_EFFECT_SPEC.cluster,
              innerRadius: asNumber(el.innerRadius) ?? DEFAULT_EFFECT_SPEC.innerRadius,
            },
            idGen,
          ),
        );
      } else if (type) {
        warnings.push(`未対応の要素type「${type}」を飛ばしました。`);
      }
    }
    pages.push(page);
  });

  return { doc: { ...doc, pages, updatedAt: now }, warnings };
}
