// Plain fetch client for the workbench backend.
//
// (2026-11-27: the Space actions protocol was retired. Each
// action is a POST to `./api/<action>` with the args as the
// JSON body; the result is the JSON response body itself, and
// a failure is a non-2xx status with `{"error": "<message>"}`
// — surfaced here as a thrown Error with that message, exactly
// as the old client behaved. Types come straight from
// `./types` — no codegen, no runtime schema.)

import type { Actions, UploadImageView } from "./types";
import {
  callAction,
  callActionWithUploadProgress,
} from "./backend";

export { IS_MOCK_BUILD, MOCK_BADGE_LABEL } from "./backend";

export type ApiRequest<A extends keyof Actions> = Actions[A]["request"];
export type ApiResponse<A extends keyof Actions> = Actions[A]["response"];

// Per-action fetch timeouts (ms). The AI actions move
// multi-hundred-KB payloads over whatever route the phone
// has to the WebUI host; without a timeout a stalled route
// leaves the pane's processing overlay up forever. 30 s is
// generous against the measured backend times (depth
// estimation: ~8 s cold including the model load, ~0.1 s
// warm) while still failing visibly instead of hanging.
const ACTION_TIMEOUTS: Record<string, number> = {
  estimateDepth: 30_000,
  removeBackground: 30_000,
  // LaMa's first call can include the ~200 MB model
  // download; warm calls take seconds on the GPU.
  lamaInpaint: 120_000,
  // SD inpainting runs a full generation pass; allow for
  // slow first runs (checkpoint switch) on the instance.
  sdInpaint: 300_000,
  // Civitai import downloads whole model files (GBs).
};

async function call(action: string, args: unknown): Promise<unknown> {
  return callAction(action, args, ACTION_TIMEOUTS[action]);
}

// Upload with byte progress for the upload list's per-item
// progress display (keim 2026-12-14).
export async function uploadEditorImageWithProgress(
  args: ApiRequest<"uploadEditorImage">,
  onProgress: (fraction: number) => void,
): Promise<ApiResponse<"uploadEditorImage">> {
  return (await callActionWithUploadProgress(
    "uploadEditorImage",
    args,
    onProgress,
  )) as ApiResponse<"uploadEditorImage">;
}

type Api = {
  [K in keyof Actions]: (
    args: Actions[K]["request"],
  ) => Promise<Actions[K]["response"]>;
};

export const api: Api = new Proxy(
  {},
  {
    get: (_target, prop) => {
      if (typeof prop !== "string") return undefined;
      return (args: unknown) => call(prop, args);
    },
  },
) as Api;

// --- sdapi list reads via the backend (2027-01-02) ---------------
// These used to be direct same-origin fetches (../sdapi/v1/...),
// which only work inside the Forge extension. The standalone
// app has no ../sdapi and its SD API may be a remote illu, so
// the lists go through the backend actions in both modes (one
// code path). name is the canonical model_name, stem the bare
// file stem that saved templates may still carry.

export interface SdModelEntry {
  name: string;
  stem: string;
}

export async function fetchSdModels(): Promise<SdModelEntry[]> {
  const res = await api.getSdList({ kind: "models" });
  if (!res.ok) throw new Error(res.error ?? "sdapi unreachable");
  const entries = res.entries as {
    model_name?: string;
    filename?: string;
  }[];
  const models: SdModelEntry[] = [];
  for (const entry of entries) {
    const name = entry.model_name || "";
    if (!name) continue;
    let stem = "";
    const filename = entry.filename || "";
    if (filename) {
      const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
      stem = base.includes(".")
        ? base.slice(0, base.lastIndexOf("."))
        : base;
    }
    models.push({ name, stem: stem || name });
  }
  return models;
}

async function fetchSdNames(
  kind: "loras" | "samplers" | "schedulers",
): Promise<string[]> {
  const res = await api.getSdList({ kind });
  if (!res.ok) throw new Error(res.error ?? "sdapi unreachable");
  const entries = res.entries as { name?: string }[];
  return entries
    .map((e) => e.name)
    .filter((n): n is string => !!n);
}

export async function fetchSdLoras(): Promise<string[]> {
  return fetchSdNames("loras");
}

