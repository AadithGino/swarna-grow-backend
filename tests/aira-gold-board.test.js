import assert from "node:assert/strict";
import test from "node:test";
import { parseAkgsmaBoard } from "../src/lib/akgsma-board.js";
import { historyMatchingOfficial, parseDaily22kHistory } from "../src/lib/daily-22k-history.js";
import { quoteAiraSell, rupeesFromPaise } from "../src/lib/aira-sell-quote.js";
import { presentPublicBoard } from "../src/services/aira-gold.service.js";

const SAMPLE = `
<h3>Today's Rate (15/12/2026)</h3>
<li>22K916 (1gm) - ₹ 11725</li>
<li>18K750 (1gm) - ₹ 9595</li>
<li>Silver (1gm) - ₹ 165</li>
<li>925 Hall Marked Silver (1gm) - ₹ NA</li>
`;

test("AKGSMA homepage HTML becomes a 22K board", () => {
  assert.deepEqual(parseAkgsmaBoard(SAMPLE), {
    rateDate: "2026-12-15",
    gold22kRupees: 11725,
    gold18kRupees: 9595,
    silverRupees: 165,
  });
});

test("a sell quote takes 3 percent off the gold value", () => {
  const quote = quoteAiraSell({ gramsMilli: 2500, rateRupeesPerGram: 11725 });
  assert.equal(quote.goldValuePaise, 2_931_250);
  assert.equal(quote.serviceChargePaise, 87_938);
  assert.equal(quote.payoutPaise, 2_843_312);
  assert.equal(rupeesFromPaise(quote.payoutPaise), "28433.12");
});

test("public rate history is oldest first and the change is against the previous board", () => {
  const board = presentPublicBoard([
    { fetchedAt: new Date("2026-12-15T10:00:00Z"), rateDate: "2026-12-15", gold22kRupees: 11725, gold18kRupees: 9595, silverRupees: 165 },
    { fetchedAt: new Date("2026-12-14T10:00:00Z"), rateDate: "2026-12-14", gold22kRupees: 11775, gold18kRupees: 9635, silverRupees: 170 },
  ]);
  assert.equal(board.gold22k.perGramRupees, 11725);
  assert.equal(board.gold22k.changeRupees, -50);
  assert.equal(board.history.length, 2);
  assert.equal(board.history[0].rateDate, "2026-12-14");
  assert.equal(board.history[1].gold22kPerGramRupees, 11725);
  const firstDay = presentPublicBoard([{
    fetchedAt: new Date("2026-12-15T10:00:00Z"),
    rateDate: "2026-12-15",
    gold22kRupees: 11725,
  }]);
  assert.equal(firstDay.gold22k.changeRupees, null);
});

test("the public chart keeps the latest reading of each day, for 10 days", () => {
  const rows = [];
  for (let day = 20; day >= 1; day -= 1) {
    const rateDate = `2026-12-${String(day).padStart(2, "0")}`;
    rows.push({ fetchedAt: new Date(`2026-12-${String(day).padStart(2, "0")}T10:00:00Z`), rateDate, gold22kRupees: 11000 + day });
    rows.push({ fetchedAt: new Date(`2026-12-${String(day).padStart(2, "0")}T04:30:00Z`), rateDate, gold22kRupees: 1 });
  }
  const board = presentPublicBoard(rows);
  assert.equal(board.history.length, 10);
  assert.equal(board.history[0].rateDate, "2026-12-11");
  assert.equal(board.history[9].rateDate, "2026-12-20");
  assert.equal(board.history[9].gold22kPerGramRupees, 11020);
  assert.equal(board.gold22k.changeRupees, 1);
});

test("older daily rates are kept only when today matches the AKGSMA board", () => {
  const html = `
    <a href="/news/2026-12-15">Today</a><p>₹11,725</p>
    <a href="/news/2026-12-14">Mon</a><p>₹11,775</p>
    <a href="/news/2026-12-06">Sat</a><p>₹12,100</p>
  `;
  const rows = parseDaily22kHistory(html);
  assert.deepEqual(historyMatchingOfficial(rows, { rateDate: "2026-12-15", gold22kRupees: 11725 }, 10), [
    { rateDate: "2026-12-15", gold22kRupees: 11725 },
    { rateDate: "2026-12-14", gold22kRupees: 11775 },
    { rateDate: "2026-12-06", gold22kRupees: 12100 },
  ]);
  assert.deepEqual(historyMatchingOfficial(rows, { rateDate: "2026-12-15", gold22kRupees: 11700 }, 10), []);
});
