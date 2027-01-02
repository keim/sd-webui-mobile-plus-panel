// In-browser port of mock/server.mjs for the temporary Pages
// preview build (see backend.mock.ts). The logic mirrors the
// Bun mock server action-for-action — same state machine, same
// response shapes, same fixtures — with the file system
// replaced by an in-memory byte map surfaced through cached
// blob URLs, and the fixture images bundled as build assets.
// State lives in module memory only: a reload reseeds, exactly
// like restarting the Bun mock. Used ONLY by the MOCK_PAGES
// build; the standard build never imports this module.

import sample1PngUrl from "../mock/fixtures/sample-1.png";
import sample1JpgUrl from "../mock/fixtures/sample-1.display.jpg";
import sample2PngUrl from "../mock/fixtures/sample-2.png";
import sample2JpgUrl from "../mock/fixtures/sample-2.display.jpg";
import sample3PngUrl from "../mock/fixtures/sample-3.png";
import sample3JpgUrl from "../mock/fixtures/sample-3.display.jpg";
import seedDictionaryJson from "../mock/fixtures/dictionary.json";
import stampStarPngUrl from "../mock/fixtures/stamps/star.png";
import stampCirclePngUrl from "../mock/fixtures/stamps/circle.png";
import stampFlowerPngUrl from "../mock/fixtures/stamps/flower.png";
import stampNotePngUrl from "../mock/fixtures/stamps/note.png";
import stampSparklePngUrl from "../mock/fixtures/stamps/sparkle.png";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Rec = { [key: string]: any };

const nowIso = () => new Date().toISOString();

