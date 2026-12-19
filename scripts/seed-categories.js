import { closeDB, connectDB } from "../src/config/db.js";
import { seedCategories } from "../src/services/category.service.js";

// Idempotent category seeding: safe to run repeatedly (upserts by
// slug, never duplicates). Run with: npm run seed:categories
try {
  await connectDB();
  const result = await seedCategories();
  console.log(
    `Categories seeded: ${result.inserted} inserted, ${result.updated} updated, ${result.matched} already present`
  );
} catch (err) {
  console.error(`Category seeding failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closeDB();
}
