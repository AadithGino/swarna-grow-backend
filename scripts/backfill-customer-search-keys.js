/**
 * Fill `searchKeys` on customers saved before typo-tolerant search existed (safe to rerun).
 * New and edited customers get their keys automatically; this is a one-off after deploy.
 *
 *   node --env-file=.env scripts/backfill-customer-search-keys.js --dry-run
 *   node --env-file=.env scripts/backfill-customer-search-keys.js --apply
 *   node --env-file=.env scripts/backfill-customer-search-keys.js --apply --all          # rebuild every customer
 *   node --env-file=.env scripts/backfill-customer-search-keys.js --apply --tenant-id ten_xxx
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { Customer } from "../src/models/index.js";
import { CUSTOMER_SEARCH_KEY_FIELDS, customerSearchKeys } from "../src/lib/fuzzy-search.js";

const BATCH = 1000;

function parseArgs(argv) {
  const apply = argv.includes("--apply");
  const tenantIdx = argv.indexOf("--tenant-id");
  return { apply, all: argv.includes("--all"), tenantId: tenantIdx >= 0 ? argv[tenantIdx + 1] : null };
}

async function main() {
  const { apply, all, tenantId } = parseArgs(process.argv.slice(2));
  await connectDatabase();
  try {
    const filter = {
      ...(tenantId ? { tenantId } : {}),
      ...(all ? {} : { $or: [{ searchKeys: { $exists: false } }, { searchKeys: { $size: 0 } }] }),
    };
    const total = await Customer.countDocuments(filter);
    console.log(`${total} customer(s) need search keys${tenantId ? ` in ${tenantId}` : ""}.`);
    if (!apply) {
      console.log("Dry run: nothing written. Rerun with --apply.");
      return;
    }
    let done = 0;
    let lastId = "";
    for (;;) {
      const rows = await Customer.find({ ...filter, _id: { $gt: lastId } })
        .select(CUSTOMER_SEARCH_KEY_FIELDS.join(" "))
        .sort({ _id: 1 })
        .limit(BATCH)
        .lean();
      if (!rows.length) break;
      // updateMany via the raw collection so the model's update hooks don't recompute twice.
      await Customer.collection.bulkWrite(
        rows.map((row) => ({ updateOne: { filter: { _id: row._id }, update: { $set: { searchKeys: customerSearchKeys(row) } } } })),
        { ordered: false },
      );
      done += rows.length;
      lastId = rows.at(-1)._id;
      console.log(`  ${done}/${total}`);
    }
    console.log(`Done: ${done} customer(s) updated.`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
