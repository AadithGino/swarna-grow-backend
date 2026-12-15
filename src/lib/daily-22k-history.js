/** Daily 22K list used only to fill days AKGSMA no longer shows. Today's figure must match the live board. */

const ITEM = /\/news\/(\d{4}-\d{2}-\d{2})[\s\S]{0,900}?₹\s*([\d,]+)/g;

export function parseDaily22kHistory(html) {
  const byDate = new Map();
  for (const match of String(html ?? "").matchAll(ITEM)) {
    const gold22kRupees = Number(match[2].replace(/,/g, ""));
    if (!Number.isSafeInteger(gold22kRupees) || gold22kRupees <= 0) continue;
    if (!byDate.has(match[1])) byDate.set(match[1], gold22kRupees);
  }
  return [...byDate.entries()].map(([rateDate, gold22kRupees]) => ({ rateDate, gold22kRupees }));
}

export function historyMatchingOfficial(rows, official, days = 10) {
  const today = rows.find((row) => row.rateDate === official?.rateDate);
  if (!today || today.gold22kRupees !== official?.gold22kRupees) return [];
  return [...rows].sort((a, b) => b.rateDate.localeCompare(a.rateDate)).slice(0, days);
}
