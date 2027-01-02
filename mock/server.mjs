// Mock backend for workbench UI development without a live WebUI.
//
// Serves the built UI (../dist) under /mobileplus/ and implements the
// full 22-action contract (see src/contract.ts) with in-memory state
// and fixture images, mirroring the extension backend's observable
// behavior — including the response envelope ({"data": ...}), the
// job lifecycle (createJob returns immediately; a simulated run
// completes a few seconds later), progress reporting on poll, the
// save counter's filename-max rule, dictionary learning at createJob,
// and the editor slot moving to a job when its generation completes.
//
// Usage: bun run build && bun run mock   (http://127.0.0.1:8899/mobileplus/)
// State is reseeded on every server start; files live in mock/.data/.

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, copyFile, rm, readdir, rename } from "node:fs/promises";
import { join, extname } from "node:path";
import { inflateSync } from "node:zlib";
import { spawn } from "node:child_process";

const PORT = Number(process.env.MOCK_PORT || 8899);
const ROOT = new URL("..", import.meta.url).pathname;
const DIST = join(ROOT, "dist");
const FIXTURES = join(ROOT, "mock", "fixtures");
const DATA = join(ROOT, "mock", ".data");
const FILES = join(DATA, "files");

const nowIso = () => new Date().toISOString();
// Payload image dimensions from PNG IHDR / JPEG SOF, for
// probes asserting bbox-based AI payload sizes.
const imageSizeFromBase64 = (b64) => {
  if (!b64) return null;
  const buf = Buffer.from(b64, "base64");
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
};

// Actual bitmap dimensions from a Buffer (PNG IHDR / JPEG
// SOF); archiveImage mirrors the backend's img.size read.
const imageSizeFromBytes = (buf) => {
  if (!buf) return null;
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
};
const fileUrl = (key) => (key ? `files/${key}` : null);

// Stamp pattern normalization (keim 2026-12-28), mirroring
// the backend PIL conversion exactly by running the same
// algorithm in python3/PIL: stored form is a white
// single-color RGBA PNG; effective alpha kept (RGB
// whitened), otherwise luminance -> inverted alpha.
const STAMP_CONVERT_PY = `
import base64, io, sys
from PIL import Image
data = base64.b64decode(sys.stdin.read())
try:
    with Image.open(io.BytesIO(data)) as img:
        img.load()
        alpha = None
        if img.mode in ("RGBA", "LA") or (
                img.mode == "P" and "transparency" in img.info):
            channel = img.convert("RGBA").getchannel("A")
            if channel.getextrema()[0] < 255:
                alpha = channel
        if alpha is None:
            alpha = img.convert("L").point(lambda v: 255 - v)
        out = Image.new("RGBA", img.size, (255, 255, 255, 0))
        out.putalpha(alpha)
        buf = io.BytesIO()
        out.save(buf, format="PNG")
        sys.stdout.write(base64.b64encode(buf.getvalue()).decode())
except Exception:
    sys.exit(1)
`;
function convertStampPattern(bytes) {
  return new Promise((resolve) => {
    const proc = spawn("python3", ["-c", STAMP_CONVERT_PY]);
    let out = "";
    proc.stdout.on("data", (d) => { out += d; });
    proc.on("error", () => resolve(null));
    proc.on("close", (code) => {
      resolve(code === 0 && out
        ? Buffer.from(out, "base64") : null);
    });
    proc.stdin.end(bytes.toString("base64"));
  });
}

// --- fixtures ------------------------------------------------------------
const seedDictionary = JSON.parse(
  await readFile(join(FIXTURES, "dictionary.json"), "utf8"),
);
const SAMPLES = ["sample-1", "sample-2", "sample-3"];
const STAMP_DEFAULTS = [
  "star", "circle", "flower", "note", "sparkle",
];
// Stamp folders (keim 2026-12-29): one level under
// files/stamps/; the pattern id is the basename and does
// not change on a move.
const stampFolderName = (raw) => {
  if (raw == null) return "";
  const name = String(raw).trim();
  if (!name) return "";
  if (name.length > 64 || name.startsWith(".")) return null;
  if (/[\/\\:*?"<>|]/.test(name)) return null;
  if ([...name].some((c) => c.codePointAt(0) < 32)) return null;
  return name;
};
const stampKey = (id, folder) =>
  folder ? `stamps/${folder}/${id}.png` : `stamps/${id}.png`;
async function stampFolders() {
  const { readdir: rd } = await import("node:fs/promises");
  const entries = await rd(join(FILES, "stamps"), { withFileTypes: true })
    .catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
}
async function findStampKey(id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id ?? "")) return null;
  for (const folder of ["", ...(await stampFolders())]) {
    const key = stampKey(id, folder);
    if (existsSync(join(FILES, key))) return key;
  }
  return null;
}
async function seedStampDefaults() {
  if (state.stampSeeded) return;
  state.stampSeeded = true;
  for (const name of STAMP_DEFAULTS) {
    const key = `stamps/${name}.png`;
    if (!existsSync(join(FILES, key))) {
      await copyFixtureTo(key, key);
    }
  }
}

// --- state ---------------------------------------------------------------
const state = {
  jobs: new Map(), // id -> job record (backend-row shaped)
  uploads: new Map(), // id -> upload record
  archivePages: new Map(), // pageId -> {struct, keys}
  downloaded: new Map(), // id -> downloaded copy record
  trash: [],
  trashSeq: 1,
  promptHistory: [],
  promptHistorySeq: 1,
  nextJobId: 1,
  nextUploadId: 1,
  nextDownloadedId: 1,
  dictionary: structuredClone(seedDictionary),
  snippets: JSON.stringify(["masterpiece, best quality", "1girl, solo"]),
  settings: "",
  settingsInitialized: false,
  settingsBackup: "",
  prompt: "",
  saveSettingsCalls: 0,
  savePromptCalls: 0,
  // rembg availability for the removeBackground action;
  // tests flip it through the mock-only mockSetRembgAvailable
  // action to exercise the unavailable-notice path.
  rembgAvailable: true,
  // simple-lama-inpainting availability for the lamaInpaint
  // action; tests flip it through mockSetLamaAvailable.
  lamaAvailable: true,
  stampSeeded: false,
};

// Canned rembg MASK for the mock: a 256x256 grayscale PNG,
// white soft-edged ellipse in the middle, black around it
// (the production action returns the mask, return_mask).
const MOCK_MASK_PNG_B64 =
  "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";

const MODEL_STEPS = { "Template A": 20, "Template B": 20, "Template C": 10 };
const GEN_MS = Number(process.env.MOCK_GEN_MS ?? 1000); // simulated generation duration (env-overridable; was a fixed 7000 until 2026-12-08)

async function putFile(key, bytes) {
  const path = join(FILES, key);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes);
}
async function copyFixtureTo(sample, key) {
  const path = join(FILES, key);
  await mkdir(join(path, ".."), { recursive: true });
  await copyFile(join(FIXTURES, sample), path);
}
async function deleteFile(key) {
  if (!key) return;
  await rm(join(FILES, key), { force: true });
}

