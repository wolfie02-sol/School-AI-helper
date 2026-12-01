import type { SourcePassage } from "../engine/types.js";

export type Passage = SourcePassage & { versionId: string };

export interface RetrievalScope {
  /** Date at which a non-catalog policy must be in effect (start of the term in question). */
  asOf: string;
  /** Catalog years that apply (student's catalog year, or years named in the question). */
  catalogYears: number[];
}

/**
 * Applicability filter, run before ranking. Institution, version and
 * visibility are already enforced by the SQL query that loaded `all`.
 */
export function applicable(all: Passage[], scope: RetrievalScope): Passage[] {
  return all.filter((p) => {
    if (p.catalogYear !== null) return scope.catalogYears.length === 0 || scope.catalogYears.includes(p.catalogYear);
    if (p.effectiveFrom && p.effectiveFrom > scope.asOf) return false;
    if (p.effectiveTo && p.effectiveTo < scope.asOf) return false;
    return true;
  });
}

const STOP = new Set("the a an of to in for and or is are be i my me can do does what which how if this that with on at by it as from will still need".split(" "));

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/([a-z]{2,5})\s(\d{3})/g, "$1$2").split(/[^a-z0-9§.]+/).filter((w) => w.length > 1 && !STOP.has(w));
}

/** Small BM25 ranking with a boost for exact course-code matches. */
export function rank(passages: Passage[], query: string, courseCodes: string[], k = 6): Passage[] {
  const docs = passages.map((p) => tokens(`${p.title} ${p.section} ${p.text}`));
  const avg = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length);
  const q = [...new Set(tokens(query))];
  const df = new Map(q.map((w) => [w, docs.filter((d) => d.includes(w)).length]));
  const codes = courseCodes.map((c) => c.toLowerCase().replace(" ", ""));
  const scored = passages.map((p, i) => {
    const d = docs[i];
    let s = 0;
    for (const w of q) {
      const f = d.filter((x) => x === w).length;
      if (!f) continue;
      const idf = Math.log(1 + (passages.length - df.get(w)! + 0.5) / (df.get(w)! + 0.5));
      s += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avg))));
    }
    for (const c of codes) if (d.includes(c)) s += 2;
    return { p, s };
  });
  return scored.filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.p);
}
