/**
 * Copy EVOLUXE UAT PhonePe (sandbox) credentials → every active jewellery tenant.
 * Flutter and web use `paymentUrl` / `gatewayUrl` from the API only (no PG secrets in the app).
 *
 * Prereq: EVOLUXE configured with sandbox keys, e.g.
 *   PHONEPE_BOOTSTRAP_CLIENT_ID=... PHONEPE_BOOTSTRAP_CLIENT_SECRET=... \
 *   PHONEPE_BOOTSTRAP_ENVIRONMENT=SANDBOX npm run configure:evoluxe-phonepe
 *
 *   npm run patch:all-jewellers-phonepe-uat
 */
import process from "node:process";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { TenantStatus } from "../src/constants/enums.js";
import { Tenant } from "../src/models/index.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";

const SOURCE = (process.env.SOURCE_TENANT_CODE ?? "EVOLUXE").trim().toUpperCase();
const EXPECT_PREFIX = (process.env.PHONEPE_UAT_CLIENT_ID_PREFIX ?? "M22YS04").trim();

async function main() {
  await connectDatabase();

  const source = await Tenant.findOne({ code: SOURCE }).select("+integrationSecrets").lean();
  const phonepe = source?.integrationSecrets?.phonepe;
  if (!phonepe?.clientId) {
    throw new Error(`${SOURCE} has no PhonePe credentials. Run npm run configure:evoluxe-phonepe first.`);
  }
  if (phonepe.environment !== "SANDBOX") {
    throw new Error(
      `${SOURCE} PhonePe environment is ${phonepe.environment}; expected SANDBOX for UAT rollout.`,
    );
  }
  if (EXPECT_PREFIX && !String(phonepe.clientId).startsWith(EXPECT_PREFIX)) {
    throw new Error(
      `${SOURCE} client id ${phonepe.clientId} does not start with ${EXPECT_PREFIX}. Aborting.`,
    );
  }

  const targets = await Tenant.find({
    code: { $ne: SOURCE },
    status: TenantStatus.ACTIVE,
  })
    .select("code")
    .sort({ code: 1 })
    .lean();

  let ok = 0;
  const failed = [];
  for (const { code: targetCode } of targets) {
    try {
      await copyTenantIntegrationSecrets({
        sourceCode: SOURCE,
        targetCode,
        preserveTargetEcommerce: true,
      });
      ok += 1;
      console.log("OK", targetCode);
    } catch (error) {
      failed.push({ targetCode, message: error?.message ?? String(error) });
      console.warn("SKIP", targetCode, error?.message ?? error);
    }
  }

  console.log(`\nUAT PhonePe copied ${SOURCE} → ${ok} tenant(s).`);
  console.log(`  Source client: ${phonepe.clientId.slice(0, 20)}…  environment: ${phonepe.environment}`);
  if (failed.length) {
    console.warn(`  Failed: ${failed.length}`, failed);
    process.exitCode = 1;
  } else {
    console.log("  Flutter/web: use API paymentUrl/gatewayUrl (mercury-uat for sandbox).");
    console.log("  Restart production API after rollout to clear PhonePe client cache.");
  }
}

main()
  .then(() => disconnectDatabase())
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });