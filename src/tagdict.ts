// Tag dictionary (bundled Danbooru Lite dictionary, see
// src/dict/tag-dict-data.ts): prefix search over tag names,
// aliases and Japanese search terms.
//
// Index design (keim 2026-12-05): surfaces (tag names +
// aliases, resp. Japanese terms) are bucketed by their first
// two normalized characters; each bucket stays in global
// post-count rank order (the data blob's row order), so a
// bucket scan with early exit yields the exact top-K prefix
// matches by rank. Normalization: lowercase, "_" treated as
// a space (Anima supplementary tags are space-spelled).

export interface TagDictIndex {
  names: string[];
  en: Map<string, { s: string[]; t: number[] }>;
  jp: Map<string, { s: string[]; t: number[] }>;
  seen: Uint32Array;
  stamp: number;
}

const norm = (s: string): string => s.toLowerCase().replace(/_/g, " ");
const JP_RE = /[぀-ヿ一-鿿]/;

function pushSurface(
  map: Map<string, { s: string[]; t: number[] }>,
  surface: string,
  tagIdx: number,
): void {
  if (surface === "") return;
  const key = surface.slice(0, 2);
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { s: [], t: [] };
    map.set(key, bucket);
  }
  bucket.s.push(surface);
  bucket.t.push(tagIdx);
}

let cached: Promise<TagDictIndex> | null = null;

export function loadTagDict(): Promise<TagDictIndex> {
  if (!cached) {
    cached = import("./dict/tag-dict-data").then((data) => {
      const names = data.NAMES.split("\n");
      const aliasLines = data.ALIASES.split("\n");
      const jpLines = data.JPLINES.split("\n");
      const en = new Map<string, { s: string[]; t: number[] }>();
      const jp = new Map<string, { s: string[]; t: number[] }>();
      for (let i = 0; i < names.length; i++) {
        pushSurface(en, norm(names[i] ?? ""), i);
        const aliases = aliasLines[i] ?? "";
        if (aliases) {
          for (const a of aliases.split(",")) pushSurface(en, norm(a.trim()), i);
        }
        const terms = jpLines[i] ?? "";
        if (terms) {
          for (const t of terms.split(",")) {
            pushSurface(jp, t.trim().toLowerCase(), i);
          }
        }
      }
      return {
        names,
        en,
        jp,
        seen: new Uint32Array(names.length),
        stamp: 0,
      } as TagDictIndex;
    });
  }
  return cached;
}

// Up to `limit` canonical tag names whose name / alias (or,
// for a Japanese query, Japanese search term) starts with
// the query, in rank order. `exclude` holds lowercase words
// already shown (history candidates); a tag equal to the
// query itself is not offered.
export interface TagHit {
  name: string;
  // The surface that matched (normalized: lowercase, "_"
  // as a space). Equals the normalized tag name itself
  // for a name hit; an alias / Japanese term otherwise.
  via: string;
}

export function searchTagDict(
  idx: TagDictIndex,
  rawQuery: string,
  limit: number,
  exclude: Set<string>,
): TagHit[] {
  if (limit <= 0) return [];
  const q = norm(rawQuery);
  const isJp = JP_RE.test(rawQuery);
  const out: TagHit[] = [];
  idx.stamp += 1;
  const stamp = idx.stamp;
  const consider = (tagIdx: number, via: string): boolean => {
    if (idx.seen[tagIdx] === stamp) return false;
    idx.seen[tagIdx] = stamp;
    const name = idx.names[tagIdx] ?? "";
    if (name === "") return false;
    if (exclude.has(name.toLowerCase())) return false;
    if (q !== "" && norm(name) === q) return false;
    out.push({ name, via });
    return out.length >= limit;
  };
  if (q === "") {
    // No partial word: the global top ranks.
    for (let i = 0; i < idx.names.length; i++) {
      if (consider(i, norm(idx.names[i] ?? ""))) break;
    }
    return out;
  }
  const map = isJp ? idx.jp : idx.en;
  if (q.length === 1) {
    // Merge every bucket under this first character, in
    // rank (tag index) order.
    const hits: { owner: number; surface: string }[] = [];
    for (const [key, bucket] of map) {
      if (!key.startsWith(q)) continue;
      for (let j = 0; j < bucket.s.length; j++) {
        const surface = bucket.s[j] ?? "";
        const owner = bucket.t[j];
        if (owner !== undefined && surface.startsWith(q)) {
          hits.push({ owner, surface });
        }
      }
    }
    hits.sort((a, b) => a.owner - b.owner);
    for (const hit of hits) {
      if (consider(hit.owner, hit.surface)) break;
    }
    return out;
  }
  const bucket = map.get(q.slice(0, 2));
  if (bucket) {
    for (let j = 0; j < bucket.s.length; j++) {
      const surface = bucket.s[j] ?? "";
      const owner = bucket.t[j];
      if (
        owner !== undefined &&
        surface.startsWith(q) &&
        consider(owner, surface)
      ) {
        break;
      }
    }
  }
  return out;
}
