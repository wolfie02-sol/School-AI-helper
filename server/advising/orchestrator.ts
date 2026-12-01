import { auditProgram, findProgram, type AuditResult } from "../engine/audit.js";
import { checkEligibility, downstreamCourses, ruleToText, type RuleEval } from "../engine/prereq.js";
import {
  analyzeWithdrawal, buildPlan, detectConflicts, futureTerms, offeringStatus, type Plan,
} from "../engine/scenarios.js";
import type { CatalogBundle, Program, StudentRecord, Term } from "../engine/types.js";
import type { Answer, AnswerSection, AnswerStatus, Citation } from "./answer.js";
import { parseQuestion, type Parsed } from "./intent.js";
import { applicable, rank, type Passage } from "./retrieval.js";

export interface AskContext {
  institution: { id: string; name: string; fictional: boolean };
  version: { id: string; label: string; bundle: CatalogBundle };
  /** All passages of the version the caller may see (institution + visibility already enforced). */
  passages: Passage[];
  /** Authorized student record, or null for general advising. */
  student: StudentRecord | null;
  today: string;
}

/** Draft produced by deterministic code, before any language-model wording. */
export type Draft = Omit<Answer, "id" | "provider" | "createdAt">;

/** Registers citations; only passages that passed the applicability filter can be cited. */
class Evidence {
  citations: Citation[] = [];
  unresolved = new Set<string>();
  constructor(private pool: Map<string, Passage>, private versionLabel: string) {}
  cite(sourceId: string | null | undefined): string {
    if (!sourceId) return "";
    const p = this.pool.get(sourceId);
    if (!p) { this.unresolved.add(sourceId); return ""; }
    let c = this.citations.find((x) => x.sourceId === sourceId);
    if (!c) {
      c = {
        ref: `S${this.citations.length + 1}`, sourceId, versionId: p.versionId, versionLabel: this.versionLabel, title: p.title,
        section: p.section, page: p.page, url: p.url, uploadRef: p.uploadRef, effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo,
        excerpt: p.text.slice(0, 600),
      };
      this.citations.push(c);
    }
    return `[${c.ref}]`;
  }
}

const STATUS_WORD: Record<string, string> = {
  complete: "Complete", in_progress: "In progress", planned: "Planned", pending: "Pending approval", incomplete: "Not yet met", unsupported: "Needs manual review",
};

