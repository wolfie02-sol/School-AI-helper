import { parse } from "csv-parse/sync";
import {
  findPrereqCycle, isCourseCode, isLetterGrade, normalizeCourseCode, parsePrereq, PrereqParseError, ruleCourses,
} from "../engine/prereq.js";
import type {
  CatalogBundle, Course, Equivalency, InstitutionSettings, Offering, PolicyRule, Program, Requirement, Term,
} from "../engine/types.js";

export const CSV_KINDS = ["terms", "courses", "offerings", "equivalencies", "programs", "requirements", "policy_rules"] as const;
export type CsvKind = (typeof CSV_KINDS)[number];

export const CSV_COLUMNS: Record<CsvKind, string[]> = {
  terms: ["code", "name", "start_date", "end_date", "withdraw_deadline", "offerings_published", "source_id"],
  courses: ["code", "title", "credits", "prerequisites", "corequisites", "attributes", "typical_terms", "source_id"],
  offerings: ["course_code", "term", "status", "source_id"],
  equivalencies: ["external_institution", "external_code", "external_title", "local_code", "status", "min_grade", "effective_from", "source_id"],
  programs: ["program_code", "catalog_year", "name", "total_credits", "min_gpa", "default_min_grade", "source_id"],
  requirements: ["program_code", "catalog_year", "requirement_id", "label", "type", "courses", "n", "credits", "attribute", "min_grade", "source_id"],
  policy_rules: ["rule_id", "topic", "subject", "value", "source_id"],
};

const REQUIRED: Record<CsvKind, string[]> = {
  terms: ["code", "name", "start_date", "end_date", "offerings_published"],
  courses: ["code", "title", "credits"],
  offerings: ["course_code", "term", "status"],
  equivalencies: ["external_institution", "external_code", "local_code", "status"],
  programs: ["program_code", "catalog_year", "name", "total_credits"],
  requirements: ["program_code", "catalog_year", "requirement_id", "label", "type"],
  policy_rules: ["rule_id", "topic", "subject", "value", "source_id"],
};

export interface RowError {
  row: number; // 1-based data row (header is row 0)
  column: string | null;
  value: string | null;
  message: string;
}

export interface DiffEntry {
  key: string;
  change: "added" | "changed" | "removed";
  fields?: { field: string; before: unknown; after: unknown }[];
}

export interface CsvImportResult {
  kind: CsvKind;
  rowCount: number;
  errors: RowError[];
  warnings: RowError[];
  diff: DiffEntry[];
  bundle: CatalogBundle | null; // merged bundle, only when there are no errors
}

type Row = Record<string, string>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TERM_RE = /^\d{4}(FA|SP|SU)$/;
const RESERVED_TYPES = ["all_of", "choose_n", "credits_from"];

export function emptyBundle(institutionId: string, settings: InstitutionSettings): CatalogBundle {
  return { institutionId, settings, terms: [], courses: [], offerings: [], equivalencies: [], programs: [], policyRules: [], freshness: {} };
}

function list(v: string | undefined, sep = ";"): string[] {
  return (v ?? "").split(sep).map((s) => s.trim()).filter(Boolean);
}

/**
 * Validate and merge one CSV file into a copy of `base`. Rows are upserted by
 * key; a row with action=delete removes the item. Nothing is published here.
 */
