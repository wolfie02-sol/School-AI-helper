import crypto from "node:crypto";
import type { Db } from "./db.js";
import type { CatalogBundle, CourseRecord, SourcePassage, StudentException, StudentRecord } from "./engine/types.js";
import type { InstitutionSeed } from "./seedData.js";

export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`;

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(pw, salt, 32).toString("hex")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  const test = crypto.scryptSync(pw, salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, "hex"));
}

export interface Institution { id: string; slug: string; name: string; fictional: boolean }

export interface UserRow {
  id: string; institution_id: string; email: string; name: string;
  role: "student" | "advisor" | "admin"; student_id: string | null; password_hash: string; active: boolean;
}

export interface PublishedVersion { id: string; label: string; bundle: CatalogBundle; publishedAt: string | null; status: string }

export const DEMO_PASSWORD = "demo";

export async function seedDatabase(db: Db, seeds: InstitutionSeed[]): Promise<void> {
  const tables = ["audit_events", "review_notes", "review_requests", "answers", "imports", "sources", "catalog_versions", "student_exceptions", "student_courses", "advisor_assignments", "students", "users", "institutions"];
  for (const t of tables) await db.query(`delete from ${t}`);
  const pw = hashPassword(DEMO_PASSWORD);
  for (const s of seeds) {
    const i = s.institution;
    await db.query(`insert into institutions (id, slug, name, fictional) values ($1,$2,$3,$4)`, [i.id, i.slug, i.name, i.fictional]);
    const versionId = `${i.id}-v1`;
    await db.query(
      `insert into catalog_versions (id, institution_id, label, status, bundle, created_by, published_at, change_summary)
       values ($1,$2,$3,'published',$4::jsonb,'seed',now(),$5::jsonb)`,
      [versionId, i.id, "2026–27 initial import (synthetic seed)", JSON.stringify(s.bundle), JSON.stringify([{ key: "initial seed", change: "added" }])],
    );
    for (const p of s.passages) await insertSource(db, i.id, versionId, p);
    for (const st of s.students) {
      await db.query(
        `insert into students (id, institution_id, name, program_code, catalog_year, entry_term, prior_program_code, prior_catalog_year, program_change_term, expected_grad_term)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [st.id, i.id, st.name, st.program, st.catalogYear, st.entryTerm, st.priorProgram ?? null, st.priorCatalogYear ?? null, st.programChangeTerm ?? null, st.expectedGradTerm ?? null],
      );
      for (const c of st.courses) {
        await db.query(
          `insert into student_courses (student_id, institution_id, course_code, term, credits, grade, status, transfer_institution, transfer_code, approval_status, note)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [st.id, i.id, c.code, c.term, c.credits, c.grade ?? null, c.status, c.transferInstitution ?? null, c.transferCode ?? null, c.approval ?? null, c.note ?? null],
        );
      }
      for (const e of st.exceptions) {
        await db.query(
          `insert into student_exceptions (student_id, institution_id, kind, requirement_id, course_code, substitute_code, approval_status, approved_by, note, source_ref)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [st.id, i.id, e.kind, e.requirement ?? null, e.course, e.substitute ?? null, e.approval, e.approvedBy ?? null, e.note ?? null, e.sourceRef ?? null],
        );
      }
    }
    for (const u of s.users) {
      await db.query(
        `insert into users (id, institution_id, email, name, role, student_id, password_hash) values ($1,$2,$3,$4,$5,$6,$7)`,
        [u.id, i.id, u.email, u.name, u.role, u.studentId ?? null, pw],
      );
      for (const sid of u.advises ?? []) {
        await db.query(`insert into advisor_assignments (advisor_id, student_id, institution_id) values ($1,$2,$3)`, [u.id, sid, i.id]);
      }
    }
  }
  versionCache.clear();
}

export async function insertSource(db: Db, institutionId: string, versionId: string, p: SourcePassage) {
  await db.query(
    `insert into sources (id, version_id, institution_id, doc_id, title, kind, url, upload_ref, section, page, effective_from, effective_to, catalog_year, visibility, text, flags)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)`,
    [p.id, versionId, institutionId, p.docId, p.title, p.kind, p.url, p.uploadRef, p.section, p.page, p.effectiveFrom, p.effectiveTo, p.catalogYear, p.visibility, p.text, JSON.stringify(p.flags)],
  );
}

// ---------- institutions & versions ----------

export async function getInstitution(db: Db, idOrSlug: string): Promise<Institution | null> {
  const { rows } = await db.query<Institution>(`select id, slug, name, fictional from institutions where id = $1 or slug = $1`, [idOrSlug]);
  return rows[0] ?? null;
}

export async function listInstitutions(db: Db): Promise<Institution[]> {
  return (await db.query<Institution>(`select id, slug, name, fictional from institutions order by name`)).rows;
}

const versionCache = new Map<string, PublishedVersion>();

export function clearVersionCache() { versionCache.clear(); }

export async function getPublishedVersion(db: Db, institutionId: string): Promise<PublishedVersion> {
  const { rows } = await db.query<{ id: string; label: string; status: string; published_at: string | null }>(
    `select id, label, status, published_at from catalog_versions where institution_id = $1 and status = 'published'`, [institutionId]);
  if (!rows[0]) throw new Error(`No published catalog for ${institutionId}`);
  return getVersion(db, institutionId, rows[0].id) as Promise<PublishedVersion>;
}

