import test from "node:test";
import assert from "node:assert/strict";
import {
  addMonthsClampedDate,
  bonusPaiseToUg,
  buildLeaseSchedule,
  dayBonusPaise,
  leaseValuePaise,
  monthsElapsed,
  parseCalendarDate,
  planEarlyClose,
} from "../src/lib/gold-lease-schedule.js";

const V = 15_000_000; // ₹1,50,000
const BPS = 150; // 1.5 %

function withIds(lines) {
  return lines.map((l) => ({ ...l, _id: `l${l.seq}`, status: "SCHEDULED" }));
}

test("worked example: start 15 Dec 2026, 11 months", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  assert.equal(s.maturityDate, "2027-11-15");
  assert.equal(s.monthlyBonusPaise, 225_000);
  assert.equal(s.lines.length, 11);
  assert.deepEqual(
    { kind: s.lines[0].kind, due: s.lines[0].dueDate, days: s.lines[0].stubDays, amt: s.lines[0].amountPaise },
    { kind: "STUB_PLUS_MONTH", due: "2027-02-01", days: 17, amt: 352_500 },
  );
  for (const line of s.lines.slice(1, 10)) {
    assert.equal(line.kind, "MONTH");
    assert.equal(line.amountPaise, 225_000);
  }
  assert.deepEqual(
    { kind: s.lines[10].kind, due: s.lines[10].dueDate, days: s.lines[10].stubDays, amt: s.lines[10].amountPaise },
    { kind: "FINAL_STUB", due: "2027-11-15", days: 14, amt: 105_000 },
  );
  assert.equal(s.totalPaise, 2_482_500);
  assert.deepEqual(s.lines.map((l) => l.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("start on the 1st: no stubs, 11 flat months", () => {
  const s = buildLeaseSchedule({ startDate: "2027-01-01", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  assert.equal(s.maturityDate, "2027-12-01");
  assert.equal(s.lines.length, 11);
  assert.ok(s.lines.every((l) => l.kind === "MONTH" && l.amountPaise === 225_000));
  assert.equal(s.lines.at(-1).dueDate, "2027-12-01");
  assert.equal(s.totalPaise, 11 * 225_000);
});

test("maturity clamps to month end (31 Mar → 29 Feb 2028)", () => {
  assert.equal(addMonthsClampedDate("2027-03-31", 11), "2028-02-29");
  assert.equal(addMonthsClampedDate("2026-03-31", 11), "2027-02-28");
  const s = buildLeaseSchedule({ startDate: "2027-03-31", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  assert.equal(s.maturityDate, "2028-02-29");
  assert.equal(s.lines[0].stubDays, 1);
  assert.equal(s.lines.at(-1).kind, "FINAL_STUB");
  assert.equal(s.lines.at(-1).stubDays, 28);
});

test("February is a flat month, not paid by days", () => {
  const s = buildLeaseSchedule({ startDate: "2027-01-30", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  // 30–31 Jan (2 days) + all of February, paid on 1 Mar.
  assert.equal(s.lines[0].dueDate, "2027-03-01");
  assert.equal(s.lines[0].stubDays, 2);
  assert.equal(s.lines[0].amountPaise, 225_000 + 15_000);
});

test("periods are contiguous and end at maturity for every start day of a year", () => {
  for (let day = 0; day < 366; day += 1) {
    const start = new Date(Date.UTC(2027, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
    const s = buildLeaseSchedule({ startDate: start, termMonths: 11, valuePaise: V, monthlyBps: BPS });
    let cursor = start;
    for (const line of s.lines) {
      assert.equal(line.periodStart, cursor, `${start} seq ${line.seq}`);
      assert.ok(parseCalendarDate(line.dueDate) >= parseCalendarDate(line.periodEnd) - 0);
      assert.ok(line.amountPaise > 0);
      cursor = line.periodEnd;
    }
    assert.equal(cursor, s.maturityDate);
    const flatMonths = s.lines.filter((l) => l.kind !== "FINAL_STUB").length;
    const stubDays = s.lines.reduce((sum, l) => sum + l.stubDays, 0);
    assert.equal(
      s.totalPaise,
      flatMonths * 225_000 + s.lines.reduce((sum, l) => sum + (l.stubDays ? dayBonusPaise(V, BPS, l.stubDays) : 0), 0),
    );
    assert.ok(stubDays <= 62, `${start} stub days ${stubDays}`);
  }
});

test("short terms keep the joining stub (term 1 month)", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 1, valuePaise: V, monthlyBps: BPS });
  assert.equal(s.maturityDate, "2027-01-15");
  assert.equal(s.lines.length, 1);
  assert.equal(s.lines[0].kind, "FINAL_STUB");
  assert.equal(s.lines[0].periodStart, "2026-12-15");
  assert.equal(s.lines[0].stubDays, 31);
  assert.equal(s.lines[0].amountPaise, 232_500);
});

test("early close mid-lease keeps due lines and pays accrued days", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  const plan = planEarlyClose({
    lines: withIds(s.lines),
    startDate: "2026-12-15",
    closeDate: "2027-03-20",
    maturityDate: s.maturityDate,
    valuePaise: V,
    monthlyBps: BPS,
    payAccrued: true,
  });
  assert.deepEqual(plan.keepIds, ["l1", "l2"]);
  assert.equal(plan.cancelIds.length, 9);
  assert.equal(plan.earlyCloseLine.periodStart, "2027-03-01");
  assert.equal(plan.earlyCloseLine.stubDays, 19);
  assert.equal(plan.earlyCloseLine.amountPaise, 142_500);
  assert.equal(plan.earlyCloseLine.seq, 12);
});

test("early close before the first payout pays days since start", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  const plan = planEarlyClose({
    lines: withIds(s.lines), startDate: "2026-12-15", closeDate: "2027-01-20",
    maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: true,
  });
  assert.equal(plan.keepIds.length, 0);
  assert.equal(plan.cancelIds.length, 11);
  assert.equal(plan.earlyCloseLine.stubDays, 36);
  assert.equal(plan.earlyCloseLine.amountPaise, 270_000);
});

test("early close on a due date or the start date adds no extra line", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  const onDue = planEarlyClose({
    lines: withIds(s.lines), startDate: "2026-12-15", closeDate: "2027-03-01",
    maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: true,
  });
  assert.equal(onDue.earlyCloseLine, null);
  assert.deepEqual(onDue.keepIds, ["l1", "l2"]);
  const sameDay = planEarlyClose({
    lines: withIds(s.lines), startDate: "2026-12-15", closeDate: "2026-12-15",
    maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: true,
  });
  assert.equal(sameDay.earlyCloseLine, null);
  assert.equal(sameDay.cancelIds.length, 11);
});

test("early close with accrual switched off adds no line", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  const plan = planEarlyClose({
    lines: withIds(s.lines), startDate: "2026-12-15", closeDate: "2027-03-20",
    maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: false,
  });
  assert.equal(plan.earlyCloseLine, null);
  assert.equal(plan.cancelIds.length, 9);
});

test("early close refuses maturity dates and credited future lines", () => {
  const s = buildLeaseSchedule({ startDate: "2026-12-15", termMonths: 11, valuePaise: V, monthlyBps: BPS });
  assert.throws(
    () => planEarlyClose({
      lines: withIds(s.lines), startDate: "2026-12-15", closeDate: "2027-11-15",
      maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: true,
    }),
    /maturity/,
  );
  const lines = withIds(s.lines);
  lines[5].status = "CREDITED";
  assert.throws(
    () => planEarlyClose({
      lines, startDate: "2026-12-15", closeDate: "2027-03-20",
      maturityDate: s.maturityDate, valuePaise: V, monthlyBps: BPS, payAccrued: true,
    }),
    (e) => e.code === "LEASE_STATE_CONFLICT",
  );
});

test("money helpers round as specified", () => {
  assert.equal(leaseValuePaise(10_000_000, 1_500_000), 15_000_000);
  assert.equal(leaseValuePaise(10_001_000, 1_500_000), 15_001_500);
  assert.equal(leaseValuePaise(1_000, 1_499_999), 1_500); // 1499.999 paise → half-up
  assert.equal(bonusPaiseToUg(352_500, 1_512_000), 233_134); // rounded down
  assert.equal(bonusPaiseToUg(225_000, 1_500_000), 150_000);
  assert.equal(dayBonusPaise(V, BPS, 1), 7_500);
  assert.equal(dayBonusPaise(1_000_003, 150, 7), 3_500); // 1000003*150*7/300000 = 3500.0105 → 3500
});

test("invalid inputs are rejected", () => {
  assert.throws(() => buildLeaseSchedule({ startDate: "2027-02-30", termMonths: 11, valuePaise: V, monthlyBps: BPS }));
  assert.throws(() => buildLeaseSchedule({ startDate: "2027-02-01", termMonths: 0, valuePaise: V, monthlyBps: BPS }));
  assert.throws(() => buildLeaseSchedule({ startDate: "2027-02-01", termMonths: 11, valuePaise: 0, monthlyBps: BPS }));
  assert.throws(() => buildLeaseSchedule({ startDate: "2027-02-01", termMonths: 11, valuePaise: 1.5, monthlyBps: BPS }));
  assert.throws(() => bonusPaiseToUg(0, 1_500_000));
});

test("months elapsed for progress", () => {
  assert.equal(monthsElapsed("2026-12-15", "2027-01-14", 11), 0);
  assert.equal(monthsElapsed("2026-12-15", "2027-01-15", 11), 1);
  assert.equal(monthsElapsed("2026-12-15", "2028-06-01", 11), 11);
});
