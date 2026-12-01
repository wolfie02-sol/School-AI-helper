import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../app.js";
import type { Answer } from "../advising/answer.js";
import { canAccessStudent, requireAuth, requireRole } from "../auth.js";
import { newId } from "../repo.js";

const Share = z.object({
  question: z.boolean(),
  answer: z.boolean(),
  evidence: z.boolean(),
  scenario: z.boolean(),
});

interface ReviewRow {
  id: string; institution_id: string; student_id: string; requested_by: string; status: string;
  shared: Record<string, unknown>; reasons: string[]; resolution: string | null; resolved_by: string | null;
  created_at: string; resolved_at: string | null; student_name?: string;
}

export function reviewRoutes(ctx: AppContext) {
  const r = Router();
  const { db } = ctx;
  r.use(requireAuth);

  /** A student requests advisor review and chooses exactly what to share. */
  r.post("/", requireRole("student"), async (req, res) => {
    const body = z.object({ answerId: z.string().optional(), question: z.string().max(2000).optional(), note: z.string().max(2000).optional(), share: Share, scenario: z.unknown().optional() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Invalid review request." });
    const u = req.user!;
    if (!u.studentId) return res.status(403).json({ error: "Only students with a record can request review." });
    let answer: Answer | null = null;
    if (body.data.answerId) {
      const { rows } = await db.query<{ payload: Answer; user_id: string }>(`select payload, user_id from answers where id = $1 and institution_id = $2`, [body.data.answerId, u.institutionId]);
      if (!rows[0] || rows[0].user_id !== u.id) return res.status(404).json({ error: "Answer not found." });
      answer = rows[0].payload;
    }
    const s = body.data.share;
    // Only the parts the student chose are stored with the request.
    const shared = {
      note: body.data.note ?? null,
      question: s.question ? (answer?.question ?? body.data.question ?? null) : null,
      answer: s.answer && answer ? { conclusion: answer.conclusion, status: answer.status, intent: answer.intent, missingInfo: answer.missingInfo, approvalsNeeded: answer.approvalsNeeded, conflicts: answer.conflicts, provider: answer.provider } : null,
      evidence: s.evidence && answer ? { citations: answer.citations, facts: answer.facts, requirementsAffecting: answer.requirementsAffecting, unsupported: answer.unsupported, context: answer.context } : null,
      scenario: s.scenario ? (answer?.scenario ?? body.data.scenario ?? null) : null,
      sharedParts: s,
    };
    const reasons = [...(answer?.reviewReasons ?? [])];
    if (!reasons.length) reasons.push("Student requested review.");
    const id = newId("rev");
    await db.query(`insert into review_requests (id, institution_id, student_id, requested_by, status, shared, reasons) values ($1,$2,$3,$4,'open',$5::jsonb,$6::jsonb)`,
      [id, u.institutionId, u.studentId, u.id, JSON.stringify(shared), JSON.stringify(reasons)]);
    res.status(201).json({ id });
  });

  r.get("/", async (req, res) => {
    const u = req.user!;
    let rows: ReviewRow[] = [];
    if (u.role === "student") {
      rows = (await db.query<ReviewRow>(`select r.*, s.name as student_name from review_requests r join students s on s.id = r.student_id where r.student_id = $1 and r.institution_id = $2 order by r.created_at desc`, [u.studentId, u.institutionId])).rows;
    } else if (u.role === "advisor") {
      rows = (await db.query<ReviewRow>(
        `select r.*, s.name as student_name from review_requests r join students s on s.id = r.student_id
         join advisor_assignments a on a.student_id = r.student_id and a.advisor_id = $1 and a.institution_id = r.institution_id
         where r.institution_id = $2 order by (r.status = 'resolved'), r.created_at desc`, [u.id, u.institutionId])).rows;
    } else return res.status(403).json({ error: "Reviews are available to students and advisors." });
    res.json(rows.map((x) => ({ id: x.id, studentId: x.student_id, studentName: x.student_name, status: x.status, question: (x.shared as { question?: string }).question ?? null, reasons: x.reasons, createdAt: x.created_at, resolvedAt: x.resolved_at })));
  });

  async function load(id: string, institutionId: string) {
    const { rows } = await db.query<ReviewRow>(`select r.*, s.name as student_name from review_requests r join students s on s.id = r.student_id where r.id = $1 and r.institution_id = $2`, [id, institutionId]);
    return rows[0] ?? null;
  }

  r.get("/:id", async (req, res) => {
    const u = req.user!;
    const rv = await load(req.params.id, u.institutionId);
    if (!rv || !(await canAccessStudent(db, u, rv.student_id))) return res.status(404).json({ error: "Not found" });
    const isStudent = u.role === "student";
    // Internal notes are filtered on the server, never just hidden in the UI.
    const notes = (await db.query<{ id: number; author_id: string; visibility: string; body: string; created_at: string; author_name: string }>(
      `select n.*, u.name as author_name from review_notes n join users u on u.id = n.author_id where n.review_id = $1 ${isStudent ? "and n.visibility = 'student'" : ""} order by n.created_at`, [rv.id])).rows;
    res.json({
      id: rv.id, studentId: rv.student_id, studentName: rv.student_name, status: rv.status, reasons: rv.reasons,
      shared: rv.shared, resolution: rv.resolution, resolvedAt: rv.resolved_at, createdAt: rv.created_at,
      notes: notes.map((n) => ({ id: n.id, author: n.author_name, visibility: n.visibility, body: n.body, createdAt: n.created_at })),
    });
  });

  r.post("/:id/notes", requireRole("advisor"), async (req, res) => {
    const body = z.object({ body: z.string().trim().min(1).max(4000), visibility: z.enum(["internal", "student"]) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Note text and visibility (internal or student) are required." });
    const rv = await load(String(req.params.id), req.user!.institutionId);
    if (!rv || !(await canAccessStudent(db, req.user, rv.student_id))) return res.status(404).json({ error: "Not found" });
    await db.query(`insert into review_notes (review_id, author_id, visibility, body) values ($1,$2,$3,$4)`, [rv.id, req.user!.id, body.data.visibility, body.data.body]);
    if (rv.status === "open") await db.query(`update review_requests set status = 'in_review' where id = $1`, [rv.id]);
    res.status(201).json({ ok: true });
  });

  /** Records the advisor's resolution. This does not change the academic record or approve exceptions. */
  r.post("/:id/resolve", requireRole("advisor"), async (req, res) => {
    const body = z.object({ resolution: z.string().trim().min(1).max(4000) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "A resolution summary is required; it is visible to the student." });
    const rv = await load(String(req.params.id), req.user!.institutionId);
    if (!rv || !(await canAccessStudent(db, req.user, rv.student_id))) return res.status(404).json({ error: "Not found" });
    await db.query(`update review_requests set status = 'resolved', resolution = $2, resolved_by = $3, resolved_at = now() where id = $1`, [rv.id, body.data.resolution, req.user!.id]);
    res.json({ ok: true });
  });

  return r;
}