export async function getVersion(db: Db, institutionId: string, versionId: string): Promise<PublishedVersion | null> {
  const cached = versionCache.get(versionId);
  if (cached && cached.bundle.institutionId === institutionId && cached.status !== "draft") return cached;
  const { rows } = await db.query<{ id: string; label: string; status: string; bundle: CatalogBundle; published_at: string | null }>(
    `select id, label, status, bundle, published_at from catalog_versions where id = $1 and institution_id = $2`, [versionId, institutionId]);
  if (!rows[0]) return null;
  const v = { id: rows[0].id, label: rows[0].label, status: rows[0].status, bundle: rows[0].bundle, publishedAt: rows[0].published_at };
  versionCache.set(versionId, v);
  return v;
}

function rowToPassage(r: Record<string, unknown>): SourcePassage & { versionId: string } {
  const d = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v as string | null));
  return {
    id: r.id as string, versionId: r.version_id as string, docId: r.doc_id as string, title: r.title as string, kind: r.kind as string,
    url: r.url as string | null, uploadRef: r.upload_ref as string | null, section: r.section as string, page: r.page as number | null,
    effectiveFrom: d(r.effective_from), effectiveTo: d(r.effective_to), catalogYear: r.catalog_year as number | null,
    visibility: r.visibility as "public" | "staff", text: r.text as string, flags: (r.flags as string[]) ?? [],
  };
}

/** Passages of one version, filtered by institution and caller visibility before any ranking. */
export async function getPassages(db: Db, institutionId: string, versionId: string, includeStaff: boolean) {
  const { rows } = await db.query(
    `select * from sources where institution_id = $1 and version_id = $2 ${includeStaff ? "" : "and visibility = 'public'"} order by doc_id, id`,
    [institutionId, versionId]);
  return rows.map(rowToPassage);
}

export async function getPassage(db: Db, institutionId: string, id: string, versionId: string | null, includeStaff: boolean) {
  const { rows } = await db.query(
    `select s.* from sources s join catalog_versions v on v.id = s.version_id
     where s.institution_id = $1 and s.id = $2 ${versionId ? "and s.version_id = $3" : "and v.status = 'published'"}
     ${includeStaff ? "" : "and s.visibility = 'public'"}`,
    versionId ? [institutionId, id, versionId] : [institutionId, id]);
  return rows[0] ? rowToPassage(rows[0]) : null;
}

/** Every version of a passage (for "which version applies" display). */
export async function getPassageHistory(db: Db, institutionId: string, id: string, includeStaff: boolean) {
  const { rows } = await db.query(
    `select s.version_id, v.label, v.status, v.published_at, s.effective_from, s.effective_to from sources s join catalog_versions v on v.id = s.version_id
     where s.institution_id = $1 and s.id = $2 ${includeStaff ? "" : "and s.visibility = 'public'"} order by v.created_at desc`, [institutionId, id]);
  return rows;
}

// ---------- students ----------

export async function loadStudentRecord(db: Db, institutionId: string, studentId: string): Promise<StudentRecord | null> {
  const { rows } = await db.query<Record<string, unknown>>(`select * from students where id = $1 and institution_id = $2`, [studentId, institutionId]);
  const s = rows[0];
  if (!s) return null;
  const courses = (await db.query<Record<string, unknown>>(
    `select * from student_courses where student_id = $1 and institution_id = $2 order by term, course_code`, [studentId, institutionId])).rows;
  const exc = (await db.query<Record<string, unknown>>(
    `select * from student_exceptions where student_id = $1 and institution_id = $2 order by id`, [studentId, institutionId])).rows;
  return {
    id: s.id as string, institutionId, name: s.name as string, program: s.program_code as string, catalogYear: s.catalog_year as number,
    entryTerm: s.entry_term as string, priorProgram: s.prior_program_code as string | null, priorCatalogYear: s.prior_catalog_year as number | null,
    programChangeTerm: s.program_change_term as string | null, expectedGradTerm: s.expected_grad_term as string | null,
    courses: courses.map((c): CourseRecord => ({
      code: c.course_code as string, term: c.term as string, credits: Number(c.credits), grade: c.grade as string | null,
      status: c.status as CourseRecord["status"], transferInstitution: c.transfer_institution as string | null,
      transferCode: c.transfer_code as string | null, approval: c.approval_status as CourseRecord["approval"], note: c.note as string | null,
    })),
    exceptions: exc.map((e): StudentException => ({
      kind: e.kind as StudentException["kind"], requirement: e.requirement_id as string | null, course: e.course_code as string,
      substitute: e.substitute_code as string | null, approval: e.approval_status as StudentException["approval"],
      approvedBy: e.approved_by as string | null, note: e.note as string | null, sourceRef: e.source_ref as string | null,
    })),
  };
}

export async function getUser(db: Db, id: string): Promise<UserRow | null> {
  return (await db.query<UserRow>(`select * from users where id = $1`, [id])).rows[0] ?? null;
}

export async function isAssigned(db: Db, advisorId: string, studentId: string, institutionId: string): Promise<boolean> {
  const { rows } = await db.query(`select 1 from advisor_assignments where advisor_id = $1 and student_id = $2 and institution_id = $3`, [advisorId, studentId, institutionId]);
  return rows.length > 0;
}

export async function audit(db: Db, e: { institutionId?: string | null; actorId?: string | null; action: string; target?: string | null; allowed: boolean }) {
  await db.query(`insert into audit_events (institution_id, actor_id, action, target, allowed) values ($1,$2,$3,$4,$5)`,
    [e.institutionId ?? null, e.actorId ?? null, e.action, e.target ?? null, e.allowed]);
}
