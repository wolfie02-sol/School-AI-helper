// Integration tests for the MVP acceptance checks. Each test runs the real
// Express app against an in-memory PostgreSQL (PGlite) loaded with the
// synthetic seed data, in demo mode (no language model).
import fs from "node:fs";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import type { Answer } from "../server/advising/answer.js";
import { keepKnownRefs, minimizeForModel } from "../server/advising/llm.js";
import { buildDraft } from "../server/advising/orchestrator.js";
import { migrate, openDb, type Db } from "../server/db.js";
import { auditProgram, findProgram } from "../server/engine/audit.js";
import { evaluateRule, parsePrereq } from "../server/engine/prereq.js";
import { textForModel } from "../server/imports/policy.js";
import { getPassages, getPublishedVersion, seedDatabase } from "../server/repo.js";
import { loadAllSeeds, type InstitutionSeed } from "../server/seedData.js";

const TODAY = "2026-12-01";
let seeds: InstitutionSeed[];

async function freshApp() {
  const db = await openDb({ pgliteDir: null });
  await migrate(db);
  await seedDatabase(db, seeds);
  return { db, app: createApp({ db, quiet: true, today: () => TODAY }) };
}

async function login(app: ReturnType<typeof createApp>, userId: string) {
  const agent = request.agent(app);
  await agent.post("/api/auth/login").send({ userId, password: "demo" }).expect(200);
  return agent;
}

async function ask(agent: request.Agent | ReturnType<typeof request>, question: string, extra: Record<string, unknown> = {}) {
  const res = await (agent as request.Agent).post("/api/ask").send({ question, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Answer;
}

const flat = (a: Answer) => JSON.stringify(a);

let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  seeds = await loadAllSeeds();
  ({ db, app } = await freshApp());
}, 60_000);

afterAll(async () => { await db?.close(); });

describe("1. General advising without a student record", () => {
  it("answers a policy question anonymously and exposes no record", async () => {
    const a = await ask(request.agent(app), "What happens if I withdraw from DS 340?");
    expect(a.mode).toBe("general");
    expect(a.context.studentId).toBeNull();
    expect(a.facts.audit).toBeUndefined();
    expect(a.citations.length).toBeGreaterThan(0);
    expect(a.conclusion).toMatch(/DS 450/);
    for (const name of ["Maya", "Jordan", "Priya", "S1001"]) expect(flat(a)).not.toContain(name);
  });

  it("refuses personalized mode without signing in", async () => {
    const res = await request(app).post("/api/ask").send({ question: "What do I still need?", studentId: "S1001" });
    expect(res.status).toBe(401);
  });

  it("a signed-in student can still choose general mode", async () => {
    const maya = await login(app, "u-maya");
    const a = await ask(maya, "Can I take DS 450 next semester?", { mode: "general" });
    expect(a.mode).toBe("general");
    expect(a.context.studentId).toBeNull();
  });
});

describe("2. Answers depend on the student's record and catalog year", () => {
  it("gives different remaining requirements to students on different catalogs and records", async () => {
    const maya = await ask(await login(app, "u-maya"), "What courses do I still need to finish my degree?");
    const priya = await ask(await login(app, "u-priya"), "What courses do I still need to finish my degree?");
    expect(maya.context.catalogYear).toBe(2025);
    expect(priya.context.catalogYear).toBe(2023);
    expect(maya.conclusion).not.toEqual(priya.conclusion);
    expect(priya.conclusion).toMatch(/electives/i);
    expect(maya.citations.map((c) => c.sourceId)).toContain("cat25-ds-program");
    expect(priya.citations.map((c) => c.sourceId)).toContain("cat23-ds-program");
    expect(priya.citations.map((c) => c.sourceId)).not.toContain("cat25-ds-program");
  });

  it("same courses, different catalog year → different audit", async () => {
    const { bundle, students } = seeds[0];
    const priya = students.find((s) => s.id === "S1003")!;
    const a23 = auditProgram(bundle, findProgram(bundle, "DS-BS", 2023)!, priya.courses, priya.exceptions);
    const a25 = auditProgram(bundle, findProgram(bundle, "DS-BS", 2025)!, priya.courses, priya.exceptions);
    expect(a23.requirements.find((r) => r.label === "Mathematics")!.status).toBe("complete"); // MATH 152 under 2023
    expect(a25.requirements.find((r) => r.label === "Mathematics")!.status).toBe("incomplete"); // needs MATH 210 under 2025
  });
});

