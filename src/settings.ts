// Generation templates and workspace settings: snapshot
// types, defaults, JSON bundle serialize/parse, and
// restore helpers. Extracted verbatim from App.tsx
// (phase 3 of the pure-function extraction, keim
// 2026-12-21); no logic changes.

import type { TemplateValue } from "./prompt";

export const SIZE_PRESETS: { key: string; label: string; w: number; h: number }[] = [
  { key: "9:21", label: "9:21", w: 832, h: 1984 },
  { key: "9:16", label: "9:16", w: 960, h: 1728 },
  { key: "2:3", label: "2:3", w: 1024, h: 1536 },
  { key: "1:√2", label: "1:√2", w: 1088, h: 1536 },
  { key: "3:4", label: "3:4", w: 1088, h: 1472 },
  { key: "4:5", label: "4:5", w: 1152, h: 1408 },
  { key: "1:1", label: "1:1", w: 1280, h: 1280 },
  { key: "5:4", label: "5:4", w: 1408, h: 1152 },
  { key: "4:3", label: "4:3", w: 1472, h: 1088 },
  { key: "√2:1", label: "√2:1", w: 1536, h: 1088 },
  { key: "3:2", label: "3:2", w: 1536, h: 1024 },
  { key: "16:9", label: "16:9", w: 1728, h: 960 },
  { key: "21:9", label: "21:9", w: 1984, h: 832 },
];

// Pixel-count options for the size selector (the squareWidth of the
// original SizeSelector calculation). Defaults: 1280p, block size 64 —
// at those values the calculation reproduces the SIZE_PRESETS dimensions.
export const PIXEL_SIZES: number[] = [1024, 1280, 1440];

export const DEFAULT_PIXEL_SIZE = 1280;
export const DEFAULT_BLOCK_SIZE = "64";
// --- Generation templates ---
// Selection is by TEMPLATE, not by model: each template names
// its checkpoint (chosen from the live checkpoint list) and
// carries the negative prompt plus every generation parameter.
// Templates are managed as JSON and edited in the Parameter
// pane. There are no built-in templates and no per-model
// recipes: a fresh install starts from the single common
// default template (see defaultTemplate below).

// One generation template: the JSON-facing unit of selection.
// `settings` is the parameter record (the former per-model
// SettingsSnapshot); the remaining fields are the template's
// own. additionalModules, when present, is composed into the
// payload's override_settings.forge_additional_modules (Forge
// Neo's per-request VAE / text-encoder selection).
export type TemplateRecord = {
  title: string;
  model: string;
  negativePrompt: string;
  additionalModules?: string[];
  settings: SettingsSnapshot;
};

// --- Workspace state backup / restore ---
// The form's current values are backed up to the DB as two JSON
// payloads in one record: a settings bundle and a prompt snapshot
// (prompt text + extra negative). The settings bundle (v2,
// 2026-11-24) is the generation-template list: { version: 2,
// activeTitle, templates: [TemplateRecord] }, where a record's
// settings are one SettingsSnapshot. Switching templates restores
// that template's last-used record (its defaults on first use).
// At startup the saved values, when present and valid, override
// the defaults field by field. v1 saves (the per-model bundle,
// or a legacy flat snapshot with a model field) are migrated by
// parseTemplatesBundle.
export type SettingsSnapshot = {
  promptTemplate: string;
  // The art-style prompt template （画風テンプレート,
  // 2026-12-12), composed after the positive prompt.
  stylePromptTemplate: string;
  templateValues: Record<string, TemplateValue>;
  sizeKey: string | null;
  width: string;
  height: string;
  pixelSize: number | null;
  blockSize: string;
  // The seed is one unified value (2026-11-27): the field's
  // current value plus a pin. Unpinned generation sends -1
  // (random); pinned generation adopts the field's value.
  seed: string;
  seedPinned: boolean;
  steps: string;
  cfg: string;
  sampler: string;
  scheduler: string;
  img2imgChecked: boolean;
  denoisingStrength: string;
  resizeMode: number;
  maskMode: string;
  maskBlur: string;
  brushSize: string;
  penTool: string;
  // The payload's formerly fixed values, now specifiable from
  // the Parameter pane's 詳細設定 (payload-passthrough follow-up):
  // override_settings_restore_afterwards (default false) and the
  // inpaint trio (fill / full-res / full-res padding).
  // include_init_images stays a fixed false in the composition —
  // no control is offered for it (2026-11-23).
  restoreAfterwards: boolean;
  inpaintingFill: number;
  inpaintFullRes: boolean;
  inpaintFullResPadding: string;
};

