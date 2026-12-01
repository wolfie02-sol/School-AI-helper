import { classifyAttempt, gradePoints, isLetterGrade, meetsMinGrade } from "./prereq.js";
import type { CatalogBundle, CourseRecord, Program, Requirement, StudentException } from "./types.js";

/**
 * Credit categories are kept separate on purpose: only "verified" credit is
 * official. In-progress, pending (transfer awaiting approval or no posted
 * grade) and planned (hypothetical) credit are reported but never merged.
 */
export type CreditCategory = "verified" | "in_progress" | "pending" | "planned";

export interface AppliedCourse {
  code: string;
  credits: number;
  grade: string | null;
  category: CreditCategory;
  term: string;
  via?: "transfer" | "substitution";
  note?: string;
}

export type RequirementStatus = "complete" | "in_progress" | "planned" | "pending" | "incomplete" | "unsupported";

export interface RequirementResult {
  id: string;
  label: string;
  type: string;
  sourceId: string;
  minGrade: string | null;
  status: RequirementStatus;
  applied: AppliedCourse[];
  missing: string[];
  creditsNeeded: number | null;
  creditsApplied: number;
  rejected: { code: string; reason: string }[];
  notes: string[];
}

export interface CreditSummary {
  verified: number;
  inProgress: number;
  pending: number;
  planned: number;
  required: number;
}

export interface AuditResult {
  program: { code: string; name: string; catalogYear: number; totalCredits: number; minGpa: number; sourceId: string };
  requirements: RequirementResult[];
  credits: CreditSummary;
  gpa: number | null;
  /** Every supported requirement complete with verified credit, credits and GPA met. */
  completeVerified: boolean;
  /** Complete if in-progress (and planned) courses finish with the required grades. */
  completeIfInProgressPass: boolean;
  unsupported: string[];
  notes: string[];
}

const CATEGORY_RANK: Record<CreditCategory, number> = { verified: 4, in_progress: 3, planned: 2, pending: 1 };
const rank = (t: "met" | "conditional" | "unmet") => (t === "met" ? 2 : t === "conditional" ? 1 : 0);

function categoryOf(r: CourseRecord): CreditCategory | null {
  if (r.status === "withdrawn") return null;
  if (r.status === "in_progress") return "in_progress";
  if (r.status === "planned") return "planned";
  if (r.status === "transfer") {
    if (r.approval === "approved") return r.grade ? "verified" : "pending";
    if (r.approval === "pending") return "pending";
    return null;
  }
  if (!r.grade) return "pending";
  return "verified";
}

function earnsCredit(r: CourseRecord, passingGrade: string): boolean {
  const cat = categoryOf(r);
  if (!cat) return false;
  if (cat !== "verified") return true; // potential credit, reported in its own category
  if (r.grade === "P") return true;
  return meetsMinGrade(r.grade, passingGrade);
}

/** Best attempt per course for requirement use (repeats: best grade wins). */
function bestRecords(records: CourseRecord[]): Map<string, CourseRecord> {
  const best = new Map<string, CourseRecord>();
  for (const r of records) {
    const cat = categoryOf(r);
    if (!cat) continue;
    const cur = best.get(r.code);
    if (!cur) { best.set(r.code, r); continue; }
    const cc = categoryOf(cur)!;
    if (CATEGORY_RANK[cat] > CATEGORY_RANK[cc]) best.set(r.code, r);
    else if (cat === cc && (gradePoints(r.grade) ?? -1) > (gradePoints(cur.grade) ?? -1)) best.set(r.code, r);
  }
  return best;
}

export function creditSummary(records: CourseRecord[], bundle: CatalogBundle, required: number): CreditSummary {
  const sums: CreditSummary = { verified: 0, inProgress: 0, pending: 0, planned: 0, required };
  for (const r of bestRecords(records).values()) {
    if (!earnsCredit(r, bundle.settings.passingGrade)) continue;
    const cat = categoryOf(r)!;
    const key = cat === "in_progress" ? "inProgress" : cat;
    sums[key] += r.credits;
  }
  return sums;
}

