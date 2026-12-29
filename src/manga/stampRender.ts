// Stamp layer rendering (keim 2026-12-28): multiple white
// single-color alpha patterns handled by one layer, kept
// on the server under files/stamps/ (archive copies inside
// the archive folder), pasted many times through per-paste
// stamp id + affine matrix. The stamp color is multiplied
// over the white patterns; the outline is the layer
// outline fixed to the outside position (width 0 = none),
// generated from the pasted alpha with the shared SDF band.
//
// Canvas-managed like effect / fill: no retained layer
// bitmap. The pattern image and the tinted / outline
// renders are cached here; a page-size spread of pastes
// costs one transient bbox canvas for the outline band,
// cached until the spec changes.
import { api } from "../api";
import type { StampPatternView } from "../types";
import {
  affineApply,
  stampPlacementsBBox,
  type AffineMatrix,
  type DrawStampSpec,
} from "../geometry";
import { outlineBandRGBA, signedDistanceField } from "../outline";

// --- pattern registry --------------------------------------
// patternId -> view + loaded image. The list action seeds
// the nine bundled defaults on the server; uploads add
// more. Paint paths are synchronous, so callers that can
// await (layer creation, manga composite) call
// ensureStampPattern first; a paint that finds the pattern
// unloaded kicks the load off and draws nothing this time.
const patternViews = new Map<string, StampPatternView>();
// Image caches key by resolved URL, not patternId: an
// archive-materialized copy shares the patternId with the
// global pattern but is a different file (keim 2026-12-28).
const patternImages = new Map<string, HTMLImageElement>();
const patternLoading = new Map<string, Promise<HTMLImageElement | null>>();

function patternKey(patternId: string, patternUrl?: string | null): string {
  return patternUrl ?? stampPatternUrlOf(patternId);
}
export type StampLibrary = {
  patterns: StampPatternView[];
  folders: string[];
};
let patternListPromise: Promise<StampLibrary> | null = null;

export function stampPatternUrlOf(patternId: string): string {
  return patternViews.get(patternId)?.imageUrl ?? `files/stamps/${patternId}.png`;
}

export async function listStampLibrary(
  force = false,
): Promise<StampLibrary> {
  if (force) patternListPromise = null;
  if (!patternListPromise) {
    patternListPromise = api
      .listStampPatterns({})
      .then((res) => {
        for (const p of res.patterns) patternViews.set(p.id, p);
        return { patterns: res.patterns, folders: res.folders ?? [] };
      })
      .catch(() => {
        patternListPromise = null;
        return { patterns: [...patternViews.values()], folders: [] };
      });
  }
  return patternListPromise;
}

export async function listStampPatterns(
  force = false,
): Promise<StampPatternView[]> {
  return (await listStampLibrary(force)).patterns;
}

export async function uploadStampPattern(
  dataBase64: string,
  fileName?: string,
  folder?: string,
): Promise<StampPatternView | null> {
  const res = await api.uploadStampPattern({
    dataBase64, fileName, folder,
  });
  if (!res.ok || !res.pattern) return null;
  patternViews.set(res.pattern.id, res.pattern);
  patternListPromise = null;
  await ensureStampPatternImage(res.pattern.id);
  return res.pattern;
}

export async function deleteStampPatterns(
  ids: string[],
): Promise<{ ok: boolean; deleted: number }> {
  const res = await api.deleteStampPatterns({ ids });
  if (res.ok) {
    for (const id of ids) {
      const url = stampPatternUrlOf(id);
      patternViews.delete(id);
      // Only the global copy's caches go; archive copies
      // (different URL) stay paintable (keim 2026-12-28).
      patternImages.delete(url);
      patternLoading.delete(url);
      for (const key of [...tintCache.keys()]) {
        if (key.startsWith(`${url}|`)) tintCache.delete(key);
      }
      for (const key of [...renderCache.keys()]) {
        if (key.includes(JSON.stringify(url))) renderCache.delete(key);
      }
    }
    patternListPromise = null;
  }
  return res;
}

