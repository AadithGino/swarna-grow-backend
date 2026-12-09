import test from "node:test";
import assert from "node:assert/strict";
import { backupLifecycleRules, mergeLifecycleRules } from "../scripts/apply-s3-backup-lifecycle.js";
import { RETENTION_DAYS } from "../src/services/data-backup/data-backup.service.js";

test("lifecycle merge keeps other rules and replaces only ours", () => {
  const existing = [
    { ID: "logs-expire", Status: "Enabled", Filter: { Prefix: "logs/" }, Expiration: { Days: 90 } },
    { ID: "swarna-backup-daily", Status: "Enabled", Filter: { Tag: { Key: "swarna-retention", Value: "daily" } }, Expiration: { Days: 3 } },
  ];
  const merged = mergeLifecycleRules(existing);
  assert.equal(merged[0].ID, "logs-expire");
  assert.equal(merged.filter((rule) => rule.ID === "swarna-backup-daily").length, 1);
  assert.equal(merged.find((rule) => rule.ID === "swarna-backup-daily").Expiration.Days, 14);
  assert.equal(merged.length, 1 + backupLifecycleRules().length);
  assert.deepEqual(mergeLifecycleRules(undefined).map((rule) => rule.ID), backupLifecycleRules().map((rule) => rule.ID));
});

test("each backstop expires 7 days after the app's own keep period", () => {
  const rules = Object.fromEntries(backupLifecycleRules().filter((rule) => rule.Filter.Tag).map((rule) => [rule.Filter.Tag.Value, rule]));
  for (const [tier, days] of Object.entries(RETENTION_DAYS)) {
    assert.equal(rules[tier.toLowerCase()].Expiration.Days, days + 7, tier);
  }
  assert.deepEqual(rules.monthly.Transitions, [{ Days: 30, StorageClass: "GLACIER_IR" }]);
  const abort = backupLifecycleRules().find((rule) => rule.ID === "swarna-abort-multipart");
  assert.equal(abort.AbortIncompleteMultipartUpload.DaysAfterInitiation, 7);
});
