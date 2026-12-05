/**
 * Gold Lease bonus schedule — pure functions, no database access.
 *
 * Rules (EVO LUXE gold lease):
 *  - Lease value V (paise) is fixed on the start date: quantity × customer buy rate (ex-GST).
 *  - A full calendar month always pays the flat monthly bonus V × bps / 10 000.
 *  - A partial period pays days × (V × bps / 10 000 / 30).
 *  - The partial joining period (start → next 1st) is added to the first full month and paid
 *    on the 1st after that month. The partial maturity period (1st of maturity month → maturity)
 *    is paid on the maturity date.
 *  - Early close keeps lines already due, cancels later ones and (optionally) adds one EARLY_CLOSE
 *    line for the days accrued since the last paid period boundary.
 *
 * All dates are IST calendar dates as "YYYY-MM-DD" strings. All money is integer paise.
 * Day counting is done on UTC midnights of those calendar dates, so no time zone can shift a day.
 */
import Decimal from "decimal.js";
import { AppError } from "./app-error.js";

export const LEASE_LINE_KIND = Object.freeze({
  STUB_PLUS_MONTH: "STUB_PLUS_MONTH",
  MONTH: "MONTH",
  FINAL_STUB: "FINAL_STUB",
  EARLY_CLOSE: "EARLY_CLOSE",
});

export const LEASE_LINE_STATUS = Object.freeze({
  SCHEDULED: "SCHEDULED",
  CREDITED: "CREDITED",
  CANCELLED: "CANCELLED",
});

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

function invalid(message) {
  return new AppError("LEASE_SCHEDULE_INVALID", message, 422);
}