// Move patterns into a folder (keim 2026-12-29): the id
// is unchanged, only the file's folder (and so its URL)
// changes. Cached images follow to the new URL key so
// layers referencing the pattern keep painting.
export async function moveStampPatterns(
  ids: string[],
  folder: string,
): Promise<{ ok: boolean; error: string | null; moved: number }> {
  const res = await api.moveStampPatterns({ ids, folder });
  if (res.ok) {
    for (const id of ids) {
      const view = patternViews.get(id);
      if (!view || view.folder === folder) continue;
      const oldUrl = view.imageUrl;
      const newUrl = folder
        ? `files/stamps/${folder}/${id}.png`
        : `files/stamps/${id}.png`;
      patternViews.set(id, { ...view, folder, imageUrl: newUrl });
      const img = patternImages.get(oldUrl);
      if (img) {
        patternImages.delete(oldUrl);
        patternImages.set(newUrl, img);
      }
      patternLoading.delete(oldUrl);
    }
    patternListPromise = null;
  }
  return res;
}

// Rename a stamp folder (keim 2026-12-29): pattern ids
// are unchanged; cached views/images follow to the new
// folder URL so layers keep painting.
export async function renameStampFolder(
  folder: string,
  newName: string,
): Promise<{ ok: boolean; error: string | null; folder: string }> {
  const res = await api.renameStampFolder({ folder, newName });
  if (res.ok && res.folder !== folder) {
    for (const view of [...patternViews.values()]) {
      if (view.folder !== folder) continue;
      const oldUrl = view.imageUrl;
      const newUrl = `files/stamps/${res.folder}/${view.id}.png`;
      patternViews.set(view.id, {
        ...view, folder: res.folder, imageUrl: newUrl,
      });
      const img = patternImages.get(oldUrl);
      if (img) {
        patternImages.delete(oldUrl);
        patternImages.set(newUrl, img);
      }
      patternLoading.delete(oldUrl);
    }
    patternListPromise = null;
  }
  return res;
}

export function ensureStampPatternImage(
  patternId: string,
  patternUrl?: string | null,
): Promise<HTMLImageElement | null> {
  const key = patternKey(patternId, patternUrl);
  const loaded = patternImages.get(key);
  if (loaded) return Promise.resolve(loaded);
  const pending = patternLoading.get(key);
  if (pending) return pending;
  const promise = (async () => {
    // Resolve the URL through the registry first (the mock
    // serves blob URLs; the real backend files/stamps/).
    // An explicit patternUrl is an archive copy and needs
    // no registry lookup.
    if (!patternUrl && !patternViews.has(patternId)) {
      await listStampPatterns();
    }
    const url = patternKey(patternId, patternUrl);
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      patternLoading.delete(url);
      return null;
    }
    patternImages.set(url, img);
    patternLoading.delete(url);
    return img;
  })();
  patternLoading.set(key, promise);
  return promise;
}

export function stampPatternImage(
  patternId: string,
  patternUrl?: string | null,
): HTMLImageElement | null {
  const img = patternImages.get(patternKey(patternId, patternUrl));
  if (!img) void ensureStampPatternImage(patternId, patternUrl);
  return img ?? null;
}

// Load every pattern image a spec references (usable set
// and placements alike) before a synchronous paint.
export async function ensureStampPatterns(
  spec: Pick<DrawStampSpec, "patterns">,
): Promise<void> {
  await Promise.all(
    spec.patterns.map((pat) => ensureStampPatternImage(pat.id, pat.url)),
  );
}

// --- tinted pattern (multiply) ------------------------------
// White pattern x stamp color: multiply the color over the
// pattern, then restore the pattern alpha. Cached per
// pattern + color.
const tintCache = new Map<string, HTMLCanvasElement>();

function tintedPattern(
  img: HTMLImageElement,
  patternKeyValue: string,
  color: string,
): HTMLCanvasElement {
  const key = `${patternKeyValue}|${color}`;
  const cached = tintCache.get(key);
  if (cached) return cached;
  const c = document.createElement("canvas");
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.drawImage(img, 0, 0);
    ctx.globalCompositeOperation = "multiply";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(img, 0, 0);
  }
  if (tintCache.size > 32) tintCache.clear();
  tintCache.set(key, c);
  return c;
}

// --- subject + outline render cache -------------------------
// The pasted subject and its outside outline band, rendered
// in spec coordinates over the placements bbox (+ outline
// margin). Keyed by the spec content; one entry is enough
// for the layer being painted repeatedly (drag repaint),
// a small map covers the stack.
type StampRender = {
  subject: HTMLCanvasElement;
  outline: HTMLCanvasElement | null;
  x: number;
  y: number;
};
const renderCache = new Map<string, StampRender>();

