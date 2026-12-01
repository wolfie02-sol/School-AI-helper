import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { canAccessStudent, requireAuth } from "../auth.js";
import { auditProgram, findProgram } from "../engine/audit.js";
import { buildPlan, comparePlans, futureTerms } from "../engine/scenarios.js";
import { getPublishedVersion, loadStudentRecord } from "../repo.js";

const Spec = z.object({
  label: z.string().max(80),
  withdraw: z.array(z.string().max(12)).max(6).optional(),
  maxCoursesPerTerm: z.number().int().min(1).max(8).optional(),
  maxTerms: z.number().int().min(1).max(6).optional(),
  exclude: z.array(z.string().max(12)).max(20).optional(),
});

export function studentRoutes(ctx: AppContext) {
  const r = Router();
  const { db } = ctx;
  r.use(requireAuth);

  async function authorized(req: Request, res: Response) {
    const id = String(req.params.id);
    if (!(await canAccessStudent(db, req.user, id))) {
      res.status(403).json({ error: "You do not have access to that student's record." });
      return null;
    }
    const rec = await loadStudentRecord(db, req.user!.institutionId, id);
    if (!rec) { res.status(404).json({ error: "Not found" }); return null; }
    return rec;
  }

  /** Students the caller may view: a student sees themself; an advisor sees assigned students only. */
  r.get("/", async (req, res) => {
    const u = req.user!;
    if (u.role === "student") {
      return res.json((await db.query(`select id, name, program_code, catalog_year from students where id = $1 and institution_id = $2`, [u.studentId, u.institutionId])).rows);
    }
    if (u.role === "advisor") {
      return res.json((await db.query(
        `select s.id, s.name, s.program_code, s.catalog_year from students s join advisor_assignments a on a.student_id = s.id and a.advisor_id = $1 and a.institution_id = s.institution_id where s.institution_id = $2 order by s.name`,
        [u.id, u.institutionId])).rows);
    }
    res.status(403).json({ error: "Administrators manage school data and do not have access to student records." });
  });

  /** Official record (read-only SIS data) plus the degree audit. */
  r.get("/:id/record", async (req, res) => {
    const rec = await authorized(req, res);
    if (!rec) return;
    const v = await getPublishedVersion(db, req.user!.institutionId);
    const program = findProgram(v.bundle, rec.program, rec.catalogYear);
    const audit = program ? auditProgram(v.bundle, program, rec.courses, rec.exceptions) : null;
    const titles = Object.fromEntries(v.bundle.courses.map((c) => [c.code, c.title]));
    res.json({
      student: { ...rec, courses: rec.courses.map((c) => ({ ...c, title: titles[c.code] ?? "" })) },
      program: program ? { code: program.code, name: program.name, catalogYear: program.catalogYear, sourceId: program.sourceId } : null,
      audit, versionId: v.id, versionLabel: v.label,
      inProgress: rec.courses.filter((c) => c.status === "in_progress").map((c) => c.code),
      futureTerms: futureTerms(v.bundle).map((t) => ({ code: t.code, name: t.name, published: t.offeringsPublished })),
      readOnly: true,
    });
  });

  /** Compare two hypothetical term plans. Nothing is saved and the official record is not modified. */
  r.post("/:id/scenarios/compare", async (req, res) => {
    const body = z.object({ a: Spec, b: Spec }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Invalid scenario." });
    const rec = await authorized(req, res);
    if (!rec) return;
    const v = await getPublishedVersion(db, req.user!.institutionId);
    const program = findProgram(v.bundle, rec.program, rec.catalogYear);
    if (!program) return res.status(422).json({ error: "Program not configured." });
    const a = buildPlan(v.bundle, rec, program, body.data.a);
    const b = buildPlan(v.bundle, rec, program, body.data.b);
    res.json({ a, b, comparison: comparePlans(a, b), hypothetical: true });
  });

  return r;
}
