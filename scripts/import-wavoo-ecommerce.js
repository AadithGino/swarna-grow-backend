/**
 * Wipe WAVOO online store data and import catalog from client Excel + local images.
 *
 *   npm run import:wavoo-ecommerce
 *
 * Assets: ../Wavoo E-Commerce Images/E-Commerce.xlsx + category folders (Ring, Earing, …)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { Tenant } from "../src/models/index.js";
import { WAVOO_TENANT_CODE } from "./seed-wavoo-jewellers.js";
import { wipeTenantEcommerceStore } from "./lib/wavoo-ecommerce-wipe.js";
import { importWavooEcommerceCatalog } from "./lib/wavoo-ecommerce-intake.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ASSET_ROOT = path.resolve(__dirname, "../../Wavoo E-Commerce Images");
const DEFAULT_XLSX = path.join(DEFAULT_ASSET_ROOT, "E-Commerce.xlsx");

async function main() {
  const assetRoot = process.env.WAVOO_ECOM_ASSET_DIR?.trim() || DEFAULT_ASSET_ROOT;
  const xlsxPath = process.env.WAVOO_ECOM_XLSX?.trim() || DEFAULT_XLSX;

  await connectDatabase();
  const tenant = await Tenant.findOne({ code: WAVOO_TENANT_CODE });
  if (!tenant) {
    throw new Error(`Tenant ${WAVOO_TENANT_CODE} not found. Run npm run seed:wavoo-jewellers first.`);
  }

  console.log(`\nWiping ${WAVOO_TENANT_CODE} ecommerce store…`);
  const wiped = await wipeTenantEcommerceStore(tenant._id);
  console.log(`Removed ${wiped.ordersRemoved} order(s) and catalog rows.`);

  console.log(`\nImporting from:\n  ${xlsxPath}\n  ${assetRoot}\n`);
  const result = await importWavooEcommerceCatalog({
    tenantCode: WAVOO_TENANT_CODE,
    assetRoot,
    xlsxPath,
  });

  console.log("\n=== Wavoo ecommerce import complete ===");
  console.log(`Rows in Excel (excl. samples): ${result.rowsParsed}`);
  console.log(`Categories: ${result.categories}`);
  console.log(`Products:   ${result.products}`);
  console.log(`Images:     ${result.imageUploads}`);
  console.log(`Shop:       /customer/wavoo/shop\n`);

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err.message ?? err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});