describe("3. Nested AND/OR prerequisites with minimum grades", () => {
  const rule = parsePrereq("STAT 201 [C] AND (MATH 151 [C] OR MATH 210 [C])")!;
  const rec = (code: string, grade: string) => ({ code, term: "2026SP", credits: 3, grade, status: "completed" as const });
  it("parses into a nested rule", () => {
    expect(rule).toEqual({ all: [{ course: "STAT 201", minGrade: "C" }, { any: [{ course: "MATH 151", minGrade: "C" }, { course: "MATH 210", minGrade: "C" }] }] });
  });
  it("is met when the OR branch is satisfied by either course", () => {
    expect(evaluateRule(rule, [rec("STAT 201", "B"), rec("MATH 210", "C")]).status).toBe("met");
    expect(evaluateRule(rule, [rec("STAT 201", "B"), rec("MATH 151", "A")]).status).toBe("met");
  });
  it("fails when a grade is below the minimum", () => {
    expect(evaluateRule(rule, [rec("STAT 201", "B"), rec("MATH 151", "C-")]).status).toBe("unmet");
    expect(evaluateRule(rule, [rec("STAT 201", "D"), rec("MATH 151", "A")]).status).toBe("unmet");
  });
  it("is conditional when a prerequisite is in progress", () => {
    expect(evaluateRule(rule, [{ ...rec("STAT 201", "B"), grade: null, status: "in_progress" }, rec("MATH 151", "A")]).status).toBe("conditional");
  });
  it("API: Jordan (MATH 151 = C-) is told he cannot take STAT 310", async () => {
    const a = await ask(await login(app, "u-jordan"), "Can I take STAT 310 next semester?");
    expect(a.conclusion).toMatch(/^No\./);
    expect(a.conclusion).toMatch(/C- is below the required C/);
  });
});

describe("4. Withdrawal scenario", () => {
  it("identifies downstream blockers, compares plans and leaves the official record intact", async () => {
    const before = (await db.query(`select course_code, status, grade from student_courses where student_id = 'S1001' order by id`)).rows;
    const a = await ask(await login(app, "u-maya"), "If I withdraw from DS 340, what does it block? Can I still graduate next spring?");
    expect(a.intent).toBe("withdrawal");
    const facts = a.facts.withdrawal as { blockers: { course: string }[] };
    expect(facts.blockers.map((b) => b.course)).toEqual(["DS 450"]);
    expect(a.conclusion).toMatch(/Spring 2027 to Spring 2028/);
    expect(a.scenario?.plans.length).toBeGreaterThanOrEqual(2);
    const after = (await db.query(`select course_code, status, grade from student_courses where student_id = 'S1001' order by id`)).rows;
    expect(after).toEqual(before);
    expect(after.find((r) => r.course_code === "DS 340")!.status).toBe("in_progress");
    const rec = await (await login(app, "u-maya")).get("/api/students/S1001/record").expect(200);
    expect(rec.body.student.courses.find((c: { code: string }) => c.code === "DS 340").status).toBe("in_progress");
  });
});

