// Text layer rendering (manga phase 3, keim 2026-12-21):
// balloon background + text rendered to a transparent bitmap
// (the non-current cache of the design; the current layer
// edits the string, the bitmap regenerates on every change).
// Vertical writing (vertical-rl) is the manga default:
// columns run right to left, characters top to bottom.
// The outline effect applies to this bitmap's alpha, so it
// fringes balloon line and lettering alike.
import type { DrawBBox, DrawTextSpec } from "../geometry";
import {
  outlineBandRGBA,
  signedDistanceField,
  type LayerOutlineEffect,
} from "../outline";

// Bitmap extent in page coordinates: the layer rect itself
// (the balloon fills it; there is no padding), extended for
// the cloud/jagged overshoot, the tail tip, and a text block
// larger than the rect (font size is absolute, so shrinking
// the balloon can make the text overflow it).
export function textBitmapBBox(spec: DrawTextSpec): DrawBBox {
  const r = spec.rect;
  const rx = (r.maxX - r.minX) / 2;
  const ry = (r.maxY - r.minY) / 2;
  const over =
    spec.balloon && (spec.balloon.shape === "cloud" || spec.balloon.shape === "jagged")
      ? 0.14
      : 0;
  let minX = r.minX - rx * over - 2;
  let minY = r.minY - ry * over - 2;
  let maxX = r.maxX + rx * over + 2;
  let maxY = r.maxY + ry * over + 2;
  const { params } = spec;
  const lines = params.text.split("\n");
  const advance = params.fontSize * params.lineHeight;
  const blockW =
    params.writingMode === "vertical-rl"
      ? lines.length * advance
      : Math.max(0, ...lines.map((l) => [...l].length)) * params.fontSize;
  const blockH =
    params.writingMode === "vertical-rl"
      ? Math.max(0, ...lines.map((l) => [...l].length)) * params.fontSize
      : lines.length * advance;
  const cx = (r.minX + r.maxX) / 2;
  const cy = (r.minY + r.maxY) / 2;
  minX = Math.min(minX, cx - blockW / 2 - 2);
  maxX = Math.max(maxX, cx + blockW / 2 + 2);
  minY = Math.min(minY, cy - blockH / 2 - 2);
  maxY = Math.max(maxY, cy + blockH / 2 + 2);
  // Text border = outline effect outside the glyphs (keim
  // 2026-12-25), extending the full border width past them.
  const strokePad =
    spec.variant === "text" && spec.stroke ? spec.stroke.width + 2 : 0;
  minX -= strokePad;
  minY -= strokePad;
  maxX += strokePad;
  maxY += strokePad;
  const tail = spec.balloon?.tail;
  if (tail) {
    minX = Math.min(minX, tail.x);
    minY = Math.min(minY, tail.y);
    maxX = Math.max(maxX, tail.x);
    maxY = Math.max(maxY, tail.y);
  }
  return {
    minX: Math.floor(minX),
    minY: Math.floor(minY),
    maxX: Math.ceil(maxX),
    maxY: Math.ceil(maxY),
  };
}

