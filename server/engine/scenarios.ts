import { auditProgram, type AuditResult, type RequirementStatus } from "./audit.js";
import { bestAttempt, checkEligibility, downstreamCourses, ruleCourses, type Eligibility, type Tri } from "./prereq.js";
import type { CatalogBundle, CourseRecord, PolicyRule, Program, StudentRecord, Term } from "./types.js";

/** A hypothetical scenario. It never touches the official record. */
export interface ScenarioSpec {
  label: string;
  withdraw?: string[];
  maxCoursesPerTerm?: number;
  maxTerms?: number;
  /** Courses whose prerequisites may be taken in the same term (only when a source allows it with permission). */
  assumeConcurrentPermission?: string[];
  /** Courses the student does not want planned. */
  exclude?: string[];
}

export type OfferingStatus = "scheduled" | "unknown";

export interface PlannedCourse {
  code: string;
  title: string;
  credits: number;
  offering: OfferingStatus | "n/a";
  satisfies: string[];
  notes: string[];
}

export interface PlanTerm {
  term: string;
  name: string;
  offeringsPublished: boolean;
  courses: PlannedCourse[];
  credits: number;
}

export interface Plan {
  label: string;
  spec: ScenarioSpec;
  maxCoursesPerTerm: number;
  terms: PlanTerm[];
  unscheduled: { code: string; reason: string }[];
  graduation: { term: string | null; termName: string | null; confidence: "published_schedule" | "tentative" | "not_within_horizon"; reasons: string[] };
  assumptions: string[];
  requirementsAfterPlan: { id: string; label: string; status: RequirementStatus }[];
}

export function cloneRecord(s: StudentRecord): StudentRecord {
  return structuredClone(s);
}

export function sortedTerms(bundle: CatalogBundle): Term[] {
  return [...bundle.terms].sort((a, b) => a.start.localeCompare(b.start));
}

export function futureTerms(bundle: CatalogBundle): Term[] {
  const all = sortedTerms(bundle);
  const idx = all.findIndex((t) => t.code === bundle.settings.currentTerm);
  return all.slice(idx + 1);
}

function season(termCode: string): string {
  return termCode.slice(-2);
}

/** Offering status for a course in a term. Unpublished schedules are "unknown", never assumed. */
export function offeringStatus(bundle: CatalogBundle, code: string, term: Term): OfferingStatus | "not_offered" | "cancelled" {
  const o = bundle.offerings.find((x) => x.course === code && x.term === term.code);
  if (o) return o.status === "scheduled" ? "scheduled" : "cancelled";
  if (term.offeringsPublished) return "not_offered";
  const course = bundle.courses.find((c) => c.code === code);
  if (course && course.typicalTerms.length && !course.typicalTerms.includes(season(term.code))) return "not_offered";
  return "unknown";
}

/** Apply a scenario to a deep copy of the record. */
export function applyScenario(student: StudentRecord, spec: ScenarioSpec, currentTerm: string): { record: StudentRecord; notes: string[] } {
  const record = cloneRecord(student);
  const notes: string[] = [];
  for (const code of spec.withdraw ?? []) {
    const r = record.courses.find((c) => c.code === code && c.status === "in_progress" && c.term === currentTerm);
    if (r) { r.status = "withdrawn"; r.grade = "W"; notes.push(`Hypothetical: withdraw from ${code} in ${currentTerm}.`); }
    else notes.push(`${code} is not an in-progress course this term, so the withdrawal was not applied.`);
  }
  return { record, notes };
}

interface Need { code: string; reqId: string; kind: "required" | "elective" }

/** Courses still needed, assuming in-progress courses finish with the required grade. */
function neededCourses(bundle: CatalogBundle, program: Program, audit: AuditResult, exclude: Set<string>): { needs: Need[]; electivePools: { reqId: string; credits: number; unit: "courses" | "credits"; candidates: string[] }[] } {
  const needs: Need[] = [];
  const electivePools: { reqId: string; credits: number; unit: "courses" | "credits"; candidates: string[] }[] = [];
  for (const res of audit.requirements) {
    if (res.status === "complete" || res.status === "in_progress" || res.status === "unsupported") continue;
    const req = program.requirements.find((r) => r.id === res.id)!;
    if (req.type === "all_of") {
      for (const m of res.missing) if (!exclude.has(m)) needs.push({ code: m, reqId: req.id, kind: "required" });
    } else if (req.type === "choose_n") {
      const have = res.applied.length;
      const want = (req.n ?? 1) - have;
      const options = req.courses.filter((c) => !res.applied.some((a) => a.code === c) && !exclude.has(c));
      electivePools.push({ reqId: req.id, credits: want, unit: "courses", candidates: options });
    } else if (req.type === "credits_from") {
      const remaining = (req.credits ?? 0) - res.creditsApplied;
      const cands = new Set(req.courses);
      if (req.attribute) for (const c of bundle.courses) if (c.attributes.includes(req.attribute)) cands.add(c.code);
      electivePools.push({ reqId: req.id, credits: remaining, unit: "credits", candidates: [...cands].filter((c) => !exclude.has(c)) });
    }
  }
  return { needs, electivePools };
}