export type PromptSnapshot = {
  prompt: string;
  negativePrompt: string;
  extraNegativePrompt: string;
};

// Canonical snapshot constructor: fixes the key order so the JSON of
// a restored snapshot string-matches the JSON of the live form state
// built the same way (the dirty checks compare serialized strings).
export function settingsSnapshotOf(v: SettingsSnapshot): SettingsSnapshot {
  return {
    promptTemplate: v.promptTemplate,
    stylePromptTemplate: v.stylePromptTemplate,
    templateValues: Object.fromEntries(
      Object.entries(v.templateValues).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ),
    sizeKey: v.sizeKey,
    width: v.width,
    height: v.height,
    pixelSize: v.pixelSize,
    blockSize: v.blockSize,
    seed: v.seed,
    seedPinned: v.seedPinned,
    steps: v.steps,
    cfg: v.cfg,
    sampler: v.sampler,
    scheduler: v.scheduler,
    img2imgChecked: v.img2imgChecked,
    denoisingStrength: v.denoisingStrength,
    resizeMode: v.resizeMode,
    maskMode: v.maskMode,
    maskBlur: v.maskBlur,
    brushSize: v.brushSize,
    penTool: v.penTool,
    restoreAfterwards: v.restoreAfterwards,
    inpaintingFill: v.inpaintingFill,
    inpaintFullRes: v.inpaintFullRes,
    inpaintFullResPadding: v.inpaintFullResPadding,
  };
}

export function parseJsonRecord(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to empty record
  }
  return {};
}

export function savedString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