// Actual bitmap dimensions from PNG IHDR / JPEG SOF. The
// backend archiveImage reads img.size (actual pixels), so
// the mock must too: seed job metadata (1984x832 etc.)
// deliberately differs from fixture bitmaps (768x768).
function imageSizeFromBytes(bytes: Uint8Array | null | undefined): { w: number; h: number } | null {
  if (!bytes) return null;
  const u32be = (o: number) =>
    ((bytes[o]! << 24) | (bytes[o + 1]! << 16) | (bytes[o + 2]! << 8) | bytes[o + 3]!) >>> 0;
  const u16be = (o: number) => (bytes[o]! << 8) | bytes[o + 1]!;
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    return { w: u32be(16), h: u32be(20) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      const len = u16be(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { w: u16be(i + 7), h: u16be(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

// Stamp pattern normalization (keim 2026-12-28), mirroring
// the backend PIL conversion: stored form is a white
// single-color RGBA PNG. Effective alpha is kept (RGB
// whitened); without it, luminance maps to inverted alpha
// (black opaque, white transparent).
async function convertStampPattern(
  bytes: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    const bmp = await createImageBitmap(
      new Blob([bytes as BlobPart]),
    );
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    const image = ctx.getImageData(0, 0, bmp.width, bmp.height);
    const d = image.data;
    let hasAlpha = false;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i]! < 255) { hasAlpha = true; break; }
    }
    for (let i = 0; i < d.length; i += 4) {
      if (!hasAlpha) {
        const lum = Math.round(
          (d[i]! * 299 + d[i + 1]! * 587 + d[i + 2]! * 114) / 1000,
        );
        d[i + 3] = 255 - lum;
      }
      d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
    }
    ctx.putImageData(image, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"));
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

// --- file store (bytes in memory, blob URLs cached per key) --------------
const files = new Map<string, Uint8Array>();
const blobUrls = new Map<string, string>();

function mimeFor(key: string): string {
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".jpg") || key.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

function fileUrl(key: string | null | undefined): string | null {
  if (!key) return null;
  const cached = blobUrls.get(key);
  if (cached) return cached;
  const bytes = files.get(key);
  if (!bytes) return null;
  const url = URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: mimeFor(key) }),
  );
  blobUrls.set(key, url);
  return url;
}

function putFile(key: string, bytes: Uint8Array) {
  files.set(key, bytes);
  const old = blobUrls.get(key);
  if (old) {
    URL.revokeObjectURL(old);
    blobUrls.delete(key);
  }
}

function deleteFile(key: string | null | undefined) {
  if (!key) return;
  files.delete(key);
  const old = blobUrls.get(key);
  if (old) {
    URL.revokeObjectURL(old);
    blobUrls.delete(key);
  }
}

// --- base64 ---------------------------------------------------------------
function b64Decode(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// --- fixtures ---------------------------------------------------------------
const FIXTURE_URLS: Record<string, string> = {
  "sample-1.png": sample1PngUrl,
  "sample-1.display.jpg": sample1JpgUrl,
  "sample-2.png": sample2PngUrl,
  "sample-2.display.jpg": sample2JpgUrl,
  "sample-3.png": sample3PngUrl,
  "sample-3.display.jpg": sample3JpgUrl,
  "stamps/star.png": stampStarPngUrl,
  "stamps/circle.png": stampCirclePngUrl,
  "stamps/flower.png": stampFlowerPngUrl,
  "stamps/note.png": stampNotePngUrl,
  "stamps/sparkle.png": stampSparklePngUrl,
};
const fixtureBytes = new Map<string, Uint8Array>();

async function loadFixtures() {
  for (const [name, url] of Object.entries(FIXTURE_URLS)) {
    const res = await fetch(url);
    fixtureBytes.set(name, new Uint8Array(await res.arrayBuffer()));
  }
}

function copyFixtureTo(sampleFile: string, key: string) {
  const bytes = fixtureBytes.get(sampleFile);
  if (bytes) putFile(key, bytes);
}

// --- state ------------------------------------------------------------------
const SAMPLES = ["sample-1", "sample-2", "sample-3"];
const STAMP_DEFAULTS = [
  "star", "circle", "flower", "note", "sparkle",
];
// Stamp folders (keim 2026-12-29): one level under
// files/stamps/; the pattern id is the basename and does
// not change on a move. Empty folders live in
// state.stampFolders (the in-memory file map has no dirs).
function stampFolderName(raw: unknown): string | null {
  if (raw == null) return "";
  const name = String(raw).trim();
  if (!name) return "";
  if (name.length > 64 || name.startsWith(".")) return null;
  if (/[\/\\:*?"<>|]/.test(name)) return null;
  if ([...name].some((c) => (c.codePointAt(0) ?? 0) < 32)) return null;
  return name;
}
function stampKey(id: string, folder: string): string {
  return folder ? `stamps/${folder}/${id}.png` : `stamps/${id}.png`;
}
function stampFolders(): string[] {
  const names = new Set<string>(state.stampFolders ?? []);
  for (const k of files.keys()) {
    const m = /^stamps\/([^/]+)\/[^/]+\.png$/.exec(k);
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].sort();
}
function findStampKey(id: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id ?? "")) return null;
  for (const folder of ["", ...stampFolders()]) {
    const key = stampKey(id, folder);
    if (files.has(key)) return key;
  }
  return null;
}
function seedStampDefaults() {
  if (state.stampSeeded) return;
  state.stampSeeded = true;
  for (const name of STAMP_DEFAULTS) {
    const key = `stamps/${name}.png`;
    if (!files.has(key)) copyFixtureTo(key, key);
  }
}
const MODEL_STEPS: Record<string, number> = {
  "Template A": 20,
  "Template B": 20,
  "Template C": 10,
};
const GEN_MS = 7000; // simulated generation duration

const state: Rec = {
  jobs: new Map<number, Rec>(),
  uploads: new Map<number, Rec>(),
  archivePages: new Map<string, Rec>(),
  downloaded: new Map<number, Rec>(),
  trash: [] as Rec[],
  trashSeq: 1,
  promptHistory: [] as Rec[],
  promptHistorySeq: 1,
  nextJobId: 1,
  nextUploadId: 1,
  nextDownloadedId: 1,
  editor: null as Rec | null,
  source: null as Rec | null,
  dictionary: structuredClone(seedDictionaryJson) as Rec,
  snippets: JSON.stringify(["masterpiece, best quality", "1girl, solo"]),
  settings: "",
  settingsInitialized: false,
  settingsBackup: "",
  prompt: "",
  saveIndex: 12719,
  stampSeeded: false,
  stampFolders: [] as string[],
};

function seedJob(
  id: number,
  model: string,
  prompt: string,
  width: number,
  height: number,
  seed: number,
  sample: string,
  createdAt: string,
) {
  state.jobs.set(id, {
    id, kind: "generate", status: "completed", phase: null,
    phaseUpdatedAt: createdAt, model, prompt,
    negativePrompt: "low quality, blurry",
    generationPrompt: prompt, extraNegativePrompt: "",
    width, height, seedMode: "random", seedInput: null,
    steps: 20, cfg: 5.5, sampler: "DPM++ 2M", scheduler: "Karras",
    mode: "txt2img", denoisingStrength: null,
    parentRef: null, rootRef: `job:${id}`,
    resultSeed: seed, imageKey: `jobs/${id}.png`,
    displayKey: `jobs/${id}.display.jpg`,
    usedParams: JSON.stringify({ prompt, steps: MODEL_STEPS[model] }),
    loraHashes: null, error: null,
    createdAt, updatedAt: createdAt, startedAt: 0, sample,
  });
  state.nextJobId = id + 1;
}

function seed() {
  const t = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  seedJob(1, "Template A", "1girl, solo, seaside, summer", 1088, 1472, 1111111111, "sample-1", iso(t - 7200e3));
  seedJob(2, "Template B", "scenery, mountain, lake, sunset", 1472, 1088, 2222222222, "sample-2", iso(t - 3600e3));
  seedJob(3, "Template C", "scenery, city, night, neon", 1984, 832, 3333333333, "sample-3", iso(t - 1800e3));
  for (const job of state.jobs.values()) {
    copyFixtureTo(`${job.sample}.png`, job.imageKey);
    copyFixtureTo(`${job.sample}.display.jpg`, job.displayKey);
  }
  state.saveIndex = 12719;
  copyFixtureTo("sample-1.png", "pages/page-12713-3035825825/panel-1/layer-layer-1.png");
  copyFixtureTo("sample-1.png", "pages/page-12713-3035825825/panel-1/composite.png");
  copyFixtureTo("sample-1.display.jpg", "pages/page-12713-3035825825/display.jpg");
  copyFixtureTo("sample-1.display.jpg", "pages/page-12713-3035825825/thumb.jpg");
  state.archivePages.set("page-12713-3035825825", {
    struct: {
      version: 0, id: "page-12713-3035825825", title: "12713-3035825825",
      storage: "page",
      archive: { counter: 12713, seed: 3035825825, sourceKind: "job", sourceId: 1,
        params: paramsSnapshotOf(state.jobs.get(1), true), createdAt: iso(t - 3500e3) },
      pages: [{ id: "page-1", width: 768, height: 1024, direction: "rtl",
        panels: [{ id: "panel-1",
          frame: { points: [{x:0,y:0},{x:768,y:0},{x:768,y:1024},{x:0,y:1024}], style: "frameless" },
          layers: [{ id: "layer-1", name: "画像", visible: true, blend: "source-over",
            alpha: 100, contentVersion: 1, kind: "image",
            source: { type: "file", file: "layer-layer-1.png", sourceRef: { kind: "job", id: 1 } },
            naturalWidth: 768, naturalHeight: 1024,
            affine: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }],
          contentVersion: 1 }],
        pageLayers: [] }],
      updatedAt: t - 3500e3,
    },
    keys: [
      "pages/page-12713-3035825825/panel-1/layer-layer-1.png",
      "pages/page-12713-3035825825/panel-1/composite.png",
      "pages/page-12713-3035825825/display.jpg",
      "pages/page-12713-3035825825/thumb.jpg",
    ],
  });
  state.editor = { kind: "job", jobId: 3 };
  state.source = null;
}

let seedPromise: Promise<void> | null = null;
function ensureSeeded(): Promise<void> {
  seedPromise ??= (async () => {
    await loadFixtures();
    seed();
  })();
  return seedPromise;
}

// --- views (mirror mock/server.mjs) ----------------------------------------
// Lineage (mirrors the extension backend): a txt2img job is
// its own root; an img2img / edited job's parent is its source
// image and it inherits the parent's root (an upload is its
// own root). Refs are "job:<id>" / "upload:<id>".
function lineageForCreate(args: Rec, id: number) {
  let parentRef: string | null = null;
  let rootRef: string | null = `job:${id}`;
  if ((args.mode ?? "txt2img") === "img2img") {
    if (args.sourceJobId) {
      parentRef = `job:${args.sourceJobId}`;
      rootRef = state.jobs.get(args.sourceJobId)?.rootRef ?? parentRef;
    } else if (args.initSource === "upload" && args.sourceUploadId) {
      parentRef = `upload:${args.sourceUploadId}`;
      rootRef = parentRef;
    }
  }
  return { parentRef, rootRef };
}
function lineageForEdited(srcJob: Rec | undefined, srcUpload: Rec | undefined) {
  const parentRef = srcJob ? `job:${srcJob.id}` : `upload:${srcUpload?.id}`;
  return {
    parentRef,
    rootRef: srcJob ? (srcJob.rootRef ?? parentRef) : parentRef,
  };
}
function jobView(j: Rec) {
  const completed = j.status === "completed";
  let up: Rec = {};
  try { up = j.usedParams ? JSON.parse(j.usedParams) : {}; } catch { up = {}; }
  if (!up || typeof up !== "object") up = {};
  return {
    id: j.id, kind: j.kind, status: j.status,
    phase: j.phase, phaseUpdatedAt: j.phaseUpdatedAt, model: j.model,
    prompt: j.prompt,
    negativePrompt: j.negativePrompt,
    generationPrompt: j.generationPrompt ?? null,
    extraNegativePrompt: j.extraNegativePrompt ?? null,
    width: j.width, height: j.height,
    seedMode: j.seedMode, seedInput: j.seedInput, steps: j.steps,
    cfg: j.cfg, sampler: j.sampler, scheduler: j.scheduler,
    mode: j.mode,
    edited: up.edited === true,
    hasMask: "mask" in up,
    denoisingStrength: j.denoisingStrength,
    parentRef: j.parentRef ?? null, rootRef: j.rootRef ?? null,
    canSendToEditor: completed && !!j.imageKey,
    resultSeed: j.resultSeed,
    imageUrl: completed ? fileUrl(j.imageKey) : null,
    displayUrl: completed ? fileUrl(j.displayKey || j.imageKey) : null,
    usedParams: j.usedParams, loraHashes: j.loraHashes,
    error: j.error, createdAt: j.createdAt, updatedAt: j.updatedAt,
  };
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// The positive prompt embedded in a PNG's WebUI infotext —
// mirrors extractPngPrompt in mock/server.mjs (zTXt/iTXt go
// through DecompressionStream instead of node:zlib).
async function extractPngPrompt(bytes: Uint8Array): Promise<string | null> {
  const texts: Record<string, string> = {};
  const ascii = (arr: Uint8Array) =>
    String.fromCharCode(...arr);
  const utf8 = (arr: Uint8Array) => new TextDecoder("utf-8").decode(arr);
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const length =
      ((bytes[pos] ?? 0) << 24) |
      ((bytes[pos + 1] ?? 0) << 16) |
      ((bytes[pos + 2] ?? 0) << 8) |
      (bytes[pos + 3] ?? 0);
    const type = ascii(bytes.subarray(pos + 4, pos + 8));
    const chunk = bytes.subarray(pos + 8, pos + 8 + length);
    if (chunk.length < length) break;
    pos += 8 + length + 4;
    if (type === "IEND") break;
    try {
      if (type === "tEXt") {
        const i = chunk.indexOf(0);
        texts[ascii(chunk.subarray(0, i))] = utf8(chunk.subarray(i + 1));
      } else if (type === "zTXt") {
        const i = chunk.indexOf(0);
        if (chunk[i + 1] === 0) {
          texts[ascii(chunk.subarray(0, i))] = utf8(
            await inflateZlib(chunk.subarray(i + 2)),
          );
        }
      } else if (type === "iTXt") {
        const i = chunk.indexOf(0);
        const compressed = chunk[i + 1];
        let rest = chunk.subarray(i + 3);
        rest = rest.subarray(rest.indexOf(0) + 1);
        let text = rest.subarray(rest.indexOf(0) + 1);
        if (compressed === 1) text = await inflateZlib(text);
        texts[utf8(chunk.subarray(0, i))] = utf8(text);
      }
    } catch { /* skip malformed chunks */ }
  }
  if (texts.parameters) {
    const lines = texts.parameters.split("\n");
    if (lines.length && lines[lines.length - 1]?.startsWith("Steps: ")) lines.pop();
    const out: string[] = [];
    for (const line of lines) {
      if (line.startsWith("Negative prompt:")) break;
      out.push(line);
    }
    return out.join("\n").trim() || null;
  }
  if (texts.prompt) return texts.prompt.trim() || null;
  return null;
}

function uploadView(u: Rec) {
  return {
    id: u.id, fileName: u.fileName, storedName: u.storedName,
    mimeType: u.mimeType, byteSize: u.byteSize,
    width: u.width ?? null, height: u.height ?? null,
    thumbUrl: fileUrl(u.displayKey || u.imageKey),
    imageUrl: fileUrl(u.imageKey),
    displayUrl: fileUrl(u.displayKey || u.imageKey),
    prompt: u.prompt ?? null,
    createdAt: u.createdAt,
  };
}

function downloadedView(d: Rec) {
  return {
    id: d.id, fileName: d.fileName, sourceKey: d.sourceKey,
    byteSize: d.byteSize, width: d.width ?? null, height: d.height ?? null,
    imageUrl: fileUrl(d.imageKey),
    thumbUrl: fileUrl(d.imageKey),
    createdAt: d.createdAt,
  };
}

function jobFlagsOf(j: Rec) {
  let up: Rec = {};
  try { up = JSON.parse(j.usedParams ?? "{}") ?? {}; } catch { up = {}; }
  return { edited: up.edited === true, hasMask: "mask" in up };
}
function paramsSnapshotOf(r: Rec | undefined, isJob: boolean) {
  if (!r) return null;
  const flags = isJob ? jobFlagsOf(r) : { edited: false, hasMask: false };
  return {
    prompt: r.prompt ?? null, negativePrompt: r.negativePrompt ?? null,
    generationPrompt: r.generationPrompt ?? null, extraNegativePrompt: r.extraNegativePrompt ?? null,
    model: r.model ?? null, steps: r.steps ?? null, cfg: r.cfg ?? null,
    sampler: r.sampler ?? null, scheduler: r.scheduler ?? null,
    mode: r.mode ?? null, denoisingStrength: r.denoisingStrength ?? null,
    width: r.width ?? null, height: r.height ?? null,
    loraHashes: r.loraHashes ?? null,
    edited: flags.edited, hasMask: flags.hasMask,
  };
}
function archivePageView(entry: Rec) {
  const struct = entry.struct;
  const page = struct.pages?.[0] ?? {};
  const arch = struct.archive ?? {};
  const snap = arch.params ?? {};
  return {
    id: struct.id, name: struct.title ?? struct.id, title: struct.title ?? "",
    width: page.width ?? null, height: page.height ?? null,
    thumbUrl: fileUrl(`pages/${struct.id}/thumb.jpg`),
    displayUrl: fileUrl(`pages/${struct.id}/display.jpg`),
    imageUrl: fileUrl(`pages/${struct.id}/display.jpg`),
    createdAt: arch.createdAt ?? null,
    updatedAt: struct.updatedAt ? new Date(struct.updatedAt).toISOString() : null,
    counter: arch.counter ?? null, seed: arch.seed ?? null,
    sourceKind: arch.sourceKind ?? null, sourceId: arch.sourceId ?? null,
    prompt: snap.prompt ?? null,
    generationPrompt: snap.generationPrompt ?? null,
    model: arch.sourceKind === "page" ? "page" : (snap.model ?? null),
  };
}

const noneSource = () => ({
  kind: "none", jobId: null, uploadId: null, resultSeed: null,
  displayUrl: null, imageUrl: null, mimeType: null, byteSize: null,
  fileName: null,
});

function fileSize(key: string | null | undefined): number | null {
  if (!key) return null;
  return files.get(key)?.length ?? null;
}

function editorSourceView(slot: Rec | null = state.editor) {
  const src = slot;
  if (!src) return noneSource();
  if (src.kind === "job") {
    const job = state.jobs.get(src.jobId);
    if (job && job.status === "completed" && job.imageKey) {
      return {
        kind: "job", jobId: job.id, uploadId: null,
        resultSeed: job.resultSeed,
        displayUrl: fileUrl(job.displayKey || job.imageKey),
        imageUrl: fileUrl(job.imageKey), mimeType: "image/png",
        byteSize: fileSize(job.imageKey), fileName: null,
      };
    }
    return noneSource();
  }
  const upload = state.uploads.get(src.uploadId);
  if (upload) {
    return {
      kind: "upload", jobId: null, uploadId: upload.id,
      resultSeed: null,
      displayUrl: fileUrl(upload.displayKey || upload.imageKey),
      imageUrl: fileUrl(upload.imageKey), mimeType: upload.mimeType,
      byteSize: upload.byteSize, fileName: upload.fileName,
    };
  }
  return noneSource();
}

// --- dictionary learning (port of the server mock's) ------------------------
function splitPromptWords(prompt: string): string[] {
  return prompt
    .split(/[\s,()]+|:\s*[\d.]+\s*\)/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w !== "");
}

function learnPromptWords(dictionary: Rec, prompt: string) {
  for (const word of Object.keys(dictionary)) {
    const contexts = dictionary[word];
    for (const ctx of Object.keys(contexts)) {
      const decayed = contexts[ctx] * 0.95;
      if (decayed < 0.01) delete contexts[ctx];
      else contexts[ctx] = decayed;
    }
  }
  dictionary.__first__ ??= {};
  const words = splitPromptWords(prompt);
  const add = (a: string, b: string, points: number) => {
    dictionary[a] ??= {};
    dictionary[a][b] = (dictionary[a][b] || 0) + points;
  };
  words.forEach((a, i) => {
    dictionary[a] ??= {};
    for (let d = 1; d <= 5; d++) {
      if (i + d >= words.length) break;
      const b = words[i + d] as string;
      dictionary[b] ??= {};
      add(a, b, 6 - d);
      add(b, a, 6 - d);
    }
  });
  for (let i = 0; i < Math.min(5, words.length); i++) {
    const first = dictionary.__first__;
    const w = words[i] as string;
    first[w] = (first[w] || 0) + (5 - i);
  }
}

// --- simulated generation -----------------------------------------------------
function trimPromptHistory() {
  const cap = state.promptHistoryCap ?? 200;
  while (state.promptHistory.length > cap) {
    const old = state.promptHistory.shift();
    if (old?.thumbKey) deleteFile(old.thumbKey);
  }
}
function recordPromptHistory(jobId: number, prompt: string) {
  const text = (prompt ?? "").trim();
  if (!text) return;
  const latest = state.promptHistory[state.promptHistory.length - 1];
  if (latest && latest.prompt === text) return;
  state.promptHistory.push({
    id: state.promptHistorySeq++,
    prompt: text,
    thumbKey: null,
    jobId,
    createdAt: nowIso(),
  });
  trimPromptHistory();
}

function tick() {
  const now = Date.now();
  for (const job of state.jobs.values()) {
    if (job.status !== "running") continue;
    const elapsed = now - job.startedAt;
    const phase =
      elapsed < 800 ? "agent_starting"
      : elapsed < 1600 ? "connecting"
      : elapsed < GEN_MS ? "generating"
      : "saving";
    if (elapsed < GEN_MS) {
      if (job.phase !== phase) {
        job.phase = phase;
        job.phaseUpdatedAt = nowIso();
      }
      continue;
    }
    const sample = SAMPLES[job.id % SAMPLES.length] as string;
    job.imageKey = `jobs/${job.id}.png`;
    job.displayKey = `jobs/${job.id}.display.jpg`;
    copyFixtureTo(`${sample}.png`, job.imageKey);
    copyFixtureTo(`${sample}.display.jpg`, job.displayKey);
    const histEntry = [...state.promptHistory].reverse().find(
      (h: Rec) => h.jobId === job.id && !h.thumbKey,
    );
    if (histEntry) {
      histEntry.thumbKey = `prompt-history/${histEntry.id}.thumb.jpg`;
      copyFixtureTo(`${sample}.display.jpg`, histEntry.thumbKey);
    }
    job.resultSeed =
      job.seedInput ?? Math.floor(Math.random() * 4294967295);
    const p = job.payload ?? {};
    const elide = (v: unknown) =>
      typeof v === "string" ? { bytes: Math.floor((v.length * 3) / 4) } : v;
    job.usedParams = JSON.stringify({
      ...p,
      ...(Array.isArray(p.init_images)
        ? { init_images: p.init_images.map(elide) }
        : {}),
      ...(typeof p.mask === "string" ? { mask: elide(p.mask) } : {}),
      mock: true,
      ...(job.mode === "img2img"
        ? { init_source: job.initSource, init_source_job: job.sourceJobId }
        : {}),
    });
    job.status = "completed";
    job.phase = null;
    job.updatedAt = nowIso();
    if (!(state.editor?.kind === "job" && state.editor.jobId === job.id)) {
      state.editor = { kind: "job", jobId: job.id };
    }
  }
}

function jobProgress(job: Rec) {
  if (job.status !== "running" || job.phase !== "generating") return null;
  const steps = job.payload?.steps ?? MODEL_STEPS[job.model] ?? 20;
  const frac = Math.min(0.99, (Date.now() - job.startedAt) / GEN_MS);
  return {
    step: Math.max(1, Math.floor(frac * steps)),
    steps,
    fraction: frac,
  };
}

// --- save index ----------------------------------------------------------------
function storedSaveIndex(): number {
  return state.saveIndex ?? 0;
}
function indexFromArgs(args: Rec): number {
  if (Number.isInteger(args.index) && args.index >= 0) return args.index;
  return storedSaveIndex() + 1;
}

// --- sdapi fixtures --------------------------------------------------------------
export const SD_MODELS = [
  { title: "anime-base-1.safetensors", model_name: "anime-base-1", filename: "anime-base-1.safetensors" },
  { title: "big-checkpoint-29b.safetensors", model_name: "big-checkpoint-29b", filename: "big-checkpoint-29b.safetensors" },
  { title: "Example RealSkin _v1 n.safetensors", model_name: "Example RealSkin _v1 n", filename: "Example RealSkin _v1 n.safetensors" },
  { title: "illustrious_checkpoint-a.safetensors", model_name: "illustrious_checkpoint-a", filename: "illustrious/checkpoint-a.safetensors" },
  { title: "illustrious_checkpoint-b.safetensors", model_name: "illustrious_checkpoint-b", filename: "illustrious/checkpoint-b.safetensors" },
  { title: "photo-checkpoint-1.safetensors", model_name: "photo-checkpoint-1", filename: "photo-checkpoint-1.safetensors" },
  { title: "turbo-bundle-x.safetensors", model_name: "turbo-bundle-x", filename: "turbo-bundle-x.safetensors" },
];
export const SD_SAMPLERS = [
  "DPM++ 2M", "DPM++ 2M SDE", "DPM++ SDE", "DPM++ 3M SDE",
  "DPM2", "DPM++ 2S a", "Euler", "Euler a", "DDIM", "LMS",
  "Heun", "UniPC", "Restart",
];
export const SD_SCHEDULERS = [
  "Karras", "Exponential", "Normal", "Simple", "Beta",
  "DDIM Uniform", "SGM Uniform", "Align Your Steps",
];

// --- actions (port of the server mock's ACTIONS) ------------------------------
// Fonts (keim 2026-12-28), mirroring the backend:
// files/fonts/ storage, family name from the name table
// (TTF/OTF/TTC; WOFF/WOFF2 fall back to file/CSS name).
function fontExt(bytes: Uint8Array) {
  const m = (arr: number[]) => arr.every((v, i) => bytes[i] === v);
  if (m([0, 1, 0, 0]) || m([0x74, 0x72, 0x75, 0x65])) return "ttf";
  if (m([0x4f, 0x54, 0x54, 0x4f])) return "otf";
  if (m([0x77, 0x4f, 0x46, 0x46])) return "woff";
  if (m([0x77, 0x4f, 0x46, 0x32])) return "woff2";
  if (m([0x74, 0x74, 0x63, 0x66])) return "ttc";
  return null;
}
function fontFamilyName(bytes: Uint8Array, fallback?: string | null) {
  try {
    const u16 = (o: number) => ((bytes[o] ?? 0) << 8) | (bytes[o + 1] ?? 0);
    const u32 = (o: number) => (((bytes[o] ?? 0) << 24) | ((bytes[o + 1] ?? 0) << 16) |
      ((bytes[o + 2] ?? 0) << 8) | (bytes[o + 3] ?? 0)) >>> 0;
    let base = 0;
    if (fontExt(bytes) === "ttc") base = u32(12);
    if (fontExt(bytes) === "woff" || fontExt(bytes) === "woff2") return fallback ?? null;
    const num = u16(base + 4);
    let table: Uint8Array | null = null;
    for (let i = 0; i < num; i++) {
      const off = base + 12 + i * 16;
      const tag = String.fromCharCode(...bytes.slice(off, off + 4));
      if (tag === "name") table = bytes.slice(u32(off + 8), u32(off + 8) + u32(off + 12));
    }
    if (!table) return fallback ?? null;
    const t16 = (o: number) => ((table?.[o] ?? 0) << 8) | (table?.[o + 1] ?? 0);
    const count = t16(2), storage = t16(4);
    let best: [number, string] | null = null;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 12;
      const platform = t16(off), lang = t16(off + 4), nid = t16(off + 6);
      const len = t16(off + 8), noff = t16(off + 10);
      if (nid !== 1 && nid !== 16) continue;
      const raw = table.slice(storage + noff, storage + noff + len);
      let text = "";
      if (platform === 0 || platform === 3) {
        for (let j = 0; j + 1 < raw.length; j += 2)
          text += String.fromCharCode(((raw[j] ?? 0) << 8) | (raw[j + 1] ?? 0));
      } else {
        text = String.fromCharCode(...raw);
      }
      text = text.trim();
      if (!text) continue;
      const score = (nid === 16 ? 0 : 2) +
        (lang === 0x411 ? 0 : lang === 0x409 || lang === 0 ? 1 : 3);
      if (!best || score < best[0]) best = [score, text];
    }
    return best ? best[1] : (fallback ?? null);
  } catch { return fallback ?? null; }
}
function fontView(fileName: string, bytes: Uint8Array) {
  const stem = fileName.replace(/\.[^.]+$/, "");
  return {
    id: stem,
    name: fontFamilyName(bytes, stem) ?? stem,
    fileName, size: bytes.length,
    fontUrl: fileUrl(`fonts/${fileName}`),
  };
}
function storeFont(bytes: Uint8Array, fallback?: string | null) {
  const ext = fontExt(bytes);
  if (!ext) return { font: null, error: "フォントファイル（TTF/OTF/WOFF/WOFF2）ではありません。" };
  if (bytes.length > 50 * 1024 * 1024)
    return { font: null, error: "フォントが大きすぎます（50 MB まで）。" };
  const family = fontFamilyName(bytes, fallback);
  const slug = (family ?? "").replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "").toLowerCase() || "font";
  let hash = 0;
  for (const b of bytes) hash = ((hash * 31) + b) >>> 0;
  const fileName = `${slug}-${hash.toString(16).slice(0, 6)}.${ext}`;
  putFile(`fonts/${fileName}`, bytes);
  const view = fontView(fileName, bytes);
  if (family) view.name = family;
  return { font: view, error: null };
}

