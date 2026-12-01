import type { CatalogBundle, CourseRecord, PrereqRule, StudentException } from "./types.js";

// ---------- Grades ----------

const GRADE_POINTS: Record<string, number> = {
  "A+": 4, A: 4, "A-": 3.7, "B+": 3.3, B: 3, "B-": 2.7, "C+": 2.3, C: 2, "C-": 1.7,
  "D+": 1.3, D: 1, "D-": 0.7, F: 0,
};

export const VALID_GRADES = [...Object.keys(GRADE_POINTS), "P", "NP", "W", "I", "IP"];

export function isLetterGrade(g: string | null | undefined): g is string {
  return !!g && g in GRADE_POINTS;
}

export function gradePoints(g: string | null | undefined, passCountsAs = "C"): number | null {
  if (!g) return null;
  if (g === "P") return GRADE_POINTS[passCountsAs] ?? 2;
  return g in GRADE_POINTS ? GRADE_POINTS[g] : null;
}

/** True when grade meets the minimum (P counts as `passCountsAs`). */
export function meetsMinGrade(grade: string | null | undefined, min: string | null | undefined, passCountsAs = "C"): boolean {
  const gp = gradePoints(grade, passCountsAs);
  if (gp === null) return false;
  if (!min) return gp >= (GRADE_POINTS.D ?? 1);
  return gp >= (GRADE_POINTS[min] ?? 0);
}

// ---------- Parsing "CS 110 [C] AND (STAT 201 [C] OR MATH 151)" ----------

const COURSE_RE = /^[A-Z]{2,5} \d{3}[A-Z]?$/;

export function normalizeCourseCode(raw: string): string {
  const m = raw.trim().toUpperCase().match(/^([A-Z]{2,5})\s*-?\s*(\d{3}[A-Z]?)$/);
  return m ? `${m[1]} ${m[2]}` : raw.trim().toUpperCase();
}

export function isCourseCode(s: string): boolean {
  return COURSE_RE.test(s);
}

export class PrereqParseError extends Error {}

export function parsePrereq(text: string): PrereqRule | null {
  const src = text.trim();
  if (!src) return null;
  const tokens = src.match(/\(|\)|\[[^\]]*\]|\bAND\b|\bOR\b|[A-Za-z]{2,5}\s*\d{3}[A-Za-z]?/gi);
  if (!tokens || tokens.join("").replace(/\s/g, "") !== src.replace(/\s/g, "")) {
    throw new PrereqParseError(`Cannot parse prerequisite "${text}". Use e.g. "CS 110 [C] AND (STAT 201 [C] OR MATH 151)".`);
  }
  let i = 0;
  const peek = () => tokens[i]?.toUpperCase();
  function expr(): PrereqRule {
    const parts = [term()];
    while (peek() === "OR") { i++; parts.push(term()); }
    return parts.length === 1 ? parts[0] : { any: parts };
  }
  function term(): PrereqRule {
    const parts = [factor()];
    while (peek() === "AND") { i++; parts.push(factor()); }
    return parts.length === 1 ? parts[0] : { all: parts };
  }
  function factor(): PrereqRule {
    const t = tokens![i++];
    if (t === undefined) throw new PrereqParseError(`Prerequisite "${text}" ends unexpectedly.`);
    if (t === "(") {
      const e = expr();
      if (tokens![i++] !== ")") throw new PrereqParseError(`Missing ")" in prerequisite "${text}".`);
      return e;
    }
    const code = normalizeCourseCode(t);
    if (!isCourseCode(code)) throw new PrereqParseError(`Unexpected "${t}" in prerequisite "${text}".`);
    const leaf: { course: string; minGrade?: string } = { course: code };
    const next = tokens![i];
    if (next && next.startsWith("[")) {
      const g = next.slice(1, -1).trim().toUpperCase();
      if (!isLetterGrade(g)) throw new PrereqParseError(`Unknown minimum grade "${g}" in prerequisite "${text}".`);
      leaf.minGrade = g;
      i++;
    }
    return leaf;
  }
  const rule = expr();
  if (i !== tokens.length) throw new PrereqParseError(`Unexpected "${tokens[i]}" in prerequisite "${text}".`);
  return rule;
}

