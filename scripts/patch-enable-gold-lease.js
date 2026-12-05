/**
 * Enable Gold Lease for a tenant (plan override + default settings row).
 *
 * Usage:
 *   npm run patch:enable-gold-lease -- EVOLUXE
 *   node --env-file=.env scripts/patch-enable-gold-lease.js EVOLUXE
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { createId } from "../src/lib/ids.js";
import { attachSubscriptionCatalogPlan } from "../src/lib/subscription-plan-for-tenant.js";
import { isPlanFeatureEnabled } from "../src/lib/feature-entitlements.js";
import { DEFAULT_GOLD_LEASE_SETTINGS, goldLeaseEntitled } from "../src/services/gold-lease.service.js";
import { GoldLeaseSettings, Tenant } from "../src/models/index.js";

const code = (process.argv[2] ?? "EVOLUXE").trim().toUpperCase();

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code });
  if (!tenant) throw new Error(`Tenant ${code} not found`);

  const withPlan = await attachSubscriptionCatalogPlan(tenant.toObject());
  if (!isPlanFeatureEnabled(withPlan, "digitalMetals")) {
    throw new Error(`${code}: enable digitalMetals before Gold Lease`);
  }

  tenant.subscription ??= {};
  tenant.subscription.featureOverrides = {
    ...(tenant.subscription.featureOverrides?.toObject?.() ?? tenant.subscription.featureOverrides ?? {}),
    goldLease: true,
  };
  tenant.subscription.planFeaturesSnapshot = {
    ...(tenant.subscription.planFeaturesSnapshot?.toObject?.()
      ?? tenant.subscription.planFeaturesSnapshot
      ?? {}),
    goldLease: true,
  };
  tenant.markModified("subscription");
  tenant.version = (tenant.version ?? 1) + 1;
  await tenant.save();

  let settings = await GoldLeaseSettings.findOne({ tenantId: tenant._id });
  if (!settings) {
    settings = await GoldLeaseSettings.create({
      _id: createId("glset"),
      tenantId: tenant._id,
      termMonths: DEFAULT_GOLD_LEASE_SETTINGS.termMonths,
      minQuantityUg: DEFAULT_GOLD_LEASE_SETTINGS.minQuantityUg,
      monthlyBps: DEFAULT_GOLD_LEASE_SETTINGS.monthlyBps,
      payAccruedOnEarlyClose: DEFAULT_GOLD_LEASE_SETTINGS.payAccruedOnEarlyClose,
      customerSelfServe: DEFAULT_GOLD_LEASE_SETTINGS.customerSelfServe,
      termsText: DEFAULT_GOLD_LEASE_SETTINGS.termsText,
      termsVersion: DEFAULT_GOLD_LEASE_SETTINGS.termsVersion,
      version: 1,
    });
  }

  const fresh = await attachSubscriptionCatalogPlan((await Tenant.findById(tenant._id)).toObject());
  console.log(`\n=== Gold Lease enabled: ${code} ===\n`);
  console.log(`Tenant id:     ${tenant._id}`);
  console.log(`Entitled:      ${goldLeaseEntitled(fresh)}`);
  console.log(`Settings id:   ${settings._id}`);
  console.log(`Term / bps:    ${settings.termMonths} months · ${settings.monthlyBps} bps/month`);
  console.log(`Min lease:     ${settings.minQuantityUg} µg (~10 g default)`);
  console.log(`Self-serve:    ${settings.customerSelfServe}`);
  console.log("\nRestart not required — refresh tenant admin / customer app.\n");

  await disconnectDatabase();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});