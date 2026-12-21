// Job status labels and date/time formatting. Extracted
// verbatim from App.tsx (phase 4 of the pure-function
// extraction, keim 2026-12-21); no logic changes.
import type { ApiResponse } from "./api";

export type Job = ApiResponse<"listJobs">["jobs"][number];

export const MONO = "font-mono tabular-nums";

export function isActive(job: Job): boolean {
  return job.status === "queued" || job.status === "running";
}

export const PHASE_LABELS: Record<string, string> = {
  agent_starting: "エージェント起動中",
  connecting: "接続中",
  preparing: "準備中",
  generating: "画像生成中",
  saving: "保存中",
};

export function phaseLabel(job: Job): string | null {
  if (job.phase == null) return null;
  return PHASE_LABELS[job.phase] ?? null;
}

export function phaseSince(job: Job): string {
  return job.phaseUpdatedAt ?? job.createdAt;
}

export function statusLabel(job: Job): string {
  switch (job.status) {
    case "queued":
      return "キュー待ち";
    case "running":
      return "生成中";
    case "completed":
      return "完了";
    case "failed": {
      const p = phaseLabel(job);
      return p ? `失敗（${p}）` : "失敗";
    }
  }
}

// Short phase names for the generate button's status label (the
// history rows keep the long PHASE_LABELS wording).
// The generate button's own phase wording (keim
// 2026-12-09): shorter than PHASE_LABELS, which the file
// list rows keep.
export const BUTTON_PHASE_LABELS: Record<string, string> = {
  agent_starting: "起動中",
  connecting: "接続中",
  preparing: "準備中",
  generating: "生成中",
  saving: "保存中",
};

export const PHASE_SHORT: Record<string, string> = {
  agent_starting: "起動",
  connecting: "接続",
  preparing: "準備",
  generating: "生成",
  saving: "保存",
};

export function fmtElapsed(fromIso: string, now: number): string {
  const sec = Math.max(0, Math.floor((now - new Date(fromIso).getTime()) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

export function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Display text for a job record's model field: records carry
// the generation template's title, shown as-is.
export function modelLabel(key: string | null): string {
  return key ?? "";
}
