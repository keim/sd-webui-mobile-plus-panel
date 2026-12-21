// Shared constants and small pure helpers: form field
// props, resize/denoise stops, size-selector layout,
// stepped-slider snapping, sRGB/temperature math, and
// aspect-size calculation. Extracted verbatim from
// App.tsx (phase 6 of the pure-function extraction, keim
// 2026-12-21); no logic changes.

// Input props (name / type / step / min / max / maxLength /
// required) for the form fields, as plain literals (2026-11-27:
// formerly the FIELDS snapshot generated from the zod contract;
// the values are HTML input attributes and live here now).
export const FIELD_PROPS = {
  saveTextSnippets: {
    snippets: { name: "snippets", maxLength: 2000 },
  },
  createJob: {
    prompt: { name: "prompt", minLength: 1, required: true, maxLength: 4000 },
    negativePrompt: { name: "negativePrompt", maxLength: 4000 },
    width: { name: "width", type: "number", step: 1, required: true, min: 64, max: 4096 },
    height: { name: "height", type: "number", step: 1, required: true, min: 64, max: 4096 },
    seed: { name: "seed", type: "number", step: 1, min: 0, max: 4294967295 },
    steps: { name: "steps", type: "number", step: 1, required: true, min: 1, max: 150 },
    cfg: { name: "cfg", type: "number", step: "any", required: true, min: 0, max: 30 },
    denoisingStrength: { name: "denoisingStrength", type: "number", step: "any", min: 0, max: 1 },
  },
} as const;
// Pane keys. There is no tab bar and no flick navigation: the
// Editor pane is the hub, and panes are reached only through
// in-pane controls (image tap → Inpaint, the parameter panel's
// 「その他」 column → Parameter, the history panel's History
// button → History, and the round 「<」 back buttons on the
// other panes → Editor).
// img2img resize modes (sdapi resize_mode values) as offered by
// the Editor operation panel's selector: Cover = just resize
// (stretch to cover the target size), Crop = crop and resize,
// Contain = resize and fill (whole image fits, bands filled),
// Latent = just resize in latent space.
export const RESIZE_MODES = [
  { value: 0, label: "Cover" },
  { value: 1, label: "Crop" },
  { value: 2, label: "Contain" },
  { value: 3, label: "Latent" },
] as const;

// Denoise slider stops (keim spec 2026-12-13): coarse outside
// 0.25..0.75, 0.025 steps inside that range. The slider is
// index-based over this list; a stored value that is not a stop
// (legacy saves) parks the thumb at the nearest stop and snaps
// on the first move.
export const DENOISE_STEPS = [
  0, 0.1, 0.2,
  ...Array.from({ length: 21 }, (_, i) => (250 + 25 * i) / 1000),
  0.8, 0.9, 1,
];
// Light-gray scale ticks drawn on the denoise slider track
// (keim spec 2026-12-12).
export const DENOISE_TICKS = [0.1, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9];
export function denoiseStepIndex(value: string): number {
  const v = Number(value);
  if (!Number.isFinite(v)) return DENOISE_STEPS.indexOf(0.5);
  let best = 0;
  let bestDiff = Infinity;
  DENOISE_STEPS.forEach((stop, i) => {
    const diff = Math.abs(stop - v);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  });
  return best;
}

// Button layout for the size selector, ported from SD WebUI Mobile
// Plus (scripts/panel.html #sspp-size-selector, style.css
// .sspp-size-aspect-grid): a 7-column grid whose top row holds the
// landscape ratios and whose left column holds the portrait ratios;
// the remaining wide area (columns 2–7, rows 2–7) is the ratio
// preview canvas. The grid has 7 rows — there is no FREE/custom
// button or placeholder cell: hand-editing the width/height inputs
// simply clears both the aspect-ratio and the pixel-count
// selections. The `sub` values are the original's second label
// lines.
export const SIZE_LANDSCAPE_ROW: { key: string; sub?: string }[] = [
  { key: "1:1" },
  { key: "5:4" },
  { key: "4:3", sub: "Standard" },
  { key: "√2:1" },
  { key: "3:2", sub: "Film" },
  { key: "16:9", sub: "Full HD" },
  { key: "21:9", sub: "Cinema" },
];
export const SIZE_PORTRAIT_COL: { key: string; sub?: string }[] = [
  { key: "4:5", sub: "Instagram" },
  { key: "3:4" },
  { key: "1:√2" },
  { key: "2:3" },
  { key: "9:16" },
  { key: "9:21", sub: "SmartPhone" },
];

export const MASK_BLUR_SIZES: number[] = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16];

// Index of the stepped-slider stop nearest to a saved value
// (saved settings can hold values between stops; the slider
// snaps to a stop on the first change).
export function nearestStepIndex(sizes: number[], value: number): number {
  let best = 0;
  let bestDist = Infinity;
  sizes.forEach((s, i) => {
    const d = Math.abs(s - value);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

// Color-temperature channel gains for a -100..100 slider value
// (positive = warm). The single definition shared by the CSS
// preview (an SVG feColorMatrix), the eyedropper and — mirrored
// in Python — the save path in workbench_backend.py.
// sRGB <-> linear conversion for the focus-depth
// vignetting (applied in linear space, like real light
// falloff). The forward table is exact sRGB EOTF; the
// inverse is the exact sRGB OETF with clamping.
export const SRGB_TO_LINEAR: readonly number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    table.push(c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  }
  return table;
})();
export function linearToSrgbByte(v: number): number {
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(c * 255)));
}

export function temperatureGains(t: number): { r: number; g: number; b: number } {
  const k = Math.max(-100, Math.min(100, t)) / 100;
  return { r: 1 + 0.25 * k, g: 1 + 0.05 * k, b: 1 - 0.25 * k };
}

// One side of an aspect ratio key ("W:H"): the token "√2" stands
// for the approximation 1.414 in every pixel calculation.
export function parseAspectPart(part: string): number {
  return part === "√2" ? 1.414 : Number(part);
}

// Port of SizeSelector._calculateAspectSize (SD WebUI Mobile Plus
// size_selector.js): given the pixel count (squareWidth), the block
// size, and the aspect ratio key ("W:H"), compute the dimensions.
// Returns null when the block size is empty, non-numeric, or <= 0 —
// the original's guard in _applyAspectSelection, in which case the
// caller must not recalculate.
export function calculateAspectSize(
  sizeKey: string,
  pixelSize: number,
  blockSizeText: string,
): { w: number; h: number } | null {
  const blockSize = Number.parseInt(blockSizeText, 10);
  if (!Number.isFinite(blockSize) || blockSize <= 0) return null;
  if (!Number.isFinite(pixelSize) || pixelSize <= 0) return null;
  const parts = sizeKey.split(":");
  const widthRatio = parseAspectPart(parts[0] ?? "");
  const heightRatio = parseAspectPart(parts[1] ?? "");
  if (!Number.isFinite(widthRatio) || !Number.isFinite(heightRatio) || heightRatio === 0) {
    return null;
  }
  const area = pixelSize * pixelSize;
  const aspectRatio = widthRatio / heightRatio;
  const w = Math.max(blockSize, Math.round(Math.sqrt(area * aspectRatio) / blockSize) * blockSize);
  const h = Math.max(blockSize, Math.round(Math.sqrt(area / aspectRatio) / blockSize) * blockSize);
  return { w, h };
}