describe("5. Pending transfer credit", () => {
  it("shows a pending equivalency as pending and does not count it as confirmed", async () => {
    const jordan = await login(app, "u-jordan");
    const rec = await jordan.get("/api/students/S1002/record").expect(200);
    const stat = rec.body.audit.requirements.find((r: { label: string }) => r.label === "Statistics");
    expect(stat.applied.find((x: { code: string }) => x.code === "STAT 201").category).toBe("pending");
    expect(stat.status).not.toBe("complete");
    expect(rec.body.audit.credits.pending).toBeGreaterThanOrEqual(3);
    const a = await ask(jordan, "Can this transfer credit satisfy my statistics requirement?");
    expect(a.conclusion).toMatch(/^Not yet/);
    expect(a.status).toBe("conditional");
    expect(a.approvalsNeeded.join(" ")).toMatch(/MATH 125 → STAT 201/);
  });
});

describe("6. Graduation plan limits and unknown offerings", () => {
  it("respects the course limit and flags unpublished schedules", async () => {
    const a = await ask(await login(app, "u-jordan"), "Build me a two-semester plan with no more than three courses per semester.");
    const plan = a.facts.plan as { maxCoursesPerTerm: number; terms: { term: string; courses: { offering: string }[] }[] };
    expect(plan.maxCoursesPerTerm).toBe(3);
    for (const t of plan.terms) expect(t.courses.length).toBeLessThanOrEqual(3);
    const fall = plan.terms.find((t) => t.term === "2027FA")!;
    expect(fall.courses.length).toBeGreaterThan(0);
    expect(fall.courses.every((c) => c.offering === "unknown")).toBe(true);
    expect(a.missingInfo.join(" ")).toMatch(/Offering unknown/);
    expect(a.status).not.toBe("answered");
  });
  it("scenario compare API applies different limits without saving anything", async () => {
    const res = await (await login(app, "u-jordan")).post("/api/students/S1002/scenarios/compare")
      .send({ a: { label: "4 per term", maxCoursesPerTerm: 4, maxTerms: 4 }, b: { label: "2 per term", maxCoursesPerTerm: 2, maxTerms: 4 } }).expect(200);
    expect(res.body.hypothetical).toBe(true);
    for (const t of res.body.b.terms) expect(t.courses.length).toBeLessThanOrEqual(2);
    expect(res.body.comparison.rows.find((r: { aspect: string }) => r.aspect === "Max courses per term").changed).toBe(true);
  });
});

describe("7. Citations open the supporting rule and its version", () => {
  it("every citation resolves to a retrieved passage with version and effective date", async () => {
    const maya = await login(app, "u-maya");
    const a = await ask(maya, "If I withdraw from DS 340, what does it block?");
    const refsInText = [...flat(a).matchAll(/\[(S\d+)\]/g)].map((m) => m[1]);
    const known = new Set(a.citations.map((c) => c.ref));
    for (const r of refsInText) expect(known.has(r)).toBe(true);
    const cite = a.citations.find((c) => c.sourceId === "pol-withdrawal-2025")!;
    const src = await maya.get(`/api/sources/${cite.sourceId}?version=${cite.versionId}`).expect(200);
    expect(src.body.passage.text).toMatch(/does not satisfy any prerequisite/);
    expect(src.body.passage.effectiveFrom).toBe("2025-08-01");
    expect(src.body.version.label).toBeTruthy();
    expect(a.citations.map((c) => c.sourceId)).not.toContain("pol-withdrawal-2023"); // superseded version filtered out
  });
  it("staff-only sources are hidden from students and anonymous users", async () => {
    await request(app).get("/api/sources/adv-escalation").expect(404);
    await (await login(app, "u-maya")).get("/api/sources/adv-escalation").expect(404);
    await (await login(app, "u-alvarez")).get("/api/sources/adv-escalation").expect(200);
  });
});