function renderStamp(spec: DrawStampSpec): StampRender | null {
  if (spec.placements.length === 0) return null;
  const byId = new Map(spec.patterns.map((pat) => [pat.id, pat]));
  const key = JSON.stringify([
    spec.patterns.map((pat) => [pat.id, patternKey(pat.id, pat.url)]),
    spec.color, spec.outlineColor,
    spec.outlineWidth, spec.placements,
  ]);
  const cached = renderCache.get(key);
  if (cached) return cached;
  const bb = stampPlacementsBBox(spec);
  if (!bb) return null;
  const margin = Math.ceil(spec.outlineWidth) + 2;
  const x = Math.floor(bb.minX) - margin;
  const y = Math.floor(bb.minY) - margin;
  const w = Math.max(1, Math.ceil(bb.maxX) + margin - x);
  const h = Math.max(1, Math.ceil(bb.maxY) + margin - y);
  const subject = document.createElement("canvas");
  subject.width = w;
  subject.height = h;
  const sctx = subject.getContext("2d");
  if (!sctx) return null;
  let drew = false;
  for (const pl of spec.placements) {
    const pat = byId.get(pl.patternId);
    if (!pat) continue;
    const img = stampPatternImage(pat.id, pat.url);
    if (!img) continue;
    const tinted = tintedPattern(
      img, patternKey(pat.id, pat.url), spec.color);
    const m = pl.matrix;
    sctx.save();
    sctx.transform(m.a, m.b, m.c, m.d, m.e - x, m.f - y);
    sctx.drawImage(tinted, 0, 0);
    sctx.restore();
    drew = true;
  }
  if (!drew) return null;
  let outline: HTMLCanvasElement | null = null;
  if (spec.outlineWidth > 0) {
    const px = sctx.getImageData(0, 0, w, h).data;
    const alpha = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) alpha[i] = px[i * 4 + 3] ?? 0;
    const sdf = signedDistanceField(alpha, w, h, 128);
    const { rgba } = outlineBandRGBA(sdf, w, h, {
      enabled: true,
      position: "outside",
      width: spec.outlineWidth,
      color: spec.outlineColor,
      opacity: 100,
      threshold: 128,
    });
    outline = document.createElement("canvas");
    outline.width = w;
    outline.height = h;
    outline
      .getContext("2d")
      ?.putImageData(new ImageData(rgba, w, h), 0, 0);
  }
  const render = { subject, outline, x, y };
  if (renderCache.size > 16) renderCache.clear();
  renderCache.set(key, render);
  return render;
}

// Paint the stamp layer into ctx. `affine` maps rect-local
// coordinates (x - rect.minX, y - rect.minY) to canvas
// coordinates (the process pane's placement); omitted, the
// spec coordinates paint as-is (manga page coordinates).
// The caller sets globalAlpha / globalCompositeOperation
// for the subject; the outline always paints source-over
// at the caller's alpha (the layer outline rule).
export function paintStampLayer(
  ctx: CanvasRenderingContext2D,
  spec: DrawStampSpec,
  affine?: AffineMatrix | null,
): void {
  const render = renderStamp(spec);
  if (!render) return;
  const alpha = ctx.globalAlpha;
  const blend = ctx.globalCompositeOperation;
  ctx.save();
  if (affine) {
    ctx.transform(affine.a, affine.b, affine.c, affine.d, affine.e, affine.f);
    ctx.translate(-spec.rect.minX, -spec.rect.minY);
  }
  if (render.outline) {
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = alpha;
    ctx.drawImage(render.outline, render.x, render.y);
  }
  ctx.globalCompositeOperation = blend;
  ctx.globalAlpha = alpha;
  ctx.drawImage(render.subject, render.x, render.y);
  ctx.restore();
}

// The canvas-space bbox of the pasted stamps through the
// placement affine (outline margin included).
export function stampLayerBBox(
  spec: DrawStampSpec,
  affine?: AffineMatrix | null,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const bb = stampPlacementsBBox(spec);
  if (!bb) return null;
  const margin = spec.outlineWidth;
  const corners = [
    { x: bb.minX - margin, y: bb.minY - margin },
    { x: bb.maxX + margin, y: bb.minY - margin },
    { x: bb.maxX + margin, y: bb.maxY + margin },
    { x: bb.minX - margin, y: bb.maxY + margin },
  ].map((p) =>
    affine
      ? affineApply(affine, p.x - spec.rect.minX, p.y - spec.rect.minY)
      : p,
  );
  return {
    minX: Math.min(...corners.map((c) => c.x)),
    minY: Math.min(...corners.map((c) => c.y)),
    maxX: Math.max(...corners.map((c) => c.x)),
    maxY: Math.max(...corners.map((c) => c.y)),
  };
}
