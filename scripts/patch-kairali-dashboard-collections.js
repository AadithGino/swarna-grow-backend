/**
 * KAIRALI — today's gold rate + move recent SUCCESS payments into this month / today
 * so the portal dashboard collection cards and charts are non-zero.
 *
 *   npm run patch:kairali-dashboard-collections
 */
import dayjs from "dayjs";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { PaymentStatus, TenantRole, UserStatus } from "../src/constants/enums.js";
import { today } from "../src/lib/date.js";
import { attachSubscriptionCatalogPlan } from "../src/lib/subscription-plan-for-tenant.js";
import { GoldRate, Payment, Tenant, User } from "../src/models/index.js";
import { setGoldRate } from "../src/services/tenant.service.js";

const CODE = "KAIRALI";
const SCHEME_RATE_PAISE = 725_000;

function payAt(ymd, hour = 11) {
  return dayjs(ymd).hour(hour).minute(20).second(0).millisecond(0).toDate();
}

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error("KAIRALI not found — run npm run seed:demo");

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  }).lean();
  if (!owner) throw new Error("KAIRALI owner missing");

  const effectiveDay = today();
  const withCatalog = await attachSubscriptionCatalogPlan(tenant.toObject());
  const req = {
    auth: { tenantId: tenant._id, id: owner._id },
    tenant: withCatalog,
    body: {},
    query: {},
    params: {},
    headers: { "user-agent": "patch-kairali-dashboard-collections" },
    ip: "127.0.0.1",
  };

  await setGoldRate({
    ...req,
    body: {
      effectiveDate: effectiveDay,
      ratePerGramPaise: SCHEME_RATE_PAISE,
      purity: "22K",
      source: "KAIRALI_DASHBOARD_PATCH",
    },
  });

  const payments = await Payment.find({
    tenantId: tenant._id,
    status: PaymentStatus.SUCCESS,
  })
    .sort({ paidAt: -1 })
    .limit(45)
    .select("_id paidAt amountPaise")
    .lean();

  if (payments.length < 10) {
    throw new Error(`Only ${payments.length} SUCCESS payments — run seed:demo first`);
  }

  const stamps = [];
  for (let d = 1; d <= dayjs(effectiveDay).date(); d += 1) {
    const ymd = dayjs(effectiveDay).date(d).format("YYYY-MM-DD");
    stamps.push(payAt(ymd, 10 + (d % 5)));
    if (d % 2 === 0) stamps.push(payAt(ymd, 15 + (d % 4)));
  }
  stamps.push(payAt(effectiveDay, 9));
  stamps.push(payAt(effectiveDay, 14));
  stamps.push(payAt(effectiveDay, 17));

  let idx = 0;
  for (const pay of payments) {
    if (idx >= stamps.length) break;
    await Payment.updateOne({ _id: pay._id }, { $set: { paidAt: stamps[idx] } });
    idx += 1;
  }

  const rateRow = await GoldRate.findOne({ tenantId: tenant._id, effectiveDate: effectiveDay }).lean();
  const monthStart = dayjs(effectiveDay).startOf("month").toDate();
  const monthAgg = await Payment.aggregate([
    {
      $match: {
        tenantId: tenant._id,
        status: PaymentStatus.SUCCESS,
        paidAt: { $gte: monthStart },
      },
    },
    { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: "$amountPaise" } } },
  ]);
  const todayStart = payAt(effectiveDay, 0);
  const todayAgg = await Payment.aggregate([
    {
      $match: {
        tenantId: tenant._id,
        status: PaymentStatus.SUCCESS,
        paidAt: { $gte: todayStart },
      },
    },
    { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: "$amountPaise" } } },
  ]);

  console.log("\n=== KAIRALI dashboard collections ===\n");
  console.log(`Gold rate ${effectiveDay}: ₹${SCHEME_RATE_PAISE / 100}/g (${rateRow?._id ?? "set"})`);
  console.log(`Payments re-stamped: ${idx}`);
  console.log(
    `This month: ${monthAgg[0]?.n ?? 0} payments · ₹${((monthAgg[0]?.paise ?? 0) / 100).toLocaleString("en-IN")}`,
  );
  console.log(
    `Today:      ${todayAgg[0]?.n ?? 0} payments · ₹${((todayAgg[0]?.paise ?? 0) / 100).toLocaleString("en-IN")}`,
  );
  console.log("\nRefresh the portal dashboard (KAIRALI / Rahul Nair).\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});