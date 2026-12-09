#!/usr/bin/env node
/**
 * S3 lifecycle rules for data backups: a backstop behind the nightly app cleanup.
 *
 * The app deletes backup files on time (deleteAfter). These rules only catch files the app missed
 * (a cleanup outage, a lost DB row), so each expires 7 days after the app's keep period:
 *   daily 7 → 14 days, weekly 35 → 42, manual 30 → 37, monthly 365 → 372
 *   (monthly also moves to Glacier Instant Retrieval after 30 days: cheaper, still instant).
 * Plus a bucket-wide rule that clears unfinished multipart uploads after 7 days.
 *
 * Only rules whose ID starts with "swarna-" are replaced; any other rules on the bucket are kept.
 *
 *   node scripts/apply-s3-backup-lifecycle.js           # dry run: prints the merged config
 *   node scripts/apply-s3-backup-lifecycle.js --apply   # writes it
 *
 * Needs s3:GetLifecycleConfiguration and s3:PutLifecycleConfiguration on the bucket.
 */
import { pathToFileURL } from "node:url";

export const RULE_PREFIX = "swarna-";

const tagRule = (tier, expireDays, extra = {}) => ({
  ID: `${RULE_PREFIX}backup-${tier}`,
  Status: "Enabled",
  Filter: { Tag: { Key: "swarna-retention", Value: tier } },
  Expiration: { Days: expireDays },
  ...extra,
});

export function backupLifecycleRules() {
  return [
    tagRule("daily", 14),
    tagRule("weekly", 42),
    tagRule("manual", 37),
    tagRule("monthly", 372, { Transitions: [{ Days: 30, StorageClass: "GLACIER_IR" }] }),
    {
      ID: `${RULE_PREFIX}abort-multipart`,
      Status: "Enabled",
      Filter: { Prefix: "" },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
    },
  ];
}

/** Keeps every existing rule that isn't ours, then adds ours (replacing older versions of them). */
export function mergeLifecycleRules(existing = [], ours = backupLifecycleRules()) {
  const kept = (existing ?? []).filter((rule) => !String(rule?.ID ?? "").startsWith(RULE_PREFIX));
  return [...kept, ...ours];
}

async function main() {
  const apply = process.argv.includes("--apply");
  const { env } = await import("../src/config/env.js");
  const { S3Client, GetBucketLifecycleConfigurationCommand, PutBucketLifecycleConfigurationCommand } = await import("@aws-sdk/client-s3");
  if (!env.S3_BUCKET) throw new Error("S3_BUCKET is not set");
  const client = new S3Client({
    region: env.S3_REGION,
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
    ...(env.S3_ACCESS_KEY_ID ? { credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } } : {}),
  });
  let existing = [];
  try {
    const current = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: env.S3_BUCKET }));
    existing = current.Rules ?? [];
  } catch (error) {
    if (error?.name !== "NoSuchLifecycleConfiguration") throw error;
  }
  const rules = mergeLifecycleRules(existing);
  console.log(`Bucket: ${env.S3_BUCKET}`);
  console.log(`Existing rules: ${existing.length} (kept ${rules.length - backupLifecycleRules().length} that aren't ours)`);
  console.log(JSON.stringify({ Rules: rules }, null, 2));
  if (!apply) {
    console.log("\nDry run. Re-run with --apply to write this configuration.");
    return;
  }
  await client.send(new PutBucketLifecycleConfigurationCommand({ Bucket: env.S3_BUCKET, LifecycleConfiguration: { Rules: rules } }));
  console.log("\nLifecycle configuration applied.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}