export function ruleCourses(rule: PrereqRule | null): string[] {
  if (!rule) return [];
  if ("course" in rule) return [rule.course];
  const kids = "all" in rule ? rule.all : rule.any;
  return [...new Set(kids.flatMap(ruleCourses))];
}

export function ruleToText(rule: PrereqRule | null, top = true): string {
  if (!rule) return "None";
  if ("course" in rule) return rule.minGrade ? `${rule.course} (${rule.minGrade} or better)` : rule.course;
  const kids = "all" in rule ? rule.all : rule.any;
  const joined = kids.map((k) => ruleToText(k, false)).join("all" in rule ? " AND " : " OR ");
  return top ? joined : `(${joined})`;
}

// ---------- Attempt classification ----------

export type Tri = "met" | "conditional" | "unmet";

export interface AttemptStatus {
  status: Tri;
  reason: string;
  record?: CourseRecord;
}

/**
 * How one course record stands against a minimum grade. "conditional" covers
 * in-progress, planned, ungraded and pending-transfer records: they may count
 * later but are not verified now.
 */
export function classifyAttempt(r: CourseRecord, minGrade: string | null | undefined, passCountsAs = "C"): AttemptStatus {
  const min = minGrade ?? null;
  switch (r.status) {
    case "withdrawn":
      return { status: "unmet", reason: `${r.code} was withdrawn (W) in ${r.term}`, record: r };
    case "in_progress":
      return { status: "conditional", reason: `${r.code} is in progress (${r.term})${min ? `; needs ${min} or better` : ""}`, record: r };
    case "planned":
      return { status: "conditional", reason: `${r.code} is planned for ${r.term} (hypothetical)`, record: r };
    case "transfer": {
      if (r.approval === "pending") return { status: "conditional", reason: `${r.code} transfer equivalency (${r.transferInstitution ?? "external"} ${r.transferCode ?? ""}) is pending approval`, record: r };
      if (r.approval === "denied") return { status: "unmet", reason: `${r.code} transfer equivalency was denied`, record: r };
      break;
    }
  }
  if (!r.grade) return { status: "conditional", reason: `${r.code} has no posted final grade`, record: r };
  if (!meetsMinGrade(r.grade, min, passCountsAs)) {
    return { status: "unmet", reason: `${r.code} grade ${r.grade} is below the required ${min ?? "passing grade"}`, record: r };
  }
  return { status: "met", reason: `${r.code} completed with ${r.grade}${r.status === "transfer" ? " (approved transfer)" : ""}`, record: r };
}

const TRI_RANK: Record<Tri, number> = { met: 2, conditional: 1, unmet: 0 };

export function bestAttempt(records: CourseRecord[], code: string, minGrade: string | null | undefined, passCountsAs = "C"): AttemptStatus {
  const attempts = records.filter((r) => r.code === code);
  if (!attempts.length) return { status: "unmet", reason: `${code} has not been taken` };
  return attempts
    .map((r) => classifyAttempt(r, minGrade, passCountsAs))
    .sort((a, b) => TRI_RANK[b.status] - TRI_RANK[a.status])[0];
}

// ---------- Rule evaluation ----------

export interface RuleEval {
  status: Tri;
  kind: "course" | "all" | "any" | "none" | "override";
  course?: string;
  minGrade?: string;
  reason?: string;
  children?: RuleEval[];
}

export function evaluateRule(rule: PrereqRule | null, records: CourseRecord[], passCountsAs = "C"): RuleEval {
  if (!rule) return { status: "met", kind: "none", reason: "No prerequisites" };
  if ("course" in rule) {
    const a = bestAttempt(records, rule.course, rule.minGrade, passCountsAs);
    return { status: a.status, kind: "course", course: rule.course, minGrade: rule.minGrade, reason: a.reason };
  }
  const isAll = "all" in rule;
  const children = (isAll ? rule.all : rule.any).map((r) => evaluateRule(r, records, passCountsAs));
  const ranks = children.map((c) => TRI_RANK[c.status]);
  const rank = isAll ? Math.min(...ranks) : Math.max(...ranks);
  const status = (Object.keys(TRI_RANK) as Tri[]).find((k) => TRI_RANK[k] === rank)!;
  return { status, kind: isAll ? "all" : "any", children };
}

