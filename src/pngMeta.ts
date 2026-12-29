// SD WebUI PNG metadata (keim 2026-12-30): archive-list
// download is a full-size PNG; when the archive carries
// generation data (archive.params snapshot), reproduce the
// WebUI output infotext in a "parameters" text chunk so
// PNG-info tools read it like a WebUI-generated file.

export type ArchiveMetaLike = {
  seed?: number;
  params?: Record<string, unknown> | null;
} | null | undefined;

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// WebUI infotext form:
//   <positive prompt>
//   Negative prompt: <negative>
//   Steps: N, Sampler: X, Schedule type: Y, CFG scale: C,
//   Seed: S, Size: WxH, Model: M, ...
// Only fields the archive snapshot actually carries are
// emitted. Returns null when there is no generation data.
export function buildArchiveInfotext(
  archive: ArchiveMetaLike,
  width: number,
  height: number,
): string | null {
  const p = archive?.params;
  if (!p || typeof p !== "object") return null;
  const prompt = str(p.prompt);
  const negative = str(p.negativePrompt);
  const steps = num(p.steps);
  if (!prompt && steps == null) return null;
  const lines: string[] = [];
  if (prompt) lines.push(prompt);
  if (negative) lines.push(`Negative prompt: ${negative}`);
  const fields: string[] = [];
  if (steps != null) fields.push(`Steps: ${steps}`);
  const sampler = str(p.sampler);
  if (sampler) fields.push(`Sampler: ${sampler}`);
  const scheduler = str(p.scheduler);
  if (scheduler) fields.push(`Schedule type: ${scheduler}`);
  const cfg = num(p.cfg);
  if (cfg != null) fields.push(`CFG scale: ${cfg}`);
  const seed = archive?.seed;
  if (typeof seed === "number" && Number.isFinite(seed)) {
    fields.push(`Seed: ${seed}`);
  }
  fields.push(`Size: ${width}x${height}`);
  const model = str(p.model);
  if (model) fields.push(`Model: ${model}`);
  const denoise = num(p.denoisingStrength);
  const mode = str(p.mode);
  if (denoise != null && mode && mode !== "txt2img") {
    fields.push(`Denoising strength: ${denoise}`);
  }
  const lora = str(p.loraHashes);
  if (lora) fields.push(`Lora hashes: ${lora}`);
  if (fields.length) lines.push(fields.join(", "));
  return lines.join("\n");
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, pngCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

// Insert (or replace) a UTF-8 iTXt chunk. iTXt rather than
// tEXt so Japanese prompts survive; PIL / WebUI PNG info
// reads iTXt "parameters" the same way.
export function embedPngText(
  png: Uint8Array,
  keyword: string,
  text: string,
): Uint8Array {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (png.length < 8 || sig.some((b, i) => png[i] !== b)) return png;
  const enc = new TextEncoder();
  const kw = enc.encode(keyword);
  const body = enc.encode(text);
  // keyword \0 compressionFlag(0) compressionMethod(0)
  // language \0 translatedKeyword \0 text
  const data = new Uint8Array(kw.length + 5 + body.length);
  data.set(kw, 0);
  data.set(body, kw.length + 5);
  const textChunk = chunk("iTXt", data);

  const parts: Uint8Array[] = [png.subarray(0, 8)];
  let offset = 8;
  let inserted = false;
  while (offset + 8 <= png.length) {
    const len = new DataView(png.buffer, png.byteOffset + offset).getUint32(0);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const total = 12 + len;
    const slice = png.subarray(offset, offset + total);
    // Drop an existing parameters chunk (tEXt/iTXt).
    let drop = false;
    if (type === "tEXt" || type === "iTXt") {
      const nul = slice.indexOf(0, 8);
      const key = new TextDecoder().decode(slice.subarray(8, nul < 0 ? 8 : nul));
      drop = key === keyword;
    }
    if (!drop) parts.push(slice);
    offset += total;
    if (type === "IHDR" && !inserted) {
      parts.push(textChunk);
      inserted = true;
    }
    if (type === "IEND") break;
  }
  if (!inserted) return png;
  const size = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
