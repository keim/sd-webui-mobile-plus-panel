// Unit tests for prompt text matching (src/textmatch.ts),
// added with the phase-5 extraction from App.tsx
// (keim 2026-12-21).
import { describe, expect, it } from "vitest";
import {
  escapeRegExp,
  findPromptTextMatch,
  matchWordAtPosition,
} from "./textmatch";

describe("matchWordAtPosition", () => {
  it("finds the token at the cursor", () => {
    expect(matchWordAtPosition("1girl, solo, smile", 8)).toEqual({
      start: 7, end: 11,
    });
  });
  it("treats brackets and weight as delimiters/tokens", () => {
    const text = "(smile:1.2), solo";
    expect(matchWordAtPosition(text, 3)).toEqual({ start: 1, end: 6 });
  });
  it("directionFlag -1 finds the previous token", () => {
    const m = matchWordAtPosition("1girl, solo", 7, -1);
    expect(m).toEqual({ start: 0, end: 5 });
  });
});

describe("findPromptTextMatch", () => {
  it("matches across separator spelling differences", () => {
    const m = findPromptTextMatch("1girl solo,smile", "1girl, solo");
    expect(m?.[0]).toBe("1girl solo");
  });
  it("emphasis weight in the snippet is optional in the prompt", () => {
    expect(findPromptTextMatch("(smile), solo", "(smile:1.2)")).not.toBeNull();
    expect(findPromptTextMatch("(smile:1.5), solo", "(smile:1.2)")).not.toBeNull();
  });
  it("returns null when absent or empty", () => {
    expect(findPromptTextMatch("1girl, solo", "beach")).toBeNull();
    expect(findPromptTextMatch("1girl, solo", "  ")).toBeNull();
  });
  it("escapeRegExp escapes regex metacharacters", () => {
    expect(escapeRegExp("a.b(c)")).toBe("a\\.b\\(c\\)");
  });
});
