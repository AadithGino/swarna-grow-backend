/**
 * Rebuild flex cycle rows with COLLECT_NOW so customers can pay in the enrolment month
 * (fixes "not reached its first calendar cycle yet" after START_NEXT_CYCLE enrolment).
 *
 *   npm run patch:kairali-adivad-collect-now-cycles
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { Payment, Scheme, SchemePlan, Tenant } from "../src/models/index.js";
import { buildFlexibleSchemeCycleRows, maturityDateFromCalendarCycles, buildCalendarMonthCycles } from "../src/lib/calendar-cycle.js";

const TENANT_CODE = "KAIRALIADIVAD";

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: TENANT_CODE });
  if (!tenant) throw new Error(`Tenant ${TENANT_CODE} not found.`);

  const schemes = await Scheme.find({
    tenantId: tenant._id,
    paymentPattern: "FLEXIBLE",
    status: { $in: ["ACTIVE", "PENDING_PAYMENT", "LOCKED"] },
  });

  let updated = 0;
  for (const scheme of schemes) {
    const paid = await Payment.countDocuments({ tenantId: tenant._id, schemeId: scheme._id });
    if (paid > 0) {
      console.log(`Skip ${scheme.enrollmentNumber}: already has payments`);
      continue;
    }
    const durationMonths = scheme.planSnapshot?.durationMonths ?? 12;
    const cycles = buildFlexibleSchemeCycleRows({
      startDate: scheme.startDate,
      durationMonths,
      firstInstallmentMode: "COLLECT_NOW",
    });
    const maturityDate =
      maturityDateFromCalendarCycles(
        buildCalendarMonthCycles({
          startDate: scheme.startDate,
          cycleCount: durationMonths,
          firstInstallmentMode: "COLLECT_NOW",
        }),
      ) ?? scheme.maturityDate;
    scheme.set({
      cycles,
      maturityDate,
      status: "ACTIVE",
    });
    if (scheme.planSnapshot?.scheduleRules) {
      scheme.planSnapshot.scheduleRules.firstInstallmentModeDefault = "COLLECT_NOW";
    }
    scheme.version += 1;
    await scheme.save();
    console.log(`Fixed ${scheme.enrollmentNumber}: first cycle ${cycles[0]?.cycle}`);
    updated += 1;
  }

  await SchemePlan.updateMany(
    { tenantId: tenant._id, code: /^KADGOLD/ },
    {
      $set: { "scheduleRules.firstInstallmentModeDefault": "COLLECT_NOW" },
      $inc: { version: 1 },
    },
  );
  console.log(`\nUpdated ${updated} scheme(s); flex plans set to COLLECT_NOW.\n`);
  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err.message ?? err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});