export interface Eligibility {
  course: string;
  status: Tri;
  prereq: RuleEval;
  coreqs: { course: string; status: Tri; reason: string }[];
  override?: { approval: string; note?: string | null };
  alreadyCompleted: boolean;
  notes: string[];
}

/** Can the student take `code` (prerequisites + corequisites + overrides)? */
export function checkEligibility(
  bundle: CatalogBundle,
  records: CourseRecord[],
  exceptions: StudentException[],
  code: string,
  opts: { sameTermPlanned?: string[] } = {},
): Eligibility {
  const course = bundle.courses.find((c) => c.code === code);
  const passAs = bundle.settings.passCountsAs;
  const notes: string[] = [];
  if (!course) {
    return {
      course: code, status: "unmet", prereq: { status: "unmet", kind: "none", reason: `${code} is not in the published catalog` },
      coreqs: [], alreadyCompleted: false, notes: [`${code} is not in the published catalog`],
    };
  }
  let prereq = evaluateRule(course.prereq, records, passAs);
  const ov = exceptions.find((e) => e.kind === "prereq_override" && e.course === code && e.approval !== "denied");
  let status = prereq.status;
  if (ov && status !== "met") {
    if (ov.approval === "approved") {
      status = "met";
      notes.push(`An approved prerequisite override for ${code} is on file${ov.approvedBy ? ` (${ov.approvedBy})` : ""}.`);
    } else {
      status = "conditional";
      notes.push(`A prerequisite override for ${code} is pending approval.`);
    }
  }
  const sameTerm = new Set(opts.sameTermPlanned ?? []);
  const coreqs = course.coreqs.map((cq) => {
    const a = bestAttempt(records, cq, null, passAs);
    if (a.status !== "unmet") return { course: cq, status: a.status, reason: a.reason };
    if (sameTerm.has(cq)) return { course: cq, status: "met" as Tri, reason: `${cq} is planned in the same term` };
    return { course: cq, status: "conditional" as Tri, reason: `${cq} must be taken in the same term` };
  });
  if (coreqs.some((c) => c.status === "conditional") && status === "met") {
    notes.push(`Corequisite required in the same term: ${coreqs.filter((c) => c.status === "conditional").map((c) => c.course).join(", ")}.`);
  }
  const done = bestAttempt(records, code, null, passAs);
  return {
    course: code, status, prereq, coreqs, alreadyCompleted: done.status === "met",
    override: ov ? { approval: ov.approval, note: ov.note } : undefined, notes,
  };
}

/** Courses whose prerequisite rule mentions `code`, transitively (downstream chain). */
export function downstreamCourses(bundle: CatalogBundle, code: string): string[] {
  const out = new Set<string>();
  const queue = [code];
  while (queue.length) {
    const c = queue.shift()!;
    for (const course of bundle.courses) {
      if (!out.has(course.code) && ruleCourses(course.prereq).includes(c)) {
        out.add(course.code);
        queue.push(course.code);
      }
    }
  }
  return [...out];
}

/** Prerequisite-chain cycle detection used by import validation. */
export function findPrereqCycle(courses: { code: string; prereq: PrereqRule | null }[]): string[] | null {
  const graph = new Map(courses.map((c) => [c.code, ruleCourses(c.prereq)]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  function visit(n: string): string[] | null {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const m of graph.get(n) ?? []) {
      const cyc = visit(m);
      if (cyc) return cyc;
    }
    stack.pop();
    state.set(n, 2);
    return null;
  }
  for (const n of graph.keys()) {
    const cyc = visit(n);
    if (cyc) return cyc;
  }
  return null;
}