/**
 * Greedy term-by-term planner. Respects prerequisites (completed, in progress
 * or planned in an earlier term), corequisites, the per-term course limit and
 * published offerings. Unpublished schedules are marked "unknown".
 */
export function buildPlan(bundle: CatalogBundle, student: StudentRecord, program: Program, spec: ScenarioSpec): Plan {
  const maxCourses = Math.max(1, spec.maxCoursesPerTerm ?? bundle.settings.defaultMaxCoursesPerTerm);
  const horizon = futureTerms(bundle).slice(0, spec.maxTerms ?? 6);
  const { record, notes } = applyScenario(student, spec, bundle.settings.currentTerm);
  const assumptions = [
    "In-progress courses are assumed to finish with the required minimum grade.",
    ...notes,
  ];
  const exclude = new Set(spec.exclude ?? []);
  const concurrent = new Set(spec.assumeConcurrentPermission ?? []);
  if (concurrent.size) assumptions.push(`Assumes written department permission to take prerequisites concurrently with: ${[...concurrent].join(", ")}.`);

  const working: CourseRecord[] = [...record.courses];
  const courseBy = new Map(bundle.courses.map((c) => [c.code, c]));
  const baseAudit = auditProgram(bundle, program, working, record.exceptions);
  const { needs, electivePools } = neededCourses(bundle, program, baseAudit, exclude);
  const remainingNeeds = new Map(needs.map((n) => [n.code, n]));
  const pools = electivePools.map((p) => ({ ...p }));
  const terms: PlanTerm[] = [];
  const conditionalNotes = new Set<string>();
  // A course "counts" when an attempt meets the minimum grade or may still do so (in progress, planned, pending).
  const doneOrHas = (code: string, minGrade: string | null = program.defaultMinGrade) =>
    bestAttempt(working, code, minGrade, bundle.settings.passCountsAs).status !== "unmet";
  const reqMin = (reqId: string) => program.requirements.find((r) => r.id === reqId)?.minGrade ?? program.defaultMinGrade;

  // Priority: courses that unlock more still-needed courses go first.
  const neededCodes = () => [...remainingNeeds.keys()];
  const unlockScore = (code: string) => downstreamCourses(bundle, code).filter((d) => neededCodes().includes(d)).length;

  for (const term of horizon) {
    const chosen: PlannedCourse[] = [];
    const chosenCodes: string[] = [];
    const eligibleNow = (code: string): { ok: boolean; elig?: Eligibility; offering?: OfferingStatus } => {
      const off = offeringStatus(bundle, code, term);
      if (off !== "scheduled" && off !== "unknown") return { ok: false };
      // Prereqs may only come from earlier terms (or same term with permission).
      const prior = concurrent.has(code)
        ? [...working, ...chosenCodes.map((c) => planned(c, term.code))]
        : working;
      const elig = checkEligibility(bundle, prior, record.exceptions, code, { sameTermPlanned: chosenCodes });
      if (elig.status === "unmet") return { ok: false };
      return { ok: true, elig, offering: off };
    };
    const planned = (code: string, t: string): CourseRecord => ({ code, term: t, credits: courseBy.get(code)?.credits ?? 3, grade: null, status: "planned" });
    const add = (code: string, reqId: string | null, offering: OfferingStatus | "n/a", elig?: Eligibility) => {
      const c = courseBy.get(code);
      const notesFor: string[] = [];
      if (offering === "unknown") notesFor.push(`${term.name} schedule not yet published; offering unknown.`);
      if (elig?.status === "conditional") {
        const reasons = collectConditional(elig);
        reasons.forEach((r) => conditionalNotes.add(r));
        notesFor.push(...reasons);
      }
      chosen.push({ code, title: c?.title ?? "General elective (any course)", credits: c?.credits ?? 3, offering, satisfies: reqId ? [reqId] : [], notes: notesFor });
      chosenCodes.push(code);
    };

    // 1) required courses
    // Required courses come straight from the audit's "missing" list, so failed or low-grade attempts are retaken.
    const reqCands = neededCodes().sort((a, b) => unlockScore(b) - unlockScore(a));
    for (let pass = 0; pass < 2; pass++) {
      // second pass lets concurrently-permitted courses see same-term picks
      for (const code of reqCands) {
        if (chosen.length >= maxCourses || chosenCodes.includes(code)) continue;
        const e = eligibleNow(code);
        if (!e.ok) continue;
        const course = courseBy.get(code);
        const missingCoreqs = (course?.coreqs ?? []).filter((cq) => !doneOrHas(cq, null) && !chosenCodes.includes(cq));
        if (chosen.length + 1 + missingCoreqs.length > maxCourses) continue;
        add(code, remainingNeeds.get(code)!.reqId, e.offering!, e.elig);
        for (const cq of missingCoreqs) add(cq, remainingNeeds.get(cq)?.reqId ?? null, offeringStatus(bundle, cq, term) as OfferingStatus);
      }
    }
    // 2) electives
    for (const pool of pools) {
      while (pool.credits > 0 && chosen.length < maxCourses) {
        const pick = pool.candidates.find((c) => !doneOrHas(c, reqMin(pool.reqId)) && !chosenCodes.includes(c) && !remainingNeeds.has(c) && eligibleNow(c).ok);
        if (!pick) break;
        const e = eligibleNow(pick);
        add(pick, pool.reqId, e.offering!, e.elig);
        pool.credits -= pool.unit === "courses" ? 1 : courseBy.get(pick)?.credits ?? 3;
      }
    }
    // 3) general credit if total still short after all requirements are scheduled
    const projected = () =>
      auditProgram(bundle, program, [...working, ...chosenCodes.map((c) => planned(c, term.code))], record.exceptions);
    let proj = projected();
    const allReqsPlanned = proj.requirements.every((r) => r.status !== "incomplete");
    let filler = 1;
    while (allReqsPlanned && chosen.length < maxCourses && proj.credits.verified + proj.credits.inProgress + proj.credits.planned + proj.credits.pending < program.totalCredits) {
      const code = `ELECTIVE ${filler++}`;
      chosen.push({ code, title: "General elective (any course)", credits: 3, offering: "n/a", satisfies: [], notes: ["Counts toward total credits only."] });
      working.push({ code, term: term.code, credits: 3, grade: null, status: "planned" });
      proj = projected();
    }

    for (const c of chosenCodes) {
      working.push(planned(c, term.code));
      remainingNeeds.delete(c);
    }
    terms.push({ term: term.code, name: term.name, offeringsPublished: term.offeringsPublished, courses: chosen, credits: chosen.reduce((s, c) => s + c.credits, 0) });

    const done = auditProgram(bundle, program, working, record.exceptions);
    if (done.requirements.every((r) => r.status !== "incomplete") && done.credits.verified + done.credits.inProgress + done.credits.planned + done.credits.pending >= program.totalCredits) break;
  }

  const finalAudit = auditProgram(bundle, program, working, record.exceptions);
  const unscheduled: { code: string; reason: string }[] = [];
  for (const code of remainingNeeds.keys()) unscheduled.push({ code, reason: explainUnscheduled(bundle, code, working, record, horizon) });
  for (const r of finalAudit.requirements) {
    if (r.status === "incomplete" && !unscheduled.length) unscheduled.push({ code: r.label, reason: r.missing.join("; ") });
  }

  const finished = finalAudit.requirements.every((r) => r.status !== "incomplete") &&
    finalAudit.credits.verified + finalAudit.credits.inProgress + finalAudit.credits.planned + finalAudit.credits.pending >= program.totalCredits;
  const lastTerm = terms.filter((t) => t.courses.length).at(-1);
  const gradTerm = finished ? (lastTerm ?? null) : null;
  const reasons: string[] = [];
  let confidence: Plan["graduation"]["confidence"] = "not_within_horizon";
  if (gradTerm) {
    const unknown = terms.some((t) => t.courses.some((c) => c.offering === "unknown"));
    confidence = unknown ? "tentative" : "published_schedule";
    if (unknown) reasons.push("Depends on course offerings in terms whose schedule is not yet published.");
    if (finalAudit.requirements.some((r) => r.status === "pending")) reasons.push("Depends on pending approvals (transfer equivalency or substitution).");
    if (finalAudit.unsupported.length) reasons.push(`Requirements not evaluated automatically: ${finalAudit.unsupported.join(", ")}.`);
  } else {
    reasons.push(unscheduled.length ? `Could not schedule: ${unscheduled.map((u) => u.code).join(", ")}.` : "Requirements remain beyond the planning horizon.");
  }
  conditionalNotes.forEach((n) => assumptions.push(`Conditional: ${n}`));

  return {
    label: spec.label, spec, maxCoursesPerTerm: maxCourses, terms, unscheduled,
    graduation: { term: gradTerm?.term ?? null, termName: gradTerm?.name ?? null, confidence, reasons },
    assumptions,
    requirementsAfterPlan: finalAudit.requirements.map((r) => ({ id: r.id, label: r.label, status: r.status })),
  };
}

