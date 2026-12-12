// Prompt string composition: template token substitution
// and random-choice resolution. Pure functions, split
// out of App.tsx (2026-12-08, keim) so vitest can cover
// them directly — see src/prompt.test.ts.

// --- Per-model positive prompt templates (2026-11-23) ---
// Each template holds a positive prompt template; the final
// positive prompt is the template with its %...% tokens replaced:
//   %prompt%                  -> the prompt area's text, as-is.
//                                When the template has no %prompt%
//                                token, one is treated as standing
//                                at the start, followed by a
//                                newline (2026-11-26).
//   %label:min:max:step:def%  -> a numeric parameter; one slider
//                                per parameter appears in the
//                                style （調整） popup, and the
//                                token is replaced by its value
//   %abc/def/ghi%             -> a single-choice parameter
//                                (2026-11-26): option buttons in
//                                the style popup; the picked
//                                option is substituted, or
//                                nothing when none is picked
//   %abc,def,ghi%             -> a multi-choice parameter: any
//                                number of options may be picked,
//                                substituted comma-separated in
//                                declaration order
// Any other %...% token is left in the text untouched.
export type TemplateParam =
  | { kind: "slider"; label: string; min: number; max: number; step: number; def: number }
  | { kind: "choice"; key: string; options: string[]; multi: boolean };

// A parameter's current value: a number for sliders, the picked
// option ("" = none) for single choices, the picked options for
// multi choices.
export type TemplateValue = number | string | string[];

const TEMPLATE_PARAM_RE =
  /^([^:]+):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)$/;

export function parseTemplateParamToken(token: string): TemplateParam | null {
  const m = TEMPLATE_PARAM_RE.exec(token);
  if (m) {
    const label = m[1]!.trim();
    const min = Number(m[2]);
    const max = Number(m[3]);
    const step = Number(m[4]);
    const def = Number(m[5]);
    if (!label || !(min < max) || !(step > 0)) return null;
    return {
      kind: "slider",
      label, min, max, step,
      def: Math.min(max, Math.max(min, def)),
    };
  }
  const trimmed = token.trim();
  if (trimmed.includes("/")) {
    const options = trimmed.split("/").map((o) => o.trim()).filter((o) => o.length > 0);
    if (options.length >= 2) {
      return { kind: "choice", key: trimmed, options, multi: false };
    }
    return null;
  }
  if (trimmed.includes(",")) {
    const options = trimmed.split(",").map((o) => o.trim()).filter((o) => o.length > 0);
    if (options.length >= 2) {
      return { kind: "choice", key: trimmed, options, multi: true };
    }
    return null;
  }
  return null;
}

export function templateParamKey(p: TemplateParam): string {
  return p.kind === "slider" ? p.label : p.key;
}

// The template's parameters, in order of first appearance,
// deduplicated by label (sliders) or token text (choices).
export function parseTemplateParams(template: string): TemplateParam[] {
  const out: TemplateParam[] = [];
  const seen = new Set<string>();
  for (const match of template.matchAll(/%([^%]+)%/g)) {
    const p = parseTemplateParamToken(match[1]!);
    if (p && !seen.has(templateParamKey(p))) {
      seen.add(templateParamKey(p));
      out.push(p);
    }
  }
  return out;
}

// The default value of every parameter in a template: a slider's
// def from the token syntax; choices start unselected.
export function templateParamDefaults(
  template: string,
): Record<string, TemplateValue> {
  const out: Record<string, TemplateValue> = {};
  for (const p of parseTemplateParams(template)) {
    out[templateParamKey(p)] =
      p.kind === "slider" ? p.def : p.multi ? [] : "";
  }
  return out;
}

// Value formatting for substitution and slider displays: rounded
// to the step's decimal places, shortest form (1.20 -> "1.2",
// 1 -> "1").
export function formatTemplateValue(v: number, step: number): string {
  const stepText = String(step);
  const decimals = stepText.includes(".")
    ? stepText.split(".")[1]!.length
    : 0;
  return String(parseFloat(v.toFixed(Math.min(decimals, 10))));
}