/** Parse "YYYY-MM-DD" into a UTC-midnight millisecond value, rejecting impossible dates. */
export function parseCalendarDate(value) {
  const m = typeof value === "string" ? DATE_RE.exec(value) : null;
  if (!m) throw invalid(`Invalid calendar date: ${value}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw invalid(`Invalid calendar date: ${value}`);
  }
  return ms;
}

function fmt(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parts(value) {
  const d = new Date(parseCalendarDate(value));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() };
}

export function daysBetween(fromDate, toDate) {
  return Math.round((parseCalendarDate(toDate) - parseCalendarDate(fromDate)) / DAY_MS);
}

export function dayOfMonth(date) {
  return parts(date).d;
}

export function firstOfMonth(date) {
  const { y, m } = parts(date);
  return fmt(Date.UTC(y, m, 1));
}

export function firstOfNextMonth(date) {
  const { y, m } = parts(date);
  return fmt(Date.UTC(y, m + 1, 1));
}

/** Same day of month `months` later; clamps to the last day when that day does not exist. */
export function addMonthsClampedDate(date, months) {
  if (!Number.isSafeInteger(months)) throw invalid("months must be an integer");
  const { y, m, d } = parts(date);
  const lastDay = new Date(Date.UTC(y, m + months + 1, 0)).getUTCDate();
  return fmt(Date.UTC(y, m + months, Math.min(d, lastDay)));
}

function assertPositiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid(`${name} must be a positive integer`);
}

/** Flat monthly bonus in paise (half-up). */
export function monthlyBonusPaise(valuePaise, monthlyBps) {
  return new Decimal(valuePaise).mul(monthlyBps).div(10_000).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

/** Bonus for `days` days in paise (half-up), computed from the exact unrounded daily rate. */
export function dayBonusPaise(valuePaise, monthlyBps, days) {
  if (!Number.isSafeInteger(days) || days < 0) throw invalid("days must be a non-negative integer");
  return new Decimal(valuePaise)
    .mul(monthlyBps)
    .mul(days)
    .div(300_000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** Lease value in paise: quantity (µg) × buy rate per gram (paise), half-up. */
export function leaseValuePaise(quantityUg, buyRatePerGramPaise) {
  assertPositiveSafeInteger(quantityUg, "quantityUg");
  assertPositiveSafeInteger(buyRatePerGramPaise, "buyRatePerGramPaise");
  const value = new Decimal(quantityUg)
    .mul(buyRatePerGramPaise)
    .div(1_000_000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (value.gt(Number.MAX_SAFE_INTEGER)) throw invalid("Lease value is out of range");
  return value.toNumber();
}

/** Gold to credit for a ₹ bonus: amount (paise) ÷ rate (paise per gram), rounded DOWN to µg. */
export function bonusPaiseToUg(amountPaise, ratePerGramPaise) {
  assertPositiveSafeInteger(amountPaise, "amountPaise");
  assertPositiveSafeInteger(ratePerGramPaise, "ratePerGramPaise");
  return new Decimal(amountPaise).mul(1_000_000).div(ratePerGramPaise).toDecimalPlaces(0, Decimal.ROUND_DOWN).toNumber();
}

/**
 * Build the full bonus schedule for a lease.
 * @returns {{ maturityDate: string, monthlyBonusPaise: number, totalPaise: number, lines: object[] }}
 */
export function buildLeaseSchedule({ startDate, termMonths, valuePaise, monthlyBps }) {
  parseCalendarDate(startDate);
  assertPositiveSafeInteger(termMonths, "termMonths");
  assertPositiveSafeInteger(valuePaise, "valuePaise");
  assertPositiveSafeInteger(monthlyBps, "monthlyBps");

  const maturityDate = addMonthsClampedDate(startDate, termMonths);
  const monthly = monthlyBonusPaise(valuePaise, monthlyBps);
  const maturityMonthStart = firstOfMonth(maturityDate);
  const lines = [];

  let cursor = startDate;
  let carryDays = 0;
  if (dayOfMonth(startDate) !== 1) {
    cursor = firstOfNextMonth(startDate);
    carryDays = daysBetween(startDate, cursor);
  }

  // One line per full calendar month that ends on or before the 1st of the maturity month.
  while (parseCalendarDate(firstOfNextMonth(cursor)) <= parseCalendarDate(maturityMonthStart)) {
    const due = firstOfNextMonth(cursor);
    const withStub = carryDays > 0;
    lines.push({
      kind: withStub ? LEASE_LINE_KIND.STUB_PLUS_MONTH : LEASE_LINE_KIND.MONTH,
      periodStart: withStub ? startDate : cursor,
      periodEnd: due,
      dueDate: due,
      stubDays: carryDays,
      amountPaise: monthly + (withStub ? dayBonusPaise(valuePaise, monthlyBps, carryDays) : 0),
    });
    carryDays = 0;
    cursor = due;
  }

  // Remaining days up to maturity (plus any joining stub that never met a full month).
  const tailDays = daysBetween(cursor, maturityDate);
  const finalDays = carryDays + tailDays;
  if (finalDays > 0) {
    lines.push({
      kind: LEASE_LINE_KIND.FINAL_STUB,
      periodStart: carryDays > 0 ? startDate : cursor,
      periodEnd: maturityDate,
      dueDate: maturityDate,
      stubDays: finalDays,
      amountPaise: dayBonusPaise(valuePaise, monthlyBps, finalDays),
    });
  }

  const numbered = lines.map((line, index) => ({ ...line, seq: index + 1 }));
  for (const line of numbered) {
    if (!Number.isSafeInteger(line.amountPaise) || line.amountPaise < 0) {
      throw invalid("Schedule produced an invalid amount");
    }
  }
  // Coverage invariant: periods are contiguous from start to maturity with no gap or overlap.
  let expectedStart = startDate;
  for (const line of numbered) {
    if (line.periodStart !== expectedStart) throw invalid("Schedule periods are not contiguous");
    expectedStart = line.periodEnd;
  }
  if (numbered.length && expectedStart !== maturityDate) throw invalid("Schedule does not reach maturity");

  return {
    maturityDate,
    monthlyBonusPaise: monthly,
    totalPaise: numbered.reduce((sum, line) => sum + line.amountPaise, 0),
    lines: numbered,
  };
}

/**
 * Plan an early close on `closeDate`.
 * @param {object[]} lines existing lines (with status)
 * @returns {{ keepIds: string[], cancelIds: string[], earlyCloseLine: object|null, accrualStart: string, accruedDays: number }}
 */
export function planEarlyClose({ lines, startDate, closeDate, maturityDate, valuePaise, monthlyBps, payAccrued }) {
  const startMs = parseCalendarDate(startDate);
  const closeMs = parseCalendarDate(closeDate);
  const maturityMs = parseCalendarDate(maturityDate);
  if (closeMs < startMs) throw invalid("Close date is before the lease start date");
  if (closeMs >= maturityMs) throw invalid("Close date is on or after maturity; mature the lease instead");

  const live = lines.filter((line) => line.status !== LEASE_LINE_STATUS.CANCELLED);
  const kept = live.filter((line) => parseCalendarDate(line.dueDate) <= closeMs);
  const later = live.filter((line) => parseCalendarDate(line.dueDate) > closeMs);
  for (const line of later) {
    if (line.status !== LEASE_LINE_STATUS.SCHEDULED) {
      // A future-dated line can never be credited; anything else means data corruption.
      throw new AppError("LEASE_STATE_CONFLICT", "A future bonus line is already credited.", 409);
    }
    if (line.kind === LEASE_LINE_KIND.EARLY_CLOSE) {
      throw new AppError("LEASE_STATE_CONFLICT", "Lease already has an early-close line.", 409);
    }
  }

  const lastKeptEnd = kept.reduce(
    (latest, line) => (parseCalendarDate(line.periodEnd) > parseCalendarDate(latest) ? line.periodEnd : latest),
    startDate,
  );
  const accrualStart = lastKeptEnd;
  const accruedDays = Math.max(0, daysBetween(accrualStart, closeDate));
  const nextSeq = lines.reduce((max, line) => Math.max(max, line.seq ?? 0), 0) + 1;
  const earlyCloseLine = payAccrued && accruedDays > 0
    ? {
        seq: nextSeq,
        kind: LEASE_LINE_KIND.EARLY_CLOSE,
        periodStart: accrualStart,
        periodEnd: closeDate,
        dueDate: closeDate,
        stubDays: accruedDays,
        amountPaise: dayBonusPaise(valuePaise, monthlyBps, accruedDays),
      }
    : null;

  return {
    keepIds: kept.map((line) => line._id ?? line.id).filter(Boolean),
    cancelIds: later.map((line) => line._id ?? line.id).filter(Boolean),
    earlyCloseLine,
    accrualStart,
    accruedDays,
  };
}

/** Whole months elapsed since start (for progress display), capped at term. */
export function monthsElapsed(startDate, onDate, termMonths) {
  const a = parts(startDate);
  const b = parts(onDate);
  let months = (b.y - a.y) * 12 + (b.m - a.m);
  if (b.d < a.d) months -= 1;
  return Math.max(0, Math.min(termMonths, months));
}
