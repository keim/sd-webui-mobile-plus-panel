// Brush stamps: pen/eraser types, stamp falloff/geometry,
// Perlin noise texture, and stamp placement. Extracted
// verbatim from App.tsx (phase 2 of the pure-function
// extraction, keim 2026-12-21); no logic changes.
import perlinNoiseUrl from "./assets/perlin-256.png";

// Process-pane brush sizes (display px): a stepped slider walks
// this list, mirroring the Inpaint brush's sample-circle preview.
// The Inpaint mask brush uses the same list; its blur gets a
// smaller stepped list of its own (the value is a mask-blur px).
export const DRAW_BRUSH_SIZES: number[] = [1, 2, 4, 6, 8, 10, 15, 20, 40, 60, 80, 100, 150, 200];

// The directional blur's length choices (px at natural
// size), shared by the filter panel's horizontal / vertical
// blur controls (keim 2026-12-03).
export const BLUR_PX_LIST: number[] = [
  0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 60, 90, 120, 150, 200,
];
// The mosaic filter's block sizes (px at natural size),
// picked by slider index like the blur lengths (keim
// 2026-12-06; the step list is keim's discrete set).
export const MOSAIC_BLOCK_LIST: number[] = [
  4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 30, 40, 60,
];
// Draw tool types. Each mode has its own list, and the
// selected type is remembered per mode. Every pen is a stamp
// pen described by a parameter set (the pen spec):
//   blurRate       the blur band's share of the stamp radius
//                  (solid : blur = 1 - blurRate : blurRate;
//                  0 = hard disc, 1 = no solid core)
//   alpha          overall alpha, 0..1
//   multiplePerlin multiply the Perlin noise texture in
//   distanceRate   dab spacing per unit of brush size
// The blur band falls off with a normalized exponential,
// k = 2 for every pen. The brush size (太さ) is DEFINED as
// the diameter at which the blur band's alpha reaches 50%
// of the solid (see stampGeometry below), and the stamp
// texture is scaled so its radius maps to
// solidRadius + blurWidth. (There is deliberately no
// absolute blur offset: it made some brush sizes
// unsolvable, and a pure ratio keeps the profile
// size-independent.)
export type DrawPenType = {
  id: string;
  name: string;
  blurRate: number;
  alpha: number;
  multiplePerlin: boolean;
  distanceRate: number;
};
// Sign pens: the per-dab alpha is derived so that 8
// overlapping dabs build up to the named coverage —
// 1 - (1 - a)^8 = target. At distanceRate 0.125 a point on a
// stroke is covered by about 8 dabs, so one pass of the pen
// lays down the named alpha.
export const alphaFor8Overlaps = (target: number) =>
  1 - Math.pow(1 - target, 1 / 8);
export const DRAW_PEN_TYPES: DrawPenType[] = [
  { id: "sign", name: "サインペン", blurRate: 0, alpha: 1, multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign75", name: "75%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.75), multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign50", name: "50%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.5), multiplePerlin: false, distanceRate: 0.125 },
  { id: "sign25", name: "25%ペン", blurRate: 0, alpha: alphaFor8Overlaps(0.25), multiplePerlin: false, distanceRate: 0.125 },
  { id: "nijimi", name: "にじみペン", blurRate: 0.5, alpha: 0.293, multiplePerlin: false, distanceRate: 0.25 },
  { id: "pencil", name: "鉛筆", blurRate: 0, alpha: 0.293, multiplePerlin: true, distanceRate: 0.25 },
  { id: "kumo", name: "雲ペン", blurRate: 1, alpha: 0.293, multiplePerlin: true, distanceRate: 0.5 },
];
// Erasers share the pen spec model; their dabs are applied
// with destination-out instead of source-over.
export const DRAW_ERASER_TYPES: DrawPenType[] = [
  { id: "eraser", name: "消しゴム", blurRate: 0, alpha: 1, multiplePerlin: false, distanceRate: 0.25 },
  { id: "eraserWeak", name: "消しゴム弱", blurRate: 1, alpha: 0.14, multiplePerlin: false, distanceRate: 0.25 },
];