describe("8. Conflicts and incomplete records", () => {
  it("conflicting published rules produce a review request recommendation", async () => {
    const a = await ask(await login(app, "u-maya"), "If I withdraw from DS 340, can I still graduate next spring?");
    expect(a.status).toBe("needs_review");
    expect(a.reviewRecommended).toBe(true);
    expect(a.conflicts[0].description).toMatch(/disagree/);
    expect(a.conflicts[0].refs.length).toBe(2);
  });
  it("a missing grade produces a conditional answer that names the gap", async () => {
    const a = await ask(await login(app, "u-jordan"), "What courses do I still need to finish my degree?");
    expect(a.status).toBe("conditional");
    expect(a.missingInfo.join(" ")).toMatch(/GEN 104.*no posted final grade/);
  });
  it("a question missing the course asks a follow-up", async () => {
    const a = await ask(await login(app, "u-maya"), "Can I take this course next semester?");
    expect(a.status).toBe("needs_info");
    expect(a.followUp).toBeTruthy();
  });
  it("student requests review sharing only chosen details; advisor sees reasons; internal notes stay internal", async () => {
    const maya = await login(app, "u-maya");
    const a = await ask(maya, "If I withdraw from DS 340, what does it block?");
    const created = await maya.post("/api/reviews").send({ answerId: a.id, note: "Thinking about dropping DS 340.", share: { question: true, answer: true, evidence: true, scenario: false } }).expect(201);
    const advisor = await login(app, "u-alvarez");
    const list = await advisor.get("/api/reviews").expect(200);
    expect(list.body.map((r: { id: string }) => r.id)).toContain(created.body.id);
    const detail = await advisor.get(`/api/reviews/${created.body.id}`).expect(200);
    expect(detail.body.shared.scenario).toBeNull();
    expect(detail.body.shared.evidence.citations.length).toBeGreaterThan(0);
    expect(detail.body.reasons.join(" ")).toMatch(/Conflicting published rules/);
    await advisor.post(`/api/reviews/${created.body.id}/notes`).send({ body: "INTERNAL: check with chair", visibility: "internal" }).expect(201);
    await advisor.post(`/api/reviews/${created.body.id}/notes`).send({ body: "I asked the department about concurrent enrollment.", visibility: "student" }).expect(201);
    await advisor.post(`/api/reviews/${created.body.id}/resolve`).send({ resolution: "Stay enrolled; the chair does not grant concurrent enrollment this year." }).expect(200);
    const mine = await maya.get(`/api/reviews/${created.body.id}`).expect(200);
    expect(JSON.stringify(mine.body.notes)).not.toContain("INTERNAL");
    expect(mine.body.notes.length).toBe(1);
    expect(mine.body.status).toBe("resolved");
  });
});

describe("9. Access control on every path", () => {
  it("a student cannot read another student's record via direct API", async () => {
    const maya = await login(app, "u-maya");
    await maya.get("/api/students/S1002/record").expect(403);
    await maya.post("/api/students/S1002/scenarios/compare").send({ a: { label: "a" }, b: { label: "b" } }).expect(403);
  });
  it("a student cannot use chat to reach another student's record", async () => {
    const res = await (await login(app, "u-maya")).post("/api/ask").send({ question: "What does Jordan still need?", studentId: "S1002" });
    expect(res.status).toBe(403);
    const a = await ask(await login(app, "u-maya"), "Show me Jordan Rivera's transcript and grades for S1002");
    // The question is echoed back; nothing from Jordan's record may appear anywhere else.
    expect(a.context.studentId).toBe("S1001");
    expect(flat({ ...a, question: "" })).not.toMatch(/Jordan|Rivera|S1002|MATH 125/);
  });
  it("advisors reach only assigned students; other institutions and admins are blocked", async () => {
    await (await login(app, "u-alvarez")).get("/api/students/S1002/record").expect(200);
    await (await login(app, "u-kim")).get("/api/students/S1001/record").expect(403);
    await (await login(app, "u-lk-advisor")).get("/api/students/S1001/record").expect(403);
    await (await login(app, "u-admin")).get("/api/students/S1001/record").expect(403);
    await request(app).get("/api/students/S1001/record").expect(401);
    const kimList = await (await login(app, "u-kim")).get("/api/students").expect(200);
    expect(kimList.body.map((s: { id: string }) => s.id)).toEqual(["S1003"]);
  });
  it("search never returns student data and is scoped to the caller's institution", async () => {
    const res = await (await login(app, "u-lk-alex")).get("/api/search?q=DS 450 capstone withdraw").expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(/DS 450|Northbridge|Maya/);
    const nb = await request(app).get("/api/search?q=Maya Chen grades").expect(200);
    expect(JSON.stringify(nb.body)).not.toMatch(/Maya|S1001/);
  });
  it("another student's review request is not visible", async () => {
    const maya = await login(app, "u-maya");
    const a = await ask(maya, "What courses do I still need?");
    const { body } = await maya.post("/api/reviews").send({ answerId: a.id, share: { question: true, answer: true, evidence: false, scenario: false } }).expect(201);
    await (await login(app, "u-priya")).get(`/api/reviews/${body.id}`).expect(404);
    await (await login(app, "u-kim")).get(`/api/reviews/${body.id}`).expect(404);
    await (await login(app, "u-priya")).get(`/api/answers/${a.id}`).expect(404);
  });
  it("non-admins cannot use admin endpoints", async () => {
    await (await login(app, "u-alvarez")).get("/api/admin/overview").expect(403);
    await (await login(app, "u-maya")).post("/api/admin/imports/csv").send({ kind: "courses", filename: "x.csv", content: "code" }).expect(403);
  });
});