function seedJob(id, model, prompt, width, height, seed, sample, createdAt) {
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

async function seed() {
  await rm(DATA, { recursive: true, force: true });
  await mkdir(FILES, { recursive: true });
  const t = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  seedJob(1, "Template A", "1girl, solo, seaside, summer", 1088, 1472, 1111111111, "sample-1", iso(t - 7200e3));
  seedJob(2, "Template B", "scenery, mountain, lake, sunset", 1472, 1088, 2222222222, "sample-2", iso(t - 3600e3));
  seedJob(3, "Template C", "scenery, city, night, neon", 1984, 832, 3333333333, "sample-3", iso(t - 1800e3));
  for (const job of state.jobs.values()) {
    await copyFixtureTo(`${job.sample}.png`, job.imageKey);
    await copyFixtureTo(`${job.sample}.display.jpg`, job.displayKey);
    await copyFixtureTo(`${job.sample}.display.jpg`, thumbKeyOf(job.imageKey));
    job.byteSize = (await readFile(join(FILES, job.imageKey))).length;
  }
  // One seeded archive page (from job 1); the stored save
  // index is seeded to 12719 below, so the first archive
  // becomes 12720.
  state.saveIndex = 12719;
  await copyFixtureTo("sample-1.png", "pages/page-12713-3035825825/panel-1/layer-layer-1.png");
  await copyFixtureTo("sample-1.png", "pages/page-12713-3035825825/panel-1/composite.png");
  await copyFixtureTo("sample-1.display.jpg", "pages/page-12713-3035825825/display.jpg");
  await copyFixtureTo("sample-1.display.jpg", "pages/page-12713-3035825825/thumb.jpg");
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
  // Selections start unset (client-managed): the mock holds no
  // editor/source slot state at all.
}

// Thumbnail key for an image key (stem + .thumb.jpg), mirroring
// the backend's _thumb_key_for.
const thumbKeyOf = (key) => key.replace(/\.[^.]+$/, ".thumb.jpg");

// --- views (mirror workbench_backend.py) ---------------------------------
// Lineage (mirrors the extension backend): a txt2img job is
// its own root; an img2img / edited job's parent is its source
// image and it inherits the parent's root (an upload is its
// own root). Refs are "job:<id>" / "upload:<id>".
function lineageForCreate(args, id) {
  let parentRef = null;
  let rootRef = `job:${id}`;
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
function lineageForEdited(srcJob, srcUpload) {
  const parentRef = srcJob ? `job:${srcJob.id}` : `upload:${srcUpload?.id}`;
  return {
    parentRef,
    rootRef: srcJob ? (srcJob.rootRef ?? parentRef) : parentRef,
  };
}
function jobView(j) {
  const completed = j.status === "completed";
  let up = {};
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
    resizeMode: j.resizeMode ?? null,
    canSendToEditor: completed && !!j.imageKey,
    resultSeed: j.resultSeed,
    byteSize: completed ? (j.byteSize ?? null) : null,
    imageUrl: completed ? fileUrl(j.imageKey) : null,
    displayUrl: completed ? fileUrl(j.displayKey || j.imageKey) : null,
    thumbUrl: completed ? fileUrl(thumbKeyOf(j.imageKey)) : null,
    loraHashes: j.loraHashes,
    parentRef: j.parentRef ?? null, rootRef: j.rootRef ?? null,
    error: j.error, createdAt: j.createdAt, updatedAt: j.updatedAt,
  };
}
// The positive prompt embedded in a PNG's WebUI infotext —
// mirrors _extract_png_prompt in the extension backend.
function pngTextChunks(bytes) {
  const texts = {};
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const chunk = bytes.subarray(pos + 8, pos + 8 + length);
    if (chunk.length < length) break;
    pos += 8 + length + 4;
    if (type === "IEND") break;
    try {
      if (type === "tEXt") {
        const i = chunk.indexOf(0);
        texts[chunk.toString("latin1", 0, i)] = chunk.toString("utf8", i + 1);
      } else if (type === "zTXt") {
        const i = chunk.indexOf(0);
        if (chunk[i + 1] === 0) {
          texts[chunk.toString("latin1", 0, i)] =
            inflateSync(chunk.subarray(i + 2)).toString("utf8");
        }
      } else if (type === "iTXt") {
        const i = chunk.indexOf(0);
        const compressed = chunk[i + 1];
        let rest = chunk.subarray(i + 3);
        rest = rest.subarray(rest.indexOf(0) + 1);
        let text = rest.subarray(rest.indexOf(0) + 1);
        if (compressed === 1) text = inflateSync(text);
        texts[chunk.toString("utf8", 0, i)] = text.toString("utf8");
      }
    } catch { /* skip malformed chunks */ }
  }
  return texts;
}
function promptFromInfotext(text) {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1].startsWith("Steps: ")) lines.pop();
  const out = [];
  for (const line of lines) {
    if (line.startsWith("Negative prompt:")) break;
    out.push(line);
  }
  return out.join("\n").trim() || null;
}
function extractPngPrompt(bytes) {
  const texts = pngTextChunks(bytes);
  if (texts.parameters) return promptFromInfotext(texts.parameters);
  if (texts.prompt) return texts.prompt.trim() || null;
  return null;
}
// Port of the backend's _parse_infotext: fill every generation
// field the infotext carries.
const INFOTEXT_KEYS = [
  "Steps", "Sampler", "CFG scale", "Seed", "Size", "Model hash",
  "Model", "VAE hash", "VAE", "Clip skip", "Denoising strength",
  "Schedule type", "Lora hashes", "Hires upscale", "Hires upscaler",
  "ENSD", "Eta",
];
const INFOTEXT_SCHEDULERS = [
  "SGM Uniform", "DDIM Uniform", "Align Your Steps", "Karras",
  "Exponential", "Uniform", "Normal", "Simple", "Beta",
];
function parseInfotext(text) {
  const out = {};
  if (!text) return out;
  const lines = text.split("\n");
  const stepsAt = lines.findIndex((ln) => ln.startsWith("Steps: "));
  if (stepsAt === -1) {
    const p = promptFromInfotext(text);
    if (p) out.prompt = p;
    return out;
  }
  const promptLines = [];
  const negativeLines = [];
  let inNegative = false;
  for (const ln of lines.slice(0, stepsAt)) {
    if (ln.startsWith("Negative prompt:")) {
      inNegative = true;
      negativeLines.push(ln.slice("Negative prompt:".length).trim());
    } else if (inNegative) negativeLines.push(ln);
    else promptLines.push(ln);
  }
  const prompt = promptLines.join("\n").trim();
  if (prompt) out.prompt = prompt;
  const negative = negativeLines.join("\n").trim();
  if (negative) out.negativePrompt = negative;
  const paramsLine = lines[stepsAt];
  const marks = [];
  for (const key of INFOTEXT_KEYS) {
    const re = new RegExp("(?:^|, )" + key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ": ", "");
    const m = re.exec(paramsLine);
    if (m) marks.push({ start: m.index, end: m.index + m[0].length, key });
  }
  marks.sort((a, b) => a.start - b.start);
  const params = {};
  marks.forEach((mk, i) => {
    const stop = i + 1 < marks.length ? marks[i + 1].start : paramsLine.length;
    let v = paramsLine.slice(mk.end, stop).trim();
    if (v.endsWith(",")) v = v.slice(0, -1).trim();
    params[mk.key] = v;
  });
  const asInt = (k) => { const v = parseInt(params[k], 10); return Number.isNaN(v) ? null : v; };
  const asFloat = (k) => { const v = parseFloat(params[k]); return Number.isNaN(v) ? null : v; };
  if (asInt("Steps") != null) out.steps = asInt("Steps");
  if (asFloat("CFG scale") != null) out.cfg = asFloat("CFG scale");
  if (asInt("Seed") != null) out.resultSeed = asInt("Seed");
  if (params.Model) out.model = params.Model;
  if (asFloat("Denoising strength") != null) {
    out.denoisingStrength = asFloat("Denoising strength");
    out.mode = "img2img";
  } else {
    out.mode = "txt2img";
  }
  if (params["Lora hashes"]) out.loraHashes = params["Lora hashes"];
  let sampler = params.Sampler || null;
  let scheduler = params["Schedule type"] || null;
  if (sampler && !scheduler) {
    for (const suffix of INFOTEXT_SCHEDULERS) {
      if (sampler.endsWith(" " + suffix)) {
        scheduler = suffix;
        sampler = sampler.slice(0, -suffix.length - 1);
        break;
      }
    }
  }
  if (sampler) out.sampler = sampler;
  if (scheduler) out.scheduler = scheduler;
  return out;
}
function uploadView(u) {
  return {
    id: u.id, fileName: u.fileName, storedName: u.storedName,
    mimeType: u.mimeType, byteSize: u.byteSize,
    width: u.width ?? null, height: u.height ?? null,
    negativePrompt: u.negativePrompt ?? null,
    resultSeed: u.resultSeed ?? null, steps: u.steps ?? null,
    cfg: u.cfg ?? null, sampler: u.sampler ?? null,
    scheduler: u.scheduler ?? null, model: u.model ?? null,
    mode: u.mode ?? null, denoisingStrength: u.denoisingStrength ?? null,
    loraHashes: u.loraHashes ?? null, infotext: u.infotext ?? null,
    imageUrl: fileUrl(u.imageKey),
    displayUrl: fileUrl(u.displayKey || u.imageKey),
    thumbUrl: fileUrl(thumbKeyOf(u.imageKey)),
    prompt: u.prompt ?? null,
    createdAt: u.createdAt,
  };
}
function downloadedView(d) {
  return {
    id: d.id, fileName: d.fileName, sourceKey: d.sourceKey,
    byteSize: d.byteSize, width: d.width ?? null, height: d.height ?? null,
    imageUrl: fileUrl(d.imageKey),
    thumbUrl: fileUrl(thumbKeyOf(d.imageKey)),
    createdAt: d.createdAt,
  };
}
function jobFlagsOf(j) {
  let up = {};
  try { up = JSON.parse(j.usedParams ?? "{}") ?? {}; } catch { up = {}; }
  return { edited: up.edited === true, hasMask: "mask" in up };
}
function paramsSnapshotOf(r, isJob) {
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
function archivePageView(entry) {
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
// --- dictionary learning (port of _learn_prompt_words) -------------------
function splitPromptWords(prompt) {
  return prompt
    .split(/[\s,()]+|:\s*[\d.]+\s*\)/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w !== "");
}
function learnPromptWords(dictionary, prompt) {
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
  const add = (a, b, points) => {
    dictionary[a] ??= {};
    dictionary[a][b] = (dictionary[a][b] || 0) + points;
  };
  words.forEach((a, i) => {
    dictionary[a] ??= {};
    for (let d = 1; d <= 5; d++) {
      if (i + d >= words.length) break;
      const b = words[i + d];
      dictionary[b] ??= {};
      add(a, b, 6 - d);
      add(b, a, 6 - d);
    }
  });
  for (let i = 0; i < Math.min(5, words.length); i++) {
    const first = dictionary.__first__;
    first[words[i]] = (first[words[i]] || 0) + (5 - i);
  }
}

// --- simulated generation --------------------------------------------------
// Payload passthrough mirrors production: createJob stores the
// client's payload untouched and the completion records it (image
// blobs elided) as usedParams. No composition, no guardrails.

// Advance running jobs whose simulated time has elapsed. Called from
// the read paths so no timers are involved.
async function trimPromptHistory() {
  const cap = state.promptHistoryCap ?? 200;
  while (state.promptHistory.length > cap) {
    const old = state.promptHistory.shift();
    if (old?.thumbKey) await deleteFile(old.thumbKey);
  }
}
async function recordPromptHistory(jobId, prompt) {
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
  await trimPromptHistory();
}

async function tick() {
  const now = Date.now();
  for (const job of state.jobs.values()) {
    if (job.status !== "running" || job._completing) continue;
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
    // Complete the job. The block below awaits file copies
    // while status is still "running": guard against a
    // concurrent tick() (any other API read) re-entering and
    // re-assigning resultSeed a second time — the app and a
    // test could then read different seeds (seedtest flake,
    // diagnosed 2026-12-08).
    job._completing = true;
    const sample = SAMPLES[job.id % SAMPLES.length];
    job.imageKey = `jobs/${job.id}.png`;
    job.displayKey = `jobs/${job.id}.display.jpg`;
    await copyFixtureTo(`${sample}.png`, job.imageKey);
    await copyFixtureTo(`${sample}.display.jpg`, job.displayKey);
    await copyFixtureTo(`${sample}.display.jpg`, thumbKeyOf(job.imageKey));
    const histEntry = [...state.promptHistory].reverse().find(
      (h) => h.jobId === job.id && !h.thumbKey,
    );
    if (histEntry) {
      histEntry.thumbKey = `prompt-history/${histEntry.id}.thumb.jpg`;
      await copyFixtureTo(`${sample}.display.jpg`, histEntry.thumbKey);
    }
    job.byteSize = (await readFile(join(FILES, job.imageKey))).length;
    job.resultSeed =
      job.seedInput ?? Math.floor(Math.random() * 4294967295);
    const p = job.payload ?? {};
    const elide = (v) =>
      typeof v === "string" ? { bytes: Math.floor((v.length * 3) / 4) } : v;
    job.usedParams = JSON.stringify({
      ...p,
      ...(Array.isArray(p.init_images)
        ? { init_images: p.init_images.map(elide) }
        : {}),
      ...(typeof p.mask === "string" ? { mask: elide(p.mask) } : {}),
      mock: true,
      // Test-only provenance (not a payload field): which source
      // the client said the init image came from.
      ...(job.mode === "img2img"
        ? { init_source: job.initSource, init_source_job: job.sourceJobId }
        : {}),
    });
    job.status = "completed";
    job.phase = null;
    job.updatedAt = nowIso();
    // Mirror production: selections are client-managed — the
    // client selects the finished job locally.
  }
}
function jobProgress(job) {
  if (job.status !== "running" || job.phase !== "generating") return null;
  const steps = job.payload?.steps ?? MODEL_STEPS[job.model] ?? 20;
  const frac = Math.min(0.99, (Date.now() - job.startedAt) / GEN_MS);
  return {
    step: Math.max(1, Math.floor(frac * steps)),
    steps,
    fraction: frac,
  };
}

// --- save index (client-managed; mirrors the backend) ---------------------
// The server only remembers the latest index it received and
// hands it back at startup; a fresh install starts at 0. The
// seed below stores 12719 (as if a long-running install had
// received it), so the client's first save becomes 12720.
async function storedSaveIndex() {
  return state.saveIndex ?? 0;
}
async function indexFromArgs(args) {
  if (Number.isInteger(args.index) && args.index >= 0) return args.index;
  return (await storedSaveIndex()) + 1;
}

// --- sdapi fixtures ----------------------------------------------------------
// The panel reads the lists through the backend getSdList
// action (2027-01-02); the mock serves them in sdapi's native
// shapes: plain names, one subfolder-prefixed pair (canonical
// name vs bare stem), and a name with spaces.
const SD_MODELS = [
  { title: "anime-base-1.safetensors", model_name: "anime-base-1", filename: "anime-base-1.safetensors" },
  { title: "big-checkpoint-29b.safetensors", model_name: "big-checkpoint-29b", filename: "big-checkpoint-29b.safetensors" },
  { title: "Example RealSkin _v1 n.safetensors", model_name: "Example RealSkin _v1 n", filename: "Example RealSkin _v1 n.safetensors" },
  { title: "illustrious_checkpoint-a.safetensors", model_name: "illustrious_checkpoint-a", filename: "illustrious/checkpoint-a.safetensors" },
  { title: "illustrious_checkpoint-b.safetensors", model_name: "illustrious_checkpoint-b", filename: "illustrious/checkpoint-b.safetensors" },
  { title: "photo-checkpoint-1.safetensors", model_name: "photo-checkpoint-1", filename: "photo-checkpoint-1.safetensors" },
  { title: "turbo-bundle-x.safetensors", model_name: "turbo-bundle-x", filename: "turbo-bundle-x.safetensors" },
];
const SD_SAMPLERS = [
  "DPM++ 2M", "DPM++ 2M SDE", "DPM++ SDE", "DPM++ 3M SDE",
  "DPM2", "DPM++ 2S a", "Euler", "Euler a", "DDIM", "LMS",
  "Heun", "UniPC", "Restart",
];
const SD_SCHEDULERS = [
  "Karras", "Exponential", "Normal", "Simple", "Beta",
  "DDIM Uniform", "SGM Uniform", "Align Your Steps",
];

// --- actions ---------------------------------------------------------------
// Fonts (keim 2026-12-28), mirroring the backend:
// files/fonts/ storage, family name from the name table
// (TTF/OTF/TTC; WOFF/WOFF2 fall back to file/CSS name).
function fontExt(bytes) {
  const m = (arr) => arr.every((v, i) => bytes[i] === v);
  if (m([0, 1, 0, 0]) || m([0x74, 0x72, 0x75, 0x65])) return "ttf";
  if (m([0x4f, 0x54, 0x54, 0x4f])) return "otf";
  if (m([0x77, 0x4f, 0x46, 0x46])) return "woff";
  if (m([0x77, 0x4f, 0x46, 0x32])) return "woff2";
  if (m([0x74, 0x74, 0x63, 0x66])) return "ttc";
  return null;
}
function fontFamilyName(bytes, fallback) {
  try {
    const u16 = (o) => (bytes[o] << 8) | bytes[o + 1];
    const u32 = (o) => ((bytes[o] << 24) | (bytes[o + 1] << 16) |
      (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
    let base = 0;
    if (fontExt(bytes) === "ttc") base = u32(12);
    if (fontExt(bytes) === "woff" || fontExt(bytes) === "woff2") return fallback ?? null;
    const num = u16(base + 4);
    let table = null;
    for (let i = 0; i < num; i++) {
      const off = base + 12 + i * 16;
      const tag = String.fromCharCode(...bytes.slice(off, off + 4));
      if (tag === "name") table = bytes.slice(u32(off + 8), u32(off + 8) + u32(off + 12));
    }
    if (!table) return fallback ?? null;
    const t16 = (o) => (table[o] << 8) | table[o + 1];
    const count = t16(2), storage = t16(4);
    let best = null;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 12;
      const platform = t16(off), lang = t16(off + 4), nid = t16(off + 6);
      const len = t16(off + 8), noff = t16(off + 10);
      if (nid !== 1 && nid !== 16) continue;
      const raw = table.slice(storage + noff, storage + noff + len);
      let text = "";
      if (platform === 0 || platform === 3) {
        for (let j = 0; j + 1 < raw.length; j += 2)
          text += String.fromCharCode((raw[j] << 8) | raw[j + 1]);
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
function fontView(fileName, bytes) {
  const stem = fileName.replace(/\.[^.]+$/, "");
  return {
    id: stem,
    name: fontFamilyName(bytes, stem) ?? stem,
    fileName, size: bytes.length,
    fontUrl: fileUrl(`fonts/${fileName}`),
  };
}
async function storeFont(bytes, fallback) {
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
  await putFile(`fonts/${fileName}`, bytes);
  const view = fontView(fileName, bytes);
  if (family) view.name = family;
  return { font: view, error: null };
}

const ACTIONS = {
  getWordDictionary: async () => ({
    dictionary: JSON.stringify(state.dictionary),
  }),
  getTextSnippets: async () => ({ snippets: state.snippets }),
  saveTextSnippets: async (args) => {
    state.snippets = JSON.stringify(args.snippets ?? []);
    return { ok: true };
  },
  getWorkspaceState: async () => {
    if (process.env.MOCK_FAIL_WORKSPACE === "1") {
      throw new Error("simulated workspace load failure");
    }
    return {
    settings: state.settings,
    settingsInitialized: state.settingsInitialized ?? false,
    prompt: state.prompt,
    saveIndex: await storedSaveIndex(),
    downloadedRetentionDays: state.downloadedRetentionDays ?? 30,
    trashRetentionDays: state.trashRetentionDays ?? 30,
    promptHistoryCap: state.promptHistoryCap ?? 200,
    autoDeleted: state.autoDeleted ?? { downloaded: 0, trash: 0 },
    capabilities: process.env.MOCK_STANDALONE === "1"
      ? { mode: "standalone", sdapiReachable: false, ai: false, modelManagement: false, civitai: false, serverControl: true, serverStatus: { id: "mock-update-1", ok: true, message: "更新しました（mock）" } }
      : { mode: "mock", sdapiReachable: true, ai: true, modelManagement: true, civitai: true, serverControl: false, serverStatus: null },
    };
  },
  getSdList: async (args) => {
    if (process.env.MOCK_STANDALONE === "1")
      return { ok: false, error: "sdapi unreachable: mock standalone", entries: [] };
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
  controlServer: async (args) => {
    if (process.env.MOCK_STANDALONE !== "1")
      return { ok: false, error: "standalone only" };
    if (!args.confirmed)
      return { ok: false, needsConfirm: true, runningJobs: 1, error: null };
    return { ok: true, needsConfirm: false, runningJobs: 1, error: null };
  },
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
      const out = list.map(({ ticks, ...d }) => d);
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
      state.modelDownloads = list.filter((d) => d.status === "downloading");
      return out;
    })(),
  }),
  deleteModelFile: async (args) => {
    const list = args.kind === "lora" ? state.modelLoras : state.modelCheckpoints;
    const idx = (list ?? []).findIndex((m) => m.name === args.name);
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
    state.saveSettingsCalls += 1;
    const raw = args.settings;
    let count = 0;
    try {
      const d = JSON.parse(raw);
      if (d && d.version === 2 && Array.isArray(d.templates)) {
        count = d.templates.filter(
          (t) => t && typeof t.title === "string" && t.title !== "",
        ).length;
      }
    } catch {}
    if (typeof raw !== "string" || raw.trim() === "" || count === 0) {
      return { ok: false, error: "設定が不正なため保存しませんでした。" };
    }
    if (state.settings && state.settings !== raw) {
      const len = (s) => {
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
    state.savePromptCalls += 1;
    state.prompt = String(args.prompt ?? "");
    return { ok: true };
  },
  listJobs: async () => {
    await tick();
    const jobs = [...state.jobs.values()]
      .sort((a, b) => b.id - a.id)
      .map(jobView);
    return { jobs };
  },
  removeBackground: async (args) => {
    state.lastRemoveBgSize = imageSizeFromBase64(args.imageBase64);
    if (!state.rembgAvailable) {
      return { ok: false, error: "rembg_unavailable" };
    }
    if (!args.imageBase64) return { ok: false, error: "image required" };
    const MODELS = ["u2net", "u2net_human_seg", "silueta", "isnet-general-use", "isnet-anime", "birefnet-general", "birefnet-general-lite"];
    const model = args.model || "u2net";
    if (!MODELS.includes(model)) {
      return { ok: false, error: `unknown rembg model: ${model}` };
    }
    // A short delay so the pane's processing overlay shows.
    await new Promise((r) => setTimeout(r, 500));
    return { ok: true, imageBase64: MOCK_MASK_PNG_B64 };
  },
  estimateDepth: async (args) => {
    state.lastDepthSize = imageSizeFromBase64(args.imageBase64);
    if (!args.imageBase64) return { ok: false, error: "image required" };
    // A short delay so the pane's processing overlay shows.
    // The canned mask fixture doubles as a depth map (bright
    // center = one depth, dark surround = another).
    await new Promise((r) => setTimeout(r, 500));
    return { ok: true, imageBase64: MOCK_MASK_PNG_B64 };
  },
  // Mock-only test hook (not a real backend action): flip the
  // simulated rembg availability.
  mockSetRembgAvailable: async (args) => {
    state.rembgAvailable = !!args.available;
    return { ok: true };
  },
  sdInpaint: async (args) => {
    state.lastSdInpaint = {
      prompt: args.prompt, negativePrompt: args.negativePrompt,
      denoisingStrength: args.denoisingStrength,
      inpaintingFill: args.inpaintingFill,
      inpaintFullRes: args.inpaintFullRes,
      genWidth: args.genWidth, genHeight: args.genHeight,
      imageSize: imageSizeFromBase64(args.imageBase64),
      maskSize: imageSizeFromBase64(args.maskBase64),
    };
    if (!args.imageBase64 || !args.maskBase64) {
      return { ok: false, error: "image and mask required" };
    }
    await new Promise((r) => setTimeout(r, 500));
    const bytes = await readFile(join(FIXTURES, "sample-2.png"));
    return { ok: true, imageBase64: bytes.toString("base64") };
  },
  detectFaces: async (args) => {
    state.lastFaceSize = imageSizeFromBase64(args.imageBase64);
    if (!args.imageBase64) return { ok: false, error: "image required" };
    await new Promise((r) => setTimeout(r, 300));
    return {
      ok: true,
      faces: [{ x: 0.35, y: 0.15, w: 0.3, h: 0.25, confidence: 0.95 }],
    };
  },
  lamaInpaint: async (args) => {
    state.lastLamaSize = imageSizeFromBase64(args.imageBase64);
    state.lastLamaMaskSize = imageSizeFromBase64(args.maskBase64);
    if (!state.lamaAvailable) {
      return { ok: false, error: "lama_unavailable" };
    }
    if (!args.imageBase64 || !args.maskBase64) {
      return { ok: false, error: "image and mask required" };
    }
    // A short delay so the pane's processing overlay shows.
    await new Promise((r) => setTimeout(r, 500));
    // The mock cannot decode the payload images, so the
    // "inpainted" result is a canned fixture (sample-2) —
    // the pane flow (new layer above, made active, tool
    // switch) is what the probes exercise.
    const bytes = await readFile(join(FIXTURES, "sample-2.png"));
    return { ok: true, imageBase64: bytes.toString("base64") };
  },
  // Mock-only test hook (not a real backend action): flip
  // the simulated LaMa availability.
  mockSetLamaAvailable: async (args) => {
    state.lamaAvailable = !!args.available;
    return { ok: true };
  },
  // The real backend runs the AI helpers in a worker process
  // and shuts it down on this action; the mock has no worker,
  // so it just acknowledges the client's pane exit.
  releaseAuxWorker: async () => ({ ok: true }),
  uploadEditorImage: async (args) => {
    const bytes = Buffer.from(args.dataBase64, "base64");
    const isPng = bytes.subarray(0, 4).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const ext = isPng ? "png" : "jpg";
    const id = state.nextUploadId++;
    // File names are unified on the record id, like production.
    const storedName = `${id}.${ext}`;
    const imageKey = `uploads/${storedName}`;
    await putFile(imageKey, bytes);
    let displayKey = null;
    let thumbBytes = bytes;
    if (args.displayDataBase64) {
      const disp = Buffer.from(args.displayDataBase64, "base64");
      if (disp[0] === 0xff && disp[1] === 0xd8) {
        displayKey = `uploads/${id}.display.jpg`;
        await putFile(displayKey, disp);
        thumbBytes = disp;
      }
    }
    await putFile(thumbKeyOf(imageKey), thumbBytes);
    let prompt = null;
    let meta = {};
    let infotext = null;
    if (isPng) {
      const texts = pngTextChunks(bytes);
      if (texts.parameters) {
        infotext = texts.parameters;
        meta = parseInfotext(infotext);
        prompt = meta.prompt ?? null;
      }
      if (prompt == null) prompt = extractPngPrompt(bytes);
    }
    const upload = {
      id, fileName: args.fileName || storedName, storedName,
      mimeType: args.mimeType || (isPng ? "image/png" : "image/jpeg"),
      byteSize: bytes.length, imageKey, displayKey,
      width: null, height: null,
      prompt,
      negativePrompt: meta.negativePrompt ?? null,
      resultSeed: meta.resultSeed ?? null, steps: meta.steps ?? null,
      cfg: meta.cfg ?? null, sampler: meta.sampler ?? null,
      scheduler: meta.scheduler ?? null, model: meta.model ?? null,
      mode: meta.mode ?? null,
      denoisingStrength: meta.denoisingStrength ?? null,
      loraHashes: meta.loraHashes ?? null, infotext,
      createdAt: nowIso(),
    };
    state.uploads.set(id, upload);
    return { ok: true, error: null, upload: uploadView(upload) };
  },
  listUploadImages: async () => {
    const uploads = [...state.uploads.values()]
      .sort((a, b) => b.id - a.id)
      .map(uploadView);
    return { uploads };
  },
  deleteUploadImage: async (args) => {
    const upload = state.uploads.get(args.uploadId);
    if (!upload) return { ok: true, deleted: 0 };
    state.trash.push({ id: state.trashSeq++, kind: "upload", fileName: upload.fileName ?? upload.storedName, prompt: upload.prompt ?? null, thumbUrl: fileUrl(thumbKeyOf(upload.imageKey)), deletedAt: new Date().toISOString(), snapshot: upload });
    state.uploads.delete(args.uploadId);
    await deleteFile(upload.imageKey);
    await deleteFile(upload.displayKey);
    await deleteFile(thumbKeyOf(upload.imageKey));
    return { ok: true, deleted: 1 };
  },
  createJob: async (args) => {
    await tick();
    // Payload passthrough, like production: the only requirement
    // is that a payload object arrived.
    if (!args.payload || typeof args.payload !== "object") {
      return { ok: false, jobId: null, error: "payload が必要です。" };
    }
    const id = state.nextJobId++;
    const job = {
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
      await recordPromptHistory(id, args.generationPrompt ?? args.prompt ?? "");
    } catch {
      // learning must not block generation
    }
    return { ok: true, jobId: id, error: null };
  },
  createEditedJob: async (args) => {
    await tick();
    const clampPct = (v) =>
      Math.max(-100, Math.min(100, Math.round(Number(v) || 0)));
    const brightness = clampPct(args.brightness);
    const saturation = clampPct(args.saturation);
    const contrast = clampPct(args.contrast);
    const temperature = clampPct(args.temperature);
    const drawing =
      typeof args.drawing === "string" && args.drawing.length > 0;
    state.lastEditedDrawing = drawing;
    const srcJob =
      args.sourceKind === "job" ? state.jobs.get(args.jobId) : undefined;
    const srcUpload =
      args.sourceKind === "upload" ? state.uploads.get(args.uploadId) : undefined;
    const isPage = args.sourceKind === "page";
    if (!srcJob && !srcUpload && !(isPage && drawing && args.drawingFull)) {
      return { ok: false, jobId: null, error: "加工元の画像が見つかりません。" };
    }
    // drawingFull carries the current logical size (outpaint
    // expands it); the registered job takes that size, not
    // the source size (keim 2026-12-30).
    const fullSize = args.drawingFull && drawing
      ? imageSizeFromBase64(args.drawing) : null;
    const id = state.nextJobId++;
    const sample = SAMPLES[id % SAMPLES.length];
    const job = {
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
    await copyFixtureTo(`${sample}.png`, job.imageKey);
    await copyFixtureTo(`${sample}.display.jpg`, job.displayKey);
    await copyFixtureTo(`${sample}.display.jpg`, thumbKeyOf(job.imageKey));
    job.byteSize = (await readFile(join(FILES, job.imageKey))).length;
    // Mirror production: the client selects the edited job locally.
    return { ok: true, jobId: id, error: null };
  },
  pollGenerationJob: async (args) => {
    await tick();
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
      state.trash.push({ id: state.trashSeq++, kind: "job", fileName: `${jobId}.png`, prompt: job.prompt ?? null, thumbUrl: fileUrl(thumbKeyOf(job.imageKey)), deletedAt: new Date().toISOString(), snapshot: job });
      state.jobs.delete(jobId);
      await deleteFile(job.imageKey);
      await deleteFile(job.displayKey);
      if (job.imageKey) await deleteFile(thumbKeyOf(job.imageKey));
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
      const i = state.trash.findIndex((t) => t.id === id);
      if (i < 0) continue;
      const [item] = state.trash.splice(i, 1);
      if (item.kind === "job") state.jobs.set(item.snapshot.id, item.snapshot);
      else if (item.kind === "upload") state.uploads.set(item.snapshot.id, item.snapshot);
      else if (item.kind === "stamp" && item.snapshot?.bytes) {
        await putFile(
          stampKey(item.snapshot.id, item.snapshot.folder ?? ""),
          item.snapshot.bytes);
      }
      restored++;
    }
    return { ok: true, restored };
  },
  deleteTrash: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const i = state.trash.findIndex((t) => t.id === id);
      if (i < 0) continue;
      state.trash.splice(i, 1);
      deleted++;
    }
    return { ok: true, deleted };
  },
  listPromptHistory: async () => ({
    items: [...state.promptHistory].reverse().map((h) => ({
      id: h.id,
      prompt: h.prompt,
      thumbUrl: fileUrl(h.thumbKey),
      createdAt: h.createdAt,
    })),
  }),
  deletePromptHistory: async (args) => {
    let deleted = 0;
    for (const id of args.ids ?? []) {
      const i = state.promptHistory.findIndex((h) => h.id === id);
      if (i < 0) continue;
      const [item] = state.promptHistory.splice(i, 1);
      if (item.thumbKey) await deleteFile(item.thumbKey);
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
    await trimPromptHistory();
    return { ok: true, error: null, cap };
  },
  recordDownload: async (args) => {
    let fileName = String(args.fileName ?? "").trim();
    let bytes = null;
    if (args.sourceKey) {
      const key = String(args.sourceKey);
      if (key.startsWith("downloaded/") || !/^(jobs|uploads|manga|pages)\//.test(key)) {
        return { ok: false };
      }
      try {
        bytes = await readFile(join(FILES, key));
      } catch {
        return { ok: false };
      }
      if (!fileName) fileName = key.split("/").pop() ?? "download.png";
    } else if (args.dataBase64) {
      bytes = Buffer.from(String(args.dataBase64), "base64");
      if (!fileName) fileName = "download.png";
    }
    if (!bytes) return { ok: false };
    const ext = (fileName.split(".").pop() ?? "png").toLowerCase();
    const id = state.nextDownloadedId++;
    const imageKey = `downloaded/${id}.${ext}`;
    await putFile(imageKey, bytes);
    await putFile(thumbKeyOf(imageKey), bytes);
    const row = {
      id, fileName, sourceKey: args.sourceKey ?? null,
      imageKey, byteSize: bytes.length, createdAt: nowIso(),
      // PNG IHDR dimensions (the mock's fixtures are PNG).
      width: bytes.length > 24 && bytes[1] === 0x50 ? bytes.readUInt32BE(16) : null,
      height: bytes.length > 24 && bytes[1] === 0x50 ? bytes.readUInt32BE(20) : null,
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
      await deleteFile(row.imageKey);
      await deleteFile(thumbKeyOf(row.imageKey));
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
    const copied = [], uploaded = [], missing = [], plan = [], stampFiles = [];
    const referenced = new Map();
    const groups = [];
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
          const keyFor = (n) => `${prefix}/${doc.id}/${group}/${n}`;
          const idMap = new Map();
          let layerMissing = false;
          const patterns = Array.isArray(layer.patterns) ? layer.patterns : [];
          for (let idx = 0; idx < patterns.length; idx++) {
            const pat = patterns[idx];
            const patternId = pat.id;
            const name = pat.file ?? `stamp-${layer.id}-${idx}.png`;
            const newId = pat.file ? patternId : name.slice(0, -4);
            const blob = uploads.get(`${group}:${layer.id}:${patternId}`);
            if (blob) {
              plan.push([keyFor(name), Buffer.from(blob, "base64")]); uploaded.push(layer.id);
            } else if (pat.file) {
              if (!/^stamp-[A-Za-z0-9][A-Za-z0-9_-]*\.png$/.test(pat.file)) return { ok: false, error: "資産参照が不正です。" };
              let bytes = await readFile(join(FILES, keyFor(pat.file))).catch(() => null);
              if (!bytes) {
                const prevKeys = [...(store.get(doc.id)?.keys ?? [])].sort();
                for (const key of prevKeys) {
                  if (key.startsWith(`${prefix}/${doc.id}/`) && key.endsWith(`/${pat.file}`)) {
                    bytes = await readFile(join(FILES, key)).catch(() => null);
                    if (bytes) break;
                  }
                }
              }
              if (bytes) { plan.push([keyFor(name), bytes]); copied.push(layer.id); }
              else { missing.push({ panelId: group, layerId: layer.id, ref: patternId }); layerMissing = true; continue; }
            } else {
              await seedStampDefaults();
              const globalKey = await findStampKey(patternId);
              const bytes = globalKey
                ? await readFile(join(FILES, globalKey)).catch(() => null)
                : null;
              if (bytes) { plan.push([keyFor(name), bytes]); copied.push(layer.id); }
              else { missing.push({ panelId: group, layerId: layer.id, ref: patternId }); layerMissing = true; continue; }
            }
            idMap.set(patternId, newId);
            pat.id = newId;
            pat.file = name;
            delete pat.url;
            referenced.get(group).add(name);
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
        const keyFor = (name) => `${prefix}/${doc.id}/${group}/${name}`;
        if (src.type === "server") {
          const table = { job: state.jobs, upload: state.uploads }[src.ref?.kind];
          const row = table?.get(src.ref?.id);
          const bytes = row ? await readFile(join(FILES, row.imageKey)).catch(() => null) : null;
          if (bytes) {
            const ext = (row.imageKey.split(".").pop() ?? "png").toLowerCase();
            const name = `layer-${layer.id}.${["png","jpg","jpeg","webp"].includes(ext) ? ext : "png"}`;
            plan.push([keyFor(name), bytes]); copied.push(layer.id);
            layer.source = { type: "file", file: name, sourceRef: src.ref };
          } else if (blob) {
            const name = `layer-${layer.id}.png`;
            plan.push([keyFor(name), Buffer.from(blob, "base64")]); uploaded.push(layer.id);
            layer.source = { type: "file", file: name, sourceRef: src.ref };
          } else { missing.push({ panelId: group, layerId: layer.id, ref: src.ref }); continue; }
        } else if (src.type === "local" || src.type === "file") {
          const name = src.type === "file" ? src.file : `layer-${layer.id}.png`;
          if (!/^layer-[A-Za-z0-9][A-Za-z0-9_-]*\.(png|jpg|jpeg|webp)$/.test(name ?? "")) return { ok: false, error: "資産参照が不正です。" };
          if (blob) { plan.push([keyFor(name), Buffer.from(blob, "base64")]); uploaded.push(layer.id); }
          else if (!(await existsSync(join(FILES, keyFor(name))))) { missing.push({ panelId: group, layerId: layer.id, ref: src.sourceRef ?? null }); continue; }
          layer.source = { type: "file", file: name, sourceRef: src.sourceRef ?? null };
        } else return { ok: false, error: "レイヤー実体が不正です。" };
        referenced.get(group).add(layer.source.file);
      }
    }
    if (missing.length) return { ok: false, error: "missingOriginals", missing };
    for (const [key, bytes] of plan) await putFile(key, bytes);
    for (const c of args.composites ?? []) {
      if (idRe.test(c.panelId ?? "") && c.dataBase64) await putFile(`${prefix}/${doc.id}/${c.panelId}/composite.png`, Buffer.from(c.dataBase64, "base64"));
    }
    if (args.displayBase64) await putFile(`${prefix}/${doc.id}/display.jpg`, Buffer.from(args.displayBase64, "base64"));
    if (args.thumbBase64) await putFile(`${prefix}/${doc.id}/thumb.jpg`, Buffer.from(args.thumbBase64, "base64"));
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
    const counter = await indexFromArgs(args);
    state.saveIndex = counter;
    const seed = src.resultSeed ?? (isJob ? src.id : 0);
    const name = `${counter}-${seed}`;
    let pageId = `page-${name}`;
    if (state.archivePages.has(pageId)) pageId = `${pageId}-${Date.now().toString(36)}`;
    const actual = imageSizeFromBytes(
      await readFile(join(FILES, src.imageKey)).catch(() => null),
    );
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
    const res = await ACTIONS.saveArchivePage({ document: doc, assets: [], composites: [] });
    if (!res.ok) return { ok: false, error: res.error ?? "アーカイブできませんでした。", name: null, counter: null, seed: null, pageId: null };
    const entry = state.archivePages.get(pageId);
    const dispBytes = await readFile(join(FILES, src.displayKey || src.imageKey)).catch(() => null);
    if (dispBytes) {
      await putFile(`pages/${pageId}/display.jpg`, dispBytes);
      await putFile(`pages/${pageId}/thumb.jpg`, dispBytes);
      entry.keys.push(`pages/${pageId}/display.jpg`, `pages/${pageId}/thumb.jpg`);
    }
    if (String(src.imageKey).endsWith(".png")) {
      const pngBytes = await readFile(join(FILES, src.imageKey)).catch(() => null);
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
  // Stamp patterns (keim 2026-12-28): bundled defaults
  // seeded from fixtures, uploads stored; one level of
  // folders (keim 2026-12-29).
  listStampPatterns: async () => {
    await seedStampDefaults();
    const folders = await stampFolders();
    const patterns = [];
    for (const folder of ["", ...folders]) {
      const dir = folder ? join(FILES, "stamps", folder) : join(FILES, "stamps");
      const names = await readdir(dir).catch(() => []);
      const ids = names.filter((n) => n.endsWith(".png")).map((n) => n.slice(0, -4));
      const ordered = [
        ...STAMP_DEFAULTS.filter((n) => ids.includes(n)),
        ...ids.filter((n) => !STAMP_DEFAULTS.includes(n)).sort(),
      ];
      for (const id of ordered) {
        const bytes = await readFile(join(FILES, stampKey(id, folder))).catch(() => null);
        if (!bytes) continue;
        const size = imageSizeFromBytes(bytes);
        patterns.push({
          id, name: id, folder, imageUrl: `files/${stampKey(id, folder)}`,
          width: size?.w ?? 256, height: size?.h ?? 256,
        });
      }
    }
    return { patterns, folders };
  },
  uploadStampPattern: async (args) => {
    const bytes = Buffer.from(String(args.dataBase64 ?? ""), "base64");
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
    const id = `upload-${Date.now().toString(16)}-${Math.random().toString(36).slice(2, 8)}`;
    await putFile(stampKey(id, folder), converted);
    const size = imageSizeFromBytes(converted);
    return {
      ok: true, error: null,
      pattern: {
        id, name: id, folder, imageUrl: `files/${stampKey(id, folder)}`,
        width: size?.w ?? 256, height: size?.h ?? 256,
      },
    };
  },
  deleteStampPatterns: async (args) => {
    let deleted = 0;
    for (const raw of args.ids ?? []) {
      const id = String(raw);
      const key = await findStampKey(id);
      if (!key) continue;
      const bytes = await readFile(join(FILES, key)).catch(() => null);
      if (!bytes) continue;
      const folder = key.split("/").length > 2 ? key.split("/")[1] : "";
      const trashId = state.trashSeq++;
      await putFile(`trashbox/${trashId}/${id}.png`, bytes);
      state.trash.push({
        id: trashId, kind: "stamp",
        fileName: `${id}.png`, prompt: null,
        thumbUrl: fileUrl(`trashbox/${trashId}/${id}.png`),
        deletedAt: new Date().toISOString(),
        snapshot: { id, folder, bytes },
      });
      await deleteFile(key);
      deleted++;
    }
    return { ok: true, deleted };
  },
  moveStampPatterns: async (args) => {
    const folder = stampFolderName(args.folder);
    if (folder === null) {
      return { ok: false, error: "フォルダ名が不正です。", moved: 0, folder: "" };
    }
    await seedStampDefaults();
    if (folder) await mkdir(join(FILES, "stamps", folder), { recursive: true });
    let moved = 0;
    for (const raw of args.ids ?? []) {
      const id = String(raw);
      const key = await findStampKey(id);
      if (!key) continue;
      const destKey = stampKey(id, folder);
      if (key === destKey || existsSync(join(FILES, destKey))) continue;
      const bytes = await readFile(join(FILES, key)).catch(() => null);
      if (!bytes) continue;
      await putFile(destKey, bytes);
      await deleteFile(key);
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
    await seedStampDefaults();
    const src = join(FILES, "stamps", folder);
    const dest = join(FILES, "stamps", newName);
    if (!existsSync(src)) {
      return { ok: false, error: "フォルダが見つかりません。", folder };
    }
    if (existsSync(dest)) {
      return { ok: false, error: "同名のフォルダが既にあります。", folder };
    }
    await rename(src, dest);
    return { ok: true, error: null, folder: newName };
  },
  listFonts: async () => {
    const names = await readdir(join(FILES, "fonts")).catch(() => []);
    const fonts = [];
    for (const fn of names.filter((n) => /\.(ttf|otf|woff|woff2|ttc)$/i.test(n))) {
      const bytes = await readFile(join(FILES, `fonts/${fn}`)).catch(() => null);
      if (bytes) fonts.push(fontView(fn, bytes));
    }
    fonts.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return { fonts };
  },
  uploadFont: async (args) => {
    const bytes = Buffer.from(String(args.dataBase64 ?? ""), "base64");
    const fallback = String(args.fileName ?? "").split("/").pop()
      .replace(/\.[^.]+$/, "") || null;
    const { font, error } = await storeFont(bytes, fallback);
    return { ok: !!font, error, font };
  },
  importFontUrl: async (args) => {
    const fail = (error) => ({ ok: false, error, font: null });
    const url = String(args.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) return fail("フォントのURLを指定してください。");
    let data;
    try {
      const res = await fetch(url);
      if (!res.ok) return fail(`ダウンロードに失敗しました: HTTP ${res.status}`);
      data = new Uint8Array(await res.arrayBuffer());
    } catch (e) { return fail(`ダウンロードに失敗しました: ${e}`); }
    if (fontExt(data)) {
      const fallback = url.split("?")[0].split("/").pop()
        .replace(/\.[^.]+$/, "") || null;
      const { font, error } = await storeFont(data, fallback);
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
    const { font, error } = await storeFont(data, family);
    return { ok: !!font, error, font };
  },
  deleteFont: async (args) => {
    const fileName = String(args.fileName ?? "").split("/").pop();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,191}$/.test(fileName))
      return { ok: false, error: "フォント名が不正です。" };
    const key = `fonts/${fileName}`;
    if (!existsSync(join(FILES, key)))
      return { ok: false, error: "フォントが見つかりません。" };
    await deleteFile(key);
    return { ok: true, error: null };
  },

};

// --- HTTP server -----------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

await seed();

if (!existsSync(join(DIST, "index.html"))) {
  console.warn("[mock] dist/index.html not found — run `bun run build` first.");
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/") {
      return Response.redirect("/mobileplus/", 302);
    }
    if (path.startsWith("/mobileplus/api/") && req.method === "POST") {
      const action = decodeURIComponent(
        path.slice("/mobileplus/api/".length),
      );
      let args;
      try {
        args = await req.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const handler = ACTIONS[action];
      if (!handler) {
        return Response.json(
          { error: `unknown action: ${action}` },
          { status: 404 },
        );
      }
      try {
        const data = await handler(args ?? {});
        return Response.json(data);
      } catch (e) {
        return Response.json(
          { error: String(e?.message ?? e) },
          { status: 500 },
        );
      }
    }
    if (path.startsWith("/mobileplus/files/")) {
      const key = decodeURIComponent(path.slice("/mobileplus/files/".length));
      const filePath = join(FILES, key);
      if (!filePath.startsWith(FILES) || !existsSync(filePath)) {
        return new Response("not found", { status: 404 });
      }
      return new Response(Bun.file(filePath));
    }
    if (path === "/__mock/seedAutoDeleted" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      state.autoDeleted = {
        downloaded: Number(body.downloaded ?? 0),
        trash: Number(body.trash ?? 0),
      };
      return Response.json({ ok: true, autoDeleted: state.autoDeleted });
    }
    if (path === "/__mock/seedPromptHistory" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      for (const prompt of body.prompts ?? []) {
        const entry = {
          id: state.promptHistorySeq++,
          prompt: String(prompt),
          thumbKey: null,
          jobId: null,
          createdAt: nowIso(),
        };
        entry.thumbKey = `prompt-history/${entry.id}.thumb.jpg`;
        await copyFixtureTo("sample-1.display.jpg", entry.thumbKey);
        state.promptHistory.push(entry);
      }
      return Response.json({ ok: true, count: state.promptHistory.length });
    }
    if (path === "/__mock/state" && req.method === "GET") {
      return Response.json({
        saveSettingsCalls: state.saveSettingsCalls,
        savePromptCalls: state.savePromptCalls,
        lastEditedDrawing: state.lastEditedDrawing ?? false,
        lastSdInpaint: state.lastSdInpaint ?? null,
        lastRemoveBgSize: state.lastRemoveBgSize ?? null,
        lastDepthSize: state.lastDepthSize ?? null,
        lastFaceSize: state.lastFaceSize ?? null,
        lastLamaSize: state.lastLamaSize ?? null,
        lastLamaMaskSize: state.lastLamaMaskSize ?? null,
        jobUsedParams: Object.fromEntries(
          [...state.jobs.entries()].map(([id, j]) => [id, j.usedParams ?? null])),
        settingsEmpty: state.settings === "",
        settingsInitialized: state.settingsInitialized ?? false,
        settingsBackupEmpty: !(state.settingsBackup ?? ""),
        colorPalette: state.colorPalette ?? null,
      });
    }
    if (path === "/mobileplus" || path.startsWith("/mobileplus/")) {
      const rel = path.slice("/mobileplus/".length) || "index.html";
      const filePath = join(DIST, rel);
      if (filePath.startsWith(DIST) && existsSync(filePath)) {
        const headers = {};
        if (rel === "index.html" || rel === "sw.js") {
          headers["Cache-Control"] = "no-cache";
        }
        return new Response(Bun.file(filePath), { headers });
      }
      // SPA fallback
      const indexPath = join(DIST, "index.html");
      if (existsSync(indexPath)) {
        return new Response(Bun.file(indexPath), {
          headers: { "Cache-Control": "no-cache", "Content-Type": MIME[".html"] },
        });
      }
      return new Response("dist not built — run `bun run build`", { status: 503 });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(
  `[mock] workbench mock at http://127.0.0.1:${server.port}/mobileplus/ ` +
  `(45 actions, seeded jobs 1-3, generation ~${GEN_MS / 1000}s)`,
);
