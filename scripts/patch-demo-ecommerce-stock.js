/**
 * Give demo jeweller shops real on-hand quantity so customers can order.
 *
 * Usage: npm run patch:demo-ecommerce-stock
 *        npm run patch:demo-ecommerce-stock -- RUA RAVIRAJ SPRINGGOLD
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { Tenant } from "../src/models/index.js";
import { applyDemoStockToTenant } from "./lib/ecommerce-demo-stock.js";

const DEFAULT_CODES = [
  "RUA",
  "RAVIRAJ",
  "SPRINGGOLD",
  "SAARK",
  "PEENIKAPARAMBAN",
  "WAVOO",
  "KAIRALI",
];

async function main() {
  const codes = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const targets = codes.length ? codes : DEFAULT_CODES;

  await connectDatabase();
  for (const code of targets) {
    const tenant = await Tenant.findOne({ code }).lean();
    if (!tenant) {
      console.warn(`Skip: ${code} not found`);
      continue;
    }
    const result = await applyDemoStockToTenant(tenant._id);
    console.log(
      `${code}: ${result.products} products · +${result.inventoryCreated} inv rows · `
        + `${result.inventoryUpdated} restocked to ${result.quantityOnHand} · `
        + `${result.reservationsReleased} cart holds released`,
    );
  }
  await disconnectDatabase();
  console.log("\nDone — refresh the shop and try add to bag.");
}

const invoked = process.argv[1]?.includes("patch-demo-ecommerce-stock");
if (invoked) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}