export function importCsv(kind: CsvKind, text: string, base: CatalogBundle, knownSourceIds: Set<string>): CsvImportResult {
  const errors: RowError[] = [];
  const warnings: RowError[] = [];
  let rows: Row[];
  try {
    rows = parse(text, { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true });
  } catch (e) {
    return { kind, rowCount: 0, errors: [{ row: 0, column: null, value: null, message: `File is not valid CSV: ${(e as Error).message}` }], warnings, diff: [], bundle: null };
  }
  const header = rows.length ? Object.keys(rows[0]) : (text.split(/\r?\n/)[0] ?? "").split(",").map((h) => h.trim().toLowerCase());
  const missingCols = REQUIRED[kind].filter((c) => !header.includes(c));
  if (missingCols.length) {
    return {
      kind, rowCount: rows.length, warnings, diff: [], bundle: null,
      errors: [{ row: 0, column: missingCols.join(", "), value: null, message: `Missing required column(s): ${missingCols.join(", ")}. Expected header: ${CSV_COLUMNS[kind].join(",")}` }],
    };
  }
  const unknownCols = header.filter((h) => !CSV_COLUMNS[kind].includes(h) && h !== "action");
  if (unknownCols.length) warnings.push({ row: 0, column: unknownCols.join(", "), value: null, message: "Unknown column(s) will be ignored." });

  const next: CatalogBundle = structuredClone(base);
  const diff: DiffEntry[] = [];
  const seenKeys = new Map<string, number>();
  const err = (row: number, column: string | null, value: string | null, message: string) => errors.push({ row, column, value, message });
  const deferred: (() => void)[] = []; // cross-reference checks after all rows are merged

  rows.forEach((r, idx) => {
    const rowNo = idx + 1;
    for (const c of REQUIRED[kind]) if (!r[c]) err(rowNo, c, r[c] ?? "", `"${c}" is required.`);
    const action = (r.action || "upsert").toLowerCase();
    if (!["upsert", "delete"].includes(action)) err(rowNo, "action", r.action, `action must be "upsert" or "delete".`);
    if (r.source_id && !knownSourceIds.has(r.source_id)) {
      warnings.push({ row: rowNo, column: "source_id", value: r.source_id, message: "source_id does not match a published or staged source passage; citations for this row will not resolve until that source is imported." });
    }
    const before = errors.length;
    const parsed = parseRow(kind, r, rowNo, err);
    if (errors.length > before || !parsed) return;
    if (seenKeys.has(parsed.key)) { err(rowNo, null, parsed.key, `Duplicate key ${parsed.key} (also on row ${seenKeys.get(parsed.key)}).`); return; }
    seenKeys.set(parsed.key, rowNo);
    const entry = merge(kind, next, parsed.key, parsed.value, action === "delete", rowNo, err);
    if (entry) diff.push(entry);
    deferred.push(() => crossCheck(kind, next, parsed.value, rowNo, err));
  });

  deferred.forEach((f) => f());
  if (kind === "courses" || kind === "requirements") {
    const cyc = findPrereqCycle(next.courses);
    if (cyc) err(0, "prerequisites", cyc.join(" → "), `Prerequisite cycle detected: ${cyc.join(" → ")}.`);
  }
  errors.sort((a, b) => a.row - b.row);
  if (!errors.length) next.freshness = { ...next.freshness, [kind]: new Date().toISOString() };
  return { kind, rowCount: rows.length, errors, warnings, diff, bundle: errors.length ? null : next };
}

type ErrFn = (row: number, column: string | null, value: string | null, message: string) => void;

