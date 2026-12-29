import { describe, expect, it } from "vitest";
import { buildArchiveInfotext, embedPngText, pngCrc32 } from "./pngMeta";

// Minimal PNG: signature + IHDR(1x1) + IEND, CRCs computed.
function chunk(type: string, data: number[]): number[] {
  const len = data.length;
  const body = [...type].map((c) => c.charCodeAt(0)).concat(data);
  const crc = pngCrc32(new Uint8Array(body));
  return [
    (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255,
    ...body,
    (crc >>> 24) & 255, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255,
  ];
}
function tinyPng(): Uint8Array {
  return new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
    ...chunk("IEND", []),
  ]);
}
function readChunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
  const out = [];
  let off = 8;
  while (off + 8 <= png.length) {
    const len = new DataView(png.buffer, png.byteOffset + off).getUint32(0);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    out.push({ type, data: png.subarray(off + 8, off + 8 + len) });
    off += 12 + len;
    if (type === "IEND") break;
  }
  return out;
}

describe("buildArchiveInfotext", () => {
  it("reproduces WebUI infotext from archive params", () => {
    const text = buildArchiveInfotext(
      {
        seed: 12345,
        params: {
          prompt: "a girl, smile",
          negativePrompt: "bad hands",
          steps: 28,
          sampler: "DPM++ 2M",
          scheduler: "Karras",
          cfg: 7,
          model: "Template A",
          mode: "txt2img",
        },
      },
      1088,
      1472,
    );
    expect(text).toBe(
      "a girl, smile\nNegative prompt: bad hands\n" +
        "Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, " +
        "CFG scale: 7, Seed: 12345, Size: 1088x1472, Model: Template A",
    );
  });
  it("returns null without generation data", () => {
    expect(buildArchiveInfotext(null, 10, 10)).toBeNull();
    expect(buildArchiveInfotext({ params: {} }, 10, 10)).toBeNull();
    expect(buildArchiveInfotext({ seed: 0, params: {} }, 10, 10)).toBeNull();
  });
});

describe("embedPngText", () => {
  it("inserts iTXt parameters after IHDR with valid CRC", () => {
    const out = embedPngText(tinyPng(), "parameters", "プロンプト\nSteps: 20");
    const chunks = readChunks(out);
    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "iTXt", "IEND"]);
    const data = chunks[1]!.data;
    const nul = data.indexOf(0);
    expect(new TextDecoder().decode(data.subarray(0, nul))).toBe("parameters");
    expect(new TextDecoder().decode(data.subarray(nul + 5))).toBe(
      "プロンプト\nSteps: 20",
    );
  });
  it("replaces an existing parameters chunk", () => {
    const once = embedPngText(tinyPng(), "parameters", "old");
    const twice = embedPngText(once, "parameters", "new");
    const texts = readChunks(twice).filter((c) => c.type === "iTXt");
    expect(texts).toHaveLength(1);
  });
});
