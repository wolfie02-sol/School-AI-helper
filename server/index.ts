import { createApp } from "./app.js";
import { migrate, openDb } from "./db.js";
import { seedDatabase } from "./repo.js";
import { loadAllSeeds } from "./seedData.js";

const db = await openDb();
await migrate(db);
const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from institutions`);
if (rows[0].n === 0) {
  console.log("Empty database: loading synthetic seed data (fictional institutions and students).");
  await seedDatabase(db, await loadAllSeeds());
}
const port = Number(process.env.PORT || 3001);
const app = createApp({ db });
app.listen(port, () => {
  console.log(`Advising API on http://localhost:${port} (database: ${db.kind}, explanations: ${process.env.LLM_PROVIDER ?? "demo"})`);
});
