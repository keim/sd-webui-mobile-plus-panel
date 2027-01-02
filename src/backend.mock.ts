// Mock transport for the temporary Pages preview build.
// build.mjs (MOCK_PAGES=1) bundles THIS module in place of
// backend.ts: every action runs against the in-browser mock
// (mockCore.ts, a port of mock/server.mjs); the sdapi list
// actions return the mock's fixtures in sdapi's native
// shapes, so api.ts's mapping code runs unchanged. IS_MOCK_BUILD is
// what puts the "mock environment" label on screen.

import { callMockAction } from "./mockCore";

export const IS_MOCK_BUILD = true;

export const MOCK_BADGE_LABEL: string | null =
  "モック環境（UI確認用・実生成しません）";

export async function callAction(
  action: string,
  args: unknown,
  _timeoutMs?: number,
): Promise<unknown> {
  return callMockAction(action, args);
}

export async function callActionWithUploadProgress(
  action: string,
  args: unknown,
  onProgress: (fraction: number) => void,
): Promise<unknown> {
  onProgress(0.5);
  const res = await callMockAction(action, args);
  onProgress(1);
  return res;
}

