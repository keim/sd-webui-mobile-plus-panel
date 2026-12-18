// Plain fetch client for the workbench backend.
//
// (2026-11-27: the Space actions protocol was retired. Each
// action is a POST to `./api/<action>` with the args as the
// JSON body; the result is the JSON response body itself, and
// a failure is a non-2xx status with `{"error": "<message>"}`
// — surfaced here as a thrown Error with that message, exactly
// as the old client behaved. Types come straight from
// `./types` — no codegen, no runtime schema.)

import type { Actions } from "./types";
import {
  callAction,
  callActionWithUploadProgress,
  fetchJson,
  postJson,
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

// --- Direct sdapi reads (2026-11-27) ------------------------------
// The workbench page is served by the WebUI itself, so the
// read-only sdapi lists are fetched directly from the same
// origin instead of through the backend: the model list for
// the template pane's dropdown, and the sampler / scheduler
// name lists for the Parameter pane's selects. The mapping
// mirrors what the removed backend actions returned: name is
// the canonical model_name, stem the bare file stem that saved
// templates may still carry.

export interface SdModelEntry {
  name: string;
  stem: string;
}

export async function fetchSdModels(): Promise<SdModelEntry[]> {
  const entries = (await fetchJson("../sdapi/v1/sd-models")) as {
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

async function fetchSdNames(path: string): Promise<string[]> {
  const entries = (await fetchJson(path)) as { name?: string }[];
  return entries
    .map((e) => e.name)
    .filter((n): n is string => !!n);
}

export async function fetchSdLoras(): Promise<string[]> {
  return fetchSdNames("../sdapi/v1/loras");
}

// Ask the WebUI to rescan checkpoint / LoRA folders after a
// model-tab download or deletion (keim 2026-12-18), so the
// template model select and the snippet LoRA tab see the
// change without a WebUI restart. Relative paths, like the
// other sdapi reads, for subdirectory deployments.
export async function refreshSdLists(): Promise<void> {
  await Promise.allSettled([
    postJson("../sdapi/v1/refresh-checkpoints"),
    postJson("../sdapi/v1/refresh-loras"),
  ]);
}

export async function fetchSdSamplerLists(): Promise<{
  samplers: string[];
  schedulers: string[];
}> {
  const [samplers, schedulers] = await Promise.all([
    fetchSdNames("../sdapi/v1/samplers"),
    fetchSdNames("../sdapi/v1/schedulers"),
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
