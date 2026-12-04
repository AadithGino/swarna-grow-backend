/**
 * Fix demo tenants where checkout defaultItemTaxClassification ≠ catalog tax rate code.
 * (e.g. JEWELLERY_22K while cloned Wavoo tax uses DEMO_GST_3 + HSN 7113)
 *
 * Usage: npm run patch:demo-ecommerce-checkout-tax
 *        npm run patch:demo-ecommerce-checkout-tax -- RUA RAVIRAJ
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { EcommerceFulfilmentSettings, EcommerceTaxSettings, Tenant } from "../src/models/index.js";
import { DEMO_TAX_CLASSIFICATION } from "./lib/ecommerce-demo-tax.js";
import { demoCheckoutTaxConfigBody } from "./lib/ecommerce-demo-checkout.js";

const INDIAN_STATES_AND_UTS = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat",
  "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh",
  "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan",
  "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
  "Andaman and Nicobar Islands", "Chandigarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi",
  "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
];

async function patchTenant(code) {
  const tenant = await Tenant.findOne({ code }).lean();
  if (!tenant) {
    console.warn(`Skip: ${code} not found`);
    return;
  }
  const tax = await EcommerceTaxSettings.findOne({ tenantId: tenant._id }).lean();
  const classification =
    tax?.defaultClassification
    ?? tax?.rates?.find((r) => r.active !== false)?.code
    ?? DEMO_TAX_CLASSIFICATION;

  const ful = await EcommerceFulfilmentSettings.findOne({ tenantId: tenant._id });
  if (!ful) {
    console.warn(`Skip: ${code} has no fulfilment settings`);
    return;
  }

  const state =
    ful.checkoutTaxConfig?.registeredState
    ?? tenant.address?.state
    ?? "Kerala";

  const checkoutTaxConfig = demoCheckoutTaxConfigBody({
    itemClassification: classification,
    registeredState: state,
    extraDestinationStates: INDIAN_STATES_AND_UTS.filter((s) => s !== state),
  });
  checkoutTaxConfig.sellerLegalName =
    tenant.branding?.displayName ?? tenant.displayName ?? tenant.name ?? code;
  checkoutTaxConfig.deliveryAllPincodes = true;

  const before = ful.checkoutTaxConfig?.defaultItemTaxClassification;
  ful.checkoutTaxConfig = { ...(ful.checkoutTaxConfig?.toObject?.() ?? ful.checkoutTaxConfig ?? {}), ...checkoutTaxConfig };
  ful.deliveryEnabled = ful.deliveryEnabled !== false;
  ful.markModified("checkoutTaxConfig");
  await ful.save();

  console.log(`${code}: checkout classification ${before ?? "—"} → ${classification}`);
}

async function main() {
  const codes = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const targets = codes.length ? codes.map((c) => c.toUpperCase()) : ["RUA", "RAVIRAJ", "ALMASGOLD"];

  await connectDatabase();
  for (const code of targets) {
    await patchTenant(code);
  }
  await disconnectDatabase();
  console.log("\nDone — retry checkout on customer shop.\n");
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});