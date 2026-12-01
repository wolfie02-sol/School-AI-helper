import fs from "node:fs";
import path from "node:path";
import { buildBundle, CSV_KINDS, type CsvKind } from "./imports/csv.js";
import { parsePolicyDocument } from "./imports/policy.js";
import type { CatalogBundle, InstitutionSettings, SourcePassage, StudentRecord } from "./engine/types.js";

export interface SeedUser {
  id: string;
  name: string;
  email: string;
  role: "student" | "advisor" | "admin";
  studentId?: string;
  advises?: string[];
}

export interface InstitutionSeed {
  institution: { id: string; slug: string; name: string; fictional: boolean; settings: InstitutionSettings };
  bundle: CatalogBundle;
  passages: SourcePassage[];
  students: StudentRecord[];
  users: SeedUser[];
}

export const SEED_ROOT = path.resolve(process.cwd(), "data/seed");

/** Load one institution's seed folder through the same importers admins use. */
export async function loadInstitutionSeed(dir: string): Promise<InstitutionSeed> {
  const institution = JSON.parse(fs.readFileSync(path.join(dir, "institution.json"), "utf8"));
  const passages: SourcePassage[] = [];
  const srcDir = path.join(dir, "sources");
  for (const f of fs.readdirSync(srcDir).sort()) {
    const res = await parsePolicyDocument({ filename: f, data: fs.readFileSync(path.join(srcDir, f)), meta: { uploadRef: `seed:${path.basename(dir)}/sources/${f}` } });
    if (res.errors.length) throw new Error(`Seed source ${f}: ${res.errors.join("; ")}`);
    passages.push(...res.passages);
  }
  const files: Partial<Record<CsvKind, string>> = {};
  for (const k of CSV_KINDS) {
    const p = path.join(dir, `${k}.csv`);
    if (fs.existsSync(p)) files[k] = fs.readFileSync(p, "utf8");
  }
  const { bundle, problems } = buildBundle(institution.id, institution.settings, files, new Set(passages.map((p) => p.id)));
  const hard = problems.filter((p) => !p.includes("(warning)"));
  if (hard.length) throw new Error(`Seed data for ${institution.id} is invalid:\n${hard.join("\n")}`);
  const people = JSON.parse(fs.readFileSync(path.join(dir, "people.json"), "utf8"));
  const students: StudentRecord[] = people.students.map((s: Record<string, unknown>) => ({
    institutionId: institution.id, priorProgram: null, priorCatalogYear: null, programChangeTerm: null, expectedGradTerm: null,
    ...s,
    courses: (s.courses as Record<string, unknown>[]).map((c) => ({ grade: null, ...c })),
  }));
  return { institution, bundle, passages, students, users: people.users };
}

export async function loadAllSeeds(): Promise<InstitutionSeed[]> {
  return Promise.all(["northbridge", "lakeshore"].map((d) => loadInstitutionSeed(path.join(SEED_ROOT, d))));
}
