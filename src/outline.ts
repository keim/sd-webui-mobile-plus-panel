// Non-destructive layer outline effect (keim 2026-12-19):
// the stroke around a layer's transparent/opaque boundary,
// for balloon lines, decorative text and person cutouts.
// The width is in IMAGE pixels (page coordinates), never
// display pixels and never scaled by the layer transform.
//
// Method: threshold the layer alpha into inside/outside,
// build a signed distance field (SDF) with an exact
// separable Euclidean distance transform, then take the
// distance band for the requested position. The distance
// field is cached by the caller so width / color /
// position changes only re-run the band step.

export type OutlinePosition = "outside" | "inside" | "center";

export type LayerOutlineEffect = {
  enabled: boolean;
  position: OutlinePosition;
  // Stroke width in image pixels (0.5..64 in the UI).
  width: number;
  color: string;
  // 0..100, multiplied by the layer alpha when painted.
  opacity: number;
  // Alpha at or above this counts as inside (0..255).
  threshold: number;
};

export const DEFAULT_OUTLINE_EFFECT: LayerOutlineEffect = {
  enabled: true,
  position: "outside",
  width: 4,
  color: "#000000",
  opacity: 100,
  threshold: 128,
};

export const OUTLINE_WIDTH_MAX = 64;

// Balloon outline default (keim 2026-12-27): the balloon
// layer's outline parameter IS the balloon's own outline
// line (formerly a fixed black 3px stroke at render time).
// No UI yet; threshold 128, outside, black, opacity 100,
// width 6px.
export const DEFAULT_BALLOON_OUTLINE_EFFECT: LayerOutlineEffect = {
  enabled: true,
  position: "outside",
  width: 6,
  color: "#000000",
  opacity: 100,
  threshold: 128,
};

// Plain-text glyph border default: the same outline
// parameter, unified (keim 2026-12-27; the former separate
// stroke spec is gone). Outside, white 6px.
export const DEFAULT_TEXT_OUTLINE_EFFECT: LayerOutlineEffect = {
  enabled: true,
  position: "outside",
  width: 6,
  color: "#ffffff",
  opacity: 100,
  threshold: 128,
};

export function outlineEffectEquals(
  a: LayerOutlineEffect | null | undefined,
  b: LayerOutlineEffect | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  return (
    a.enabled === b.enabled &&
    a.position === b.position &&
    a.width === b.width &&
    a.color === b.color &&
    a.opacity === b.opacity &&
    a.threshold === b.threshold
  );
}

const INF = 1e12;

// Felzenszwalb & Huttenlocher 1D squared distance
// transform: d[q] = min_p ((q-p)^2 + f[p]).
function distanceTransform1d(f: Float64Array, n: number): Float64Array {
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    const fq = f[q] ?? INF;
    let s =
      (fq + q * q - ((f[v[k] ?? 0] ?? INF) + (v[k] ?? 0) * (v[k] ?? 0))) /
      (2 * q - 2 * (v[k] ?? 0));
    while (s <= (z[k] ?? -INF)) {
      k--;
      s =
        (fq + q * q - ((f[v[k] ?? 0] ?? INF) + (v[k] ?? 0) * (v[k] ?? 0))) /
        (2 * q - 2 * (v[k] ?? 0));
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while ((z[k + 1] ?? INF) < q) k++;
    const p = v[k] ?? 0;
    d[q] = (q - p) * (q - p) + (f[p] ?? INF);
  }
  return d;
}

// Squared Euclidean distance to the nearest seed pixel
// (seed = 1), for every pixel of a w x h grid.
function edtSquared(seed: Uint8Array, w: number, h: number): Float64Array {
  const tmp = new Float64Array(w * h);
  const col = new Float64Array(h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      col[y] = seed[y * w + x] ? 0 : INF;
    }
    const d = distanceTransform1d(col, h);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y] ?? INF;
  }
  const out = new Float64Array(w * h);
  const row = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) row[x] = tmp[y * w + x] ?? INF;
    const d = distanceTransform1d(row, w);
    for (let x = 0; x < w; x++) out[y * w + x] = d[x] ?? INF;
  }
  return out;
}

// Signed distance to the inside/outside boundary for each
// pixel: positive outside, negative inside. Pixel centers
// adjacent to the boundary sit at +/-0.5, so a band of
// width W covers centers with |d| <= W - 0.5 at full
// coverage and the visual edge lands W px from the
// boundary. Outside the grid counts as transparent (a
// 1px transparent pad), so a subject touching the grid
// edge still gets a boundary there.
export function signedDistanceField(
  alpha: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  threshold: number,
): Float32Array {
  const pw = w + 2;
  const ph = h + 2;
  const inside = new Uint8Array(pw * ph);
  const outside = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const i = y * pw + x;
      const a =
        x === 0 || y === 0 || x === pw - 1 || y === ph - 1
          ? 0
          : (alpha[(y - 1) * w + (x - 1)] ?? 0);
      if (a >= threshold) inside[i] = 1;
      else outside[i] = 1;
    }
  }
  const distToInside = edtSquared(inside, pw, ph);
  const distToOutside = edtSquared(outside, pw, ph);
  const sdf = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pi = (y + 1) * pw + (x + 1);
      sdf[y * w + x] = inside[pi]
        ? -(Math.sqrt(distToOutside[pi] ?? INF) - 0.5)
        : Math.sqrt(distToInside[pi] ?? INF) - 0.5;
    }
  }
  return sdf;
}

// Coverage 0..1 of the outline band at signed distance d,
// with a 1px antialiasing ramp at the band's outer edge.
export function outlineCoverage(
  d: number,
  position: OutlinePosition,
  width: number,
): number {
  let c: number;
  if (position === "outside") {
    if (d <= 0) return 0;
    c = width - d + 0.5;
  } else if (position === "inside") {
    if (d >= 0) return 0;
    c = width + d + 0.5;
  } else {
    c = width / 2 - Math.abs(d) + 0.5;
  }
  return c <= 0 ? 0 : c >= 1 ? 1 : c;
}

export function parseHexColor(
  color: string,
): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return { r: 0, g: 0, b: 0 };
  const v = parseInt(m[1] ?? "000000", 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

// Render the band into RGBA pixels (coverage in alpha;
// the effect opacity is applied by the painter, not baked
// here). Also reports the covered bounds so the caller can
// crop the canvas; null bounds = nothing covered.
export function outlineBandRGBA(
  sdf: Float32Array,
  w: number,
  h: number,
  effect: LayerOutlineEffect,
  // Per-pixel width multiplier (keim 2026-12-30 balloon
  // width wobble): the band width at a pixel is
  // effect.width * widthScale[i]. Absent = uniform.
  widthScale?: Float32Array | null,
): {
  rgba: Uint8ClampedArray;
  bounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
} {
  const { r, g, b } = parseHexColor(effect.color);
  const rgba = new Uint8ClampedArray(w * h * 4);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const c = outlineCoverage(sdf[i] ?? INF, effect.position, effect.width * (widthScale?.[i] ?? 1));
      if (c <= 0) continue;
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = Math.round(c * 255);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return {
    rgba,
    bounds: Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null,
  };
}
