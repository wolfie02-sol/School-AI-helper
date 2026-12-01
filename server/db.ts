import fs from "node:fs";
import path from "node:path";

/** Minimal database interface implemented by node-postgres and by embedded PGlite. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  kind: "postgres" | "pglite";
}

export async function openDb(opts: { url?: string; pgliteDir?: string | null } = {}): Promise<Db> {
  const url = opts.url ?? process.env.DATABASE_URL;
  if (url) {
    const pg = await import("pg");
    const pool = new pg.default.Pool({ connectionString: url });
    return {
      kind: "postgres",
      query: async (sql, params) => pool.query(sql, params as unknown[]) as never,
      exec: async (sql) => { await pool.query(sql); },
      close: () => pool.end(),
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = opts.pgliteDir === undefined ? path.resolve("data/pglite") : opts.pgliteDir;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const db = dir ? new PGlite(dir) : new PGlite(); // null dir = in-memory (tests)
  await db.waitReady;
  return {
    kind: "pglite",
    query: async (sql, params) => db.query(sql, params as unknown[]) as never,
    exec: async (sql) => { await db.exec(sql); },
    close: () => db.close(),
  };
}

export const SCHEMA = `
create table if not exists institutions (
  id text primary key,
  slug text unique not null,
  name text not null,
  fictional boolean not null default true
);

create table if not exists users (
  id text primary key,
  institution_id text not null references institutions(id),
  email text not null,
  name text not null,
  role text not null check (role in ('student','advisor','admin')),
  student_id text,
  password_hash text not null,
  active boolean not null default true
);

create table if not exists students (
  id text primary key,
  institution_id text not null references institutions(id),
  name text not null,
  program_code text not null,
  catalog_year int not null,
  entry_term text not null,
  prior_program_code text,
  prior_catalog_year int,
  program_change_term text,
  expected_grad_term text
);

create table if not exists advisor_assignments (
  advisor_id text not null references users(id),
  student_id text not null references students(id),
  institution_id text not null references institutions(id),
  primary key (advisor_id, student_id)
);

-- Read-only copy of the student information system (synthetic in development).
create table if not exists student_courses (
  id serial primary key,
  student_id text not null references students(id),
  institution_id text not null references institutions(id),
  course_code text not null,
  term text not null,
  credits numeric not null,
  grade text,
  status text not null check (status in ('completed','in_progress','withdrawn','transfer')),
  transfer_institution text,
  transfer_code text,
  approval_status text check (approval_status in ('approved','pending','denied')),
  note text
);

create table if not exists student_exceptions (
  id serial primary key,
  student_id text not null references students(id),
  institution_id text not null references institutions(id),
  kind text not null check (kind in ('substitution','waiver','prereq_override')),
  requirement_id text,
  course_code text not null,
  substitute_code text,
  approval_status text not null check (approval_status in ('approved','pending','denied')),
  approved_by text,
  note text,
  source_ref text
);

create table if not exists catalog_versions (
  id text primary key,
  institution_id text not null references institutions(id),
  label text not null,
  status text not null check (status in ('draft','published','archived')),
  bundle jsonb not null,
  base_version_id text,
  change_summary jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  published_at timestamptz
);

create table if not exists sources (
  id text not null,
  version_id text not null references catalog_versions(id),
  institution_id text not null references institutions(id),
  doc_id text not null,
  title text not null,
  kind text not null,
  url text,
  upload_ref text,
  section text not null,
  page int,
  effective_from date,
  effective_to date,
  catalog_year int,
  visibility text not null check (visibility in ('public','staff')),
  text text not null,
  flags jsonb not null default '[]',
  primary key (id, version_id)
);

create table if not exists imports (
  id text primary key,
  institution_id text not null references institutions(id),
  kind text not null,
  filename text not null,
  status text not null check (status in ('invalid','staged','published','discarded')),
  row_count int,
  errors jsonb not null default '[]',
  warnings jsonb not null default '[]',
  diff jsonb not null default '[]',
  draft_version_id text,
  created_by text,
  created_at timestamptz not null default now()
);

create table if not exists answers (
  id text primary key,
  institution_id text not null references institutions(id),
  user_id text,
  student_id text,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists review_requests (
  id text primary key,
  institution_id text not null references institutions(id),
  student_id text not null references students(id),
  requested_by text not null,
  status text not null check (status in ('open','in_review','resolved')),
  shared jsonb not null,
  reasons jsonb not null default '[]',
  resolution text,
  resolved_by text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table if not exists review_notes (
  id serial primary key,
  review_id text not null references review_requests(id),
  author_id text not null,
  visibility text not null check (visibility in ('internal','student')),
  body text not null,
  created_at timestamptz not null default now()
);

-- Access audit trail: who accessed which record, never the record contents.
create table if not exists audit_events (
  id serial primary key,
  institution_id text,
  actor_id text,
  action text not null,
  target text,
  allowed boolean not null,
  created_at timestamptz not null default now()
);
`;

export async function migrate(db: Db): Promise<void> {
  await db.exec(SCHEMA);
}