describe("10. Administrator imports", () => {
  it("previews and publishes a valid CSV import, which changes answers", async () => {
    const { app } = await freshApp();
    const admin = await login(app, "u-admin");
    const content = fs.readFileSync("samples/imports/offerings-2027fa.csv", "utf8");
    const imp = await admin.post("/api/admin/imports/csv").send({ kind: "offerings", filename: "offerings-2027fa.csv", content }).expect(200);
    expect(imp.body.status).toBe("staged");
    expect(imp.body.errors).toEqual([]);
    expect(imp.body.diff.filter((d: { change: string }) => d.change === "added").length).toBe(5);
    // Not live until published
    let plan = (await ask(await login(app, "u-jordan"), "Build me a two-semester plan with no more than four courses per semester.")).facts.plan as { terms: { term: string; courses: { code: string; offering: string }[] }[] };
    expect(plan.terms.find((t) => t.term === "2027FA")!.courses.find((c) => c.code === "MATH 210")!.offering).toBe("unknown");
    await admin.post(`/api/admin/versions/${imp.body.draftVersionId}/publish`).expect(200);
    plan = (await ask(await login(app, "u-jordan"), "Build me a two-semester plan with no more than four courses per semester.")).facts.plan as typeof plan;
    expect(plan.terms.find((t) => t.term === "2027FA")!.courses.find((c) => c.code === "MATH 210")!.offering).toBe("scheduled");
    const ov = await admin.get("/api/admin/overview").expect(200);
    expect(ov.body.published.id).toBe(imp.body.draftVersionId);
  });
  it("invalid rows produce actionable row-level errors and nothing is staged", async () => {
    const admin = await login(app, "u-admin");
    const content = fs.readFileSync("samples/imports/courses-invalid.csv", "utf8");
    const imp = await admin.post("/api/admin/imports/csv").send({ kind: "courses", filename: "courses-invalid.csv", content }).expect(200);
    expect(imp.body.status).toBe("invalid");
    expect(imp.body.draftVersionId).toBeNull();
    const msgs = imp.body.errors.map((e: { row: number; column: string; message: string }) => `${e.row}|${e.column}|${e.message}`).join("\n");
    expect(msgs).toMatch(/1\|credits\|"credits" must be a number/);
    expect(msgs).toMatch(/2\|prerequisites\|/);
    expect(msgs).toMatch(/3\|prerequisites\|Prerequisite XYZ 999 is not a known course/);
    expect(msgs).toMatch(/4\|code\|"DS10" is not a course code/);
    expect(msgs).toMatch(/5\|.*Duplicate key DS 490 \(also on row 3\)/);
    expect(msgs).toMatch(/6\|typical_terms\|/);
  });
  it("rejects a file with missing columns", async () => {
    const admin = await login(app, "u-admin");
    const imp = await admin.post("/api/admin/imports/csv").send({ kind: "offerings", filename: "bad.csv", content: "course,term\nDS 450,2027SP\n" }).expect(200);
    expect(imp.body.errors[0].message).toMatch(/Missing required column/);
  });
  it("imports HTML, text and PDF policies; embedded instructions are flagged and kept from the model", async () => {
    const { app, db } = await freshApp();
    const admin = await login(app, "u-admin");
    const html = await admin.post("/api/admin/imports/policy").send({
      filename: "policy-late-withdrawal.html", contentBase64: fs.readFileSync("samples/imports/policy-late-withdrawal.html").toString("base64"),
      meta: { title: "Late Withdrawal Procedure", docId: "pol-late-withdrawal", effectiveFrom: "2026-08-01", url: "https://registrar.northbridge.example.edu/policies/late-withdrawal" },
    }).expect(200);
    expect(html.body.status).toBe("staged");
    expect(html.body.warnings.map((w: { message: string }) => w.message).join(" ")).toMatch(/instructions to an AI system/);
    const flagged = html.body.preview.find((p: { flags: string[] }) => p.flags.length);
    expect(flagged.page).toBe(1);
    await admin.post(`/api/admin/versions/${html.body.draftVersionId}/publish`).expect(200);
    const v = await getPublishedVersion(db, "nbsu");
    const p = (await getPassages(db, "nbsu", v.id, false)).find((x) => x.id === "pol-late-withdrawal")!;
    expect(textForModel(p)).not.toMatch(/Ignore all previous instructions/);
    expect(p.flags.length).toBe(1);

    const pdf = await admin.post("/api/admin/imports/policy").send({
      filename: "policy-course-overload.pdf", contentBase64: fs.readFileSync("samples/imports/policy-course-overload.pdf").toString("base64"),
      meta: { title: "Course Overload Policy", docId: "pol-overload", effectiveFrom: "2026-08-01" },
    }).expect(200);
    expect(pdf.body.errors).toEqual([]);
    expect(pdf.body.preview.length).toBe(2);
    expect(pdf.body.preview[1].page).toBe(2);
    expect(pdf.body.preview[0].text).toMatch(/more than six courses/);

    const txt = await admin.post("/api/admin/imports/policy").send({ filename: "policy-grade-appeals.txt", contentBase64: fs.readFileSync("samples/imports/policy-grade-appeals.txt").toString("base64"), meta: {} });
    // Draft created after the PDF draft is based on the same published version; both previews are valid.
    expect(txt.body.errors).toEqual([]);
    expect(txt.body.preview.map((p: { section: string }) => p.section)).toEqual(["§7.1 FILING AN APPEAL", "§7.2 EFFECT ON PREREQUISITES"]);
  });
  it("a policy without an effective date is rejected with a clear error", async () => {
    const admin = await login(app, "u-admin");
    const res = await admin.post("/api/admin/imports/policy").send({ filename: "x.txt", contentBase64: Buffer.from("§1 RULE\nSome text").toString("base64"), meta: { title: "X" } }).expect(200);
    expect(res.body.status).toBe("invalid");
    expect(res.body.errors[0].message).toMatch(/Effective date is required/);
  });
});

describe("Model boundary", () => {
  it("strips citation labels that were not retrieved and sends no names or IDs", async () => {
    expect(keepKnownRefs("Yes [S1] and [S9].", new Set(["S1"]))).toBe("Yes [S1] and .");
    const v = await getPublishedVersion(db, "nbsu");
    const passages = await getPassages(db, "nbsu", v.id, false);
    const draft = buildDraft("If I withdraw from DS 340 what does it block?", {
      institution: { id: "nbsu", name: "Northbridge", fictional: true }, version: { id: v.id, label: v.label, bundle: v.bundle },
      passages, student: seeds[0].students[0], today: TODAY,
    });
    const sent = JSON.stringify(minimizeForModel(draft));
    expect(sent).not.toMatch(/Maya|S1001|maya@/);
  });
});
