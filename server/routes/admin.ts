import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { requireRole } from "../auth.js";
import { ruleToText } from "../engine/prereq.js";
import { detectConflicts } from "../engine/scenarios.js";
import type { CatalogBundle } from "../engine/types.js";
import { CSV_COLUMNS, CSV_KINDS, importCsv } from "../imports/csv.js";
import { parsePolicyDocument } from "../imports/policy.js";
import { audit, clearVersionCache, getPassages, getPublishedVersion, getVersion, insertSource, newId } from "../repo.js";

const SAMPLES = path.resolve("samples/imports");

export function adminRoutes(ctx: AppContext) {
  const r = Router();
  const { db } = ctx;
  r.use(requireRole("admin"));

  /** Versions, data freshness, import history and published documents. */
  r.get("/overview", async (req, res) => {
    const inst = req.user!.institutionId;
    const pub = await getPublishedVersion(db, inst);
    const versions = (await db.query(`select id, label, status, base_version_id, change_summary, created_by, created_at, published_at from catalog_versions where institution_id = $1 order by created_at desc`, [inst])).rows;
    const imports = (await db.query(`select id, kind, filename, status, row_count, errors, warnings, diff, draft_version_id, created_at from imports where institution_id = $1 order by created_at desc limit 50`, [inst])).rows;
    const docs = (await db.query(
      `select doc_id, min(title) as title, min(kind) as kind, min(url) as url, min(upload_ref) as upload_ref, min(effective_from::text) as effective_from, max(effective_to::text) as effective_to, min(visibility) as visibility, count(*)::int as sections, sum(jsonb_array_length(flags))::int as flagged
       from sources where institution_id = $1 and version_id = $2 group by doc_id order by min(title)`, [inst, pub.id])).rows;
    const staleDays = pub.bundle.settings.staleAfterDays;
    const now = Date.parse(`${ctx.today()}T00:00:00Z`);
    const freshness = CSV_KINDS.map((k) => {
      const at = pub.bundle.freshness[k] ?? null;
      const ageDays = at ? Math.max(0, Math.floor((now - Date.parse(at)) / 86400000)) : null;
      return { kind: k, lastUpdated: at, ageDays, stale: ageDays === null || ageDays > staleDays };
    });
    const unpublishedTerms = pub.bundle.terms.filter((t) => !t.offeringsPublished).map((t) => t.name);
    res.json({
      published: { id: pub.id, label: pub.label, publishedAt: pub.publishedAt },
      versions, imports, documents: docs, freshness, staleAfterDays: staleDays, unpublishedTerms,
      conflicts: detectConflicts(pub.bundle.policyRules),
      counts: { courses: pub.bundle.courses.length, programs: pub.bundle.programs.length, offerings: pub.bundle.offerings.length, equivalencies: pub.bundle.equivalencies.length, policyRules: pub.bundle.policyRules.length },
      csvColumns: CSV_COLUMNS,
    });
  });

  /** Every published rule with the source passage behind it. */
  r.get("/rules", async (req, res) => {
    const inst = req.user!.institutionId;
    const pub = await getPublishedVersion(db, inst);
    const passages = new Map((await getPassages(db, inst, pub.id, true)).map((p) => [p.id, p]));
    const src = (id: string) => {
      const p = passages.get(id);
      return p ? { id, title: p.title, section: p.section, page: p.page, effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo } : { id, missing: true };
    };
    const b = pub.bundle;
    res.json({
      versionId: pub.id,
      courses: b.courses.map((c) => ({ code: c.code, title: c.title, credits: c.credits, prerequisites: ruleToText(c.prereq), corequisites: c.coreqs, source: src(c.sourceId) })),
      requirements: b.programs.flatMap((p) => p.requirements.map((q) => ({ program: `${p.code} ${p.catalogYear}`, id: q.id, label: q.label, type: q.type, supported: ["all_of", "choose_n", "credits_from"].includes(q.type), source: src(q.sourceId) }))),
      equivalencies: b.equivalencies.map((e) => ({ external: `${e.externalInstitution} ${e.externalCode}`, local: e.localCode, status: e.status, source: src(e.sourceId) })),
      policyRules: b.policyRules.map((p) => ({ id: p.id, topic: p.topic, subject: p.subject, value: p.value, source: src(p.sourceId) })),
      terms: b.terms.map((t) => ({ code: t.code, name: t.name, withdrawDeadline: t.withdrawDeadline, offeringsPublished: t.offeringsPublished, source: src(t.sourceId) })),
    });
  });

  async function createDraft(inst: string, base: { id: string; bundle: CatalogBundle }, bundle: CatalogBundle, label: string, summary: unknown, userId: string) {
    const id = newId("ver");
    await db.query(`insert into catalog_versions (id, institution_id, label, status, bundle, base_version_id, change_summary, created_by) values ($1,$2,$3,'draft',$4::jsonb,$5,$6::jsonb,$7)`,
      [id, inst, label, JSON.stringify(bundle), base.id, JSON.stringify(summary), userId]);
    await db.query(
      `insert into sources (id, version_id, institution_id, doc_id, title, kind, url, upload_ref, section, page, effective_from, effective_to, catalog_year, visibility, text, flags)
       select id, $1, institution_id, doc_id, title, kind, url, upload_ref, section, page, effective_from, effective_to, catalog_year, visibility, text, flags from sources where version_id = $2 and institution_id = $3`,
      [id, base.id, inst]);
    return id;
  }

  /** Validate a CSV file against the published catalog. Valid files become a draft version to preview. */
  r.post("/imports/csv", async (req, res) => {
    const body = z.object({ kind: z.enum(CSV_KINDS), filename: z.string().max(200), content: z.string().max(5_000_000) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: `Choose a data type (${CSV_KINDS.join(", ")}) and a CSV file.` });
    const inst = req.user!.institutionId;
    const pub = await getPublishedVersion(db, inst);
    const known = new Set((await getPassages(db, inst, pub.id, true)).map((p) => p.id));
    const result = importCsv(body.data.kind, body.data.content, pub.bundle, known);
    const id = newId("imp");
    let draftId: string | null = null;
    if (result.bundle && result.diff.length) {
      draftId = await createDraft(inst, pub, result.bundle, `${body.data.kind} import: ${body.data.filename}`, result.diff, req.user!.id);
    }
    const status = result.errors.length ? "invalid" : draftId ? "staged" : "discarded";
    await db.query(`insert into imports (id, institution_id, kind, filename, status, row_count, errors, warnings, diff, draft_version_id, created_by) values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11)`,
      [id, inst, body.data.kind, body.data.filename, status, result.rowCount, JSON.stringify(result.errors), JSON.stringify(result.warnings), JSON.stringify(result.errors.length ? [] : result.diff), draftId, req.user!.id]);
    await audit(db, { institutionId: inst, actorId: req.user!.id, action: `import.csv.${status}`, target: id, allowed: true });
    res.json({ id, status, kind: body.data.kind, rowCount: result.rowCount, errors: result.errors, warnings: result.warnings, diff: result.errors.length ? [] : result.diff, draftVersionId: draftId, noChanges: !result.errors.length && !result.diff.length });
  });

  /** Import a PDF, HTML or text policy document into a draft version. */
  r.post("/imports/policy", async (req, res) => {
    const body = z.object({
      filename: z.string().max(200), contentBase64: z.string().max(14_000_000),
      meta: z.object({
        title: z.string().max(300).optional(), docId: z.string().regex(/^[\w.-]{2,60}$/).optional(), kind: z.string().max(40).optional(),
        url: z.string().url().optional().or(z.literal("")), effectiveFrom: z.string().optional(), effectiveTo: z.string().optional(),
        catalogYear: z.number().int().optional(), visibility: z.enum(["public", "staff"]).optional(),
      }).default({}),
    }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "A file and valid metadata are required.", details: body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
    const inst = req.user!.institutionId;
    const pub = await getPublishedVersion(db, inst);
    const meta = { ...body.data.meta, url: body.data.meta.url || undefined, uploadRef: `upload:${body.data.filename}` };
    const parsed = await parsePolicyDocument({ filename: body.data.filename, data: Buffer.from(body.data.contentBase64, "base64"), meta });
    const existing = (await getPassages(db, inst, pub.id, true)).filter((p) => p.docId === parsed.meta.docId);
    const diff = [
      ...parsed.passages.map((p) => {
        const old = existing.find((e) => e.id === p.id);
        return { key: `${p.id} — ${p.section}`, change: !old ? "added" : old.text !== p.text || old.effectiveFrom !== p.effectiveFrom ? "changed" : "unchanged" };
      }),
      ...existing.filter((e) => !parsed.passages.some((p) => p.id === e.id)).map((e) => ({ key: `${e.id} — ${e.section}`, change: "removed" })),
    ].filter((d) => d.change !== "unchanged");
    const id = newId("imp");
    let draftId: string | null = null;
    if (!parsed.errors.length && diff.length) {
      draftId = await createDraft(inst, pub, { ...pub.bundle, freshness: { ...pub.bundle.freshness, [`doc:${parsed.meta.docId}`]: new Date().toISOString() } }, `Policy document: ${parsed.meta.title}`, diff, req.user!.id);
      await db.query(`delete from sources where version_id = $1 and doc_id = $2`, [draftId, parsed.meta.docId]);
      for (const p of parsed.passages) await insertSource(db, inst, draftId, p);
    }
    const errors = parsed.errors.map((m) => ({ row: 0, column: null, value: null, message: m }));
    const warnings = parsed.warnings.map((m) => ({ row: 0, column: null, value: null, message: m }));
    const status = errors.length ? "invalid" : draftId ? "staged" : "discarded";
    await db.query(`insert into imports (id, institution_id, kind, filename, status, row_count, errors, warnings, diff, draft_version_id, created_by) values ($1,$2,'policy_document',$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10)`,
      [id, inst, body.data.filename, status, parsed.passages.length, JSON.stringify(errors), JSON.stringify(warnings), JSON.stringify(diff), draftId, req.user!.id]);
    await audit(db, { institutionId: inst, actorId: req.user!.id, action: `import.policy.${status}`, target: id, allowed: true });
    res.json({
      id, status, kind: "policy_document", meta: parsed.meta, errors, warnings, diff, draftVersionId: draftId, noChanges: !errors.length && !diff.length,
      preview: parsed.passages.map((p) => ({ id: p.id, section: p.section, page: p.page, text: p.text.slice(0, 500), flags: p.flags })),
    });
  });

  r.post("/versions/:id/publish", async (req, res) => {
    const inst = req.user!.institutionId;
    const v = (await db.query<{ id: string; status: string; base_version_id: string }>(`select id, status, base_version_id from catalog_versions where id = $1 and institution_id = $2`, [req.params.id, inst])).rows[0];
    if (!v) return res.status(404).json({ error: "Version not found." });
    if (v.status !== "draft") return res.status(409).json({ error: `Only drafts can be published (this version is ${v.status}).` });
    const pub = await getPublishedVersion(db, inst);
    if (v.base_version_id !== pub.id) return res.status(409).json({ error: "Another version was published after this draft was created. Re-run the import to rebase it." });
    await db.query(`update catalog_versions set status = 'archived' where id = $1`, [pub.id]);
    await db.query(`update catalog_versions set status = 'published', published_at = now() where id = $1`, [v.id]);
    await db.query(`update imports set status = 'published' where draft_version_id = $1`, [v.id]);
    clearVersionCache();
    await audit(db, { institutionId: inst, actorId: req.user!.id, action: "version.publish", target: v.id, allowed: true });
    res.json({ ok: true, published: v.id, archived: pub.id });
  });

  r.post("/versions/:id/discard", async (req, res) => {
    const inst = req.user!.institutionId;
    const { rows } = await db.query(`update catalog_versions set status = 'archived' where id = $1 and institution_id = $2 and status = 'draft' returning id`, [req.params.id, inst]);
    if (!rows.length) return res.status(404).json({ error: "Draft not found." });
    await db.query(`update imports set status = 'discarded' where draft_version_id = $1`, [req.params.id]);
    res.json({ ok: true });
  });

  r.get("/versions/:id", async (req, res) => {
    const v = await getVersion(db, req.user!.institutionId, req.params.id);
    if (!v) return res.status(404).json({ error: "Not found" });
    res.json({ id: v.id, label: v.label, status: v.status, counts: { courses: v.bundle.courses.length, programs: v.bundle.programs.length } });
  });

  // ---- roles and access ----
  r.get("/users", async (req, res) => {
    const inst = req.user!.institutionId;
    const users = (await db.query(`select id, name, email, role, student_id, active from users where institution_id = $1 order by role, name`, [inst])).rows;
    const assignments = (await db.query(`select advisor_id, student_id from advisor_assignments where institution_id = $1`, [inst])).rows;
    const students = (await db.query(`select id, name from students where institution_id = $1 order by name`, [inst])).rows;
    res.json({ users, assignments, students });
  });

  r.patch("/users/:id", async (req, res) => {
    const body = z.object({ role: z.enum(["student", "advisor", "admin"]).optional(), active: z.boolean().optional() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Invalid change." });
    const inst = req.user!.institutionId;
    if (req.params.id === req.user!.id && (body.data.role && body.data.role !== "admin" || body.data.active === false)) return res.status(400).json({ error: "You cannot remove your own administrator access." });
    const target = (await db.query<{ role: string; student_id: string | null }>(`select role, student_id from users where id = $1 and institution_id = $2`, [req.params.id, inst])).rows[0];
    if (!target) return res.status(404).json({ error: "User not found." });
    if (body.data.role === "student" && !target.student_id) return res.status(400).json({ error: "This user has no student record, so they cannot have the student role." });
    if (body.data.role) await db.query(`update users set role = $1 where id = $2`, [body.data.role, req.params.id]);
    if (body.data.active !== undefined) await db.query(`update users set active = $1 where id = $2`, [body.data.active, req.params.id]);
    if (body.data.role && body.data.role !== "advisor") await db.query(`delete from advisor_assignments where advisor_id = $1`, [req.params.id]);
    await audit(db, { institutionId: inst, actorId: req.user!.id, action: "user.update", target: req.params.id, allowed: true });
    res.json({ ok: true });
  });

  r.put("/assignments/:advisorId", async (req, res) => {
    const body = z.object({ studentIds: z.array(z.string()).max(500) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "studentIds required." });
    const inst = req.user!.institutionId;
    const adv = (await db.query(`select 1 from users where id = $1 and institution_id = $2 and role = 'advisor'`, [req.params.advisorId, inst])).rows;
    if (!adv.length) return res.status(404).json({ error: "Advisor not found." });
    const valid = (await db.query<{ id: string }>(`select id from students where institution_id = $1`, [inst])).rows.map((x) => x.id);
    const bad = body.data.studentIds.filter((s) => !valid.includes(s));
    if (bad.length) return res.status(400).json({ error: `Unknown students: ${bad.join(", ")}` });
    await db.query(`delete from advisor_assignments where advisor_id = $1 and institution_id = $2`, [req.params.advisorId, inst]);
    for (const s of body.data.studentIds) await db.query(`insert into advisor_assignments (advisor_id, student_id, institution_id) values ($1,$2,$3)`, [req.params.advisorId, s, inst]);
    await audit(db, { institutionId: inst, actorId: req.user!.id, action: "assignments.update", target: req.params.advisorId, allowed: true });
    res.json({ ok: true });
  });

  // ---- sample files ----
  r.get("/samples", (_req, res) => {
    const files = fs.existsSync(SAMPLES) ? fs.readdirSync(SAMPLES).filter((f) => !f.startsWith(".")).sort() : [];
    res.json(files);
  });
  r.get("/samples/:name", (req, res) => {
    const name = path.basename(req.params.name);
    const p = path.join(SAMPLES, name);
    if (!fs.existsSync(p)) return res.status(404).json({ error: "Not found" });
    res.json({ name, contentBase64: fs.readFileSync(p).toString("base64") });
  });

  return r;
}