// Ask the SD API to rescan checkpoint / LoRA folders after a
// model-tab download or deletion (keim 2026-12-18), so the
// template model select and the snippet LoRA tab see the
// change without a restart.
export async function refreshSdLists(): Promise<void> {
  await api.refreshSdLists({}).catch(() => {});
}

export async function fetchSdSamplerLists(): Promise<{
  samplers: string[];
  schedulers: string[];
}> {
  const [samplers, schedulers] = await Promise.all([
    fetchSdNames("samplers"),
    fetchSdNames("schedulers"),
  ]);
  return { samplers, schedulers };
}

// --- Base64 helpers (formerly the Space SDK's) -------------------
// The obvious one-liner — btoa(String.fromCharCode(...bytes)) —
// passes every byte as a separate argument and throws RangeError
// on multi-megabyte payloads, the size class of every phone
// photo. Encode in bounded 32 KB chunks instead (the native
// Uint8Array.prototype.toBase64 is used when present).

export function bytesToBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & {
    toBase64?: () => string;
  };
  if (typeof native.toBase64 === "function") {
    return native.toBase64();
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(
      null,
      chunk as unknown as number[],
    );
  }
  return btoa(binary);
}

export async function fileToBase64(
  file: File | Blob,
): Promise<{ dataBase64: string; mimeType: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return {
    dataBase64: bytesToBase64(bytes),
    mimeType: file.type || "application/octet-stream",
  };
}

// Display JPEG for an upload-library record (max 1280px),
// generated client-side; null when it cannot be made.
export async function fileToDisplayJpegBase64(
  file: File | Blob,
): Promise<string | null> {
  try {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
        const el = new Image();
        el.onload = () => resolveImg(el);
        el.onerror = () => rejectImg(new Error("image decode failed"));
        el.src = url;
      });
      const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
      if (longEdge === 0) return null;
      const scale = Math.min(1, 1280 / longEdge);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const cx = canvas.getContext("2d");
      if (!cx) return null;
      cx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolveBlob) =>
        canvas.toBlob(resolveBlob, "image/jpeg", 0.85),
      );
      if (!blob) return null;
      return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

// Upload-library registration for every file entry point
// (keim 2027-01-02): manga-pane and image-layer uploads go
// through the upload list first, exactly like the Editor /
// list uploads, and the placed layer then references that
// record. PNG / JPEG keep their original bytes (infotext
// included); any other decodable image is re-encoded to PNG
// so the library's PNG/JPEG rule does not narrow what the
// accept-less file browser can place. Throws with a
// user-facing message on failure; nothing is placed then.
export async function uploadFileToLibrary(
  file: File,
): Promise<UploadImageView> {
  let blob: Blob = file;
  let fileName = file.name || "画像";
  if (file.type !== "image/png" && file.type !== "image/jpeg") {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
        const el = new Image();
        el.onload = () => resolveImg(el);
        el.onerror = () => rejectImg(new Error("decode"));
        el.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const cx = canvas.getContext("2d");
      if (!cx || canvas.width === 0 || canvas.height === 0) {
        throw new Error("decode");
      }
      cx.drawImage(img, 0, 0);
      const png = await new Promise<Blob | null>((resolveBlob) =>
        canvas.toBlob(resolveBlob, "image/png"),
      );
      if (!png) throw new Error("decode");
      blob = png;
      fileName = fileName.replace(/\.[^.]*$/, "") + ".png";
    } catch {
      throw new Error("対応形式は PNG / JPEG のみです。");
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (blob.size > 25 * 1024 * 1024) {
    throw new Error("画像サイズは 25MB 以下にしてください。");
  }
  const { dataBase64, mimeType } = await fileToBase64(blob);
  const displayDataBase64 = await fileToDisplayJpegBase64(blob);
  const res = await api.uploadEditorImage({
    dataBase64,
    mimeType: blob.type || mimeType,
    fileName,
    ...(displayDataBase64 != null ? { displayDataBase64 } : {}),
  });
  if (!res.ok || !res.upload) {
    throw new Error(res.error ?? "アップロードできませんでした。");
  }
  return res.upload;
}
