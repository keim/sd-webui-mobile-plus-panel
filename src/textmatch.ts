// Prompt text matching: word-at-cursor detection and the
// flexible search regex used by word operations. Extracted
// verbatim from App.tsx (phase 5 of the pure-function
// extraction, keim 2026-12-21); no logic changes.

// --- Word prediction (port of SD WebUI Mobile Plus CandidateOperations) ---
// dictionary[word][contextWord] = score (symmetric co-occurrence), plus
// the special "__first__" key holding scores for prompt-leading words.
export type WordDictionary = Record<string, Record<string, number>>;
export type Candidate = {
  word: string;
  score: number;
  tagDict?: boolean;
  via?: string;
  // Registered snippet (keim 2026-12-20): shown ahead of the
  // prediction candidates with a light-gray background.
  snippet?: boolean;
};

// Port of UIController._matchWordAtPosition: finds the word token at
// `position` in `text`; directionFlag -1 searches backwards (the token
// ending at or before the position).
export function matchWordAtPosition(
  text: string,
  position: number,
  directionFlag = 0,
): { start: number; end: number } | null {
  const re = /[^\s,():{}\[\]<>\/]+|:\s*[\d.]+/g;
  let prevStart = 0;
  let prevEnd = 0;
  const pos = Math.max(0, Math.min(position + directionFlag, text.length));
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (pos <= end) {
      if (start <= pos) return { start, end };
      if (directionFlag < 0) return { start: prevStart, end: prevEnd };
      if (directionFlag > 0) return { start, end };
      return null;
    }
    prevStart = start;
    prevEnd = end;
  }
  return directionFlag < 0 ? { start: prevStart, end: prevEnd } : null;
}

// --- Text snippets (port of SD WebUI Mobile Plus TextSelector) ---
// Flexible prompt matching: separator spelling (commas / whitespace)
// is normalized away, and a ":n" emphasis weight inside the snippet
// matches whether the prompt carries it or not. Ports of
// TextSelector._escapeRegExp / _buildFlexibleSearchPattern /
// _buildPromptTextRegex / _findPromptTextMatch.
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildFlexibleSearchPattern(text: string): string {
  return text
    .split(/(__SSPP_OPTIONAL_EMPHASIS__|[,\s]+)/)
    .filter((part) => part !== "")
    .map((part) => {
      if (part === "__SSPP_OPTIONAL_EMPHASIS__") return "(?:\\s*:\\s*[\\d.]+)?";
      return /[ ,\s]+/.test(part) ? "[,\\s]+" : escapeRegExp(part);
    })
    .join("");
}

export function buildPromptTextRegex(text: string): RegExp | null {
  const trimmedText = (text || "").trim();
  if (trimmedText === "") return null;
  const pattern = buildFlexibleSearchPattern(
    trimmedText.replace(/:\s*[\d.]+(?=\s*[)>])/g, "__SSPP_OPTIONAL_EMPHASIS__"),
  );
  return new RegExp(pattern);
}

export function findPromptTextMatch(
  promptValue: string,
  text: string,
): RegExpExecArray | null {
  const searchPattern = buildPromptTextRegex(text);
  if (!searchPattern) return null;
  return searchPattern.exec(promptValue);
}
