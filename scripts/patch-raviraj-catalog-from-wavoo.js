/**
 * Replace RAVIRAJ low-res collage catalog with WAVOO product images (same S3 objects).
 *
 * Usage: npm run patch:raviraj-catalog-from-wavoo
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { UploadPurpose, TenantRole, UserStatus } from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import { EcommerceTaxSettings, Tenant, User } from "../src/models/index.js";
import {
  cloneEcommerceCatalog,
  wipeEcommerceCatalogOnly,
} from "./lib/clone-ecommerce-catalog.js";

const TARGET = "RAVIRAJ";
const SOURCE = "WAVOO";

async function ensureTaxClone(sourceTenantId, targetTenantId, ownerId) {
  const existing = await EcommerceTaxSettings.findOne({ tenantId: targetTenantId }).lean();
  if (existing) return existing;
  const source = await EcommerceTaxSettings.findOne({ tenantId: sourceTenantId }).lean();
  if (!source) throw new Error(`${SOURCE} has no ecommerce tax settings.`);
  const row = JSON.parse(JSON.stringify(source));
  delete row._id;
  row._id = createId("etax");
  row.tenantId = targetTenantId;
  row.version = 1;
  row.updatedBy = ownerId;
  await EcommerceTaxSettings.create(row);
  return row;
}

async function main() {
  await connectDatabase();
  const [source, target] = await Promise.all([
    Tenant.findOne({ code: SOURCE }).lean(),
    Tenant.findOne({ code: TARGET }).lean(),
  ]);
  if (!source) throw new Error(`${SOURCE} not found — run seed:wavoo-jewellers or import:wavoo-ecommerce first.`);
  if (!target) throw new Error(`${TARGET} not found — run seed:raviraj-jewellers first.`);

  const owner = await User.findOne({
    tenantId: target._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  }).lean();
  if (!owner) throw new Error("RAVIRAJ owner missing.");

  await wipeEcommerceCatalogOnly(target._id);
  const catalog = await cloneEcommerceCatalog({
    sourceTenantId: source._id,
    targetTenantId: target._id,
    ownerId: owner._id,
    slugRewrite: { fromPrefix: "wavoo-", toPrefix: "raviraj-" },
    skuRewrite: { fromPrefix: "WAV-", toPrefix: "RVR-" },
  });
  await ensureTaxClone(source._id, target._id, owner._id);

  console.log(`\n=== ${TARGET} catalog cloned from ${SOURCE} ===\n`);
  console.log(`Products:   ${catalog.products}`);
  console.log(`Categories: ${catalog.categories}`);
  console.log(`Images:     ${catalog.images} upload rows (shared S3 object keys)`);
  console.log(`Shop:       /customer/raviraj/shop\n`);

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});