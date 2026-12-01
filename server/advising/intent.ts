import { normalizeCourseCode } from "../engine/prereq.js";
import { futureTerms } from "../engine/scenarios.js";
import type { CatalogBundle } from "../engine/types.js";

export type Intent =
  | "withdrawal" | "program_switch" | "transfer" | "plan" | "catalog_year" | "elective_gap"
  | "eligibility" | "remaining" | "policy";

export interface Parsed {
  intent: Intent;
  courses: string[];
  term: string | null;
  termPhrase: string | null;
  maxCourses: number | null;
  semesters: number | null;
  topic: string | null; // e.g. "statistics" for transfer questions
  personal: boolean;
}

const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const num = (s: string) => WORD_NUM[s.toLowerCase()] ?? Number(s);

/**
 * Deterministic intent classification. Order matters: more specific intents
 * are checked first. Questions that match nothing fall back to policy search.
 */
export function parseQuestion(q: string, bundle: CatalogBundle): Parsed {
  const t = q.toLowerCase();
  const courses = [...q.matchAll(/\b([A-Za-z]{2,5})\s?-?(\d{3})\b/g)]
    .map((m) => normalizeCourseCode(`${m[1]} ${m[2]}`))
    .filter((c, i, a) => a.indexOf(c) === i && bundle.courses.some((x) => x.code === c));
  const personal = /\b(i|my|me|i'm|i've|mine)\b/i.test(q);

  let intent: Intent = "policy";
  if (/\b(withdraw|withdrawal|drop)\b/.test(t) && (courses.length || /\b(this|a|the) course\b|block|graduate/.test(t))) intent = "withdrawal";
  else if (/\b(switch(ed)?|chang(e|ed|ing)) (my )?(program|major)s?\b|new program|new major/.test(t)) intent = "program_switch";
  else if (/\btransfer(red)?\b/.test(t)) intent = "transfer";
  else if (/\b(plan|schedule|roadmap)\b/.test(t) && /\b(semester|term|build|make|create|two|2|plan)\b/.test(t)) intent = "plan";
  else if (/\bcatalog\b/.test(t)) intent = "catalog_year";
  else if (/\b(why|how come)\b/.test(t) && /\b(missing|elective|audit|enough)\b/.test(t)) intent = "elective_gap";
  else if (/\b(can i take|eligible|prereq|prerequisite|allowed to take|enroll in|register for)\b/.test(t)) intent = "eligibility";
  else if (/\b(still need|left to|remaining|finish my degree|degree audit|what do i need|requirements? (do|are) (i|left))\b/.test(t)) intent = "remaining";
  else if (/\bwithdraw/.test(t)) intent = "policy";

  // Term phrases
  const future = futureTerms(bundle);
  let term: string | null = null;
  let termPhrase: string | null = null;
  const explicit = t.match(/\b(fall|spring|summer)\s+(20\d\d)\b/);
  if (explicit) {
    term = `${explicit[2]}${explicit[1] === "fall" ? "FA" : explicit[1] === "spring" ? "SP" : "SU"}`;
    termPhrase = explicit[0];
  } else if (/\bnext (semester|term)\b/.test(t)) {
    term = future[0]?.code ?? null; termPhrase = "next semester";
  } else {
    const m = t.match(/\bnext (fall|spring|summer)\b/);
    if (m) {
      const s = m[1] === "fall" ? "FA" : m[1] === "spring" ? "SP" : "SU";
      term = future.find((x) => x.code.endsWith(s))?.code ?? null;
      termPhrase = m[0];
    }
  }

  const max = t.match(/\b(?:no more than|at most|max(?:imum)?(?: of)?|up to)\s+(\w+)\s+(?:courses|classes)/);
  const sem = t.match(/\b(\w+)[- ](?:semester|term)s?\b/);
  const topic = /\bstat(istic)?s?\b/.test(t) ? "statistics" : /\bmath\b/.test(t) ? "mathematics" : /\belective/.test(t) ? "electives" : null;
  return {
    intent, courses, term, termPhrase,
    maxCourses: max && Number.isFinite(num(max[1])) ? num(max[1]) : null,
    semesters: sem && Number.isFinite(num(sem[1])) ? num(sem[1]) : null,
    topic, personal,
  };
}