// Merges a saved settings record over the current values: each field
// is taken from the save only when present and valid, otherwise the
// current value (the form default at startup) is kept.
export function restoredRecord(
  saved: Record<string, unknown>,
  base: SettingsSnapshot,
): SettingsSnapshot {
  const next = { ...base };
  if (typeof saved.promptTemplate === "string") {
    next.promptTemplate = saved.promptTemplate;
  }
  if (typeof saved.stylePromptTemplate === "string") {
    next.stylePromptTemplate = saved.stylePromptTemplate;
  }
  if (
    saved.templateValues &&
    typeof saved.templateValues === "object" &&
    !Array.isArray(saved.templateValues)
  ) {
    const tv: Record<string, TemplateValue> = {};
    for (const [k, val] of Object.entries(
      saved.templateValues as Record<string, unknown>,
    )) {
      if (typeof val === "number" && Number.isFinite(val)) tv[k] = val;
      else if (typeof val === "string") tv[k] = val;
      else if (
        Array.isArray(val) &&
        val.every((x) => typeof x === "string")
      ) {
        tv[k] = [...val];
      }
    }
    next.templateValues = tv;
  }
  if (
    typeof saved.sizeKey === "string" &&
    SIZE_PRESETS.some((p) => p.key === saved.sizeKey)
  ) {
    next.sizeKey = saved.sizeKey;
  } else if (saved.sizeKey === null || saved.sizeKey === "custom") {
    // No aspect selection. ("custom" is what older saves stored for
    // hand-edited dimensions, back when they were a FREE selection.)
    next.sizeKey = null;
  }
  const w = savedString(saved.width);
  if (w != null) next.width = w;
  const h = savedString(saved.height);
  if (h != null) next.height = h;
  if (
    typeof saved.pixelSize === "number" &&
    PIXEL_SIZES.includes(saved.pixelSize)
  ) {
    next.pixelSize = saved.pixelSize;
  } else if (
    typeof saved.pixelSize === "string" &&
    PIXEL_SIZES.includes(Number(saved.pixelSize))
  ) {
    next.pixelSize = Number(saved.pixelSize);
  } else if (saved.pixelSize === null) {
    // No pixel-count selection (dimensions were hand-edited).
    next.pixelSize = null;
  }
  const bs = savedString(saved.blockSize);
  if (bs != null) next.blockSize = bs;
  const seedVal = savedString(saved.seed);
  if (seedVal != null) next.seed = seedVal;
  if (typeof saved.seedPinned === "boolean") {
    next.seedPinned = saved.seedPinned;
  }
  if (seedVal == null && typeof saved.seedMode === "string") {
    // Legacy seedMode/seedText saves (before the 2026-11-27
    // unification): fixed and reuse become a pinned seed holding
    // the stored text; random becomes an unpinned -1.
    const legacyText = savedString(saved.seedText);
    if (saved.seedMode === "fixed" || saved.seedMode === "reuse") {
      next.seedPinned = true;
      if (legacyText != null) next.seed = legacyText;
    } else if (saved.seedMode === "random") {
      next.seedPinned = false;
      next.seed = "-1";
    }
  }
  const steps = savedString(saved.steps);
  if (steps != null) next.steps = steps;
  const cfg = savedString(saved.cfg);
  if (cfg != null) next.cfg = cfg;
  if (typeof saved.sampler === "string" && saved.sampler !== "") {
    next.sampler = saved.sampler;
  }
  if (typeof saved.scheduler === "string" && saved.scheduler !== "") {
    next.scheduler = saved.scheduler;
  }
  if (typeof saved.img2imgChecked === "boolean") {
    next.img2imgChecked = saved.img2imgChecked;
  }
  const dn = savedString(saved.denoisingStrength);
  if (dn != null) next.denoisingStrength = dn;
  if (
    saved.resizeMode === 0 || saved.resizeMode === 1 ||
    saved.resizeMode === 2 || saved.resizeMode === 3
  ) {
    next.resizeMode = saved.resizeMode;
  }
  // Legacy saves stored the denoise under editorDenoise.
  if (dn == null) {
    const legacyDn = savedString(saved.editorDenoise);
    if (legacyDn != null) next.denoisingStrength = legacyDn;
  }
  if (saved.maskMode === "masked" || saved.maskMode === "not masked") {
    next.maskMode = saved.maskMode;
  }
  const mb = savedString(saved.maskBlur);
  if (mb != null) next.maskBlur = mb;
  const brushSaved = savedString(saved.brushSize);
  if (brushSaved != null) {
    const n = Number(brushSaved);
    if (Number.isFinite(n) && n >= 1 && n <= 250) next.brushSize = brushSaved;
  }
  if (saved.penTool === "pen" || saved.penTool === "eraser") {
    next.penTool = saved.penTool;
  }
  if (typeof saved.restoreAfterwards === "boolean") {
    next.restoreAfterwards = saved.restoreAfterwards;
  }
  if (
    saved.inpaintingFill === 0 || saved.inpaintingFill === 1 ||
    saved.inpaintingFill === 2 || saved.inpaintingFill === 3
  ) {
    next.inpaintingFill = saved.inpaintingFill;
  }
  if (typeof saved.inpaintFullRes === "boolean") {
    next.inpaintFullRes = saved.inpaintFullRes;
  }
  const frp = savedString(saved.inpaintFullResPadding);
  if (frp != null) {
    const n = Number(frp);
    if (Number.isInteger(n) && n >= 0 && n <= 256) {
      next.inpaintFullResPadding = frp;
    }
  }
  return settingsSnapshotOf(next);
}


// The common default template: one set of defaults for every
// model, used for a fresh install's single template and by
// the Parameter pane's reset button. The image size / seed /
// mode fields in it are the app-wide initial values (they are
// not template parameters; they only seed the form on a fresh
// install's full apply). Its model is empty: the first
// checkpoint of the live list is adopted once it loads.

