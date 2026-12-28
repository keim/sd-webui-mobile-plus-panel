// Installed-font registry (keim 2026-12-28): font files
// live on the server under files/fonts/ and are managed
// from the settings フォント tab. This module registers
// them with the FontFace API so canvas text rendering
// (params.fontFamily = family name) and the settings list
// (name shown in its own font) use the real glyphs.
// Loading is awaited through document.fonts.load so a
// bitmap rendered right after registration is not baked
// with the fallback font.
import { api } from "./api";
import type { FontView } from "./types";

const registered = new Map<string, string>(); // family -> url
let cache: Promise<FontView[]> | null = null;

export async function registerFonts(fonts: FontView[]): Promise<void> {
  const loads: Promise<unknown>[] = [];
  for (const font of fonts) {
    if (registered.get(font.name) !== font.fontUrl) {
      registered.set(font.name, font.fontUrl);
      try {
        const face = new FontFace(font.name, `url(${font.fontUrl})`);
        (document.fonts as FontFaceSet & { add(f: FontFace): void }).add(face);
        loads.push(face.load().catch(() => {}));
      } catch {
        // FontFace unsupported / bad URL: fallback font.
      }
    }
    loads.push(
      document.fonts.load(`32px "${font.name}"`).catch(() => {}),
    );
  }
  await Promise.all(loads);
}

// Fetch + register the installed fonts (cached; pass
// force after install/uninstall).
export function loadInstalledFonts(force = false): Promise<FontView[]> {
  if (!cache || force) {
    cache = api
      .listFonts({})
      .then(async (r) => {
        await registerFonts(r.fonts);
        return r.fonts;
      })
      .catch(() => [] as FontView[]);
  }
  return cache;
}
