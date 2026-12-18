// Transport seam between the workbench UI and its backend.
//
// The standard build talks to the Forge extension backend over
// fetch: actions are POSTs to `./api/<action>` and the sdapi
// lists are GETs on the same origin. The temporary Pages
// preview build (build.mjs with MOCK_PAGES=1) swaps THIS module
// for backend.mock.ts at bundle time, so the whole UI runs
// against an in-browser mock and needs no server at all. Only
// api.ts imports this module; IS_MOCK_BUILD lets the UI label
// the mock build on screen so it is never mistaken for the
// real environment.

export const IS_MOCK_BUILD = false;

// On-screen label identifying the mock build (null in the real
// build, so neither the label nor its text ships in the
// standard bundle).
export const MOCK_BADGE_LABEL: string | null = null;

export async function callAction(
  action: string,
  args: unknown,
  timeoutMs?: number,
): Promise<unknown> {
  // Optional per-action timeout (api.ts sets one for the
  // long-running AI actions): abort the fetch and surface a
  // plain "timeout" error so the UI can say so, instead of
  // leaving the user staring at a spinner forever.
  const controller =
    timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  let res: Response;
  try {
    res = await fetch(`./api/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args ?? {}),
      signal: controller?.signal,
    });
  } catch (e) {
    if (controller && (e as { name?: string })?.name === "AbortError") {
      throw new Error("timeout");
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Non-JSON body: only the status matters below.
  }
  if (!res.ok) {
    const message =
      (body as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body;
}

// Same action POST via XMLHttpRequest so upload progress
// (bytes sent / total) can be reported (keim 2026-12-14:
// per-item progress in the upload list).
export function callActionWithUploadProgress(
  action: string,
  args: unknown,
  onProgress: (fraction: number) => void,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `./api/${action}`);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        onProgress(Math.min(1, e.loaded / e.total));
      }
    };
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // Non-JSON body: only the status matters below.
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(
          new Error(
            (body as { error?: string } | null)?.error ??
              `HTTP ${xhr.status}`,
          ),
        );
        return;
      }
      resolve(body);
    };
    xhr.onerror = () => reject(new Error("network error"));
    xhr.send(JSON.stringify(args ?? {}));
  });
}

export async function fetchJson(path: string): Promise<unknown> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

export async function postJson(path: string): Promise<unknown> {
  const res = await fetch(path, { method: "POST" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json().catch(() => null);
}