function list(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function termName(b: CatalogBundle, code: string | null | undefined): string {
  return b.terms.find((t) => t.code === code)?.name ?? code ?? "an unknown term";
}

function progLabel(p: Program): string {
  return `${p.name} (catalog ${p.catalogYear}–${String((p.catalogYear + 1) % 100).padStart(2, "0")})`;
}

export function buildDraft(question: string, ctx: AskContext, opts: { maxCoursesOverride?: number } = {}): Draft {
  const b = ctx.version.bundle;
  const parsed = parseQuestion(question, b);
  const student = ctx.student;
  const curTerm = b.terms.find((t) => t.code === b.settings.currentTerm)!;
  const targetTerm: Term = (parsed.term && b.terms.find((t) => t.code === parsed.term)) || (["eligibility", "plan"].includes(parsed.intent) ? futureTerms(b)[0] : curTerm) || curTerm;

  // Catalog years that apply: the student's, plus any named in the question.
  const years = new Set<number>();
  if (student) years.add(student.catalogYear);
  if (student?.priorCatalogYear) years.add(student.priorCatalogYear);
  for (const m of question.matchAll(/\b(20\d\d)\b/g)) if (b.programs.some((p) => p.catalogYear === Number(m[1]))) years.add(Number(m[1]));
  if (parsed.intent === "catalog_year") for (const p of b.programs) years.add(p.catalogYear);
  if (!years.size) years.add(Math.max(...b.programs.map((p) => p.catalogYear)));

  // Program-requirement passages are bound to a catalog year; everything else to effective dates.
  const programYear = new Map<string, number>();
  for (const p of b.programs) {
    programYear.set(p.sourceId, p.catalogYear);
    for (const r of p.requirements) programYear.set(r.sourceId, p.catalogYear);
  }
  const usable = applicable(ctx.passages.map((p) => ({ ...p, catalogYear: programYear.get(p.id) ?? null })), {
    asOf: targetTerm.start, catalogYears: [...years],
  });
  const ev = new Evidence(new Map(usable.map((p) => [p.id, p])), ctx.version.label);

  const base: Draft = {
    question, mode: student ? "personal" : "general", intent: parsed.intent, status: "answered", conclusion: "", sections: [],
    requirementsAffecting: [], missingInfo: [], approvalsNeeded: [], conflicts: [], followUp: null,
    reviewRecommended: false, reviewReasons: [], unsupported: [], citations: [],
    context: {
      institution: ctx.institution, versionId: ctx.version.id, versionLabel: ctx.version.label,
      studentId: student?.id ?? null, studentName: student?.name ?? null,
      program: student ? student.program : null, catalogYear: student?.catalogYear ?? null,
      term: { code: targetTerm.code, name: targetTerm.name },
    },
    facts: { parsed }, scenario: null,
  };

  const h = new Handlers(b, ev, base, parsed, ctx, targetTerm, opts);
  if (!student) h.general(usable);
  else {
    const program = findProgram(b, student.program, student.catalogYear);
    if (!program) {
      base.status = "needs_review";
      base.conclusion = `Your program (${student.program}, catalog ${student.catalogYear}) is not configured in the published catalog, so I can't check your requirements automatically.`;
      base.reviewRecommended = true;
      base.reviewReasons.push("Student's program and catalog year are not configured.");
    } else h.personal(program, usable);
  }

  // Supporting passages from ranked retrieval (only applicable, visible ones).
  if (!base.citations.length || parsed.intent === "policy") {
    // policy answers are built from retrieval inside the handler
  }
  base.citations = ev.citations;
  if (ev.unresolved.size) {
    base.facts.unresolvedSources = [...ev.unresolved];
  }
  if (base.reviewReasons.length) base.reviewRecommended = true;
  return base;
}

class Handlers {
  constructor(
    private b: CatalogBundle, private ev: Evidence, private a: Draft, private q: Parsed,
    private ctx: AskContext, private term: Term, private opts: { maxCoursesOverride?: number },
  ) {}

  private c = (id: string | null | undefined) => this.ev.cite(id);
  private setStatus(s: AnswerStatus) {
    const order: AnswerStatus[] = ["answered", "conditional", "needs_info", "needs_review"];
    if (order.indexOf(s) > order.indexOf(this.a.status)) this.a.status = s;
  }

  // ---------------- personalized ----------------

  personal(program: Program, usable: Passage[]) {
    const s = this.ctx.student!;
    this.recordGaps(s);
    switch (this.q.intent) {
      case "remaining": return this.remaining(program);
      case "eligibility": return this.eligibility();
      case "withdrawal": return this.withdrawal(program);
      case "program_switch": return this.programSwitch(program);
      case "transfer": return this.transfer(program);
      case "plan": return this.plan(program);
      case "catalog_year": return this.catalogYear(program);
      case "elective_gap": return this.electiveGap(program);
      default: return this.policy(usable);
    }
  }

  /** Missing grades and pending approvals on file are surfaced on every personalized answer. */
  private recordGaps(s: StudentRecord) {
    for (const r of s.courses) {
      if (r.status === "completed" && !r.grade) this.a.missingInfo.push(`${r.code} (${r.term}) has no posted final grade${r.note ? ` — ${r.note}` : ""}.`);
    }
    for (const r of s.courses.filter((x) => x.status === "transfer" && x.approval === "pending")) {
      this.a.approvalsNeeded.push(`Transfer evaluation pending: ${r.transferInstitution} ${r.transferCode} → ${r.code}.`);
    }
    for (const e of s.exceptions.filter((x) => x.approval === "pending")) {
      this.a.approvalsNeeded.push(`${e.kind.replace("_", " ")} request pending: ${e.course}${e.requirement ? ` toward ${e.requirement}` : ""}.`);
    }
  }

  private audit(program: Program): AuditResult {
    const s = this.ctx.student!;
    const res = auditProgram(this.b, program, s.courses, s.exceptions);
    this.a.unsupported = res.unsupported;
    if (res.unsupported.length) {
      this.a.missingInfo.push(`Not checked automatically: ${res.unsupported.join(", ")}. An advisor or the registrar must verify ${res.unsupported.length > 1 ? "these" : "this"}.`);
    }
    return res;
  }

  private reqRows(res: AuditResult) {
    return res.requirements.map((r) => [
      `${r.label} ${this.c(r.sourceId)}`.trim(),
      STATUS_WORD[r.status],
      r.applied.map((x) => `${x.code}${x.grade ? ` (${x.grade})` : ""}${x.category !== "verified" ? ` — ${x.category.replace("_", " ")}` : ""}`).join(", ") || "—",
      r.missing.join("; ") || (r.notes.length ? r.notes.join(" ") : "—"),
    ]);
  }

  private creditParagraph(res: AuditResult): string {
    const cr = res.credits;
    return `Credits: ${cr.verified} verified, ${cr.inProgress} in progress, ${cr.pending} pending, of ${cr.required} required. GPA ${res.gpa ?? "n/a"} (minimum ${res.program.minGpa}). Total credits alone do not complete the degree; every listed requirement must be met ${this.c("cat25-double-count")}.`;
  }

  remaining(program: Program) {
    const res = this.audit(program);
    this.a.facts.audit = res;
    const open = res.requirements.filter((r) => r.status === "incomplete");
    const inProg = res.requirements.filter((r) => r.status === "in_progress");
    const pending = res.requirements.filter((r) => r.status === "pending");
    const ipCourses = this.ctx.student!.courses.filter((c) => c.status === "in_progress").map((c) => c.code);
    if (res.completeVerified) {
      this.a.conclusion = `Your record shows every configured requirement for ${progLabel(program)} complete ${this.c(program.sourceId)}.`;
    } else if (!open.length && !pending.length) {
      this.a.conclusion = `You have no requirements left to start. If your in-progress courses (${list(ipCourses)}) finish with the required grades, every configured requirement for ${progLabel(program)} will be met ${this.c(program.sourceId)}.`;
      this.setStatus("conditional");
    } else {
      const needs = open.flatMap((r) => r.missing.map((m) => `${m} (${r.label})`));
      this.a.conclusion = `You still need ${list(needs)}${pending.length ? `, and ${list(pending.map((p) => p.label))} depends on a pending approval` : ""} for ${progLabel(program)} ${this.c(program.sourceId)}.` +
        (ipCourses.length ? ` This assumes your in-progress courses (${list(ipCourses)}) finish with the required grades.` : "");
      if (ipCourses.length || pending.length) this.setStatus("conditional");
    }
    this.a.sections.push({
      heading: "Requirement status",
      paragraphs: [this.creditParagraph(res), ...res.notes],
      table: { columns: ["Requirement", "Status", "Counted courses", "Still needed / notes"], rows: this.reqRows(res) },
    });
    this.a.requirementsAffecting = res.requirements.filter((r) => r.status !== "complete").map((r) => ({ label: r.label, status: r.status, ref: this.c(r.sourceId) }));
    if (res.unsupported.length) this.a.reviewReasons.push("Some requirements cannot be evaluated automatically.");
  }

  private ruleRows(e: RuleEval, depth = 0): string[][] {
    const pad = "  ".repeat(depth);
    if (e.kind === "none") return [["None", "—", "Met"]];
    if (e.kind === "course") {
      return [[`${pad}${e.course}${e.minGrade ? ` (${e.minGrade} or better)` : ""}`, e.reason ?? "", e.status === "met" ? "Met" : e.status === "conditional" ? "Conditional" : "Not met"]];
    }
    const head = [`${pad}${e.kind === "all" ? "All of the following" : "One of the following"}`, "", e.status === "met" ? "Met" : e.status === "conditional" ? "Conditional" : "Not met"];
    return [head, ...(e.children ?? []).flatMap((c) => this.ruleRows(c, depth + 1))];
  }

  private offeringSentence(code: string, term: Term): { text: string; status: string } {
    const st = offeringStatus(this.b, code, term);
    const src = this.b.offerings.find((o) => o.course === code && o.term === term.code)?.sourceId ?? term.sourceId;
    if (st === "scheduled") return { status: st, text: `${code} is scheduled for ${term.name} ${this.c(src)}.` };
    if (st === "cancelled") return { status: st, text: `${code} is cancelled for ${term.name} ${this.c(src)}.` };
    if (st === "not_offered") return { status: st, text: `${code} is not offered in ${term.name} ${this.c(term.offeringsPublished ? src : this.b.courses.find((c) => c.code === code)?.sourceId)}.` };
    this.setStatus("conditional");
    this.a.missingInfo.push(`The ${term.name} schedule has not been published, so whether ${code} is offered is unknown.`);
    return { status: st, text: `The ${term.name} schedule is not published yet, so whether ${code} will be offered is unknown ${this.c(term.sourceId)}.` };
  }

  eligibility() {
    const s = this.ctx.student!;
    const code = this.q.courses[0];
    if (!code) return this.askFor("Which course do you want to take? For example: “Can I take DS 450 next semester?”");
    const course = this.b.courses.find((c) => c.code === code)!;
    const e = checkEligibility(this.b, s.courses, s.exceptions, code);
    this.a.facts.eligibility = e;
    const off = this.offeringSentence(code, this.term);
    const src = this.c(course.sourceId);
    const regPolicy = this.c("pol-registration");
    if (e.alreadyCompleted) {
      this.a.conclusion = `You have already completed ${code} with a passing grade, so you don't need to take it again ${src}.`;
    } else if (e.status === "met") {
      this.a.conclusion = `${off.status === "scheduled" ? "Yes." : "Your prerequisites are met."} You meet the prerequisites for ${code} ${course.title} ${src}. ${off.text}`;
    } else if (e.status === "conditional") {
      this.setStatus("conditional");
      const conds = collectLeaves(e.prereq, "conditional");
      this.a.conclusion = `Conditionally. You meet the prerequisites for ${code} in ${this.term.name} only provisionally: ${list(conds)} ${src}${regPolicy ? ` ${regPolicy}` : ""}. Registration is cancelled if a prerequisite is not completed with the required grade. ${off.text}`;
    } else {
      const missing = collectLeaves(e.prereq, "unmet");
      this.a.conclusion = `No. You don't yet meet the prerequisites for ${code}: ${list(missing)} ${src}. ${off.text}`;
    }
    for (const n of e.notes) this.a.sections.push({ heading: "Overrides on file", paragraphs: [`${n} ${this.c("pol-registration")}`] });
    this.a.sections.push({
      heading: `Prerequisites for ${code}: ${ruleToText(course.prereq)}`,
      paragraphs: e.coreqs.length ? [`Corequisites: ${e.coreqs.map((c) => `${c.course} — ${c.reason}`).join("; ")}.`] : [],
      table: { columns: ["Rule", "Your record", "Status"], rows: this.ruleRows(e.prereq) },
    });
  }

  withdrawal(program: Program) {
    const s = this.ctx.student!;
    const inProg = s.courses.filter((c) => c.status === "in_progress" && c.term === this.b.settings.currentTerm).map((c) => c.code);
    let code = this.q.courses.find((c) => inProg.includes(c)) ?? this.q.courses[0];
    if (!code && inProg.length === 1) code = inProg[0];
    if (!code) return this.askFor(`Which course are you thinking of withdrawing from? Your in-progress courses this term: ${list(inProg)}.`);
    if (!inProg.includes(code)) {
      this.a.conclusion = `${code} is not one of your in-progress courses this term (${list(inProg) || "none"}), so there is nothing to withdraw from.`;
      return this.setStatus("needs_info");
    }
    const maxCourses = this.q.maxCourses ?? this.opts.maxCoursesOverride;
    const wa = analyzeWithdrawal(this.b, s, program, code, this.ctx.today, maxCourses ?? undefined);
    this.a.facts.withdrawal = { blockers: wa.blockers, deadline: wa.deadline, conflicts: wa.conflicts, officialRecordChanged: false };
    this.a.scenario = { plans: [wa.stay, wa.withdraw, ...(wa.withPermission ? [wa.withPermission] : [])], comparison: wa.comparison };
    const wPol = this.c("pol-withdrawal-2025");
    const grad = (p: Plan) => (p.graduation.termName ? `${p.graduation.termName}${p.graduation.confidence === "tentative" ? " (tentative)" : ""}` : "beyond the planning horizon");
    const blockerCodes = wa.blockers.map((x) => x.course);
    const blockSrc = wa.blockers.map((x) => this.c(this.b.courses.find((c) => c.code === x.course)?.sourceId)).join(" ");
    const gradChanged = wa.stay.graduation.term !== wa.withdraw.graduation.term;
    if (blockerCodes.length) {
      this.a.conclusion = `Withdrawing from ${code} would block ${list(blockerCodes)}, because a withdrawn course (W) does not satisfy prerequisites ${wPol} ${blockSrc}. ` +
        (gradChanged ? `Your estimated graduation would move from ${grad(wa.stay)} to ${grad(wa.withdraw)}.` : `Your estimated graduation would stay ${grad(wa.stay)}.`);
    } else {
      this.a.conclusion = `Withdrawing from ${code} does not block any course you still need. ${gradChanged ? `Your estimated graduation would move from ${grad(wa.stay)} to ${grad(wa.withdraw)}` : `Your estimated graduation stays ${grad(wa.stay)}`} ${wPol}.`;
    }
    this.a.conclusion += " This is a what-if scenario; your official record is unchanged.";
    if (wa.withdraw.graduation.confidence === "tentative") this.setStatus("conditional");

    const dl = wa.deadline;
    this.a.sections.push({
      heading: "Deadline and effects",
      paragraphs: [
        dl.date ? `The last day to withdraw from ${this.term.name === termName(this.b, this.b.settings.currentTerm) ? "" : ""}${termName(this.b, this.b.settings.currentTerm)} courses is ${dl.date}${dl.passed ? " — this deadline has passed" : ""} ${this.c(dl.sourceId)}.` : `No withdrawal deadline is configured for this term.`,
        `A W does not affect GPA, earns no credit, and does not satisfy prerequisites or requirements; registrations that depend on the course are cancelled ${wPol}. Withdrawing can also affect financial aid, visa status and athletic eligibility, which this tool does not check.`,
      ],
    });
    if (dl.passed) { this.a.reviewReasons.push("The withdrawal deadline has passed; a late withdrawal needs approval."); }
    this.a.missingInfo.push("Financial aid, visa and athletic eligibility effects are not checked by this tool.");

    if (wa.blockers.length) {
      this.a.sections.push({
        heading: "Courses that would be blocked",
        paragraphs: [],
        table: {
          columns: ["Course", "Before withdrawal", "After withdrawal", "Needed for your program", "Why"],
          rows: wa.blockers.map((x) => [`${x.course} ${this.c(this.b.courses.find((c) => c.code === x.course)?.sourceId)}`, cap(x.before), cap(x.after), x.neededForProgram ? "Yes" : "No", x.reason]),
        },
      });
    }
    const cols = ["", wa.stay.label, wa.withdraw.label];
    const rows = wa.comparison.rows.map((r) => [r.aspect, r.a, r.b]);
    this.a.sections.push({
      heading: "Plan comparison",
      paragraphs: [
        `Both plans start next term with at most ${wa.stay.maxCoursesPerTerm} courses per term and assume in-progress courses finish with the required grade.`,
        ...wa.withdraw.graduation.reasons.map((r) => `Withdraw plan: ${r}`),
      ],
      table: { columns: cols, rows },
    });

    for (const conf of wa.conflicts) {
      const refs = conf.values.map((v) => this.c(v.sourceId)).filter(Boolean);
      const desc = `Published sources disagree on ${conf.topic.replace(/_/g, " ")} for ${conf.subject}: ${conf.values.map((v) => `“${v.value.replace(/_/g, " ")}” ${this.c(v.sourceId)}`).join(" vs ")}.`;
      this.a.conflicts.push({ description: desc, refs: refs.map((r) => r.slice(1, -1)) });
    }
    if (wa.withPermission) {
      const p = wa.withPermission;
      const material = p.graduation.term !== wa.withdraw.graduation.term;
      this.a.sections.push({
        heading: "If the department allows concurrent enrollment",
        paragraphs: [
          `${p.label}: estimated graduation ${grad(p)}. ${p.terms.filter((t) => t.courses.length).map((t) => `${t.name}: ${t.courses.map((c) => c.code).join(", ")}`).join("; ")}. This needs written permission from the department chair and cannot be approved by this tool.`,
        ],
      });
      if (material) {
        this.setStatus("needs_review");
        this.a.reviewReasons.push(`Conflicting published rules change the graduation estimate (${grad(wa.withdraw)} vs ${grad(p)}). An advisor should review before you decide.`);
        this.a.approvalsNeeded.push(`Department chair permission for concurrent enrollment (${p.spec.assumeConcurrentPermission?.join(", ")}).`);
      }
    }
    this.a.requirementsAffecting = program.requirements
      .filter((r) => r.courses.some((c) => c === code || blockerCodes.includes(c)))
      .map((r) => ({ label: r.label, status: "affected", ref: this.c(r.sourceId) }));
  }

  programSwitch(program: Program) {
    const s = this.ctx.student!;
    const res = this.audit(program);
    const prior = s.priorProgram ? findProgram(this.b, s.priorProgram, s.priorCatalogYear ?? s.catalogYear) : undefined;
    const priorRes = prior ? auditProgram(this.b, prior, s.courses, s.exceptions) : null;
    this.a.facts.audit = res;
    if (priorRes) this.a.facts.priorAudit = priorRes;
    const appliedIn = (r: AuditResult, code: string) => r.requirements.find((q) => q.applied.some((x) => x.code === code));
    const rejectedIn = (r: AuditResult, code: string) => r.requirements.flatMap((q) => q.rejected.filter((x) => x.code === code).map((x) => x.reason))[0];
    const rows: string[][] = [];
    let counts = 0, totalOnly = 0, pendingCount = 0;
    const notCounting: string[] = [];
    for (const rec of s.courses.filter((c) => c.status !== "withdrawn")) {
      const req = appliedIn(res, rec.code);
      const rej = rejectedIn(res, rec.code);
      const old = priorRes ? appliedIn(priorRes, rec.code) : undefined;
      let use: string;
      const pendingUse = req?.applied.find((x) => x.code === rec.code)?.category === "pending";
      if (req && pendingUse) { use = `${req.label} — only once approved ${this.c(req.sourceId)}`; pendingCount++; }
      else if (req) { use = `${req.label} ${this.c(req.sourceId)}`; counts++; }
      else if (rej) { use = `Not counted — ${rej}`; notCounting.push(`${rec.code} (${rej.replace(`${rec.code} `, "")})`); }
      else { use = "Total credits only"; totalOnly++; }
      const statusText = rec.status === "transfer" ? `transfer, ${rec.approval}` : rec.status.replace("_", " ");
      rows.push([rec.code, rec.grade ?? "—", statusText, use, prior ? (old ? old.label : "—") : ""]);
    }
    const catRights = this.c("cat25-catalog-rights");
    this.a.conclusion = `${counts} of your courses count toward specific requirements in ${progLabel(program)} ${this.c(program.sourceId)}` +
      (pendingCount ? `, ${pendingCount} more would count once a pending approval is granted` : "") + `; ${totalOnly} count only toward total credits` +
      (notCounting.length ? `; and ${list(notCounting)} ${notCounting.length > 1 ? "do" : "does"} not meet the requirement` : "") + ".";
    if (s.programChangeTerm) this.a.conclusion += ` You changed programs in ${termName(this.b, s.programChangeTerm)}, so you follow catalog ${s.catalogYear} ${catRights}.`;
    if (res.requirements.some((r) => r.applied.some((x) => x.category !== "verified"))) this.setStatus("conditional");
    const cols = ["Course", "Grade", "Record status", `Counts toward (${program.name})`];
    if (prior) cols.push(`Was used for (${prior.name})`);
    this.a.sections.push({ heading: "How each course applies", paragraphs: [], table: { columns: cols, rows: rows.map((r) => (prior ? r : r.slice(0, 4))) } });
    this.a.sections.push({ heading: "Requirement status in your new program", paragraphs: [this.creditParagraph(res), ...res.notes], table: { columns: ["Requirement", "Status", "Counted courses", "Still needed / notes"], rows: this.reqRows(res) } });
    this.a.requirementsAffecting = res.requirements.filter((r) => r.status !== "complete").map((r) => ({ label: r.label, status: r.status, ref: this.c(r.sourceId) }));
  }

  transfer(program: Program) {
    const s = this.ctx.student!;
    const transfers = s.courses.filter((c) => c.status === "transfer");
    const topicReq = this.q.topic === "statistics"
      ? program.requirements.find((r) => /stat/i.test(r.label) || r.courses.some((c) => c.startsWith("STAT")))
      : this.q.courses.length ? program.requirements.find((r) => r.courses.includes(this.q.courses[0])) : undefined;
    const relevant = transfers.filter((t) => !topicReq || topicReq.courses.includes(t.code) || (!!topicReq.attribute && this.b.courses.find((c) => c.code === t.code)?.attributes.includes(topicReq.attribute)));
    const policy = this.c("pol-transfer-eval");
    this.a.facts.transfers = relevant;
    if (!transfers.length) {
      const eqs = this.b.equivalencies.filter((e) => !topicReq || topicReq.courses.includes(e.localCode));
      this.a.conclusion = `There is no transfer credit on your record. Approved equivalencies that could apply${topicReq ? ` to ${topicReq.label}` : ""} are listed below ${policy}.`;
      this.a.followUp = "Which course did you take, and at which institution? Once an official transcript is evaluated, I can check it against your requirements.";
      this.setStatus("needs_info");
      this.a.sections.push({ heading: "Published equivalencies", paragraphs: [], table: { columns: ["Institution", "Course", "Equivalent to", "Status", "Minimum grade"], rows: eqs.map((e) => [e.externalInstitution, `${e.externalCode} ${e.externalTitle}`, e.localCode, e.status, e.minGrade ?? "—"]) } });
      return;
    }
    const res = this.audit(program);
    const rows: string[][] = [];
    const sentences: string[] = [];
    for (const t of (relevant.length ? relevant : transfers)) {
      const eq = this.b.equivalencies.find((e) => e.externalInstitution === t.transferInstitution && e.externalCode === t.transferCode);
      const req = program.requirements.find((r) => r.courses.includes(t.code));
      const reqRes = req ? res.requirements.find((r) => r.id === req.id) : undefined;
      const eqSrc = this.c(eq?.sourceId);
      const gradeOk = t.grade && (!eq?.minGrade || ["A", "A-", "B+", "B", "B-", "C+", "C", "C-"].indexOf(t.grade) <= ["A", "A-", "B+", "B", "B-", "C+", "C", "C-"].indexOf(eq.minGrade));
      let verdict: string;
      if (t.approval === "approved") verdict = `Counts as ${t.code}${req ? ` toward ${req.label}` : ""}.`;
      else if (t.approval === "pending") {
        verdict = `Pending — not counted yet. If approved, the ${t.grade ?? "posted"} grade ${gradeOk ? "meets" : "does not meet"} the ${eq?.minGrade ?? "required"} minimum.`;
        this.setStatus("conditional");
      } else verdict = "Denied — does not count.";
      rows.push([`${t.transferInstitution} ${t.transferCode}`, t.grade ?? "—", `${t.code} ${eqSrc}`.trim(), t.approval ?? "—", req ? `${req.label} ${this.c(req.sourceId)}` : "Total credits only", verdict]);
      if (req) {
        const others = req.courses.filter((c) => c !== t.code && !reqRes?.applied.some((x) => x.code === c && x.category === "verified"));
        if (t.approval === "pending") sentences.push(`Not yet. Your ${t.transferInstitution} ${t.transferCode} is evaluated as equivalent to ${t.code}, but the evaluation is still pending, and pending evaluations do not count toward ${req.label} ${this.c(req.sourceId)} ${policy}. If it is approved, your ${t.grade} ${gradeOk ? "meets" : "does not meet"} the ${eq?.minGrade ?? "required"} minimum and it would ${gradeOk ? `satisfy ${t.code}` : "not satisfy the requirement"}${others.length ? `; you would still need ${list(others)}` : ""}.`);
        else if (t.approval === "approved") sentences.push(`Yes. Your ${t.transferInstitution} ${t.transferCode} is an approved equivalent of ${t.code} and counts toward ${req.label} ${this.c(req.sourceId)} ${policy}.`);
        else sentences.push(`No. The equivalency for ${t.transferInstitution} ${t.transferCode} was denied ${policy}.`);
      }
    }
    this.a.conclusion = sentences[0] ?? `Your transfer credit counts toward total credits but not toward ${topicReq ? topicReq.label : "a specific requirement"} ${policy}.`;
    this.a.sections.push({ heading: "Transfer credit on your record", paragraphs: sentences.slice(1), table: { columns: ["Transfer course", "Grade", "Local equivalent", "Evaluation", "Requirement", "Result"], rows } });
    if (topicReq) this.a.requirementsAffecting.push({ label: topicReq.label, status: res.requirements.find((r) => r.id === topicReq.id)?.status ?? "", ref: this.c(topicReq.sourceId) });
  }

  plan(program: Program) {
    const s = this.ctx.student!;
    const max = this.q.maxCourses ?? this.opts.maxCoursesOverride ?? this.b.settings.defaultMaxCoursesPerTerm;
    const terms = this.q.semesters ?? 2;
    const plan = buildPlan(this.b, s, program, { label: `${terms}-semester plan, max ${max} courses`, maxCoursesPerTerm: max, maxTerms: terms });
    this.a.facts.plan = plan;
    this.a.scenario = { plans: [plan], comparison: null };
    const maxLoad = this.b.policyRules.find((r) => r.topic === "max_courses_per_term");
    const unknown = plan.terms.flatMap((t) => t.courses.filter((c) => c.offering === "unknown").map((c) => `${c.code} (${t.name})`));
    const grad = plan.graduation;
    if (grad.term) {
      this.a.conclusion = `This ${terms}-semester plan, with no more than ${max} courses per term, completes every configured requirement by ${grad.termName}${grad.confidence === "tentative" ? ", but it depends on offerings that are not yet published" : ""} ${this.c(program.sourceId)}.`;
    } else {
      this.a.conclusion = `With no more than ${max} courses per term, you cannot finish within ${terms} semesters. After this plan you would still need ${list(plan.unscheduled.map((u) => u.code))} ${this.c(program.sourceId)}.`;
    }
    if (unknown.length) { this.setStatus("conditional"); this.a.missingInfo.push(`Offering unknown (schedule not published): ${list(unknown)}.`); }
    if (maxLoad && max > Number(maxLoad.value)) this.a.missingInfo.push(`More than ${maxLoad.value} courses per term needs overload approval ${this.c(maxLoad.sourceId)}.`);
    const rows = plan.terms.flatMap((t) => (t.courses.length ? t.courses : [{ code: "—", title: "No courses could be scheduled", credits: 0, offering: "n/a" as const, satisfies: [], notes: [] }]).map((c) => [
      t.name, `${c.code}${c.title ? ` ${c.title}` : ""}`, String(c.credits),
      c.offering === "scheduled" ? `Scheduled ${this.c(this.b.offerings.find((o) => o.course === c.code && o.term === t.term)?.sourceId)}`.trim() : c.offering === "unknown" ? `Unknown — schedule not published ${this.c(this.b.terms.find((x) => x.code === t.term)?.sourceId)}`.trim() : "—",
      c.satisfies.map((id) => program.requirements.find((r) => r.id === id)?.label ?? id).join(", ") || (c.code.startsWith("ELECTIVE") ? "Total credits" : "—"),
    ]));
    this.a.sections.push({ heading: "Proposed plan (hypothetical — not a registration)", paragraphs: plan.assumptions, table: { columns: ["Term", "Course", "Credits", "Offering", "Counts toward"], rows } });
    if (plan.unscheduled.length) this.a.sections.push({ heading: "Not scheduled in this plan", paragraphs: plan.unscheduled.map((u) => `${u.code}: ${u.reason}`) });
    this.a.requirementsAffecting = plan.requirementsAfterPlan.map((r) => ({ label: r.label, status: r.status, ref: this.c(program.requirements.find((x) => x.id === r.id)?.sourceId) }));
    if (program.requirements.some((r) => !["all_of", "choose_n", "credits_from"].includes(r.type))) this.audit(program);
  }

  catalogYear(program: Program) {
    const latest = this.b.programs.filter((p) => p.code === program.code).sort((x, y) => y.catalogYear - x.catalogYear)[0];
    const rights = this.c("cat25-catalog-rights");
    this.a.facts.catalog = { studentCatalogYear: program.catalogYear, latestCatalogYear: latest.catalogYear };
    if (latest.catalogYear === program.catalogYear) {
      this.a.conclusion = `The ${progLabel(program)} requirements apply to you ${this.c(program.sourceId)}. That is the most recent published catalog for your program, set by your catalog year ${rights}.`;
    } else {
      this.a.conclusion = `The ${progLabel(program)} requirements apply to you, not the current ${latest.catalogYear} catalog ${this.c(program.sourceId)} ${rights}. You may elect the newer catalog, but you must then meet all of its requirements.`;
    }
    const labels = [...new Set([...program.requirements, ...latest.requirements].map((r) => r.label))];
    const describe = (p: Program, label: string) => {
      const r = p.requirements.find((x) => x.label === label);
      if (!r) return "—";
      const body = r.type === "credits_from" ? `${r.credits} credits of ${r.attribute}` : r.type === "choose_n" ? `${r.n} of ${r.courses.join(", ")}` : r.courses.length ? r.courses.join(", ") : r.type;
      return `${body}${r.minGrade ? ` (min ${r.minGrade})` : ""} ${this.c(r.sourceId)}`.trim();
    };
    const rows = labels.map((l) => [l, describe(program, l), describe(latest, l)]);
    rows.push(["Total credits", String(program.totalCredits), String(latest.totalCredits)]);
    this.a.sections.push({
      heading: latest.catalogYear === program.catalogYear ? "Your requirements" : `Catalog ${program.catalogYear} vs ${latest.catalogYear}`,
      paragraphs: [],
      table: { columns: ["Requirement", `Your catalog (${program.catalogYear})`, `Current catalog (${latest.catalogYear})`], rows: latest.catalogYear === program.catalogYear ? rows.map((r) => r.slice(0, 2)) : rows },
    });
    if (latest.catalogYear !== program.catalogYear) {
      const res = this.audit(program);
      const alt = auditProgram(this.b, latest, this.ctx.student!.courses, this.ctx.student!.exceptions);
      const remain = (r: AuditResult) => r.requirements.filter((x) => x.status === "incomplete").map((x) => x.label);
      this.a.sections.push({ heading: "What would change if you switched catalogs", paragraphs: [`Under your catalog, not yet met: ${list(remain(res)) || "none"}. Under the ${latest.catalogYear} catalog, not yet met: ${list(remain(alt)) || "none"}. Changing catalogs requires a request through your advisor.`] });
    }
  }

  electiveGap(program: Program) {
    const s = this.ctx.student!;
    const res = this.audit(program);
    this.a.facts.audit = res;
    const elec = res.requirements.filter((r) => r.type === "credits_from" && r.status !== "complete");
    const cr = res.credits;
    const totalPotential = cr.verified + cr.inProgress + cr.pending;
    const dc = this.c("cat25-double-count");
    if (!elec.length) {
      const open = res.requirements.filter((r) => r.status === "incomplete");
      this.a.conclusion = open.length
        ? `Your electives are complete. What is still missing is ${list(open.map((r) => r.label))}. Total credits do not replace specific requirements ${dc}.`
        : `Your record does not show a missing elective. If your audit report shows one, it may be using different data; an advisor can compare them.`;
      if (!open.length) this.a.reviewReasons.push("Student reports an audit discrepancy that the configured rules do not reproduce.");
      return;
    }
    const r = elec[0];
    const req = program.requirements.find((x) => x.id === r.id)!;
    const rej = r.rejected.map((x) => x.reason);
    this.a.conclusion = `You have ${totalPotential} credits${totalPotential >= program.totalCredits ? `, more than the ${program.totalCredits} required` : ""}, but the audit checks each requirement separately ${dc}. ${r.label} needs ${req.credits} credits from ${req.attribute ?? "the listed"} courses with ${r.minGrade} or better ${this.c(r.sourceId)}; only ${r.creditsApplied} credit${r.creditsApplied === 1 ? "" : "s"} count${r.applied.length ? ` (${list(r.applied.map((x) => x.code))})` : ""}.` +
      (rej.length ? ` ${list(rej)}.` : "") + (r.notes.length ? ` ${r.notes.join(" ")}` : "");
    if (r.notes.some((n) => /pending/.test(n))) this.setStatus("conditional");
    const attrCourses = this.b.courses.filter((c) => req.attribute && c.attributes.includes(req.attribute));
    const rows = attrCourses.map((c) => {
      const applied = r.applied.find((x) => x.code === c.code);
      const rejected = r.rejected.find((x) => x.code === c.code);
      const rec = s.courses.filter((x) => x.code === c.code);
      const usedElsewhere = res.requirements.find((q) => q.id !== r.id && q.applied.some((x) => x.code === c.code));
      return [
        `${c.code} ${c.title}`, String(c.credits), rec.map((x) => x.grade ?? x.status.replace("_", " ")).join(", ") || "Not taken",
        applied ? "Yes" : "No",
        applied ? "" : rejected ? rejected.reason : usedElsewhere ? `Used for ${usedElsewhere.label}` : "Not taken",
      ];
    });
    this.a.sections.push({ heading: `${r.label}: courses that could count`, paragraphs: [this.creditParagraph(res)], table: { columns: ["Course", "Credits", "Your grade", "Counts?", "Why not"], rows } });
    this.a.requirementsAffecting = [{ label: r.label, status: r.status, ref: this.c(r.sourceId) }];
  }

  // ---------------- general (no student record) ----------------

  general(usable: Passage[]) {
    const b = this.b;
    const signIn = "Sign in for an answer based on your own record.";
    const programHint = /data science/i.test(this.a.question) ? "DS-BS" : /biolog/i.test(this.a.question) ? "BIO-BS" : null;
    const latestProgram = (code: string) => b.programs.filter((p) => p.code === code).sort((x, y) => y.catalogYear - x.catalogYear)[0];
    switch (this.q.intent) {
      case "eligibility":
      case "withdrawal": {
        const code = this.q.courses[0];
        if (!code) break;
        const course = b.courses.find((c) => c.code === code)!;
        if (this.q.intent === "eligibility") {
          const off = this.offeringSentence(code, this.term);
          this.a.conclusion = `${code} ${course.title} requires ${ruleToText(course.prereq)} ${this.c(course.sourceId)}. ${off.text} ${signIn}`;
          this.a.sections.push({ heading: "Prerequisite rule", paragraphs: [`In-progress prerequisites count provisionally; registration is cancelled if the required grade is not earned ${this.c("pol-registration")}.`] });
        } else {
          const down = downstreamCourses(b, code);
          const dl = b.terms.find((t) => t.code === b.settings.currentTerm);
          this.a.conclusion = `A withdrawal (W) from ${code} earns no credit and does not satisfy prerequisites ${this.c("pol-withdrawal-2025")}. Courses that list ${code} as a prerequisite, directly or through a chain: ${list(down) || "none"} ${this.c(course.sourceId)}. ${signIn}`;
          if (dl?.withdrawDeadline) this.a.sections.push({ heading: "Deadline", paragraphs: [`The last day to withdraw in ${dl.name} is ${dl.withdrawDeadline} ${this.c(dl.sourceId)}.`] });
        }
        return;
      }
      case "transfer": {
        const eqs = b.equivalencies.filter((e) => this.q.topic !== "statistics" || e.localCode.startsWith("STAT"));
        this.a.conclusion = `Transfer courses count toward requirements only when their equivalency is approved and the grade meets the listed minimum; pending evaluations do not count ${this.c("pol-transfer-eval")}. ${signIn}`;
        this.a.sections.push({ heading: "Published equivalencies", paragraphs: [], table: { columns: ["Institution", "Course", "Equivalent to", "Status", "Minimum grade"], rows: eqs.map((e) => [e.externalInstitution, `${e.externalCode} ${e.externalTitle}`, `${e.localCode} ${this.c(e.sourceId)}`.trim(), e.status, e.minGrade ?? "—"]) } });
        return;
      }
      case "remaining":
      case "catalog_year":
      case "elective_gap":
      case "program_switch":
      case "plan": {
        if (!programHint) break;
        const p = latestProgram(programHint);
        this.a.conclusion = `${progLabel(p)} requires ${p.totalCredits} credits and the requirements below ${this.c(p.sourceId)}. Total credits alone do not complete the degree ${this.c("cat25-double-count")}. ${signIn}`;
        this.a.sections.push({
          heading: "Program requirements", paragraphs: [],
          table: { columns: ["Requirement", "Rule", "Minimum grade"], rows: p.requirements.map((r) => [`${r.label} ${this.c(r.sourceId)}`.trim(), r.type === "credits_from" ? `${r.credits} credits of ${r.attribute}` : r.type === "choose_n" ? `${r.n} of ${r.courses.join(", ")}` : r.type === "all_of" ? r.courses.join(", ") : `${r.type} (verified manually)`, r.minGrade ?? p.defaultMinGrade]) },
        });
        return;
      }
    }
    if (this.q.intent !== "policy" && this.q.personal) {
      this.a.followUp = this.q.intent === "eligibility" || this.q.intent === "withdrawal"
        ? "Which course do you mean? You can also sign in so I can check your record."
        : "This depends on your academic record. Sign in for a personalized answer, or name the program (for example, Data Science) for its general requirements.";
      this.setStatus("needs_info");
    }
    this.policy(usable);
  }

  policy(usable: Passage[]) {
    const hits = rank(usable, this.a.question, this.q.courses, 4);
    this.a.facts.retrieved = hits.map((h) => h.id);
    if (!hits.length) {
      if (!this.a.conclusion) this.a.conclusion = "I couldn't find a published rule that answers this question. An advisor can help.";
      this.a.reviewReasons.push("No published source matched the question.");
      return;
    }
    const first = (t: string) => t.replace(/\s+/g, " ").split(/(?<=[.!?])\s/).slice(0, 2).join(" ");
    if (!this.a.conclusion) this.a.conclusion = `${first(hits[0].text)} ${this.c(hits[0].id)}`;
    this.a.sections.push({
      heading: "Relevant published rules",
      paragraphs: hits.map((h) => `${h.title}, ${h.section}: ${first(h.text)} ${this.c(h.id)}`),
    });
  }

  private askFor(question: string) {
    this.a.followUp = question;
    this.a.conclusion = question;
    this.setStatus("needs_info");
  }
}

function collectLeaves(e: RuleEval, status: "unmet" | "conditional"): string[] {
  if (e.kind === "course") return e.status === status && e.reason ? [e.reason] : [];
  if (e.kind === "any" && status === "unmet" && e.status === "unmet") {
    return [`one of: ${(e.children ?? []).map((c) => (c.kind === "course" ? c.reason ?? c.course! : "a group")).join(" / ")}`];
  }
  if (e.kind === "any" && e.status === "met") return [];
  return (e.children ?? []).flatMap((c) => collectLeaves(c, status));
}

function cap(s: string) { return s.charAt(0).toUpperCase() + s.slice(1); }

export { detectConflicts };