const ACTIONS: Record<string, (args: Rec) => Promise<unknown>> = {
  getWordDictionary: async () => ({
    dictionary: JSON.stringify(state.dictionary),
  }),
  getTextSnippets: async () => ({ snippets: state.snippets }),
  saveTextSnippets: async (args) => {
    state.snippets = JSON.stringify(args.snippets ?? []);
    return { ok: true };
  },
  getWorkspaceState: async () => ({
    settings: state.settings,
    settingsInitialized: state.settingsInitialized ?? false,
    prompt: state.prompt,
    saveIndex: storedSaveIndex(),
    downloadedRetentionDays: state.downloadedRetentionDays ?? 30,
    trashRetentionDays: state.trashRetentionDays ?? 30,
    promptHistoryCap: state.promptHistoryCap ?? 200,
    autoDeleted: state.autoDeleted ?? { downloaded: 0, trash: 0 },
    capabilities: {
      mode: "mock",
      sdapiReachable: true,
      ai: true,
      modelManagement: true,
      civitai: true,
      serverControl: false,
      serverStatus: null,
    },
  }),
  getSdList: async (args) => {
    if (args.kind === "models") return { ok: true, entries: SD_MODELS };
    if (args.kind === "loras")
      return { ok: true, entries: [{ name: "comiclo-xl-pony" }, { name: "detail-tweaker" }] };
    if (args.kind === "samplers")
      return { ok: true, entries: SD_SAMPLERS.map((name) => ({ name, aliases: [], options: {} })) };
    if (args.kind === "schedulers")
      return { ok: true, entries: SD_SCHEDULERS.map((name) => ({ name, label: name, aliases: [] })) };
    return { ok: false, error: `unknown sd list: ${args.kind}`, entries: [] };
  },
  refreshSdLists: async () => ({ ok: true }),
  controlServer: async () => ({ ok: false, error: "standalone only" }),
  getColorPalette: async () => ({
    colors: state.colorPalette ?? Array(8).fill(null),
  }),
  saveColorPalette: async (args) => {
    const raw = Array.isArray(args.colors) ? args.colors : [];
    state.colorPalette = Array.from({ length: 8 }, (_, i) =>
      typeof raw[i] === "string" && /^#[0-9a-fA-F]{6}$/.test(raw[i])
        ? raw[i].toLowerCase()
        : null);
    return { ok: true };
  },
  ackAutoDeleted: async () => {
    state.autoDeleted = { downloaded: 0, trash: 0 };
    return { ok: true };
  },
  setRetention: async (args) => {
    if (args.downloadedDays != null) state.downloadedRetentionDays = args.downloadedDays;
    if (args.trashDays != null) state.trashRetentionDays = args.trashDays;
    return { ok: true, error: null, downloadedDays: state.downloadedRetentionDays ?? 30, trashDays: state.trashRetentionDays ?? 30 };
  },
  listModelFiles: async () => ({
    checkpoints: state.modelCheckpoints ??= [
      { name: "waiNSFWIllustrious_v140.safetensors", size: 6938040576 },
      { name: "pornmasterPro_realismILV4.safetensors", size: 6938040576 },
    ],
    loras: state.modelLoras ??= [
      { name: "comiclo-xl-pony.safetensors", size: 228000000 },
    ],
    hasApiKey: Boolean(state.civitaiApiKey),
    downloads: (() => {
      const list = state.modelDownloads ?? [];
      const out = list.map((d: Rec) => { const { ticks, ...rest } = d; return rest; });
      for (const d of list) {
        if (d.status === "downloading") {
          d.ticks += 1;
          d.downloaded = Math.min(d.total, d.downloaded + 250000);
          if (d.downloaded >= d.total) {
            d.status = "done";
            (state.modelCheckpoints ??= []).push({ name: d.name, size: d.total });
          }
        }
      }
      state.modelDownloads = list.filter((d: Rec) => d.status === "downloading");
      return out;
    })(),
  }),
  deleteModelFile: async (args) => {
    const list = args.kind === "lora" ? state.modelLoras : state.modelCheckpoints;
    const idx = (list ?? []).findIndex((m: { name: string }) => m.name === args.name);
    if (idx < 0) return { ok: false, error: "ファイルが見つかりません。" };
    list.splice(idx, 1);
    return { ok: true, error: null };
  },
  setCivitaiApiKey: async (args) => {
    state.civitaiApiKey = args.apiKey || "";
    return { ok: true, hasApiKey: Boolean(state.civitaiApiKey) };
  },
  civitaiVersions: async (args) => {
    if (!/civitai\.com\/models\/\d+/.test(args.url || "")) {
      return { ok: false, error: "Civitai のモデルURLを貼ってください。" };
    }
    return {
      ok: true, error: null, modelName: "Imported Model", kind: "checkpoint",
      versions: [
        { id: 222, name: "v2.0", createdAt: "2026-12-01T00:00:00.000Z", fileName: "imported-model.safetensors", sizeKB: 1000 },
        { id: 111, name: "v1.0", createdAt: "2026-11-01T00:00:00.000Z", fileName: "imported-model-v1.safetensors", sizeKB: 900 },
      ],
    };
  },
  startCivitaiImport: async (args) => {
    const name = args.versionId === 111 ? "imported-model-v1.safetensors" : "imported-model.safetensors";
    (state.modelDownloads ??= []).push({
      kind: "checkpoint", name, downloaded: 500000, total: 1000000,
      status: "downloading", error: null, ticks: 0,
    });
    return { ok: true, error: null, kind: "checkpoint", name };
  },

  setSaveIndex: async (args) => {
    if (!Number.isInteger(args.index) || args.index < 0 || args.index > 999999999) {
      return { ok: false, error: "保存インデクスは 0 以上の整数で指定してください。" };
    }
    state.saveIndex = args.index;
    return { ok: true, error: null };
  },
  saveSettings: async (args) => {
    const raw = args.settings;
    let count = 0;
    try {
      const d = JSON.parse(raw);
      if (d && d.version === 2 && Array.isArray(d.templates)) {
        count = d.templates.filter(
          (t: Rec) => t && typeof t.title === "string" && t.title !== "",
        ).length;
      }
    } catch {}
    if (typeof raw !== "string" || raw.trim() === "" || count === 0) {
      return { ok: false, error: "設定が不正なため保存しませんでした。" };
    }
    if (state.settings && state.settings !== raw) {
      const len = (s: string) => {
        try { return JSON.parse(s).templates?.length ?? 0; } catch { return 0; }
      };
      if (len(state.settings) >= len(state.settingsBackup ?? "")) {
        state.settingsBackup = state.settings;
      }
    }
    state.settings = raw;
    state.settingsInitialized = true;
    return { ok: true };
  },
  savePrompt: async (args) => {
    state.prompt = String(args.prompt ?? "");
    return { ok: true };
  },
  listJobs: async (args) => {
    tick();
    const limit = args.limit ?? 50;
    const jobs = [...state.jobs.values()]
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map(jobView);
    return { jobs };
  },
  getEditorSource: async () => {
    tick();
    return { source: editorSourceView() };
  },
  uploadEditorImage: async (args) => {
    const bytes = b64Decode(args.dataBase64);
    const isPng =
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const ext = isPng ? "png" : "jpg";
    const id = state.nextUploadId++;
    const now = new Date();
    const stamp =
      now.toISOString().replace(/[-:T]/g, "").slice(0, 14) +
      "-" + String(Math.floor(Math.random() * 9000) + 1000);
    const storedName = `upload-${stamp}.${ext}`;
    const imageKey = `uploads/${storedName}`;
    putFile(imageKey, bytes);
    let displayKey: string | null = null;
    if (args.displayDataBase64) {
      const disp = b64Decode(args.displayDataBase64);
      if (disp[0] === 0xff && disp[1] === 0xd8) {
        displayKey = `uploads/${storedName}.display.jpg`;
        putFile(displayKey, disp);
      }
    }
    state.uploads.set(id, {
      id, fileName: args.fileName || storedName, storedName,
      mimeType: args.mimeType || (isPng ? "image/png" : "image/jpeg"),
      byteSize: bytes.length, imageKey, displayKey,
      prompt: isPng ? await extractPngPrompt(bytes) : null,
      createdAt: nowIso(),
    });
    // Like the real backend: registering only; adopting the
    // upload as a selection is the client's own choice.
    return { ok: true, error: null, upload: uploadView(state.uploads.get(id)) };
  },
  listUploadImages: async (args) => {
    const limit = args.limit ?? 100;
    const uploads = [...state.uploads.values()]
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map(uploadView);
    return { uploads };
  },
  setEditorSourceFromUpload: async (args) => {
    if (!state.uploads.has(args.uploadId)) {
      return { ok: false, error: "アップロード画像が見つかりません。", source: editorSourceView() };
    }
    state.editor = { kind: "upload", uploadId: args.uploadId };
    return { ok: true, error: null, source: editorSourceView() };
  },
  deleteUploadImage: async (args) => {
    const upload = state.uploads.get(args.uploadId);
    if (!upload) return { ok: true, deleted: 0 };
    state.trash.push({ id: state.trashSeq++, kind: "upload", fileName: upload.fileName ?? upload.storedName, prompt: upload.prompt ?? null, thumbUrl: fileUrl(upload.imageKey), deletedAt: new Date().toISOString(), snapshot: upload });
    state.uploads.delete(args.uploadId);
    deleteFile(upload.imageKey);
    deleteFile(upload.displayKey);
    if (state.editor?.kind === "upload" && state.editor.uploadId === args.uploadId) {
      state.editor = null;
    }
    if (state.source?.kind === "upload" && state.source.uploadId === args.uploadId) {
      state.source = null;
    }
    return { ok: true, deleted: 1 };
  },
  setEditorSourceFromJob: async (args) => {
    const job = state.jobs.get(args.jobId);
    if (!job || job.status !== "completed") {
      return { ok: false, error: "生成ジョブが見つかりません。", source: editorSourceView() };
    }
    state.editor = { kind: "job", jobId: job.id };
    return { ok: true, error: null, source: editorSourceView() };
  },
  clearEditorSource: async () => {
    state.editor = null;
    return { ok: true, error: null, source: noneSource() };
  },
  getSourceImage: async () => {
    tick();
    return { source: editorSourceView(state.source) };
  },
  adoptEditorSource: async () => {
    if (!state.editor) {
      return { ok: false, error: "画像エリアに画像がありません。", source: editorSourceView(state.source) };
    }
    state.source = { ...state.editor };
    return { ok: true, error: null, source: editorSourceView(state.source) };
  },
  clearSourceImage: async () => {
    state.source = null;
    return { ok: true, error: null, source: noneSource() };
  },
  createJob: async (args) => {
    tick();
    if (!args.payload || typeof args.payload !== "object") {
      return { ok: false, jobId: null, error: "payload が必要です。" };
    }
    const id = state.nextJobId++;
    const job: Rec = {
      id, kind: "generate", status: "running", phase: "agent_starting",
      phaseUpdatedAt: nowIso(), model: args.model, prompt: args.prompt,
      negativePrompt: args.negativePrompt ?? null,
      generationPrompt: args.generationPrompt ?? null,
      extraNegativePrompt: args.extraNegativePrompt ?? null,
      width: args.width, height: args.height,
      seedMode: args.seedMode ?? "random", seedInput: args.seed ?? null,
      steps: args.steps, cfg: args.cfg, sampler: args.sampler,
      scheduler: args.scheduler,
      mode: args.mode ?? "txt2img",
      sourceJobId: args.sourceJobId ?? null,
      initSource: args.initSource ?? null,
      ...lineageForCreate(args, id),
      denoisingStrength: args.denoisingStrength ?? null,
      resizeMode: args.resizeMode ?? null,
      payload: args.payload,
      maskSent: typeof args.payload.mask === "string",
      resultSeed: null, imageKey: null, displayKey: null,
      usedParams: null, loraHashes: null, error: null,
      createdAt: nowIso(), updatedAt: nowIso(),
      startedAt: Date.now(), sample: null,
    };
    state.jobs.set(id, job);
    try {
      learnPromptWords(state.dictionary, args.prompt ?? "");
    } catch {
      // learning must not block generation
    }
    try {
      recordPromptHistory(id, args.generationPrompt ?? args.prompt ?? "");
    } catch {
      // history must not block generation
    }
    return { ok: true, jobId: id, error: null };
  },
  createEditedJob: async (args) => {
    tick();
    const clampPct = (v: unknown) =>
      Math.max(-100, Math.min(100, Math.round(Number(v) || 0)));
    const brightness = clampPct(args.brightness);
    const saturation = clampPct(args.saturation);
    const contrast = clampPct(args.contrast);
    const temperature = clampPct(args.temperature);
    const drawing =
      typeof args.drawing === "string" && args.drawing.length > 0;
    const srcJob =
      args.sourceKind === "job" ? state.jobs.get(args.jobId) : undefined;
    const srcUpload =
      args.sourceKind === "upload" ? state.uploads.get(args.uploadId) : undefined;
    // Manga 統合登録 (keim 2027-01-02): sourceKind "page"
    // carries the flattened page as drawingFull with no
    // source job/upload.
    const isPage = args.sourceKind === "page";
    if (!srcJob && !srcUpload && !(isPage && drawing && args.drawingFull)) {
      return { ok: false, jobId: null, error: "加工元の画像が見つかりません。" };
    }
    // drawingFull carries the current logical size (outpaint
    // expands it); the registered job takes that size, not
    // the source size (keim 2026-12-30).
    const fullSize = args.drawingFull && drawing
      ? imageSizeFromBytes(Uint8Array.from(atob(args.drawing as string), (c) => c.charCodeAt(0)))
      : null;
    const id = state.nextJobId++;
    const sample = SAMPLES[id % SAMPLES.length] as string;
    const job: Rec = {
      id, kind: "generate", status: "completed", phase: null,
      phaseUpdatedAt: nowIso(),
      model: srcJob?.model ?? srcUpload?.model ?? (isPage ? "page" : undefined),
      prompt: srcJob?.prompt ?? srcUpload?.prompt ?? (isPage ? "" : undefined),
      negativePrompt: srcJob?.negativePrompt ?? srcUpload?.negativePrompt ?? (isPage ? "" : undefined),
      generationPrompt: srcJob?.generationPrompt,
      extraNegativePrompt: srcJob?.extraNegativePrompt,
      width: fullSize?.w ?? srcJob?.width ?? srcUpload?.width ?? 768, height: fullSize?.h ?? srcJob?.height ?? srcUpload?.height ?? 1024,
      seedMode: srcJob?.seedMode ?? "random",
      seedInput: srcJob?.seedInput ?? null,
      steps: srcJob?.steps ?? srcUpload?.steps,
      cfg: srcJob?.cfg ?? srcUpload?.cfg,
      sampler: srcJob?.sampler ?? srcUpload?.sampler,
      scheduler: srcJob?.scheduler ?? srcUpload?.scheduler,
      mode: srcJob?.mode ?? srcUpload?.mode,
      sourceJobId: null, initSource: null,
      ...(isPage
        ? { parentRef: `job:${id}`, rootRef: `job:${id}` }
        : lineageForEdited(srcJob, srcUpload)),
      denoisingStrength: srcJob?.denoisingStrength ?? srcUpload?.denoisingStrength,
      resizeMode: srcJob?.resizeMode ?? null,
      loraHashes: srcJob?.loraHashes ?? srcUpload?.loraHashes,
      payload: null, maskSent: false,
      resultSeed: srcJob?.resultSeed ?? srcUpload?.resultSeed ?? id,
      imageKey: `jobs/${id}.png`, displayKey: `jobs/${id}.display.jpg`,
      usedParams: JSON.stringify({
        edited: true,
        sourceKind: args.sourceKind,
        sourceJobId: srcJob?.id ?? null,
        sourceUploadId: srcUpload?.id ?? null,
        brightness, saturation, contrast, temperature,
        drawing,
        drawingFull: args.drawingFull === true,
        mock: true,
      }),
      error: null,
      createdAt: nowIso(), updatedAt: nowIso(),
      startedAt: Date.now(), sample: null,
    };
    state.jobs.set(id, job);
    copyFixtureTo(`${sample}.png`, job.imageKey);
    copyFixtureTo(`${sample}.display.jpg`, job.displayKey);
    state.editor = { kind: "job", jobId: id };
    return { ok: true, jobId: id, error: null };
  },
  pollGenerationJob: async (args) => {
    tick();
    const job = state.jobs.get(args.jobId);
    if (!job) return { state: "missing", error: null, progress: null };
    if (job.status === "completed") {
      return { state: "completed", error: null, progress: null };
    }
    if (job.status === "failed") {
      return { state: "failed", error: job.error, progress: null };
    }
    return { state: "running", error: null, progress: jobProgress(job) };
  },
  deleteJobs: async (args) => {
    let deleted = 0;
    for (const jobId of args.jobIds ?? []) {
      const job = state.jobs.get(jobId);
      if (!job) continue;
      state.trash.push({ id: state.trashSeq++, kind: "job", fileName: `${jobId}.png`, prompt: job.prompt ?? null, thumbUrl: fileUrl(job.imageKey), deletedAt: new Date().toISOString(), snapshot: job });
      state.jobs.delete(jobId);
      deleteFile(job.imageKey);
      deleteFile(job.displayKey);
      if (state.editor?.kind === "job" && state.editor.jobId === jobId) {
        state.editor = null;
      }
      if (state.source?.kind === "job" && state.source.jobId === jobId) {
        state.source = null;
      }
      deleted++;
    }
    return { ok: true, deleted };
  },
  listTrash: async () => ({
    items: [...state.trash].reverse().map(({ snapshot, ...rest }) => rest),
  }),
  restoreTrash: async (args) => {
    let restored = 0;
    for (const id of args.ids ?? []) {
      const i = state.trash.findIndex((t: Rec) => t.id === id);
      if (i < 0) continue;
      const [item] = state.trash.splice(i, 1);
      if (item.kind === "job") state.jobs.set(item.snapshot.id, item.snapshot);
      else if (item.kind === "upload") state.uploads.set(item.snapshot.id, item.snapshot);
      else if (item.kind === "stamp" && item.snapshot?.bytes) {
        const folder = item.snapshot.folder ?? "";
        if (folder && !state.stampFolders.includes(folder)) {
          state.stampFolders.push(folder);
        }
        putFile(stampKey(item.snapshot.id, folder), item.snapshot.bytes);
      }
      restored++;
    }
    return { ok: true, restored };
  },
  deleteTrash: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const i = state.trash.findIndex((t: Rec) => t.id === id);
      if (i < 0) continue;
      state.trash.splice(i, 1);
      deleted++;
    }
    return { ok: true, deleted };
  },
  listPromptHistory: async () => ({
    items: [...state.promptHistory].reverse().map((h: Rec) => ({
      id: h.id,
      prompt: h.prompt,
      thumbUrl: fileUrl(h.thumbKey),
      createdAt: h.createdAt,
    })),
  }),
  deletePromptHistory: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const i = state.promptHistory.findIndex((h: Rec) => h.id === id);
      if (i < 0) continue;
      const [item] = state.promptHistory.splice(i, 1);
      if (item.thumbKey) deleteFile(item.thumbKey);
      deleted++;
    }
    return { ok: true, deleted };
  },
  setPromptHistoryCap: async (args) => {
    const cap = Number(args.cap);
    if (!Number.isInteger(cap) || cap < 1 || cap > 100000) {
      return { ok: false, error: "プロンプト履歴の上限は 1 以上の整数（件）で指定してください。" };
    }
    state.promptHistoryCap = cap;
    trimPromptHistory();
    return { ok: true, error: null, cap };
  },
  recordDownload: async (args) => {
    let fileName = String(args.fileName ?? "").trim();
    let bytes: Uint8Array | null = null;
    if (args.sourceKey) {
      const key = String(args.sourceKey);
      if (key.startsWith("downloaded/") || !/^(jobs|uploads|manga|pages)\//.test(key)) {
        return { ok: false };
      }
      bytes = files.get(key) ?? null;
      if (!bytes) return { ok: false };
      if (!fileName) fileName = key.split("/").pop() ?? "download.png";
    } else if (args.dataBase64) {
      const bin = atob(String(args.dataBase64));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (!fileName) fileName = "download.png";
    }
    if (!bytes) return { ok: false };
    const ext = (fileName.split(".").pop() ?? "png").toLowerCase();
    const id = state.nextDownloadedId++;
    const imageKey = `downloaded/${id}.${ext}`;
    putFile(imageKey, bytes);
    const u32be = (o: number) =>
      ((bytes![o]! << 24) | (bytes![o + 1]! << 16) | (bytes![o + 2]! << 8) | bytes![o + 3]!) >>> 0;
    const row: Rec = {
      id, fileName, sourceKey: (args.sourceKey as string) ?? null,
      imageKey, byteSize: bytes.length, createdAt: nowIso(),
      // PNG IHDR dimensions (the mock's fixtures are PNG).
      width: bytes.length > 24 && bytes[1] === 0x50 ? u32be(16) : null,
      height: bytes.length > 24 && bytes[1] === 0x50 ? u32be(20) : null,
    };
    state.downloaded.set(id, row);
    return { ok: true, item: downloadedView(row) };
  },
  listDownloaded: async (args) => {
    const limit = args.limit ?? 100;
    const items = [...state.downloaded.values()]
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map(downloadedView);
    return { items };
  },
  deleteDownloaded: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const row = state.downloaded.get(id);
      if (!row) continue;
      state.downloaded.delete(id);
      deleteFile(row.imageKey);
      deleted++;
    }
    return { ok: true, deleted };
  },
  // Archive page save: mirrors the backend layout
  // files/pages/<pageId>/page.json + <panelId>/layer-<id>.*
  // in the mock file store.
  saveArchivePage: async (args) => {
    const doc = args.document;
    const prefix = "pages";
    const store = state.archivePages;
    if ((doc?.pages?.length ?? 0) !== 1) {
      return { ok: false, error: "アーカイブページは1ページでなければなりません。" };
    }
    const idRe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
    if (!doc || !idRe.test(doc.id ?? "")) return { ok: false, error: "ドキュメントIDが不正です。" };
    // Overwrite save (keim 2026-12-27): overwrite requires
    // the existing archive folder; a plain (new) save must
    // not collide with one.
    if (args.overwrite && !store.has(doc.id)) return { ok: false, error: "上書き先のアーカイブが見つかりません。" };
    if (!args.overwrite && store.has(doc.id)) return { ok: false, error: "同じIDのアーカイブが既にあります。" };
    const uploads = new Map();
    for (const a of args.assets ?? []) uploads.set(`${a.panelId}:${a.layerId}:${a.stampPatternId ?? ""}`, a.dataBase64);
    const struct = JSON.parse(JSON.stringify(doc));
    const copied: string[] = [], uploaded: string[] = [], missing: Rec[] = [], plan: [string, Uint8Array][] = [];
    const stampFiles: Rec[] = [];
    const referenced = new Map<string, Set<string>>();
    const groups: [string, Rec[]][] = [];
    for (const page of struct.pages ?? []) {
      for (const panel of page.panels ?? []) groups.push([panel.id, panel.layers ?? []]);
      if ((page.pageLayers ?? []).length) groups.push(["_page", page.pageLayers]);
    }
    for (const [group, layers] of groups) {
      referenced.set(group, referenced.get(group) ?? new Set());
      for (const layer of layers) {
        if (layer.kind === "stamp") {
          // Multi-stamp archive copy (keim 2026-12-28):
          // the layer's whole stamp set is copied into the
          // archive panel folder under separate ids
          // (stamp-<layerId>-<n>); placement / active ids
          // are rewritten to the copies.
          const keyFor = (n: string) => `${prefix}/${doc.id}/${group}/${n}`;
          const idMap = new Map<string, string>();
          let layerMissing = false;
          const patterns = Array.isArray(layer.patterns) ? layer.patterns : [];
          for (let idx = 0; idx < patterns.length; idx++) {
            const pat = patterns[idx];
            const patternId = pat.id;
            const name = pat.file ?? `stamp-${layer.id}-${idx}.png`;
            const newId = pat.file ? patternId : name.slice(0, -4);
            const blob = uploads.get(`${group}:${layer.id}:${patternId}`);
            if (blob) {
              plan.push([keyFor(name), b64Decode(blob)]); uploaded.push(layer.id);
            } else if (pat.file) {
              if (!/^stamp-[A-Za-z0-9][A-Za-z0-9_-]*\.png$/.test(pat.file)) return { ok: false, error: "資産参照が不正です。" };
              let bytes: Uint8Array | null = files.get(keyFor(pat.file)) ?? null;
              if (!bytes) {
                for (const key of [...files.keys()].sort()) {
                  if (key.startsWith(`${prefix}/${doc.id}/`) && key.endsWith(`/${pat.file}`)) {
                    bytes = files.get(key) ?? null;
                    if (bytes) break;
                  }
                }
              }
              if (bytes) { plan.push([keyFor(name), bytes]); copied.push(layer.id); }
              else { missing.push({ panelId: group, layerId: layer.id, ref: patternId }); layerMissing = true; continue; }
            } else {
              seedStampDefaults();
              const globalKey = findStampKey(patternId);
              const bytes = globalKey ? files.get(globalKey) ?? null : null;
              if (bytes) { plan.push([keyFor(name), bytes]); copied.push(layer.id); }
              else { missing.push({ panelId: group, layerId: layer.id, ref: patternId }); layerMissing = true; continue; }
            }
            idMap.set(patternId, newId);
            pat.id = newId;
            pat.file = name;
            delete pat.url;
            referenced.get(group)?.add(name);
            stampFiles.push({ panelId: group, layerId: layer.id, patternId, newPatternId: newId, file: name, url: fileUrl(keyFor(name)) });
          }
          if (layerMissing) continue;
          for (const pl of layer.placements ?? []) {
            if (idMap.has(pl.patternId)) pl.patternId = idMap.get(pl.patternId);
          }
          if (idMap.has(layer.activePatternId)) layer.activePatternId = idMap.get(layer.activePatternId);
          continue;
        }
        if (layer.kind !== "image") continue;
        const src = layer.source ?? {};
        const blob = uploads.get(`${group}:${layer.id}:`);
        const keyFor = (name: string) => `${prefix}/${doc.id}/${group}/${name}`;
        if (src.type === "server") {
          const table = ({ job: state.jobs, upload: state.uploads } as Rec)[src.ref?.kind];
          const row = table?.get(src.ref?.id);
          const bytes = row ? await (files.get(row.imageKey) ?? null) : null;
          if (bytes) {
            const ext = String(row.imageKey.split(".").pop() ?? "png").toLowerCase();
            const name = `layer-${layer.id}.${["png","jpg","jpeg","webp"].includes(ext) ? ext : "png"}`;
            plan.push([keyFor(name), bytes]); copied.push(layer.id);
            layer.source = { type: "file", file: name, sourceRef: src.ref };
          } else if (blob) {
            const name = `layer-${layer.id}.png`;
            plan.push([keyFor(name), b64Decode(blob)]); uploaded.push(layer.id);
            layer.source = { type: "file", file: name, sourceRef: src.ref };
          } else { missing.push({ panelId: group, layerId: layer.id, ref: src.ref }); continue; }
        } else if (src.type === "local" || src.type === "file") {
          const name = src.type === "file" ? src.file : `layer-${layer.id}.png`;
          if (!/^layer-[A-Za-z0-9][A-Za-z0-9_-]*\.(png|jpg|jpeg|webp)$/.test(name ?? "")) return { ok: false, error: "資産参照が不正です。" };
          if (blob) { plan.push([keyFor(name), b64Decode(blob)]); uploaded.push(layer.id); }
          else if (!(await files.has(keyFor(name)))) { missing.push({ panelId: group, layerId: layer.id, ref: src.sourceRef ?? null }); continue; }
          layer.source = { type: "file", file: name, sourceRef: src.sourceRef ?? null };
        } else return { ok: false, error: "レイヤー実体が不正です。" };
        referenced.get(group)?.add(layer.source.file);
      }
    }
    if (missing.length) return { ok: false, error: "missingOriginals", missing };
    for (const [key, bytes] of plan) await putFile(key, bytes);
    for (const c of args.composites ?? []) {
      if (idRe.test(c.panelId ?? "") && c.dataBase64) await putFile(`${prefix}/${doc.id}/${c.panelId}/composite.png`, b64Decode(c.dataBase64));
    }
    if (args.displayBase64) await putFile(`${prefix}/${doc.id}/display.jpg`, b64Decode(args.displayBase64));
    if (args.thumbBase64) await putFile(`${prefix}/${doc.id}/thumb.jpg`, b64Decode(args.thumbBase64));
    // Orphan sweep over previously stored keys for this doc.
    const prev = store.get(doc.id);
    for (const key of prev?.keys ?? []) {
      const m = key.match(new RegExp(`^${prefix}/${doc.id}/([^/]+)/((?:layer|stamp)-[^/]+)$`));
      if (m && !referenced.get(m[1])?.has(m[2])) await deleteFile(key);
    }
    const keys = plan.map(([k]) => k);
    store.set(doc.id, { struct, keys: [...new Set([...(prev?.keys ?? []), ...keys])] });
    // New archive numbered by the save index records the
    // consumed index (keim 2026-12-27); overwrite does not.
    if (!args.overwrite && Number.isInteger(doc.archive?.counter)) {
      state.saveIndex = doc.archive.counter;
    }
    return { ok: true, docId: doc.id, pageId: doc.id, savedAt: nowIso(), copied, uploaded, stampFiles };
  },
  loadArchivePage: async (args) => {
    const prefix = "pages";
    const store = state.archivePages;
    const entry = store.get(args.id);
    if (!entry) return { ok: false, error: "ドキュメントが見つかりません。" };
    const struct = JSON.parse(JSON.stringify(entry.struct));
    const composites = [];
    for (const page of struct.pages ?? []) {
      for (const panel of page.panels ?? []) {
        const url = fileUrl(`${prefix}/${args.id}/${panel.id}/composite.png`);
        if (url) composites.push({ panelId: panel.id, url, version: panel.contentVersion });
        for (const layer of panel.layers ?? []) {
          if (layer.kind === "image" && layer.source?.type === "file") {
            layer.source.imageUrl = fileUrl(`${prefix}/${args.id}/${panel.id}/${layer.source.file}`);
          }
          if (layer.kind === "stamp") {
            for (const pat of layer.patterns ?? []) {
              if (pat.file) pat.url = fileUrl(`${prefix}/${args.id}/${panel.id}/${pat.file}`);
            }
          }
        }
      }
      for (const layer of page.pageLayers ?? []) {
        if (layer.kind === "image" && layer.source?.type === "file") {
          layer.source.imageUrl = fileUrl(`${prefix}/${args.id}/_page/${layer.source.file}`);
        }
        if (layer.kind === "stamp") {
          for (const pat of layer.patterns ?? []) {
            if (pat.file) pat.url = fileUrl(`${prefix}/${args.id}/_page/${pat.file}`);
          }
        }
      }
    }
    return { ok: true, document: struct, composites };
  },

  // Archive pages (keim 2026-12-22): standalone one-page
  // folders files/pages/<pageId>/ (page.json + assets +
  // display.jpg + thumb.jpg), mirroring the backend.
  archiveImage: async (args) => {
    const isJob = args.sourceKind === "job";
    const src = isJob ? state.jobs.get(args.jobId) : state.uploads.get(args.uploadId);
    if (!src || (isJob && (src.status !== "completed" || !src.imageKey))) {
      return { ok: false, error: "アーカイブ元の画像が見つかりません。", name: null, counter: null, seed: null, pageId: null };
    }
    const counter = indexFromArgs(args);
    state.saveIndex = counter;
    const seed = src.resultSeed ?? (isJob ? src.id : 0);
    const name = `${counter}-${seed}`;
    let pageId = `page-${name}`;
    if (state.archivePages.has(pageId)) pageId = `${pageId}-${Date.now().toString(36)}`;
    const actual = imageSizeFromBytes(files.get(src.imageKey));
    const width = actual?.w ?? src.width ?? 768, height = actual?.h ?? src.height ?? 1024;
    const doc = {
      version: 0, id: pageId, title: name, storage: "page",
      archive: { counter, seed, sourceKind: args.sourceKind,
        sourceId: src.id, params: paramsSnapshotOf(src, isJob),
        createdAt: nowIso() },
      pages: [{ id: "page-1", width, height, direction: "rtl",
        panels: [{ id: "panel-1",
          frame: { points: [{x:0,y:0},{x:width,y:0},{x:width,y:height},{x:0,y:height}], style: "frameless" },
          layers: [{ id: "layer-1", name: "画像", visible: true, blend: "source-over",
            alpha: 100, contentVersion: 1, kind: "image",
            source: { type: "server", ref: { kind: args.sourceKind, id: src.id }, imageUrl: fileUrl(src.imageKey) },
            naturalWidth: width, naturalHeight: height,
            affine: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }],
          contentVersion: 1 }],
        pageLayers: [] }],
      updatedAt: Date.now(),
    };
    const res = (await ACTIONS.saveArchivePage!({ document: doc, assets: [], composites: [] })) as Rec;
    if (!res.ok) return { ok: false, error: res.error ?? "アーカイブできませんでした。", name: null, counter: null, seed: null, pageId: null };
    const entry = state.archivePages.get(pageId);
    const dispBytes = files.get(src.displayKey || src.imageKey);
    if (dispBytes) {
      await putFile(`pages/${pageId}/display.jpg`, dispBytes);
      await putFile(`pages/${pageId}/thumb.jpg`, dispBytes);
      entry.keys.push(`pages/${pageId}/display.jpg`, `pages/${pageId}/thumb.jpg`);
    }
    if (String(src.imageKey).endsWith(".png")) {
      const pngBytes = files.get(src.imageKey);
      if (pngBytes) {
        await putFile(`pages/${pageId}/panel-1/composite.png`, pngBytes);
        entry.keys.push(`pages/${pageId}/panel-1/composite.png`);
      }
    }
    return { ok: true, error: null, name, counter, seed, pageId };
  },
  listArchivePages: async () => ({
    items: [...state.archivePages.values()].map(archivePageView)
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))),
  }),
  deleteArchivePages: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const entry = state.archivePages.get(id);
      if (!entry) continue;
      for (const key of entry.keys) await deleteFile(key);
      state.archivePages.delete(id);
      deleted++;
    }
    return { ok: true, deleted };
  },
  // Stamp patterns (keim 2026-12-28): the bundled
  // defaults seeded from fixtures, uploads added in
  // memory; one level of folders (keim 2026-12-29).
  listStampPatterns: async () => {
    seedStampDefaults();
    const folders = stampFolders();
    const patterns: Rec[] = [];
    for (const folder of ["", ...folders]) {
      const prefix = folder ? `stamps/${folder}/` : "stamps/";
      const ids = [...files.keys()]
        .filter((k) => k.startsWith(prefix) && k.endsWith(".png") &&
          !k.slice(prefix.length).includes("/"))
        .map((k) => k.slice(prefix.length, -4));
      const ordered = [
        ...STAMP_DEFAULTS.filter((n) => ids.includes(n)),
        ...ids.filter((n) => !STAMP_DEFAULTS.includes(n)).sort(),
      ];
      for (const id of ordered) {
        const size = imageSizeFromBytes(files.get(stampKey(id, folder)));
        patterns.push({
          id, name: id, folder, imageUrl: fileUrl(stampKey(id, folder)),
          width: size?.w ?? 256, height: size?.h ?? 256,
        });
      }
    }
    return { patterns, folders };
  },
  uploadStampPattern: async (args) => {
    const bytes = b64Decode(String(args.dataBase64 ?? ""));
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!isPng && !isJpeg) {
      return { ok: false, error: "スタンプパターンはPNGかJPGで指定してください。", pattern: null };
    }
    if (bytes.length > 5 * 1024 * 1024) {
      return { ok: false, error: "画像が大きすぎます（5 MB まで）。", pattern: null };
    }
    const converted = await convertStampPattern(bytes);
    if (!converted) {
      return { ok: false, error: "スタンプパターンを読み取れませんでした。", pattern: null };
    }
    const folder = stampFolderName(args.folder);
    if (folder === null) {
      return { ok: false, error: "フォルダ名が不正です。", pattern: null };
    }
    if (folder && !state.stampFolders.includes(folder)) {
      state.stampFolders.push(folder);
    }
    const id = `upload-${Date.now().toString(16)}-${Math.random().toString(36).slice(2, 8)}`;
    putFile(stampKey(id, folder), converted);
    const size = imageSizeFromBytes(converted);
    return {
      ok: true, error: null,
      pattern: {
        id, name: id, folder, imageUrl: fileUrl(stampKey(id, folder)),
        width: size?.w ?? 256, height: size?.h ?? 256,
      },
    };
  },
  deleteStampPatterns: async (args) => {
    let deleted = 0;
    for (const raw of args.ids ?? []) {
      const id = String(raw);
      const key = findStampKey(id);
      if (!key) continue;
      const bytes = files.get(key);
      if (!bytes) continue;
      const folder = key.split("/").length > 2 ? key.split("/")[1] : "";
      state.trash.push({
        id: state.trashSeq++, kind: "stamp",
        fileName: `${id}.png`, prompt: null,
        thumbUrl: URL.createObjectURL(
          new Blob([bytes as BlobPart], { type: "image/png" }),
        ),
        deletedAt: new Date().toISOString(),
        snapshot: { id, folder, bytes },
      });
      deleteFile(key);
      deleted++;
    }
    return { ok: true, deleted };
  },
  moveStampPatterns: async (args) => {
    const folder = stampFolderName(args.folder);
    if (folder === null) {
      return { ok: false, error: "フォルダ名が不正です。", moved: 0, folder: "" };
    }
    seedStampDefaults();
    if (folder && !state.stampFolders.includes(folder)) {
      state.stampFolders.push(folder);
    }
    let moved = 0;
    for (const raw of args.ids ?? []) {
      const id = String(raw);
      const key = findStampKey(id);
      if (!key) continue;
      const destKey = stampKey(id, folder);
      if (key === destKey || files.has(destKey)) continue;
      const bytes = files.get(key);
      if (!bytes) continue;
      putFile(destKey, bytes);
      deleteFile(key);
      moved++;
    }
    return { ok: true, error: null, moved, folder };
  },
  renameStampFolder: async (args) => {
    const folder = stampFolderName(args.folder);
    const newName = stampFolderName(args.newName);
    if (!folder || !newName) {
      return { ok: false, error: "フォルダ名が不正です。", folder: folder ?? "" };
    }
    if (folder === newName) return { ok: true, error: null, folder: newName };
    seedStampDefaults();
    if (!state.stampFolders.includes(folder)) {
      return { ok: false, error: "フォルダが見つかりません。", folder };
    }
    if (state.stampFolders.includes(newName)) {
      return { ok: false, error: "同名のフォルダが既にあります。", folder };
    }
    state.stampFolders = state.stampFolders.map((f: string) =>
      f === folder ? newName : f);
    for (const key of [...files.keys()]) {
      if (!key.startsWith(`stamps/${folder}/`)) continue;
      const bytes = files.get(key);
      if (!bytes) continue;
      putFile(`stamps/${newName}/${key.slice(folder.length + 8)}`, bytes);
      deleteFile(key);
    }
    return { ok: true, error: null, folder: newName };
  },
  listFonts: async () => {
    const fonts = [...files.keys()]
      .filter((k) => k.startsWith("fonts/") &&
        /\.(ttf|otf|woff|woff2|ttc)$/i.test(k))
      .map((k) => fontView(k.slice(6), files.get(k) as Uint8Array))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return { fonts };
  },
  uploadFont: async (args) => {
    const bytes = b64Decode(String(args.dataBase64 ?? ""));
    const fallback = (String(args.fileName ?? "").split("/").pop() ?? "")
      .replace(/\.[^.]+$/, "") || null;
    const { font, error } = storeFont(bytes, fallback);
    return { ok: !!font, error, font };
  },
  importFontUrl: async (args) => {
    const fail = (error: string) => ({ ok: false, error, font: null });
    const url = String(args.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) return fail("フォントのURLを指定してください。");
    let data;
    try {
      const res = await fetch(url);
      if (!res.ok) return fail(`ダウンロードに失敗しました: HTTP ${res.status}`);
      data = new Uint8Array(await res.arrayBuffer());
    } catch (e) { return fail(`ダウンロードに失敗しました: ${e}`); }
    if (fontExt(data)) {
      const fallback = (url.split("?")[0]?.split("/").pop() ?? "")
        .replace(/\.[^.]+$/, "") || null;
      const { font, error } = storeFont(data, fallback);
      return { ok: !!font, error, font };
    }
    const css = new TextDecoder().decode(data);
    const family = css.match(/font-family:\s*'([^']+)'/)?.[1] ?? null;
    const src = css.match(/url\((https?:\/\/[^)]+)\)/)?.[1];
    if (!src) return fail("URLからフォントを取得できませんでした。");
    try {
      const res = await fetch(src);
      if (!res.ok) return fail(`ダウンロードに失敗しました: HTTP ${res.status}`);
      data = new Uint8Array(await res.arrayBuffer());
    } catch (e) { return fail(`ダウンロードに失敗しました: ${e}`); }
    const { font, error } = storeFont(data, family);
    return { ok: !!font, error, font };
  },
  deleteFont: async (args) => {
    const fileName = String(args.fileName ?? "").split("/").pop() ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,191}$/.test(fileName))
      return { ok: false, error: "フォント名が不正です。" };
    const key = `fonts/${fileName}`;
    if (!files.has(key)) return { ok: false, error: "フォントが見つかりません。" };
    deleteFile(key);
    return { ok: true, error: null };
  },

};

// The backend.mock.ts entry point: same contract as the real
// transport — results are returned directly, failures throw an
// Error carrying the message.
export async function callMockAction(
  action: string,
  args: unknown,
): Promise<unknown> {
  await ensureSeeded();
  const handler = ACTIONS[action];
  if (!handler) throw new Error(`unknown action: ${action}`);
  try {
    return await handler((args ?? {}) as Rec);
  } catch (e) {
    throw new Error(e instanceof Error ? e.message : String(e));
  }
}