export function commonDefaultSettings(): SettingsSnapshot {
  return settingsSnapshotOf({
    promptTemplate: "%prompt%",
    stylePromptTemplate: "",
    templateValues: {},
    sizeKey: "3:4",
    width: "1088",
    height: "1472",
    pixelSize: DEFAULT_PIXEL_SIZE,
    blockSize: DEFAULT_BLOCK_SIZE,
    seed: "-1",
    seedPinned: false,
    steps: "20",
    cfg: "6",
    sampler: "DPM++ 2M",
    scheduler: "Karras",
    img2imgChecked: false,
    denoisingStrength: "0.5",
    resizeMode: 0,
    maskMode: "not masked",
    maskBlur: "5",
    brushSize: "50",
    penTool: "pen",
    restoreAfterwards: false,
    inpaintingFill: 1,
    inpaintFullRes: false,
    inpaintFullResPadding: "32",
  });
}

export function defaultTemplate(): TemplateRecord {
  return {
    title: "テンプレート",
    model: "",
    negativePrompt: "",
    settings: commonDefaultSettings(),
  };
}


// The canonical saved-settings JSON (v2): the template list with
// the active template's title. Fixed key order so the dirty
// checks compare stable strings.
export function templateRecordJson(t: TemplateRecord): Record<string, unknown> {
  return {
    title: t.title,
    model: t.model,
    negativePrompt: t.negativePrompt,
    ...(t.additionalModules && t.additionalModules.length > 0
      ? { additionalModules: t.additionalModules }
      : {}),
    settings: settingsSnapshotOf(t.settings),
  };
}

export function templatesBundleJson(
  activeTitle: string,
  templates: TemplateRecord[],
): string {
  return JSON.stringify({
    version: 2,
    activeTitle,
    templates: templates.map(templateRecordJson),
  });
}

// Parses the saved settings into the template list (v2 format
// only; older formats are not migrated, so a save that does not
// parse reads as a fresh install). Missing settings fields are
// filled from the common defaults.
export function parseTemplatesBundle(
  saved: Record<string, unknown>,
): { activeTitle: string; templates: TemplateRecord[] } | null {
  if (Object.keys(saved).length === 0) return null;
  if (saved.version !== 2 || !Array.isArray(saved.templates)) return null;
  const templates: TemplateRecord[] = [];
  const seen = new Set<string>();
  for (const raw of saved.templates) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const title = typeof e.title === "string" ? e.title : "";
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const base = commonDefaultSettings();
    const settings =
      e.settings && typeof e.settings === "object" && !Array.isArray(e.settings)
        ? restoredRecord(e.settings as Record<string, unknown>, base)
        : base;
    let additionalModules: string[] | undefined;
    if (Array.isArray(e.additionalModules)) {
      const mods = e.additionalModules.filter(
        (m): m is string => typeof m === "string" && m !== "",
      );
      if (mods.length > 0) additionalModules = mods;
    }
    templates.push({
      title,
      model: typeof e.model === "string" ? e.model : "",
      negativePrompt:
        typeof e.negativePrompt === "string" ? e.negativePrompt : "",
      ...(additionalModules ? { additionalModules } : {}),
      settings,
    });
  }
  if (templates.length === 0) return null;
  const activeTitle =
    typeof saved.activeTitle === "string" &&
    templates.some((t) => t.title === saved.activeTitle)
      ? saved.activeTitle
      : templates[0]!.title;
  return { activeTitle, templates };
}

export function restoredPrompt(
  saved: Record<string, unknown>,
  current: PromptSnapshot,
): PromptSnapshot {
  return {
    prompt: typeof saved.prompt === "string" ? saved.prompt : current.prompt,
    negativePrompt:
      typeof saved.negativePrompt === "string"
        ? saved.negativePrompt
        : current.negativePrompt,
    extraNegativePrompt:
      typeof saved.extraNegativePrompt === "string"
        ? saved.extraNegativePrompt
        : current.extraNegativePrompt,
  };
}
