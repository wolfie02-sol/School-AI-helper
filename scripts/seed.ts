// Resets the database and loads the synthetic seed data through the same importers admins use.
import { migrate, openDb } from "../server/db.js";
import { seedDatabase } from "../server/repo.js";
import { loadAllSeeds } from "../server/seedData.js";

const db = await openDb();
await migrate(db);
const seeds = await loadAllSeeds();
await seedDatabase(db, seeds);
for (const s of seeds) console.log(`Seeded ${s.institution.name} (fictional): ${s.bundle.courses.length} courses, ${s.bundle.programs.length} programs, ${s.passages.length} source passages, ${s.students.length} synthetic students.`);
console.log("Demo password for every seeded user: demo");
await db.close();
