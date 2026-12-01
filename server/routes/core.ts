import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../app.js";
import type { Answer } from "../advising/answer.js";
import { buildDraft } from "../advising/orchestrator.js";
import { rank } from "../advising/retrieval.js";
import { canAccessStudent, clearSessionCookie, requireAuth, setSessionCookie } from "../auth.js";
import {
  getInstitution, getPassage, getPassageHistory, getPassages, getPublishedVersion, listInstitutions, loadStudentRecord, newId, verifyPassword,
  type UserRow,
} from "../repo.js";

const AskBody = z.object({
  question: z.string().trim().min(3).max(2000),
  institution: z.string().optional(),
  studentId: z.string().optional(),
  mode: z.enum(["general", "personal"]).optional(),
  maxCoursesPerTerm: z.number().int().min(1).max(8).optional(),
});

export function coreRoutes(ctx: AppContext) {
  const r = Router();
  const { db } = ctx;

  r.get("/health", (_req, res) => res.json({ ok: true, db: db.kind, provider: ctx.provider.name }));

  r.get("/institutions", async (_req, res) => res.json(await listInstitutions(db)));

  /** Demo sign-in list. Disabled when DEMO_LOGIN=false. Exposes names and roles only. */
  r.get("/demo-users", async (_req, res) => {
    if (process.env.DEMO_LOGIN === "false") return res.json([]);
    const { rows } = await db.query<{ id: string; name: string; role: string; institution: string; institution_id: string }>(
      `select u.id, u.name, u.role, i.name as institution, u.institution_id from users u join institutions i on i.id = u.institution_id where u.active order by i.name, u.role, u.name`);
    res.json(rows);
  });

  r.post("/auth/login", async (req, res) => {
    const body = z.object({ userId: z.string().optional(), email: z.string().optional(), password: z.string() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "userId or email, and password, are required." });
    const { rows } = await db.query<UserRow>(`select * from users where (id = $1 or email = $2) and active`, [body.data.userId ?? "", body.data.email ?? ""]);
    const u = rows[0];
    if (!u || !verifyPassword(body.data.password, u.password_hash)) return res.status(401).json({ error: "Invalid sign-in." });
    setSessionCookie(res, u.id);
    res.json({ ok: true });
  });

  r.post("/auth/logout", (_req, res) => { clearSessionCookie(res); res.json({ ok: true }); });

  r.get("/me", async (req, res) => {
    const provider = { name: ctx.provider.name, simulated: ctx.provider.name === "demo" };
    if (!req.user) return res.json({ user: null, provider, today: ctx.today() });
    const inst = await getInstitution(db, req.user.institutionId);
    const v = await getPublishedVersion(db, req.user.institutionId);
    res.json({ user: req.user, institution: inst, version: { id: v.id, label: v.label, currentTerm: v.bundle.settings.currentTerm }, provider, today: ctx.today() });
  });

  /**
   * Ask an advising question. Personalized mode requires a session and passes
   * the server-side record check; otherwise only policies and catalog data are used.
   */
  r.post("/ask", async (req, res) => {
    const body = AskBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Please enter a question (3–2000 characters)." });
    const { question, studentId, maxCoursesPerTerm } = body.data;
    const user = req.user;
    const instKey = user?.institutionId ?? body.data.institution;
    const inst = instKey ? await getInstitution(db, instKey) : (await listInstitutions(db)).find((i) => i.slug === "northbridge") ?? null;
    if (!inst) return res.status(400).json({ error: "Unknown institution." });

    let student = null;
    const wantsPersonal = body.data.mode !== "general" && !!user;
    if (wantsPersonal) {
      const sid = studentId ?? (user!.role === "student" ? user!.studentId : null);
      if (sid) {
        if (!(await canAccessStudent(db, user, sid))) return res.status(403).json({ error: "You do not have access to that student's record." });
        student = await loadStudentRecord(db, inst.id, sid);
        if (!student) return res.status(404).json({ error: "Student record not found." });
      }
    } else if (studentId) {
      return res.status(401).json({ error: "Sign in to use personalized advising." });
    }

    const version = await getPublishedVersion(db, inst.id);
    const includeStaff = user?.role === "advisor" || user?.role === "admin";
    const passages = await getPassages(db, inst.id, version.id, includeStaff);
    const draft = buildDraft(question, {
      institution: { id: inst.id, name: inst.name, fictional: inst.fictional },
      version: { id: version.id, label: version.label, bundle: version.bundle },
      passages, student, today: ctx.today(),
    }, { maxCoursesOverride: maxCoursesPerTerm });
    const explained = await ctx.provider.explain(draft, passages);
    const answer: Answer = {
      ...draft,
      id: newId("ans"),
      conclusion: explained.conclusion,
      sections: draft.sections.map((s, i) => (explained.paragraphs[i]?.length ? { ...s, paragraphs: explained.paragraphs[i] } : s)),
      provider: explained.provider,
      createdAt: new Date().toISOString(),
    };
    await db.query(`insert into answers (id, institution_id, user_id, student_id, payload) values ($1,$2,$3,$4,$5::jsonb)`,
      [answer.id, inst.id, user?.id ?? null, student?.id ?? null, JSON.stringify(answer)]);
    res.json(answer);
  });

  r.get("/answers/:id", requireAuth, async (req, res) => {
    const { rows } = await db.query<{ payload: Answer; user_id: string; institution_id: string }>(`select payload, user_id, institution_id from answers where id = $1`, [req.params.id]);
    const a = rows[0];
    if (!a || a.user_id !== req.user!.id || a.institution_id !== req.user!.institutionId) return res.status(404).json({ error: "Not found" });
    res.json(a.payload);
  });

  /** Policy search: public sources only (plus staff guides for staff). Never returns student data. */
  r.get("/search", async (req, res) => {
    const q = String(req.query.q ?? "").slice(0, 300);
    const instKey = req.user?.institutionId ?? String(req.query.institution ?? "northbridge");
    const inst = await getInstitution(db, instKey);
    if (!inst || !q.trim()) return res.json({ results: [] });
    const version = await getPublishedVersion(db, inst.id);
    const includeStaff = req.user?.role === "advisor" || req.user?.role === "admin";
    const passages = await getPassages(db, inst.id, version.id, includeStaff);
    const hits = rank(passages, q, [], 8);
    res.json({ results: hits.map((h) => ({ id: h.id, versionId: h.versionId, title: h.title, section: h.section, page: h.page, effectiveFrom: h.effectiveFrom, effectiveTo: h.effectiveTo, excerpt: h.text.slice(0, 280) })) });
  });

  /** Open a cited source passage, at a specific version when given, with its version history. */
  r.get("/sources/:id", async (req, res) => {
    const instKey = req.user?.institutionId ?? String(req.query.institution ?? "northbridge");
    const inst = await getInstitution(db, instKey);
    if (!inst) return res.status(404).json({ error: "Not found" });
    const includeStaff = req.user?.role === "advisor" || req.user?.role === "admin";
    const versionId = typeof req.query.version === "string" ? req.query.version : null;
    const p = await getPassage(db, inst.id, req.params.id, versionId, includeStaff);
    if (!p) return res.status(404).json({ error: "Source not found or not available to you." });
    const history = await getPassageHistory(db, inst.id, req.params.id, includeStaff);
    const { rows: ver } = await db.query<{ label: string; status: string; published_at: string | null }>(`select label, status, published_at from catalog_versions where id = $1`, [p.versionId]);
    res.json({ passage: { ...p, flagged: p.flags.length > 0 }, version: ver[0], history, institution: { id: inst.id, name: inst.name, fictional: inst.fictional } });
  });

  return r;
}
