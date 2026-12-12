// Unit tests for the prompt string composition functions
// (src/prompt.ts), introduced with vitest (2026-12-08, keim).
// Randomness is made deterministic by stubbing Math.random
// with an exact sequence per case.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendStyleTemplate,
  applyPromptTemplate,
  choiceSubstitution,
  formatTemplateValue,
  parseTemplateParams,
  parseTemplateParamToken,
  resolveRandomChoices,
  styleSummary,
  substituteTemplateParams,
  templateParamDefaults,
  templateParamKey,
} from "./prompt";

// Feed Math.random an exact sequence; extra calls repeat the
// last value.
function stubRandom(values: number[]) {
  let i = 0;
  vi.spyOn(Math, "random").mockImplementation(
    () => values[Math.min(i++, values.length - 1)]!,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseTemplateParamToken", () => {
  it("parses a slider token", () => {
    expect(parseTemplateParamToken("強度:0:2:0.25:1.5")).toEqual({
      kind: "slider", label: "強度", min: 0, max: 2, step: 0.25, def: 1.5,
    });
  });
  it("clamps a slider default into range", () => {
    expect(parseTemplateParamToken("x:0:10:1:99")).toMatchObject({ def: 10 });
    expect(parseTemplateParamToken("x:0:10:1:-3")).toMatchObject({ def: 0 });
  });
  it("rejects invalid sliders", () => {
    expect(parseTemplateParamToken("x:10:0:1:5")).toBeNull(); // min >= max
    expect(parseTemplateParamToken("x:0:10:0:5")).toBeNull(); // step <= 0
    expect(parseTemplateParamToken(":0:10:1:5")).toBeNull(); // empty label
  });
  it("parses single and multi choice tokens", () => {
    expect(parseTemplateParamToken("smile/angry/sad")).toEqual({
      kind: "choice", key: "smile/angry/sad",
      options: ["smile", "angry", "sad"], multi: false,
    });
    expect(parseTemplateParamToken("hat, ribbon ,bow")).toEqual({
      kind: "choice", key: "hat, ribbon ,bow",
      options: ["hat", "ribbon", "bow"], multi: true,
    });
  });
  it("rejects choice tokens with fewer than two options", () => {
    expect(parseTemplateParamToken("solo/")).toBeNull();
    expect(parseTemplateParamToken("solo,")).toBeNull();
    expect(parseTemplateParamToken("plainword")).toBeNull();
  });
  it("a token with both separators is a single choice ('/' wins)", () => {
    const p = parseTemplateParamToken("a/b,c");
    expect(p).toMatchObject({ kind: "choice", multi: false });
  });
});

describe("parseTemplateParams / templateParamDefaults", () => {
  const tpl = "%prompt%, %強度:0:2:0.5:1%, %a/b%, %a/b%, %c,d%, %prompt%";
  it("collects params in order of first appearance, deduplicated", () => {
    const params = parseTemplateParams(tpl);
    expect(params.map(templateParamKey)).toEqual(["強度", "a/b", "c,d"]);
  });
  it("ignores %prompt% and unknown tokens", () => {
    expect(parseTemplateParams("%prompt% %bogus% text")).toEqual([]);
  });
  it("defaults: slider def, single choice empty, multi choice []", () => {
    expect(templateParamDefaults(tpl)).toEqual({
      "強度": 1, "a/b": "", "c,d": [],
    });
  });
});

describe("formatTemplateValue", () => {
  it("formats to the step's decimal places, shortest form", () => {
    expect(formatTemplateValue(1.2, 0.1)).toBe("1.2");
    expect(formatTemplateValue(1.234, 0.1)).toBe("1.2");
    expect(formatTemplateValue(1.25, 0.25)).toBe("1.25");
    expect(formatTemplateValue(2, 1)).toBe("2");
    expect(formatTemplateValue(-0.5, 0.5)).toBe("-0.5");
  });
});

describe("choiceSubstitution", () => {
  const single = parseTemplateParamToken("smile/angry/sad")!;
  const multi = parseTemplateParamToken("hat,ribbon,bow")!;
  if (single.kind !== "choice" || multi.kind !== "choice") throw new Error("setup");
  it("single: picked option, empty when unpicked or stale", () => {
    expect(choiceSubstitution(single, "angry")).toBe("angry");
    expect(choiceSubstitution(single, "")).toBe("");
    expect(choiceSubstitution(single, "gone")).toBe("");
    expect(choiceSubstitution(single, undefined)).toBe("");
  });
  it("multi: picked options in declaration order, joined ', '", () => {
    expect(choiceSubstitution(multi, ["bow", "hat"])).toBe("hat, bow");
    expect(choiceSubstitution(multi, [])).toBe("");
    expect(choiceSubstitution(multi, "ribbon")).toBe("ribbon");
    expect(choiceSubstitution(multi, ["gone", "bow"])).toBe("bow");
  });
});

