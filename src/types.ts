// API types for the workbench UI: the shared view types, plus
// each client-facing action's request and response shape.
// Worker-internal actions (createCheck, completeJob,
// completeCheck, updatePhase, failJob) are intentionally not
// part of this surface — the extension backend replaces both
// sides.
//
// Plain TypeScript interfaces (2026-11-27): the zod contract
// and the Space actions protocol were retired; the client
// posts each action's args as JSON to ./api/<action> and the
// FastAPI backend under /mobileplus/api/ implements against
// these shapes.

export interface JobView {
  id: number;
  kind: "generate";
  status: "queued" | "running" | "completed" | "failed";
  phase: string | null;
  phaseUpdatedAt: string | null;
  model: string | null;
  prompt: string | null;
  negativePrompt: string | null;
  // Four prompt kinds (keim 2026-12-17): prompt = positive
  // actually sent (template/random resolved), negativePrompt =
  // composed negative actually sent, generationPrompt = raw
  // text-pane input, extraNegativePrompt = raw extra negative.
  generationPrompt: string | null;
  extraNegativePrompt: string | null;
  width: number | null;
  height: number | null;
  seedMode: string | null;
  seedInput: number | null;
  steps: number | null;
  cfg: number | null;
  sampler: string | null;
  scheduler: string | null;
  // Generation mode: "txt2img" | "img2img" (null on rows recorded
  // before the column existed; reads as txt2img).
  mode: string | null;
  // Saved from the process pane (used_params marker).
  edited: boolean;
  // The run carried an inpaint mask (used_params payload copy).
  hasMask: boolean;
  denoisingStrength: number | null;
  // True when this completed job's generated PNG has a recorded
  // host file path, so it can be sent to the Editor as an img2img
  // init image (the path itself never leaves the server).
  canSendToEditor: boolean;
  resultSeed: number | null;
  // Byte size of the original image file (null until completed).
  byteSize: number | null;
  // The img2img resize mode the job ran with (record copy).
  resizeMode: number | null;
  // Lineage: parentRef is the source image of an img2img /
  // edited job ("job:<id>" / "upload:<id>", null for
  // txt2img); rootRef is the family root — a txt2img job's
  // own ref, inherited through derivations.
  parentRef: string | null;
  rootRef: string | null;
  imageUrl: string | null;
  displayUrl: string | null;
  // 128px thumbnail URL; null for images that predate thumbnails
  // (clients fall back to displayUrl).
  thumbUrl: string | null;
  loraHashes: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateJobResponse {
  ok: boolean;
  jobId: number | null;
  error: string | null;
}

export interface PollGenerationJobResponse {
  state: "running" | "completed" | "failed" | "not_direct" | "missing";
  error: string | null;
  // Display-only live sampling progress, piggybacked on the poll:
  // present only when this poll found the job in its generating
  // phase AND the server reported a job in flight or a sampling
  // signal. The raw counters are passed through as reported; the
  // CLIENT owns the display rules built on these counters.
  // Step counts only — no percentage, no ETA, and never an
  // in-progress image. Never stored in the DB.
  progress: {
    step: number;
    steps: number | null;
    fraction: number | null;
  } | null;
}

export interface OkResponse {
  ok: boolean;
}

export interface CreateJobRequest {
  prompt: string;
  // The active generation template's title (selection is by
  // template, not by model — 2026-11-24). The checkpoint the run
  // actually used travels inside the payload's override_settings.
  model: string;
  // Editable full negative prompt (Parameter pane). Used verbatim
  // as the payload's negative_prompt. This field is the job
  // record's copy of the user's negative text.
  negativePrompt?: string;
  generationPrompt?: string;
  extraNegativePrompt?: string;
  width: number;
  height: number;
  seedMode: "random" | "fixed";
  seed?: number | null;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  // img2img (i2i) provenance: which image the init was — "job" =
  // the generated image of sourceJobId, or "upload" = the
  // uploaded image in the source slot. Since the
  // payload-passthrough rework the client itself fetches the
  // source image and carries its bytes in payload.init_images;
  // the worker resolves nothing. initSource null with a
  // sourceJobId set reads as "job" for compatibility.
  mode?: "txt2img" | "img2img";
  sourceJobId?: number | null;
  sourceUploadId?: number | null;
  initSource?: "job" | "upload" | null;
  denoisingStrength?: number | null;
  // img2img resize mode (the Editor operation panel's Cover /
  // Crop / Contain / Latent selector): 0 = just resize (Cover),
  // 1 = crop and resize (Crop), 2 = resize and fill (Contain),
  // 3 = just resize in latent space (Latent). Record copy of the
  // selection; the payload carries the effective resize_mode.
  resizeMode?: number | null;
  // The complete sdapi payload, composed by the client. The
  // worker passes this object to the WebUI API verbatim: it
  // composes nothing, fixes nothing and guards nothing.
  payload: Record<string, unknown>;
}

export interface EditorSourceView {
  kind: "none" | "job" | "upload";
  jobId: number | null;
  // For kind "upload" pointing at the upload library: the
  // upload_images record's id. Null for legacy single-slot
  // uploads, jobs, and none.
  uploadId: number | null;
  // For kind "job": the source job's resulting seed. Together
  // with jobId it forms the generated image's display name and
  // download file name ("{jobId}-{resultSeed}"). Null for
  // uploads / none.
  resultSeed: number | null;
  displayUrl: string | null;
  // Original-resolution image URL. displayUrl may be a resized
  // display JPEG (max 1280px), so anything that needs the
  // source's REAL pixel dimensions — the Inpaint mask canvas —
  // must size from this URL, never from displayUrl.
  imageUrl: string | null;
  mimeType: string | null;
  byteSize: number | null;
  fileName: string | null;
  // The image's positive prompt (the job's recorded prompt, or
  // an upload's infotext prompt); null when unknown.
  prompt: string | null;
  // Raw generation prompt (keim 2026-12-17): the context
  // menu's prompt-load adopts this one.
  generationPrompt?: string | null;
}

export interface UploadImageView {
  id: number;
  fileName: string | null;
  storedName: string;
  mimeType: string;
  byteSize: number;
  // Natural pixel dimensions (null when unreadable).
  width: number | null;
  height: number | null;
  imageUrl: string | null;
  displayUrl: string | null;
  // 128px thumbnail URL; null for images that predate thumbnails.
  thumbUrl: string | null;
  // The positive prompt extracted from a PNG's embedded WebUI
  // infotext at upload time; null for JPEGs and metadata-less
  // PNGs.
  prompt: string | null;
  // Generation metadata recovered from the same infotext (each
  // null when the metadata did not carry it): the upload record
  // fills every column the PNG's parameters chunk provides.
  negativePrompt: string | null;
  resultSeed: number | null;
  steps: number | null;
  cfg: number | null;
  sampler: string | null;
  scheduler: string | null;
  model: string | null;
  mode: string | null;
  denoisingStrength: number | null;
  loraHashes: string | null;
  // The raw infotext, kept verbatim on the record.
  infotext: string | null;
  createdAt: string;
}

export interface DownloadedFileView {
  id: number;
  // The name the file was downloaded as.
  fileName: string;
  // Workbench file key it was copied from (null for raw
  // client-side exports, e.g. the process pane's).
  sourceKey: string | null;
  byteSize: number;
  // Natural pixel dimensions (null when unreadable or recorded
  // before dimensions were stored, 2026-12-13).
  width: number | null;
  height: number | null;
  imageUrl: string | null;
  thumbUrl: string | null;
  createdAt: string;
}

export interface TrashItemView {
  id: number;
  kind: string;
  fileName: string | null;
  prompt: string | null;
  thumbUrl: string | null;
  deletedAt: string;
}

export interface PromptHistoryItemView {
  id: number;
  prompt: string;
  thumbUrl: string | null;
  createdAt: string;
}

export interface ArchivePageView {
  // Page folder id under files/pages/ (keim 2026-12-22):
  // archive = one standalone manga page per folder.
  id: string;
  name: string;
  title: string;
  width: number | null;
  height: number | null;
  thumbUrl: string | null;
  displayUrl: string | null;
  imageUrl: string | null;
  createdAt: string | null;
  updatedAt: number | string | null;
  counter: number | null;
  seed: number | null;
  sourceKind: string | null;
  sourceId: number | null;
  prompt: string | null;
  generationPrompt: string | null;
  model: string | null;
}

export interface SaveImageResponse {
  ok: boolean;
  error: string | null;
  // Assigned archive name "{counter}-{seed}" on success.
  name: string | null;
  counter: number | null;
  seed: number | null;
  pageId?: string;
}

export type StampPatternView = {
  id: string;
  name: string;
  // One level of folders under files/stamps/ (keim
  // 2026-12-29): "" is the root. The id is the basename
  // and does not change when the pattern moves folders.
  folder: string;
  imageUrl: string;
  width: number;
  height: number;
  // Archive-materialized copy (keim 2026-12-28): present
  // only on the archived-stamp entries shown above the
  // global patterns in the selection popup.
  patternFile?: string;
  archived?: boolean;
};

export type FontView = {
  id: string;
  // Family name from the font's name table.
  name: string;
  fileName: string;
  size: number;
  fontUrl: string;
};

export interface Capabilities {
  mode: string;
  sdapiReachable: boolean;
  ai: boolean;
  modelManagement: boolean;
  civitai: boolean;
  // Standalone server control (keim 2027-01-02): true only
  // in the supervised standalone app; the stop / restart /
  // update buttons next to リロード appear only then.
  serverControl?: boolean;
  // Last supervisor outcome (update / restart), toasted once.
  serverStatus?: { id: string; ok: boolean; message: string } | null;
}

export interface Actions {
  getWordDictionary: {
    request: Record<string, never>;
    response: { dictionary: string };
  };
  getTextSnippets: {
    request: Record<string, never>;
    response: { snippets: string };
  };
  saveTextSnippets: {
    request: { snippets: Array<{ text: string; cat: number }> };
    response: OkResponse;
  };
  getWorkspaceState: {
    request: Record<string, never>;
    response: {
      settings: string;
      // Explicit fresh-install flag from the backend
      // (2027-01-02): false only when settings have never
      // been saved. A missing flag is NOT a fresh install —
      // the client treats it as a load failure so an empty /
      // malformed response can never trigger initialization
      // over existing templates.
      settingsInitialized?: boolean;
      prompt: string;
      // The server's latest save index — the client's initial
      // value at startup (the counter itself is client-managed).
      saveIndex: number;
      downloadedRetentionDays?: number;
      trashRetentionDays?: number;
      promptHistoryCap?: number;
      // Startup retention-sweep counts (keim 2026-12-20):
      // reported once, cleared via ackAutoDeleted after the
      // confirmation popup.
      autoDeleted?: { downloaded: number; trash: number };
      // Deployment capabilities (keim 2027-01-02): the same
      // code runs as the Forge extension and as a standalone
      // app; what differs is configuration. The client greys
      // out generation when the SD API is unreachable and the
      // AI / model-management / Civitai groups when disabled.
      // Absent (old backend) means everything available.
      capabilities?: Capabilities;
    };
  };
  getSdList: {
    request: { kind: "models" | "loras" | "samplers" | "schedulers" };
    response: { ok: boolean; error?: string; entries: unknown[] };
  };
  refreshSdLists: {
    request: Record<string, never>;
    response: { ok: boolean };
  };
  // Standalone stop / restart / update (keim 2027-01-02).
  // Running generation jobs answer needsConfirm first; the
  // client warns and resends with confirmed: true.
  controlServer: {
    request: {
      command: "stop" | "restart" | "update";
      confirmed?: boolean;
    };
    response: {
      ok: boolean;
      needsConfirm?: boolean;
      runningJobs?: number;
      error?: string | null;
    };
  };
  ackAutoDeleted: {
    request: Record<string, never>;
    response: OkResponse;
  };
  setSaveIndex: {
    request: { index: number };
    response: OkResponse;
  };
  saveSettings: {
    request: { settings: string };
    response: OkResponse;
  };
  savePrompt: {
    request: { prompt: string };
    response: OkResponse;
  };
  // Registered color palette (keim 2026-12-31): one shared
  // set of 8 slots shown above every color selector;
  // null = empty slot. Stored on the server.
  getColorPalette: {
    request: Record<string, never>;
    response: { colors: Array<string | null> };
  };
  saveColorPalette: {
    request: { colors: Array<string | null> };
    response: OkResponse;
  };
  // The full job list (no limit): the client builds its local
  // imageInfo from this plus listUploadImages and manages the
  // Editor / Preview / Inpaint selections itself (2026-12-01
  // client-managed selection rework — the server holds no
  // "current image" slots anymore).
  listJobs: {
    request: Record<string, never>;
    response: { jobs: JobView[] };
  };
  // Process pane auto-select: the current layer's PNG goes to
  // the backend, which runs the chosen model locally through
  // the rembg library and returns the grayscale MASK PNG —
  // the pane turns it into the crop selection. error
  // "rembg_unavailable" when rembg is not installed in the
  // WebUI venv (the extension's install.py adds it at WebUI
  // startup).
  removeBackground: {
    request: { imageBase64: string; model: string };
    response: { ok: boolean; error?: string; imageBase64?: string };
  };
  // Process pane focus depth （焦点深度）: the flattened layer
  // stack goes to the backend, which runs Depth Anything V2
  // Small (transformers, in the WebUI venv) and returns the
  // grayscale DEPTH PNG at the input's size. The pane picks a
  // focal depth from it and composites the blur itself.
  // error "depth_unavailable" when transformers/torch cannot
  // be imported in the venv.
  estimateDepth: {
    request: { imageBase64: string };
    response: { ok: boolean; error?: string; imageBase64?: string };
  };
  // Process pane LaMa inpainting （消しゴム）: the layer
  // below the current one goes to the backend as the image
  // and the current layer's alpha as the mask (white =
  // remove); the backend runs simple-lama-inpainting in the
  // aux worker and returns the inpainted image. error
  // "lama_unavailable" when simple-lama-inpainting is not
  // installed in the WebUI venv.
  lamaInpaint: {
    request: { imageBase64: string; maskBase64: string };
    response: { ok: boolean; error?: string; imageBase64?: string };
  };
  // Process pane SD inpainting （インペイント）: the composite
  // of the layers below the current one is the image and the
  // current layer's alpha is the mask; the backend runs one
  // /sdapi/v1/img2img inpaint pass with the given generation
  // parameters and returns the resulting image.
  sdInpaint: {
    request: {
      imageBase64: string;
      maskBase64: string;
      prompt: string;
      negativePrompt: string;
      maskBlur: number;
      invert: number;
      inpaintingFill: number;
      inpaintFullRes: boolean;
      inpaintFullResPadding: number;
      steps: number;
      cfg: number;
      sampler: string;
      scheduler: string;
      checkpoint: string;
      denoisingStrength: number;
      // Client-computed generation size (keim 2026-12-14);
      // absent = the sent image's size.
      genWidth?: number;
      genHeight?: number;
    };
    response: { ok: boolean; error?: string; imageBase64?: string };
  };
  // Anime face detection (imgutils in the aux worker, keim
  // 2026-12-14): normalized boxes the client turns into the
  // mask selection.
  detectFaces: {
    request: { imageBase64: string };
    response: {
      ok: boolean;
      error?: string;
      faces?: {
        x: number;
        y: number;
        w: number;
        h: number;
        confidence: number;
      }[];
    };
  };
  // Fired (fire-and-forget) when the process pane is left: the
  // backend shuts the auxiliary inference worker down so the
  // VRAM its models hold is released before generation runs.
  releaseAuxWorker: {
    request: Record<string, never>;
    response: { ok: boolean; error?: string };
  };
  uploadEditorImage: {
    request: {
      // base64 of at most 25 MB of image bytes is ~35M characters.
      dataBase64: string;
      mimeType: string;
      fileName?: string;
      // Optional client-generated display JPEG (max 1280px),
      // base64. Validated as JPEG when present; a bad one is
      // simply not stored (the original still thumbnails).
      displayDataBase64?: string;
    };
    // The created upload record; adopting it as the img2img
    // source is the client's own local selection.
    response: { ok: boolean; error: string | null; upload: UploadImageView | null };
  };
  listUploadImages: {
    request: Record<string, never>;
    response: { uploads: UploadImageView[] };
  };
  deleteUploadImage: {
    request: { uploadId: number };
    response: { ok: boolean; deleted: number };
  };
  createJob: {
    request: CreateJobRequest;
    response: CreateJobResponse;
  };
  // 画像加工の保存： bake the processing pane's 色調 adjustments
  // into the source image and record the result as a new
  // completed job (which becomes the Editor's image).
  createEditedJob: {
    request: {
      sourceKind: "job" | "upload" | "page";
      jobId?: number | null;
      uploadId?: number | null;
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
      // 描画レイヤー (raw base64 PNG at the source's natural
      // size, transparent background); composited over the
      // tone-adjusted image when present.
      drawing?: string;
      // When true, `drawing` is the complete flattened image
      // (the source image itself is one of the layers): the
      // backend takes it as the result as-is, without applying
      // tone or compositing over the source.
      drawingFull?: boolean;
    };
    response: CreateJobResponse;
  };
  pollGenerationJob: {
    request: { jobId: number };
    response: PollGenerationJobResponse;
  };
  deleteJobs: {
    request: { jobIds: number[] };
    response: { ok: boolean; deleted: number };
  };
  // Archive (keim 2026-12-22): one image = one standalone
  // manga page folder under files/pages/. The server copies
  // the original into the page folder (no upload).
  archiveImage: {
    request: {
      sourceKind: "job" | "upload";
      jobId?: number;
      uploadId?: number;
      index: number;
    };
    response: SaveImageResponse;
  };
  listArchivePages: {
    request: Record<string, never>;
    response: { items: ArchivePageView[] };
  };
  loadArchivePage: {
    request: { id: string };
    response: {
      ok: boolean;
      error?: string;
      document?: unknown;
      composites?: { panelId: string; url: string; version: number }[];
    };
  };
  saveArchivePage: {
    request: {
      document: unknown;
      assets: { panelId: string; layerId: string; dataBase64: string; stampPatternId?: string }[];
      composites?: { panelId: string; dataBase64: string }[];
      thumbBase64?: string;
      displayBase64?: string;
      // Overwrite save (keim 2026-12-27): the archive page
      // folder must already exist; a plain save must not
      // collide with an existing folder.
      overwrite?: boolean;
    };
    response: {
      ok: boolean;
      error?: string;
      docId?: string;
      pageId?: string;
      savedAt?: string;
      copied?: string[];
      uploaded?: string[];
      // Stamp pattern copies materialized into the archive
      // (keim 2026-12-28), so the client document can point
      // at the archive copy right after saving.
      stampFiles?: {
        panelId: string;
        layerId: string;
        // The pattern id before archiving and the separate
        // id assigned to the archive copy (keim 2026-12-28
        // multi-stamp); placement ids are rewritten to it.
        patternId: string;
        newPatternId: string;
        file: string;
        url: string;
      }[];
      missing?: {
        panelId: string;
        layerId: string;
        ref: { kind: string; id: number } | string | null;
      }[];
    };
  };
  deleteArchivePages: {
    request: { ids: string[] };
    response: { ok: boolean; deleted: number };
  };
  recordDownload: {
    request: { sourceKey?: string; fileName?: string; dataBase64?: string };
    response: { ok: boolean; item?: DownloadedFileView };
  };
  listDownloaded: {
    request: { limit?: number };
    response: { items: DownloadedFileView[] };
  };
  deleteDownloaded: {
    request: { ids: number[] };
    response: { ok: boolean; deleted: number };
  };
  listTrash: {
    request: { limit?: number };
    response: { items: TrashItemView[] };
  };
  restoreTrash: {
    request: { ids: number[] };
    response: { ok: boolean; restored: number };
  };
  setRetention: {
    request: { downloadedDays?: number; trashDays?: number };
    response: { ok: boolean; error?: string | null; downloadedDays?: number; trashDays?: number };
  };
  deleteTrash: {
    request: { ids: number[] };
    response: { ok: boolean; deleted: number };
  };
  listPromptHistory: {
    request: Record<string, never>;
    response: { items: PromptHistoryItemView[] };
  };
  deletePromptHistory: {
    request: { ids: number[] };
    response: { ok: boolean; deleted: number };
  };
  setPromptHistoryCap: {
    request: { cap: number };
    response: { ok: boolean; error?: string | null; cap?: number };
  };
  listModelFiles: {
    request: Record<string, never>;
    response: {
      checkpoints: { name: string; size: number }[];
      loras: { name: string; size: number }[];
      hasApiKey: boolean;
      downloads: {
        kind: "checkpoint" | "lora";
        name: string;
        downloaded: number;
        total: number;
        status: "downloading" | "done" | "error";
        error?: string | null;
      }[];
    };
  };
  deleteModelFile: {
    request: { kind: "checkpoint" | "lora"; name: string };
    response: { ok: boolean; error?: string | null };
  };
  setCivitaiApiKey: {
    request: { apiKey: string };
    response: { ok: boolean; hasApiKey: boolean };
  };
  civitaiVersions: {
    request: { url: string };
    response: {
      ok: boolean;
      error?: string | null;
      modelName?: string;
      kind?: "checkpoint" | "lora";
      versions?: {
        id: number;
        name: string;
        createdAt: string;
        fileName: string;
        sizeKB: number;
      }[];
    };
  };
  // Stamp patterns (keim 2026-12-28): white single-color
  // alpha PNGs kept on the server under files/stamps/,
  // with one level of folders (keim 2026-12-29). The
  // bundled defaults are seeded there on first list;
  // uploads add more.
  listStampPatterns: {
    request: Record<string, never>;
    response: { patterns: StampPatternView[]; folders: string[] };
  };
  uploadStampPattern: {
    request: { dataBase64: string; fileName?: string; folder?: string };
    response: {
      ok: boolean;
      error: string | null;
      pattern: StampPatternView | null;
    };
  };
  deleteStampPatterns: {
    request: { ids: string[] };
    response: { ok: boolean; deleted: number };
  };
  moveStampPatterns: {
    request: { ids: string[]; folder: string };
    response: {
      ok: boolean;
      error: string | null;
      moved: number;
      folder: string;
    };
  };
  renameStampFolder: {
    request: { folder: string; newName: string };
    response: { ok: boolean; error: string | null; folder: string };
  };
  // Fonts (keim 2026-12-28): server-kept font files under
  // files/fonts/, managed in the settings フォント tab.
  listFonts: {
    request: Record<string, never>;
    response: { fonts: FontView[] };
  };
  uploadFont: {
    request: { dataBase64: string; fileName?: string };
    response: { ok: boolean; error: string | null; font: FontView | null };
  };
  importFontUrl: {
    request: { url: string };
    response: { ok: boolean; error: string | null; font: FontView | null };
  };
  deleteFont: {
    request: { fileName: string };
    response: { ok: boolean; error: string | null };
  };
  startCivitaiImport: {
    request: { versionId: number };
    response: {
      ok: boolean;
      error?: string | null;
      kind?: string;
      name?: string;
    };
  };
}