function balloonPath(
  ctx: CanvasRenderingContext2D,
  spec: DrawTextSpec,
): void {
  const balloon = spec.balloon;
  if (!balloon) return;
  const r = spec.rect;
  const x0 = r.minX;
  const y0 = r.minY;
  const x1 = r.maxX;
  const y1 = r.maxY;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = Math.max(1, (x1 - x0) / 2);
  const ry = Math.max(1, (y1 - y0) / 2);
  ctx.beginPath();
  if (balloon.shape === "rect") {
    const rad = Math.min(18, rx, ry);
    ctx.roundRect(x0, y0, x1 - x0, y1 - y0, rad);
  } else if (balloon.shape === "cloud") {
    // Scalloped edge: arcs around the ellipse perimeter.
    const bumps = Math.max(10, Math.round((rx + ry) / 14));
    for (let i = 0; i < bumps; i++) {
      const a0 = (i / bumps) * Math.PI * 2;
      const a1 = ((i + 1) / bumps) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const px = cx + Math.cos(a0) * rx;
      const py = cy + Math.sin(a0) * ry;
      const mx = cx + Math.cos(am) * rx * 1.1;
      const my = cy + Math.sin(am) * ry * 1.1;
      const qx = cx + Math.cos(a1) * rx;
      const qy = cy + Math.sin(a1) * ry;
      if (i === 0) ctx.moveTo(px, py);
      ctx.quadraticCurveTo(mx, my, qx, qy);
    }
    ctx.closePath();
  } else if (balloon.shape === "jagged") {
    const spikes = Math.max(14, Math.round((rx + ry) / 10));
    for (let i = 0; i < spikes * 2; i++) {
      const a = (i / (spikes * 2)) * Math.PI * 2;
      const f = i % 2 === 0 ? 1.12 : 0.94;
      const px = cx + Math.cos(a) * rx * f;
      const py = cy + Math.sin(a) * ry * f;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  }
  // Tail: a triangle from the balloon edge toward the tip,
  // filled with the balloon and stroked on its two sides.
  if (balloon.tail) {
    const tip = balloon.tail;
    const dx = tip.x - cx;
    const dy = tip.y - cy;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const baseDist = Math.min(rx, ry) * 0.55;
    const bx = cx + ux * baseDist;
    const by = cy + uy * baseDist;
    const half = Math.max(10, Math.min(rx, ry) * 0.22);
    ctx.moveTo(bx - uy * half, by + ux * half);
    ctx.lineTo(tip.x, tip.y);
    ctx.lineTo(bx + uy * half, by - ux * half);
    ctx.closePath();
  }
}

function drawText(ctx: CanvasRenderingContext2D, spec: DrawTextSpec): void {
  const { params, rect } = spec;
  const text = params.text;
  if (!text) return;
  // The plain-text border is the layer outline effect (keim
  // 2026-12-25 integration), painted from the bitmap alpha
  // by the caller — glyphs themselves are fill only here.
  ctx.fillStyle = params.color;
  ctx.font = `${params.fontWeight} ${params.fontSize}px ${params.fontFamily}`;
  const lines = text.split("\n");
  const advance = params.fontSize * params.lineHeight;
  const align = params.align ?? "center";
  if (params.writingMode === "vertical-rl") {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    // Columns right to left, centered as a block in the rect;
    // 寄せ positions each column's glyphs along the rect
    // height (left = top, right = bottom, justify spreads).
    const blockW = lines.length * advance;
    let colX = (rect.minX + rect.maxX) / 2 + blockW / 2 - advance / 2;
    for (const line of lines) {
      const chars = [...line];
      const blockH = chars.length * params.fontSize;
      const rectH = rect.maxY - rect.minY;
      chars.forEach((ch, i) => {
        let y: number;
        if (align === "justify" && chars.length > 1) {
          y = rect.minY + params.fontSize / 2 +
            (rectH - params.fontSize) * (i / (chars.length - 1));
        } else if (align === "left") {
          y = rect.minY + params.fontSize / 2 + i * params.fontSize;
        } else if (align === "right") {
          y = rect.maxY - blockH + params.fontSize / 2 + i * params.fontSize;
        } else {
          y = (rect.minY + rect.maxY) / 2 - blockH / 2 + params.fontSize / 2 +
            i * params.fontSize;
        }
        ctx.fillText(ch, colX, y);
      });
      colX -= advance;
    }
  } else {
    ctx.textBaseline = "middle";
    const blockH = lines.length * advance;
    let y = (rect.minY + rect.maxY) / 2 - blockH / 2 + advance / 2;
    for (const line of lines) {
      if (align === "justify" && [...line].length > 1) {
        ctx.textAlign = "center";
        const chars = [...line];
        const rectW = rect.maxX - rect.minX;
        chars.forEach((ch, i) => {
          const x = rect.minX + params.fontSize / 2 +
            (rectW - params.fontSize) * (i / (chars.length - 1));
          ctx.fillText(ch, x, y);
        });
      } else {
        ctx.textAlign = align === "justify" ? "center" : align;
        const x =
          align === "left"
            ? rect.minX
            : align === "right"
              ? rect.maxX
              : (rect.minX + rect.maxX) / 2;
        ctx.fillText(line, x, y);
      }
      y += advance;
    }
  }
}

// Render balloon+text into a transparent canvas whose origin
// sits at textBitmapBBox(spec).minX/minY in page coordinates.
export function renderTextBitmap(spec: DrawTextSpec): {
  canvas: HTMLCanvasElement;
  bbox: DrawBBox;
} {
  const bbox = textBitmapBBox(spec);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, bbox.maxX - bbox.minX);
  canvas.height = Math.max(1, bbox.maxY - bbox.minY);
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.translate(-bbox.minX, -bbox.minY);
    if (spec.variant !== "text" && spec.balloon) {
      balloonPath(ctx, spec);
      ctx.fillStyle = spec.balloon.fill;
      ctx.fill();
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 3;
      ctx.stroke();
    }
    drawText(ctx, spec);
  }
  return { canvas, bbox };
}

// Outline fringe from the bitmap alpha (balloon line +
// lettering alike), padded so an outside band is not
// clipped. Returns the padded canvas and its origin offset
// relative to the input bitmap origin.
export function outlineBitmap(
  source: HTMLCanvasElement,
  effect: LayerOutlineEffect,
): { canvas: HTMLCanvasElement; dx: number; dy: number } {
  const pad = Math.ceil(effect.width) + 2;
  const w = source.width + pad * 2;
  const h = source.height + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { canvas: source, dx: 0, dy: 0 };
  const probe = document.createElement("canvas");
  probe.width = w;
  probe.height = h;
  const pctx = probe.getContext("2d");
  if (!pctx) return { canvas: source, dx: 0, dy: 0 };
  pctx.drawImage(source, pad, pad);
  const img = pctx.getImageData(0, 0, w, h);
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = img.data[i * 4 + 3] ?? 0;
  const sdf = signedDistanceField(alpha, w, h, effect.threshold);
  const { rgba } = outlineBandRGBA(sdf, w, h, effect);
  const band = document.createElement("canvas");
  band.width = w;
  band.height = h;
  band.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
  // Outside fringe below the subject; inside/center above
  // (same rule as the process pane).
  ctx.globalAlpha = effect.opacity / 100;
  if (effect.position === "outside") {
    ctx.drawImage(band, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(source, pad, pad);
  } else {
    ctx.drawImage(source, pad, pad);
    ctx.drawImage(band, 0, 0);
    ctx.globalAlpha = 1;
  }
  return { canvas, dx: -pad, dy: -pad };
}
