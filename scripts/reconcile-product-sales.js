import { closeDB, connectDB } from "../src/config/db.js";
import { reconcileProductTotalSales } from "../src/services/product.service.js";

// One-off, explicitly invoked reconciliation of product totalSales
// from existing paid order snapshots. Idempotent (safe to rerun);
// never marks orders paid or modifies payment records, and never
// runs automatically on server startup.
// Run with: npm run reconcile:sales
try {
  await connectDB();
  const result = await reconcileProductTotalSales();
  console.log(
    `Product sales reconciled: ${result.productsChecked} products checked, ${result.productsUpdated} updated`
  );
} catch (err) {
  console.error(`Product sales reconciliation failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closeDB();
}