// The substitution text of a choice parameter: the picked
// option for single choice ("" when none or when the stored pick
// is no longer among the options); for multi choice, the picked
// options in declaration order, joined with ", ".
export function choiceSubstitution(
  p: Extract<TemplateParam, { kind: "choice" }>,
  v: TemplateValue | undefined,
): string {
  if (p.multi) {
    const picked = Array.isArray(v)
      ? v
      : typeof v === "string" && v
        ? [v]
        : [];
    const set = new Set(picked);
    return p.options.filter((o) => set.has(o)).join(", ");
  }
  return typeof v === "string" && p.options.includes(v) ? v : "";
}

// Substitute only the parameter tokens (%label:min:max:step:def%
// sliders and %a/b% / %a,b% choices) in a text, leaving every
// other %...% token — %prompt% included — untouched. Used for
// the art-style template and the inpaint prompt, where %...%
// parameters are valid but there is no %prompt% content slot
// (keim 2026-12-12).
export function substituteTemplateParams(
  text: string,
  values: Record<string, TemplateValue>,
): string {
  return text.replace(/%([^%]+)%/g, (whole, token: string) => {
    const p = parseTemplateParamToken(token);
    if (!p) return whole;
    if (p.kind === "choice") return choiceSubstitution(p, values[p.key]);
    const raw = values[p.label];
    const v = typeof raw === "number" ? raw : p.def;
    const clamped = Math.min(p.max, Math.max(p.min, v));
    return formatTemplateValue(clamped, p.step);
  });
}

export function applyPromptTemplate(
  template: string,
  content: string,
  values: Record<string, TemplateValue>,
): string {
  // A template without %prompt% is treated as if "%prompt%" and
  // a newline stood at its start (2026-11-26).
  const effective = template.includes("%prompt%")
    ? template
    : `%prompt%\n${template}`;
  return effective.replace(/%([^%]+)%/g, (whole, token: string) => {
    if (token === "prompt") return content;
    const p = parseTemplateParamToken(token);
    if (!p) return whole;
    if (p.kind === "choice") return choiceSubstitution(p, values[p.key]);
    const raw = values[p.label];
    const v = typeof raw === "number" ? raw : p.def;
    const clamped = Math.min(p.max, Math.max(p.min, v));
    return formatTemplateValue(clamped, p.step);
  });
}

// The art-style prompt template （画風プロンプトテンプレート,
// keim 2026-12-12): plain text composed AFTER the positive
// prompt — after the positive template's result for txt2img /
// img2img, and after the inpaint prompt itself for inpaint
// (where the positive template is not used). Joined with
// ", " when both sides are non-empty; an empty style template
// leaves the base untouched. Parameter tokens in the style
// template are substituted by the caller beforehand
// (substituteTemplateParams).
export function appendStyleTemplate(base: string, style: string): string {
  if (style.trim() === "") return base;
  if (base.trim() === "") return style.trim();
  return `${base.trim()}, ${style.trim()}`;
}

// Random choice syntax in the positive prompt, resolved
// client-side at send time (keim 2026-12-05): "{a/b/c}"
// adopts one of the "/"-separated options uniformly at
// random; "{a,b,c}" adopts each ","-separated item with
// 50% probability and joins the adopted ones with ","
// (zero adoptions possible); "{word}" adopts the word
// with 50% probability. When both separators appear, "/"
// wins and "," is literal text. Empty options are allowed
// ("{a/}" can adopt nothing). The editor text keeps the
// syntax; only the payload prompt is resolved.
export function resolveRandomChoices(text: string): string {
  return text.replace(/\{([^{}]*)\}/g, (_whole, inner: string) => {
    if (inner.includes("/")) {
      const options = inner.split("/");
      return options[Math.floor(Math.random() * options.length)] ?? "";
    }
    if (inner.includes(",")) {
      return inner
        .split(",")
        .filter(() => Math.random() < 0.5)
        .filter((item) => item.trim() !== "")
        .join(",");
    }
    return Math.random() < 0.5 ? inner : "";
  });
}

// The style cell's summary text: the slider values only,
// formatted and joined with commas (2026-11-27 — picked
// choice texts are not composed into the label).
export function styleSummary(
  params: TemplateParam[],
  values: Record<string, TemplateValue>,
): string {
  const parts: string[] = [];
  for (const p of params) {
    if (p.kind === "slider") {
      const raw = values[p.label];
      parts.push(
        formatTemplateValue(typeof raw === "number" ? raw : p.def, p.step),
      );
    }
  }
  return parts.join(",");
}
