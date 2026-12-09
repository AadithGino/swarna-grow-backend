#!/usr/bin/env node
/**
 * Branch PhonePe accounts: one settlement run per PhonePe account per day.
 *
 * Marks existing SettlementRun rows as the main account and swaps the unique index
 * (tenantId, businessDate, provider) for (tenantId, businessDate, provider, gatewayAccountKey).
 * Idempotent. Run before the first branch account is switched on.
 *
 * Usage:
 *   node --env-file=.env scripts/migrate-settlement-run-account-index.js --dry-run
 *   node --env-file=.env scripts/migrate-settlement-run-account-index.js --apply
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { SettlementRun } from "../src/models/index.js";

const LEGACY_INDEX = "tenantId_1_businessDate_1_provider_1";
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run") || !args.has("--apply");

await connectDatabase();
try {
  const collection = SettlementRun.collection;
  const indexes = await collection.indexes();
  const legacy = indexes.find((idx) => idx.name === LEGACY_INDEX);
  const unkeyed = await collection.countDocuments({ gatewayAccountKey: { $in: [null, ""] } });
  console.log(JSON.stringify({ dryRun, legacyIndex: legacy ?? null, runsWithoutAccountKey: unkeyed }, null, 2));

  if (dryRun) {
    console.log("Dry run complete. Pass --apply to backfill gatewayAccountKey=MAIN, drop the legacy index and sync indexes.");
    process.exit(0);
  }

  const backfill = await collection.updateMany(
    { gatewayAccountKey: { $in: [null, ""] } },
    { $set: { gatewayAccountKey: "MAIN" } },
  );
  console.log(`Marked ${backfill.modifiedCount} settlement runs as the main account.`);
  if (legacy) {
    await collection.dropIndex(LEGACY_INDEX);
    console.log(`Dropped legacy index ${LEGACY_INDEX}`);
  }
  await SettlementRun.createIndexes();
  console.log("SettlementRun indexes synced.");
} finally {
  await disconnectDatabase();
}