function collectConditional(e: Eligibility): string[] {
  const out: string[] = [];
  const walk = (n: Eligibility["prereq"]) => {
    if (n.kind === "course" && n.status === "conditional" && n.reason && !/in progress|planned/.test(n.reason)) out.push(n.reason);
    n.children?.forEach(walk);
  };
  walk(e.prereq);
  out.push(...e.notes.filter((n) => /pending/.test(n)));
  return out;
}

function explainUnscheduled(bundle: CatalogBundle, code: string, working: CourseRecord[], record: StudentRecord, horizon: Term[]): string {
  const course = bundle.courses.find((c) => c.code === code);
  if (!course) return "Not in the published catalog.";
  const statuses = horizon.map((t) => `${t.name}: ${offeringStatus(bundle, code, t).replace("_", " ")}`);
  const elig = checkEligibility(bundle, working, record.exceptions, code);
  if (elig.status === "unmet") return `Prerequisites not met within the plan (${ruleCourses(course.prereq).join(", ")}). Offerings — ${statuses.join("; ")}.`;
  return `No available term within the plan or course limit. Offerings — ${statuses.join("; ")}.`;
}

// ---------- Comparison ----------

export interface PlanComparison {
  rows: { aspect: string; a: string; b: string; changed: boolean }[];
  onlyInA: string[];
  onlyInB: string[];
  requirementChanges: { label: string; a: string; b: string }[];
}

export function comparePlans(a: Plan, b: Plan): PlanComparison {
  const codes = (p: Plan) => p.terms.flatMap((t) => t.courses.map((c) => c.code)).filter((c) => !c.startsWith("ELECTIVE"));
  const ca = new Set(codes(a));
  const cb = new Set(codes(b));
  const termNames = [...new Set([...a.terms, ...b.terms].map((t) => t.name))];
  const termRows = termNames.map((name) => {
    const ta = a.terms.find((t) => t.name === name);
    const tb = b.terms.find((t) => t.name === name);
    const fmt = (t?: PlanTerm) => (t && t.courses.length ? t.courses.map((c) => c.code + (c.offering === "unknown" ? " (offering unknown)" : "")).join(", ") : "—");
    return { aspect: name, a: fmt(ta), b: fmt(tb), changed: fmt(ta) !== fmt(tb) };
  });
  const grad = (p: Plan) => (p.graduation.termName ? `${p.graduation.termName}${p.graduation.confidence === "tentative" ? " (tentative)" : ""}` : "Not within plan horizon");
  const unknownCount = (p: Plan) => String(p.terms.reduce((s, t) => s + t.courses.filter((c) => c.offering === "unknown").length, 0));
  const rows = [
    { aspect: "Estimated graduation", a: grad(a), b: grad(b), changed: grad(a) !== grad(b) },
    ...termRows,
    { aspect: "Courses with unknown offerings", a: unknownCount(a), b: unknownCount(b), changed: unknownCount(a) !== unknownCount(b) },
    { aspect: "Max courses per term", a: String(a.maxCoursesPerTerm), b: String(b.maxCoursesPerTerm), changed: a.maxCoursesPerTerm !== b.maxCoursesPerTerm },
  ];
  const requirementChanges = a.requirementsAfterPlan
    .map((r) => ({ label: r.label, a: r.status, b: b.requirementsAfterPlan.find((x) => x.id === r.id)?.status ?? "n/a" }))
    .filter((r) => r.a !== r.b);
  return { rows, onlyInA: [...ca].filter((c) => !cb.has(c)), onlyInB: [...cb].filter((c) => !ca.has(c)), requirementChanges };
}