function parseRow(kind: CsvKind, r: Row, row: number, err: ErrFn): { key: string; value: unknown } | null {
  const num = (col: string, opts: { int?: boolean; min?: number; optional?: boolean } = {}): number | null => {
    const v = r[col];
    if (!v) { if (!opts.optional) err(row, col, v ?? "", `"${col}" is required.`); return null; }
    const n = Number(v);
    if (!Number.isFinite(n) || (opts.int && !Number.isInteger(n)) || (opts.min !== undefined && n < opts.min)) {
      err(row, col, v, `"${col}" must be ${opts.int ? "a whole number" : "a number"}${opts.min !== undefined ? ` ≥ ${opts.min}` : ""}.`);
      return null;
    }
    return n;
  };
  const date = (col: string, optional = true): string | null => {
    const v = r[col];
    if (!v) { if (!optional) err(row, col, "", `"${col}" is required.`); return null; }
    if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v))) { err(row, col, v, `"${col}" must be a date in YYYY-MM-DD format.`); return null; }
    return v;
  };
  const grade = (col: string): string | null => {
    const v = (r[col] ?? "").toUpperCase();
    if (!v) return null;
    if (!isLetterGrade(v)) { err(row, col, r[col], `Unknown grade "${r[col]}". Use letter grades like C, C-, B+.`); return null; }
    return v;
  };
  const code = (col: string): string => {
    const c = normalizeCourseCode(r[col] ?? "");
    if (r[col] && !isCourseCode(c)) err(row, col, r[col], `"${r[col]}" is not a course code like "STAT 201".`);
    return c;
  };
  const bool = (col: string): boolean => {
    const v = (r[col] ?? "").toLowerCase();
    if (!["true", "false", "yes", "no", "1", "0"].includes(v)) err(row, col, r[col], `"${col}" must be true or false.`);
    return ["true", "yes", "1"].includes(v);
  };

  switch (kind) {
    case "terms": {
      if (r.code && !TERM_RE.test(r.code)) err(row, "code", r.code, `Term code must look like 2027SP (year + FA/SP/SU).`);
      const t: Term = {
        code: r.code, name: r.name, start: date("start_date", false) ?? "", end: date("end_date", false) ?? "",
        withdrawDeadline: date("withdraw_deadline"), offeringsPublished: bool("offerings_published"), sourceId: r.source_id ?? "",
      };
      if (t.start && t.end && t.end < t.start) err(row, "end_date", r.end_date, "end_date is before start_date.");
      if (t.withdrawDeadline && t.end && (t.withdrawDeadline > t.end || t.withdrawDeadline < t.start)) err(row, "withdraw_deadline", r.withdraw_deadline, "withdraw_deadline must fall within the term.");
      return { key: t.code, value: t };
    }
    case "courses": {
      const c: Course = {
        code: code("code"), title: r.title, credits: num("credits", { min: 0 }) ?? 0, prereq: null, prereqText: r.prerequisites ?? "",
        coreqs: list(r.corequisites).map(normalizeCourseCode), attributes: list(r.attributes).map((a) => a.toUpperCase()),
        typicalTerms: list(r.typical_terms).map((x) => x.toUpperCase()), sourceId: r.source_id ?? "",
      };
      for (const t of c.typicalTerms) if (!["FA", "SP", "SU"].includes(t)) err(row, "typical_terms", r.typical_terms, `typical_terms values must be FA, SP or SU (separated by ";").`);
      try { c.prereq = parsePrereq(r.prerequisites ?? ""); } catch (e) {
        if (e instanceof PrereqParseError) err(row, "prerequisites", r.prerequisites, e.message); else throw e;
      }
      return { key: c.code, value: c };
    }
    case "offerings": {
      const status = (r.status ?? "").toLowerCase();
      if (!["scheduled", "cancelled"].includes(status)) err(row, "status", r.status, `status must be "scheduled" or "cancelled".`);
      const o: Offering = { course: code("course_code"), term: r.term, status: status as Offering["status"], sourceId: r.source_id ?? "" };
      return { key: `${o.course}@${o.term}`, value: o };
    }
    case "equivalencies": {
      const status = (r.status ?? "").toLowerCase();
      if (!["approved", "pending", "denied"].includes(status)) err(row, "status", r.status, `status must be approved, pending or denied.`);
      const e: Equivalency = {
        externalInstitution: r.external_institution, externalCode: r.external_code.toUpperCase(), externalTitle: r.external_title ?? "",
        localCode: code("local_code"), status: status as Equivalency["status"], minGrade: grade("min_grade"),
        effectiveFrom: date("effective_from") ?? "", sourceId: r.source_id ?? "",
      };
      return { key: `${e.externalInstitution}|${e.externalCode}`, value: e };
    }
    case "programs": {
      const p: Program = {
        code: r.program_code.toUpperCase(), catalogYear: num("catalog_year", { int: true, min: 1900 }) ?? 0, name: r.name,
        totalCredits: num("total_credits", { min: 0 }) ?? 0, minGpa: num("min_gpa", { min: 0, optional: true }) ?? 2.0,
        defaultMinGrade: grade("default_min_grade") ?? "C", sourceId: r.source_id ?? "", requirements: [],
      };
      return { key: `${p.code}@${p.catalogYear}`, value: p };
    }
    case "requirements": {
      const type = (r.type ?? "").toLowerCase();
      const req: Requirement & { programCode: string; catalogYear: number } = {
        programCode: (r.program_code ?? "").toUpperCase(), catalogYear: num("catalog_year", { int: true }) ?? 0,
        id: r.requirement_id, label: r.label, type, courses: list(r.courses).map(normalizeCourseCode),
        n: num("n", { int: true, min: 1, optional: true }), credits: num("credits", { min: 0, optional: true }),
        attribute: r.attribute ? r.attribute.toUpperCase() : null, minGrade: grade("min_grade"), sourceId: r.source_id ?? "",
      };
      for (const c of req.courses) if (!isCourseCode(c)) err(row, "courses", r.courses, `"${c}" is not a course code.`);
      if (type === "all_of" && !req.courses.length) err(row, "courses", r.courses, "all_of requirements need at least one course.");
      if (type === "choose_n" && (!req.n || req.courses.length < req.n)) err(row, "n", r.n, "choose_n needs n and at least n listed courses.");
      if (type === "credits_from" && (!req.credits || (!req.attribute && !req.courses.length))) err(row, "credits", r.credits, "credits_from needs credits and an attribute or course list.");
      return { key: `${req.programCode}@${req.catalogYear}#${req.id}`, value: req };
    }
    case "policy_rules": {
      const p: PolicyRule = { id: r.rule_id, topic: r.topic.toLowerCase(), subject: r.subject === "*" ? "*" : normalizeCourseCode(r.subject), value: r.value, sourceId: r.source_id };
      return { key: p.id, value: p };
    }
  }
}