// --- Stamp pen ------------------------------------------------
// A stamp bitmap is a 256x256 white-plus-alpha mask generated
// at runtime (see the format note in the tech memo): the RGB
// is plain white and the shape lives in the alpha channel; the
// pen color is tinted in at draw time. The mask's solid core
// runs out to solidFrac of the radius, then the blur band
// falls off with the normalized exponential (k = 2) to 0 at
// the rim. Pens with multiplePerlin multiply in the noise
// texture — a pre-rendered 256x256 PNG asset
// (src/assets/perlin-256.png: fBm, 4 octaves, seed 42),
// loaded once at startup; until it arrives those masks fall
// back to the plain profile, and the derived caches are
// invalidated when the texture lands. Perlin pens are dabbed
// with a random rotation per stamp so the noise pattern does
// not repeat visibly along the stroke.
export const STAMP_SIZE = 256;
export const BLUR_K = 2;
// Position inside the blur band where the normalized
// exponential (k = 2) falls to 50%:
// ln(2 / (1 + e^-2)) / 2 ≈ 0.283.
export const BLUR_T50 = Math.log(2 / (1 + Math.exp(-BLUR_K))) / BLUR_K;

export function stampFalloff(rFrac: number, solidFrac: number): number {
  if (rFrac <= solidFrac) return 1;
  if (rFrac >= 1) return 0;
  const t = (rFrac - solidFrac) / (1 - solidFrac);
  return (Math.exp(-BLUR_K * t) - Math.exp(-BLUR_K)) / (1 - Math.exp(-BLUR_K));
}

// Solves the stamp geometry for a brush size. blurRate is
// the blur band's share of the total radius
// (solid = total * (1 - blurRate), blur = total * blurRate),
// and the size is DEFINED as the 50%-alpha diameter:
//   size / 2 = solid + blur * BLUR_T50
//            = total * (1 - blurRate * (1 - BLUR_T50))
// The stamp is drawn (solid + blur) * 2 px across, with the
// texture's 128px radius mapped to solid + blur. The profile
// (solidFrac = 1 - blurRate) does not depend on the size, so
// one mask per pen serves every brush size.
export function stampGeometry(
  spec: DrawPenType,
  size: number,
): { solid: number; blur: number; total: number; solidFrac: number } {
  const half = Math.max(0, (Number(size) || 0) / 2);
  const rate = Math.max(0, Math.min(1, spec.blurRate));
  const total = half / (1 - rate * (1 - BLUR_T50));
  const solid = total * (1 - rate);
  const blur = total * rate;
  return { solid, blur, total, solidFrac: total > 0 ? solid / total : 1 };
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The Perlin noise texture for the 雲ペン family: a
// pre-rendered 256x256 grayscale PNG asset, loaded once.
// Holds the decoded RGBA bytes once the image arrives.
let perlinNoiseData: Uint8ClampedArray | null = null;
let perlinLoadStarted = false;

export function ensurePerlinNoise() {
  if (perlinLoadStarted) return;
  perlinLoadStarted = true;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement("canvas");
    c.width = STAMP_SIZE;
    c.height = STAMP_SIZE;
    const x = c.getContext("2d");
    if (!x) return;
    x.drawImage(img, 0, 0, STAMP_SIZE, STAMP_SIZE);
    perlinNoiseData = x.getImageData(0, 0, STAMP_SIZE, STAMP_SIZE).data;
    // Masks/tints built from the plain falloff while the
    // texture was still loading are stale: drop the Perlin
    // pens' entries so the next stroke rebuilds from the
    // texture.
    const perlinIds = new Set(
      DRAW_PEN_TYPES.filter((p) => p.multiplePerlin).map((p) => p.id),
    );
    for (const key of [...stampMaskCache.keys()]) {
      if (perlinIds.has(key.split(":")[0] as string)) {
        stampMaskCache.delete(key);
      }
    }
    for (const key of [...tintedStampCache.keys()]) {
      if (perlinIds.has(key.split(":")[0] as string)) {
        tintedStampCache.delete(key);
      }
    }
  };
  img.src = perlinNoiseUrl;
}