// ---------- Withdrawal ----------

export interface WithdrawalAnalysis {
  course: string;
  isInProgress: boolean;
  term: Term | undefined;
  deadline: { date: string | null; passed: boolean | null; sourceId: string | null };
  blockers: { course: string; before: Tri; after: Tri; neededForProgram: boolean; reason: string }[];
  stay: Plan;
  withdraw: Plan;
  withPermission: Plan | null;
  comparison: PlanComparison;
  conflicts: PolicyConflict[];
}

export function analyzeWithdrawal(bundle: CatalogBundle, student: StudentRecord, program: Program, code: string, today: string, maxCoursesPerTerm?: number): WithdrawalAnalysis {
  const cur = bundle.settings.currentTerm;
  const term = bundle.terms.find((t) => t.code === cur);
  const isInProgress = student.courses.some((c) => c.code === code && c.status === "in_progress" && c.term === cur);
  const { record: after } = applyScenario(student, { label: "w", withdraw: [code] }, cur);
  const programCourses = new Set(program.requirements.flatMap((r) => r.courses));
  const blockers = downstreamCourses(bundle, code)
    .filter((d) => !student.courses.some((c) => c.code === d && c.status !== "withdrawn"))
    .map((d) => {
      const b = checkEligibility(bundle, student.courses, student.exceptions, d);
      const a = checkEligibility(bundle, after.courses, after.exceptions, d);
      return { course: d, before: b.status, after: a.status, neededForProgram: programCourses.has(d), reason: describeBlock(a) };
    })
    .filter((x) => x.before !== "unmet" && x.after === "unmet");

  const stay = buildPlan(bundle, student, program, { label: `Stay enrolled in ${code}`, maxCoursesPerTerm });
  const withdraw = buildPlan(bundle, student, program, { label: `Withdraw from ${code}`, withdraw: [code], maxCoursesPerTerm });
  const involved = [code, ...blockers.map((b) => b.course)];
  const conflicts = detectConflicts(bundle.policyRules).filter((c) => involved.includes(c.subject) || c.subject === "*");
  const concurrentCourses = conflicts.filter((c) => c.topic === "prereq_timing" && c.values.some((v) => v.value.includes("concurrent"))).map((c) => c.subject);
  const withPermission = concurrentCourses.length
    ? buildPlan(bundle, student, program, { label: `Withdraw, with permission for concurrent ${concurrentCourses.join(", ")}`, withdraw: [code], maxCoursesPerTerm, assumeConcurrentPermission: concurrentCourses })
    : null;
  return {
    course: code, isInProgress, term,
    deadline: { date: term?.withdrawDeadline ?? null, passed: term?.withdrawDeadline ? today > term.withdrawDeadline : null, sourceId: term?.sourceId ?? null },
    blockers, stay, withdraw, withPermission, comparison: comparePlans(stay, withdraw), conflicts,
  };
}

function describeBlock(e: Eligibility): string {
  const unmet: string[] = [];
  const walk = (n: Eligibility["prereq"]) => {
    if (n.kind === "course" && n.status === "unmet" && n.reason) unmet.push(n.reason);
    n.children?.forEach(walk);
  };
  walk(e.prereq);
  return unmet.join("; ");
}

// ---------- Conflicts ----------

export interface PolicyConflict {
  topic: string;
  subject: string;
  values: { value: string; ruleId: string; sourceId: string }[];
}

/** Two published rules on the same topic and subject with different values. */
export function detectConflicts(rules: PolicyRule[]): PolicyConflict[] {
  const groups = new Map<string, PolicyRule[]>();
  for (const r of rules) {
    const k = `${r.topic}|${r.subject}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: PolicyConflict[] = [];
  for (const [k, rs] of groups) {
    if (new Set(rs.map((r) => r.value)).size < 2) continue;
    const [topic, subject] = k.split("|");
    out.push({ topic, subject, values: rs.map((r) => ({ value: r.value, ruleId: r.id, sourceId: r.sourceId })) });
  }
  return out;
}