function upsert<T>(arr: T[], keyOf: (t: T) => string, key: string, value: T | null, label: string): DiffEntry | null {
  const i = arr.findIndex((x) => keyOf(x) === key);
  if (value === null) {
    if (i < 0) return null;
    arr.splice(i, 1);
    return { key: label, change: "removed" };
  }
  if (i < 0) { arr.push(value); return { key: label, change: "added" }; }
  const before = arr[i] as Record<string, unknown>;
  const fields = Object.keys(value as object)
    .filter((f) => f !== "requirements" && JSON.stringify(before[f]) !== JSON.stringify((value as Record<string, unknown>)[f]))
    .map((f) => ({ field: f, before: before[f], after: (value as Record<string, unknown>)[f] }));
  if (!fields.length) return null;
  arr[i] = { ...(before as object), ...(value as object) } as T;
  return { key: label, change: "changed", fields };
}

function merge(kind: CsvKind, b: CatalogBundle, key: string, value: unknown, del: boolean, row: number, err: ErrFn): DiffEntry | null {
  switch (kind) {
    case "terms": return upsert(b.terms, (t) => t.code, key, del ? null : (value as Term), `term ${key}`);
    case "courses": return upsert(b.courses, (c) => c.code, key, del ? null : (value as Course), `course ${key}`);
    case "offerings": return upsert(b.offerings, (o) => `${o.course}@${o.term}`, key, del ? null : (value as Offering), `offering ${key}`);
    case "equivalencies": return upsert(b.equivalencies, (e) => `${e.externalInstitution}|${e.externalCode}`, key, del ? null : (value as Equivalency), `equivalency ${key}`);
    case "programs": return upsert(b.programs, (p) => `${p.code}@${p.catalogYear}`, key, del ? null : (value as Program), `program ${key}`);
    case "policy_rules": return upsert(b.policyRules, (p) => p.id, key, del ? null : (value as PolicyRule), `policy rule ${key}`);
    case "requirements": {
      const { programCode, catalogYear, ...req } = value as Requirement & { programCode: string; catalogYear: number };
      const prog = b.programs.find((p) => p.code === programCode && p.catalogYear === catalogYear);
      if (!prog) { err(row, "program_code", `${programCode} ${catalogYear}`, `Program ${programCode} (catalog ${catalogYear}) does not exist. Import it in programs.csv first.`); return null; }
      return upsert(prog.requirements, (r) => r.id, req.id, del ? null : req, `requirement ${key}`);
    }
  }
}

function crossCheck(kind: CsvKind, b: CatalogBundle, value: unknown, row: number, err: ErrFn) {
  const courses = new Set(b.courses.map((c) => c.code));
  const terms = new Set(b.terms.map((t) => t.code));
  if (kind === "courses") {
    const c = value as Course;
    if (!courses.has(c.code)) return; // deleted
    for (const p of ruleCourses(c.prereq)) if (!courses.has(p)) err(row, "prerequisites", c.prereqText, `Prerequisite ${p} is not a known course. Add it to courses.csv or fix the code.`);
    for (const q of c.coreqs) if (!courses.has(q)) err(row, "corequisites", q, `Corequisite ${q} is not a known course.`);
  }
  if (kind === "offerings") {
    const o = value as Offering;
    if (!courses.has(o.course)) err(row, "course_code", o.course, `Course ${o.course} is not in the catalog.`);
    if (!terms.has(o.term)) err(row, "term", o.term, `Term ${o.term} is not defined. Import it in terms.csv first.`);
  }
  if (kind === "equivalencies") {
    const e = value as Equivalency;
    if (!courses.has(e.localCode)) err(row, "local_code", e.localCode, `Local course ${e.localCode} is not in the catalog.`);
  }
  if (kind === "requirements") {
    const r = value as Requirement;
    if (!RESERVED_TYPES.includes(r.type)) return; // unsupported types are stored and flagged at audit time
    for (const c of r.courses) if (!courses.has(c)) err(row, "courses", c, `Course ${c} is not in the catalog.`);
    if (r.attribute && !b.courses.some((c) => c.attributes.includes(r.attribute!))) err(row, "attribute", r.attribute, `No course carries attribute ${r.attribute}.`);
  }
}

/** Build a full bundle from a folder of CSV text (used by seeding and tests). */
export function buildBundle(
  institutionId: string,
  settings: InstitutionSettings,
  files: Partial<Record<CsvKind, string>>,
  knownSourceIds: Set<string>,
): { bundle: CatalogBundle; problems: string[] } {
  let bundle = emptyBundle(institutionId, settings);
  const problems: string[] = [];
  for (const kind of CSV_KINDS) {
    const text = files[kind];
    if (text === undefined) continue;
    const res = importCsv(kind, text, bundle, knownSourceIds);
    for (const e of res.errors) problems.push(`${kind}.csv row ${e.row}: ${e.message}`);
    for (const w of res.warnings) problems.push(`${kind}.csv row ${w.row} (warning): ${w.message}`);
    if (res.bundle) bundle = res.bundle;
  }
  return { bundle, problems };
}