describe("applyPromptTemplate", () => {
  it("substitutes %prompt% with the content", () => {
    expect(applyPromptTemplate("base, %prompt%, tail", "my prompt", {}))
      .toBe("base, my prompt, tail");
  });
  it("a template without %prompt% behaves as if '%prompt%\\n' stood at its start", () => {
    expect(applyPromptTemplate("base only", "my prompt", {}))
      .toBe("my prompt\nbase only");
  });
  it("substitutes slider values, clamped and formatted", () => {
    const tpl = "%prompt% %強度:0:2:0.5:1%";
    expect(applyPromptTemplate(tpl, "p", { "強度": 1.5 })).toBe("p 1.5");
    expect(applyPromptTemplate(tpl, "p", { "強度": 99 })).toBe("p 2");
    expect(applyPromptTemplate(tpl, "p", {})).toBe("p 1"); // falls back to def
  });
  it("substitutes choice values (string for single, array for multi)", () => {
    const tpl = "%prompt% %smile/angry% %hat,bow%";
    expect(applyPromptTemplate(tpl, "p", { "smile/angry": "angry", "hat,bow": ["bow", "hat"] }))
      .toBe("p angry hat, bow");
    expect(applyPromptTemplate(tpl, "p", {})).toBe("p  ");
  });
  it("leaves unknown %...% tokens untouched", () => {
    expect(applyPromptTemplate("%prompt% %mystery%", "p", {})).toBe("p %mystery%");
  });
});

describe("resolveRandomChoices", () => {
  it("plain text and unclosed braces pass through", () => {
    stubRandom([0]);
    expect(resolveRandomChoices("no syntax here")).toBe("no syntax here");
    expect(resolveRandomChoices("an {unclosed group")).toBe("an {unclosed group");
    expect(resolveRandomChoices("")).toBe("");
  });
  it("'{a/b/c}' adopts exactly one option, uniformly by Math.random", () => {
    stubRandom([0]);
    expect(resolveRandomChoices("{a/b/c}")).toBe("a");
    stubRandom([0.5]);
    expect(resolveRandomChoices("{a/b/c}")).toBe("b");
    stubRandom([0.999]);
    expect(resolveRandomChoices("{a/b/c}")).toBe("c");
    stubRandom([0.6]);
    expect(resolveRandomChoices("x {a/b} y")).toBe("x b y");
  });
  it("'{a/}' can adopt the empty option", () => {
    stubRandom([0.9]);
    expect(resolveRandomChoices("{a/}")).toBe("");
    stubRandom([0.1]);
    expect(resolveRandomChoices("{a/}")).toBe("a");
  });
  it("'{a,b,c}' adopts each item at 50% and joins with ','", () => {
    stubRandom([0.4, 0.6, 0.1]);
    expect(resolveRandomChoices("{a,b,c}")).toBe("a,c");
    stubRandom([0.9, 0.9, 0.9]);
    expect(resolveRandomChoices("{a,b,c}")).toBe(""); // zero adoptions allowed
    stubRandom([0.1, 0.1]);
    expect(resolveRandomChoices("{a,,b}")).toBe("a,b"); // adopted empties dropped
  });
  it("'{word}' adopts the word at 50%", () => {
    stubRandom([0.49]);
    expect(resolveRandomChoices("{word}")).toBe("word");
    stubRandom([0.5]);
    expect(resolveRandomChoices("{word}")).toBe("");
  });
  it("'/' wins over ',' — the comma stays literal", () => {
    stubRandom([0.9]);
    expect(resolveRandomChoices("{one/two,three}")).toBe("two,three");
    stubRandom([0.1]);
    expect(resolveRandomChoices("{one/two,three}")).toBe("one");
  });
  it("only the innermost group of nested braces resolves", () => {
    stubRandom([0]);
    expect(resolveRandomChoices("{a{b/c}d}")).toBe("{abd}");
  });
  it("multiple groups resolve independently", () => {
    stubRandom([0, 0.9]);
    expect(resolveRandomChoices("{a/b} and {c/d}")).toBe("a and d");
  });
});

describe("styleSummary", () => {
  it("joins the formatted slider values with commas, choices excluded", () => {
    const params = parseTemplateParams("%A:0:2:0.5:1% %B:0:100:10:50% %x/y%");
    expect(styleSummary(params, { A: 1.5, B: 70 })).toBe("1.5,70");
    expect(styleSummary(params, {})).toBe("1,50"); // defs when unset
    expect(styleSummary([], {})).toBe("");
  });
});

describe("appendStyleTemplate", () => {
  it("appends the style template after the base, comma-joined", () => {
    expect(appendStyleTemplate("1girl, solo", "watercolor, soft light"))
      .toBe("1girl, solo, watercolor, soft light");
  });
  it("an empty style template leaves the base untouched", () => {
    expect(appendStyleTemplate("1girl", "")).toBe("1girl");
    expect(appendStyleTemplate("1girl", "  \n ")).toBe("1girl");
    // byte-identical, trailing separators included
    expect(appendStyleTemplate("USER, , ", "")).toBe("USER, , ");
  });
  it("an empty base yields the style template alone", () => {
    expect(appendStyleTemplate("", "watercolor")).toBe("watercolor");
    expect(appendStyleTemplate("", "")).toBe("");
  });
  it("trims both sides before joining", () => {
    expect(appendStyleTemplate(" 1girl\n", "\nwatercolor ")).toBe("1girl, watercolor");
  });
});

describe("substituteTemplateParams", () => {
  it("substitutes slider and choice tokens", () => {
    expect(substituteTemplateParams("oil %強度:0:2:0.5:1% %smile/angry%", { "強度": 1.5, "smile/angry": "angry" }))
      .toBe("oil 1.5 angry");
    expect(substituteTemplateParams("oil %強度:0:2:0.5:1%", {})).toBe("oil 1");
  });
  it("leaves %prompt% and unknown tokens untouched", () => {
    expect(substituteTemplateParams("%prompt% %mystery%", {})).toBe("%prompt% %mystery%");
  });
});