export function computeGpa(records: CourseRecord[]): number | null {
  let pts = 0;
  let cr = 0;
  for (const r of records) {
    if (r.status !== "completed" || !isLetterGrade(r.grade)) continue;
    pts += (gradePoints(r.grade) ?? 0) * r.credits;
    cr += r.credits;
  }
  return cr ? Math.round((pts / cr) * 100) / 100 : null;
}

export function findProgram(bundle: CatalogBundle, code: string, catalogYear: number): Program | undefined {
  return bundle.programs.find((p) => p.code === code && p.catalogYear === catalogYear);
}

function statusFromCategories(cats: CreditCategory[], filled: boolean): RequirementStatus {
  if (!filled) return "incomplete";
  if (cats.every((c) => c === "verified")) return "complete";
  if (cats.includes("pending")) return "pending";
  if (cats.includes("planned")) return "planned";
  return "in_progress";
}

/**
 * Degree audit. Requirements are processed in catalog order with explicit
 * courses first and attribute-based electives last, and each course record is
 * applied to at most one requirement (the configured double-counting rule).
 */
export function auditProgram(
  bundle: CatalogBundle,
  program: Program,
  records: CourseRecord[],
  exceptions: StudentException[],
): AuditResult {
  const passAs = bundle.settings.passCountsAs;
  const best = bestRecords(records);
  const used = new Map<string, string>(); // course code -> requirement label
  const courseByCode = new Map(bundle.courses.map((c) => [c.code, c]));
  const results: RequirementResult[] = [];
  const unsupported: string[] = [];

  const ordered = [...program.requirements].sort((a, b) => order(a) - order(b));
  function order(r: Requirement) {
    return r.type === "all_of" ? 0 : r.type === "choose_n" ? 1 : r.type === "credits_from" ? 2 : 3;
  }

  function tryApply(req: Requirement, code: string, minGrade: string | null): { ok: true; applied: AppliedCourse } | { ok: false; reason: string } {
    const sub = exceptions.find((e) => e.kind === "substitution" && e.requirement === req.id && (e.substitute === code || e.course === code));
    const attempts = records.filter((x) => x.code === code);
    if (!attempts.length) return { ok: false, reason: `${code} not taken` };
    if (used.has(code)) return { ok: false, reason: `${code} is already applied to "${used.get(code)}" (one requirement per course)` };
    // Across repeats, use the attempt that best satisfies this requirement's minimum grade.
    const ranked = attempts
      .map((x) => ({ x, a: classifyAttempt(x, minGrade, passAs) }))
      .sort((p, q) => rank(q.a.status) - rank(p.a.status) || CATEGORY_RANK[categoryOf(q.x) ?? "pending"] - CATEGORY_RANK[categoryOf(p.x) ?? "pending"]);
    const { x: r, a } = ranked[0];
    if (a.status === "unmet") return { ok: false, reason: a.reason };
    const cat = categoryOf(r)!;
    return {
      ok: true,
      applied: {
        code, credits: r.credits, grade: r.grade, category: cat, term: r.term,
        via: r.status === "transfer" ? "transfer" : sub ? "substitution" : undefined,
        note: a.status === "conditional" ? a.reason : undefined,
      },
    };
  }

  for (const req of ordered) {
    const minGrade = req.minGrade ?? program.defaultMinGrade;
    const res: RequirementResult = {
      id: req.id, label: req.label, type: req.type, sourceId: req.sourceId, minGrade,
      status: "incomplete", applied: [], missing: [], creditsNeeded: req.credits, creditsApplied: 0, rejected: [], notes: [],
    };
    const subs = exceptions.filter((e) => e.kind === "substitution" && e.requirement === req.id);
    for (const s of subs.filter((s) => s.approval !== "approved")) {
      res.notes.push(`Substitution request (${s.course}${s.substitute ? ` for ${s.substitute}` : ""}) is ${s.approval}; it is not counted.`);
    }
    const approvedSubs = subs.filter((s) => s.approval === "approved");

    if (req.type === "all_of" || req.type === "choose_n") {
      const need = req.type === "all_of" ? req.courses.length : req.n ?? 1;
      for (const code of req.courses) {
        if (res.applied.length >= need) break;
        let r = tryApply(req, code, minGrade);
        if (!r.ok) {
          // approved substitution: another course fills this slot
          const s = approvedSubs.find((x) => x.substitute === code);
          if (s) {
            const alt = tryApply(req, s.course, minGrade);
            if (alt.ok) { r = { ok: true, applied: { ...alt.applied, via: "substitution", note: `Approved substitution for ${code}` } }; }
          }
        }
        if (r.ok) { res.applied.push(r.applied); used.set(r.applied.code, req.label); }
        else {
          if (!r.reason.endsWith("not taken")) res.rejected.push({ code, reason: r.reason });
          if (req.type === "all_of") res.missing.push(code);
        }
      }
      if (req.type === "choose_n" && res.applied.length < need) {
        res.missing.push(`${need - res.applied.length} of: ${req.courses.filter((c) => !res.applied.some((a) => a.code === c)).join(", ")}`);
      }
      res.status = statusFromCategories(res.applied.map((a) => a.category), res.applied.length >= need);
    } else if (req.type === "credits_from") {
      const needed = req.credits ?? 0;
      const candidates = new Set<string>(req.courses);
      if (req.attribute) for (const c of bundle.courses) if (c.attributes.includes(req.attribute)) candidates.add(c.code);
      for (const s of approvedSubs) candidates.add(s.course);
      const sorted = [...candidates].sort((a, b) => {
        const ca = best.get(a); const cb = best.get(b);
        return (ca ? CATEGORY_RANK[categoryOf(ca) ?? "pending"] : 0) - (cb ? CATEGORY_RANK[categoryOf(cb) ?? "pending"] : 0);
      }).reverse();
      for (const code of sorted) {
        if (res.creditsApplied >= needed) break;
        const r = tryApply(req, code, minGrade);
        if (r.ok) {
          res.applied.push(r.applied);
          res.creditsApplied += r.applied.credits;
          used.set(code, req.label);
        } else if (best.has(code)) {
          res.rejected.push({ code, reason: r.reason });
        }
      }
      const filled = res.creditsApplied >= needed;
      if (!filled) {
        const eligibleList = [...candidates].filter((c) => !best.has(c) && courseByCode.has(c));
        res.missing.push(`${needed - res.creditsApplied} more credits from ${req.attribute ?? "the listed courses"}${eligibleList.length ? ` (e.g. ${eligibleList.join(", ")})` : ""}`);
      }
      res.status = statusFromCategories(res.applied.map((a) => a.category), filled);
    } else {
      res.status = "unsupported";
      res.notes.push(`Requirement type "${req.type}" is not evaluated automatically in this release; an advisor or the registrar must verify it.`);
      unsupported.push(req.label);
    }
    results.push(res);
  }

  // restore catalog order for display
  results.sort((a, b) => program.requirements.findIndex((r) => r.id === a.id) - program.requirements.findIndex((r) => r.id === b.id));

  const credits = creditSummary(records, bundle, program.totalCredits);
  const gpa = computeGpa(records);
  const supported = results.filter((r) => r.status !== "unsupported");
  const gpaOk = gpa === null ? false : gpa >= program.minGpa;
  const completeVerified = supported.every((r) => r.status === "complete") && credits.verified >= program.totalCredits && gpaOk && unsupported.length === 0;
  const completeIfInProgressPass =
    supported.every((r) => ["complete", "in_progress", "planned"].includes(r.status)) &&
    credits.verified + credits.inProgress + credits.planned >= program.totalCredits;

  const notes: string[] = [];
  const totalPotential = credits.verified + credits.inProgress + credits.pending + credits.planned;
  if (totalPotential >= program.totalCredits && supported.some((r) => r.status === "incomplete")) {
    notes.push("Total credits meet or exceed the program total, but at least one specific requirement is still unmet. Total credits alone do not complete the degree.");
  }
  if (unsupported.length) notes.push(`Not evaluated automatically: ${unsupported.join(", ")}.`);

  return {
    program: { code: program.code, name: program.name, catalogYear: program.catalogYear, totalCredits: program.totalCredits, minGpa: program.minGpa, sourceId: program.sourceId },
    requirements: results, credits, gpa, completeVerified, completeIfInProgressPass, unsupported, notes,
  };
}