export const stampMaskCache = new Map<string, HTMLCanvasElement>();

// The stamp mask for one pen (the profile is
// size-independent, so masks are cached per pen), white RGB
// with the shape in alpha.
export function getStampMask(spec: DrawPenType): HTMLCanvasElement {
  const key = spec.id;
  const cached = stampMaskCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = STAMP_SIZE;
  canvas.height = STAMP_SIZE;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const img = ctx.createImageData(STAMP_SIZE, STAMP_SIZE);
    const solidFrac = 1 - Math.max(0, Math.min(1, spec.blurRate));
    const noise = spec.multiplePerlin ? perlinNoiseData : null;
    const half = STAMP_SIZE / 2;
    for (let y = 0; y < STAMP_SIZE; y++) {
      for (let x = 0; x < STAMP_SIZE; x++) {
        const idx = y * STAMP_SIZE + x;
        const d = Math.hypot(x - half + 0.5, y - half + 0.5) / half;
        let a = stampFalloff(d, solidFrac);
        if (noise) a *= (noise[idx * 4] as number) / 255;
        const o = idx * 4;
        img.data[o] = 255;
        img.data[o + 1] = 255;
        img.data[o + 2] = 255;
        img.data[o + 3] = Math.round(255 * Math.max(0, Math.min(1, a)));
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  stampMaskCache.set(key, canvas);
  return canvas;
}

export const tintedStampCache = new Map<string, HTMLCanvasElement>();

// Kick the noise texture load off at startup so it is ready
// long before the first 雲ペン stroke.
ensurePerlinNoise();

// The stamp mask tinted with a pen color (white RGB pushed
// through source-in), cached per pen + color.
export function getTintedStamp(
  spec: DrawPenType,
  color: string,
): HTMLCanvasElement {
  const key = `${spec.id}:${color}`;
  const cached = tintedStampCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = STAMP_SIZE;
  canvas.height = STAMP_SIZE;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.drawImage(getStampMask(spec), 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, STAMP_SIZE, STAMP_SIZE);
    ctx.globalCompositeOperation = "source-over";
  }
  tintedStampCache.set(key, canvas);
  return canvas;
}

// Dab placements along a stroke path: the first point, then
// one dab every `spacing` px of arc length (the pen's
// distanceRate × its brush size), carrying the remainder
// across segments so the density is speed-independent.
// Angles come from a seeded PRNG (the stroke's seed), so the
// preview renders and the commit replay produce the
// identical dab sequence; only Perlin pens consume the
// angles.
export function computeStampPlacements(
  points: { x: number; y: number }[],
  spacing: number,
  seed: number,
  randomRotation: boolean,
): { x: number; y: number; angle: number }[] {
  const out: { x: number; y: number; angle: number }[] = [];
  const first = points[0];
  if (!first) return out;
  const rand = mulberry32(seed);
  const nextAngle = () => (randomRotation ? rand() * Math.PI * 2 : 0);
  out.push({ x: first.x, y: first.y, angle: nextAngle() });
  spacing = Math.max(1, spacing);
  let since = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1] as { x: number; y: number };
    const to = points[i] as { x: number; y: number };
    const segLen = Math.hypot(to.x - from.x, to.y - from.y);
    if (segLen <= 0) continue;
    let walked = 0;
    while (since + (segLen - walked) >= spacing) {
      walked += spacing - since;
      const f = walked / segLen;
      out.push({
        x: from.x + (to.x - from.x) * f,
        y: from.y + (to.y - from.y) * f,
        angle: nextAngle(),
      });
      since = 0;
    }
    since += segLen - walked;
  }
  return out;
}
