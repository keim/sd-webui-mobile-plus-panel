// Alpha gradient filter (keim 2026-12-23): the selected
// layer's alpha is multiplied by a linear gradient between
// two drag points — black point = 0, white point = 1. The
// value at a pixel is the projection of the pixel onto the
// black->white axis, clamped to [0, 1] outside the segment.

export type GradientPoint = { x: number; y: number };
export type GradientPoints = {
  black: GradientPoint;
  white: GradientPoint;
};

// Gradient value at (x, y): 0 at the black point, 1 at the
// white point, linear along the axis between them and
// clamped beyond both ends. Coincident points degenerate to
// a step at the shared position (0 at/before, 1 after along
// +x) so the result stays defined.
export function gradientValueAt(
  x: number,
  y: number,
  black: GradientPoint,
  white: GradientPoint,
): number {
  const dx = white.x - black.x;
  const dy = white.y - black.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return x > black.x ? 1 : 0;
  const t = ((x - black.x) * dx + (y - black.y) * dy) / len2;
  return Math.min(1, Math.max(0, t));
}

// Multiply the alpha channel of an RGBA buffer (row-major,
// w x h) by the gradient. `maskAlpha`, when given, is a
// per-pixel selection alpha (0..255): the gradient applies
// only in proportion to the selection, so unselected pixels
// keep their alpha (the other filters' selection scope).
// Points are in buffer pixel coordinates.
export function applyGradientAlpha(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  black: GradientPoint,
  white: GradientPoint,
  maskAlpha?: Uint8ClampedArray | null,
): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4 + 3;
      const a = data[i] ?? 0;
      if (a === 0) continue;
      const g = gradientValueAt(x, y, black, white);
      const sel = maskAlpha ? (maskAlpha[y * w + x] ?? 0) / 255 : 1;
      const factor = 1 - sel * (1 - g);
      data[i] = a * factor;
    }
  }
}

// Snap a dragged point to the other point's x / y when it
// comes within `snapPx` (image px; the caller converts the
// display-px SNAP_PX by the current display scale) — the
// detent keim asked for (2026-12-23): x alignment and y
// alignment each snap independently.
export function snapGradientPoint(
  point: GradientPoint,
  other: GradientPoint,
  snapPx: number,
): GradientPoint {
  return {
    x: Math.abs(point.x - other.x) <= snapPx ? other.x : point.x,
    y: Math.abs(point.y - other.y) <= snapPx ? other.y : point.y,
  };
}
