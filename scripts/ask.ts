// Dev helper: ask questions against a fresh in-memory database and print the answers.
// Usage: npx tsx scripts/ask.ts "u-maya:Can I take DS 450 next semester?" "anon:What is the withdrawal deadline?"
import request from "supertest";
import { createApp } from "../server/app.js";
import { migrate, openDb } from "../server/db.js";
import { seedDatabase } from "../server/repo.js";
import { loadAllSeeds } from "../server/seedData.js";
const db = await openDb({ pgliteDir: null }); await migrate(db); await seedDatabase(db, await loadAllSeeds());
const app = createApp({ db, quiet: true, today: () => "2026-12-01" });
const show = (a: any) => { console.log(`\n### [${a.intent}/${a.status}] ${a.question}\n> ${a.conclusion}`); for (const s of a.sections) { console.log(`  ## ${s.heading}`); s.paragraphs.forEach((p: string) => console.log("   -", p)); if (s.table) { console.log("   |", s.table.columns.join(" | ")); s.table.rows.forEach((r: string[]) => console.log("   |", r.join(" | "))); } } console.log("  missing:", a.missingInfo, "\n  approvals:", a.approvalsNeeded, "\n  conflicts:", a.conflicts.map((c: any) => c.description), "\n  review:", a.reviewRecommended, a.reviewReasons, "\n  followUp:", a.followUp, "\n  cites:", a.citations.map((c: any) => `${c.ref}=${c.sourceId}`).join(" ")); };
const login = async (id: string) => { const ag = request.agent(app); await ag.post("/api/auth/login").send({ userId: id, password: "demo" }).expect(200); return ag; };
const qs = process.argv.slice(2);
const pairs: [string, string][] = [];
for (const q of qs) { const [u, ...rest] = q.split(":"); pairs.push([u, rest.join(":")]); }
for (const [u, q] of pairs) {
  const ag = u === "anon" ? request.agent(app) : await login(u);
  const r = await ag.post("/api/ask").send({ question: q });
  if (r.status !== 200) console.log(r.status, r.body); else show(r.body);
}
