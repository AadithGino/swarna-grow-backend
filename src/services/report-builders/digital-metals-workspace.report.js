/**
 * Digital Gold & Silver reports for the shared admin Reports page.
 *
 * Trading and order reports use the selected IST period.
 * Holdings is a live wallet snapshot valued at the current customer sell rate.
 * Gold and silver grams are never added together.
 */
import { AppError } from "../../lib/app-error.js";
import { moneyRef, weightRef } from "../../lib/money.js";
import { UG_PER_G } from "../../lib/digital-metals-quote-engine.js";
import { presentDigitalMetalsAccessState } from "../../lib/digital-metals-access.js";
import { DEFAULT_DIGITAL_METAL_ASSETS } from "../../lib/digital-metals-readiness.js";
import {
  Customer,
  DigitalMetalBuyOrder,
  DigitalMetalPayable,
  DigitalMetalRateVersion,
  DigitalMetalRedemptionOrder,
  DigitalMetalSellOrder,
  DigitalMetalWallet,
} from "../../models/index.js";
import {
  baseEnvelope,
  buildCountTrendPoints,
  buildCurrencyTrendPoints,
  dateMatch,
  maskMobile,
  paginateRows,
  reportDataScope,
  reportTrendGroupBy,
} from "./report-envelope.js";

const SELL_SETTLED = ["PAYABLE_OPEN", "EXECUTED"];
const REDEMPTION_OPEN = [
  "RESERVED",
  "CHARGE_PENDING",
  "CHARGE_PAID",
  "REFUND_REVIEW",
  "FULFILMENT_ACCEPTED",
  "PACKING",
  "DISPATCHED",
  "PICKUP_READY",
  "INVESTIGATION",
];

function assertDigitalMetalsReports(req) {
  const access = presentDigitalMetalsAccessState(req.tenant);
  if (!access.planEntitled) {
    throw new AppError(
      "FEATURE_NOT_ENTITLED",
      "Digital Gold & Silver is not on this plan.",
      403,
    );
  }
}

function scopeMatch(req) {
  const scope = reportDataScope(req);
  return {
    tenantId: scope.tenantId ?? req.auth.tenantId,
    ...(scope.branchId ? { branchId: scope.branchId } : {}),
  };
}

function ugToWeight(ug) {
  return weightRef(Math.round(Number(ug || 0) / 1000));
}

function valueAt(ug, ratePerGramPaise) {
  if (!ratePerGramPaise || !ug) return 0;
  return Math.floor((Number(ug) * Number(ratePerGramPaise)) / UG_PER_G);
}

function summaryMoney(key, label, paise, note) {
  return { key, label, value: moneyRef(paise), valueType: "currency", ...(note ? { note } : {}) };
}

function summaryCount(key, label, value, note) {
  return { key, label, value, valueType: "count", ...(note ? { note } : {}) };
}

function summaryWeight(key, label, ug, note) {
  return { key, label, value: ugToWeight(ug), valueType: "weight", ...(note ? { note } : {}) };
}

function metalLabel(metal, finenessPpm) {
  const ppm = Number(finenessPpm || 0);
  if (metal === "SILVER") return ppm ? `Silver ${ppm}` : "Silver";
  if (ppm === 999_000) return "Gold 24K";
  if (ppm === 916_000) return "Gold 22K";
  return ppm ? `Gold ${ppm}` : "Gold";
}

function statusBadge(status) {
  return { value: status, label: String(status ?? "").replaceAll("_", " ").toLowerCase() };
}

function istYmd(date) {
  if (!date) return null;
  return new Date(new Date(date).getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

async function customerMap(tenantId, customerIds) {
  const ids = [...new Set(customerIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await Customer.find({ tenantId, _id: { $in: ids } })
    .select("_id name mobile customerNumber passbookNumber")
    .lean();
  return new Map(rows.map((row) => [row._id, row]));
}

function customerCell(customer, customerId) {
  if (!customer) return { id: customerId, name: "—" };
  return {
    id: customer._id,
    name: customer.name,
    mobile: maskMobile(customer.mobile),
    passbookNumber: customer.passbookNumber ?? customer.customerNumber,
  };
}

async function currentSellRates(tenantId) {
  const at = new Date();
  const rows = await Promise.all(
    DEFAULT_DIGITAL_METAL_ASSETS.map((asset) =>
      DigitalMetalRateVersion.findOne({
        tenantId,
        metal: asset.metal,
        finenessPpm: asset.finenessPpm,
        effectiveAt: { $lte: at },
      })
        .sort({ effectiveAt: -1, createdAt: -1 })
        .lean(),
    ),
  );
  return DEFAULT_DIGITAL_METAL_ASSETS.map((asset, index) => ({
    metal: asset.metal,
    finenessPpm: asset.finenessPpm,
    sellRatePerGramPaise: rows[index]?.customerSellRatePerGramPaise ?? null,
  }));
}

function rateFor(rates, metal, finenessPpm) {
  return rates.find((row) => row.metal === metal && row.finenessPpm === finenessPpm) ?? null;
}

async function dailyAmount(model, match, dateField, amountField) {
  return model.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: `$${dateField}`, timezone: "Asia/Kolkata" } },
        amountPaise: { $sum: `$${amountField}` },
        count: { $sum: 1 },
      },
    },
  ]);
}

export async function buildDigitalMetalsTradingReport(req) {
  assertDigitalMetalsReports(req);
  const envelope = baseEnvelope(req, "DIGITAL_METALS_TRADING", "Digital metals trading & collections");
  const { from, to } = envelope.period;
  const base = scopeMatch(req);
  const buyMatch = { ...base, status: "CREDITED", ...dateMatch("creditedAt", { from, to }) };
  const sellMatch = {
    ...base,
    status: { $in: SELL_SETTLED },
    ...dateMatch("executedAt", { from, to }),
  };
  const trendGroupBy = reportTrendGroupBy(from, to, req.query);

  const [buyAgg, sellAgg, buyByMetal, sellByMetal, buyDaily, sellDaily, payableOrders] = await Promise.all([
    DigitalMetalBuyOrder.aggregate([
      { $match: buyMatch },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          amountPaise: { $sum: "$totalPayablePaise" },
          quantityUg: { $sum: "$quantityUg" },
          customers: { $addToSet: "$customerId" },
          counterCount: { $sum: { $cond: [{ $ifNull: ["$assisted.byUserId", false] }, 1, 0] } },
          counterAmountPaise: {
            $sum: { $cond: [{ $ifNull: ["$assisted.byUserId", false] }, "$totalPayablePaise", 0] },
          },
        },
      },
    ]),
    DigitalMetalSellOrder.aggregate([
      { $match: sellMatch },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          amountPaise: { $sum: "$settlementPaise" },
          quantityUg: { $sum: "$quantityUg" },
        },
      },
    ]),
    DigitalMetalBuyOrder.aggregate([
      { $match: buyMatch },
      { $group: { _id: { metal: "$metal", finenessPpm: "$finenessPpm" }, count: { $sum: 1 }, amountPaise: { $sum: "$totalPayablePaise" }, quantityUg: { $sum: "$quantityUg" } } },
    ]),
    DigitalMetalSellOrder.aggregate([
      { $match: sellMatch },
      { $group: { _id: { metal: "$metal", finenessPpm: "$finenessPpm" }, count: { $sum: 1 }, amountPaise: { $sum: "$settlementPaise" }, quantityUg: { $sum: "$quantityUg" } } },
    ]),
    dailyAmount(DigitalMetalBuyOrder, buyMatch, "creditedAt", "totalPayablePaise"),
    dailyAmount(DigitalMetalSellOrder, sellMatch, "executedAt", "settlementPaise"),
    DigitalMetalSellOrder.find({ ...base, status: "PAYABLE_OPEN", payableId: { $ne: null } })
      .select("payableId payoutMethod")
      .lean(),
  ]);

  const payables = payableOrders.length
    ? await DigitalMetalPayable.find({
        tenantId: base.tenantId,
        _id: { $in: payableOrders.map((row) => row.payableId) },
        status: "OPEN",
      })
        .select("outstandingPaise")
        .lean()
    : [];

  const buys = buyAgg[0] ?? { count: 0, amountPaise: 0, quantityUg: 0, customers: [], counterCount: 0, counterAmountPaise: 0 };
  const sells = sellAgg[0] ?? { count: 0, amountPaise: 0, quantityUg: 0 };
  const metalKeys = new Map();
  for (const row of [...buyByMetal, ...sellByMetal]) {
    const key = `${row._id.metal}:${row._id.finenessPpm}`;
    if (!metalKeys.has(key)) metalKeys.set(key, { metal: row._id.metal, finenessPpm: row._id.finenessPpm });
  }
  const buyMetal = new Map(buyByMetal.map((row) => [`${row._id.metal}:${row._id.finenessPpm}`, row]));
  const sellMetal = new Map(sellByMetal.map((row) => [`${row._id.metal}:${row._id.finenessPpm}`, row]));
  const tableRows = [...metalKeys.entries()].map(([key, asset]) => {
    const bought = buyMetal.get(key) ?? { count: 0, amountPaise: 0, quantityUg: 0 };
    const sold = sellMetal.get(key) ?? { count: 0, amountPaise: 0, quantityUg: 0 };
    return {
      key,
      label: metalLabel(asset.metal, asset.finenessPpm),
      metal: asset.metal,
      buyCount: bought.count,
      buyAmount: moneyRef(bought.amountPaise),
      buyWeight: ugToWeight(bought.quantityUg),
      sellCount: sold.count,
      sellAmount: moneyRef(sold.amountPaise),
      sellWeight: ugToWeight(sold.quantityUg),
      netAmount: moneyRef(bought.amountPaise - sold.amountPaise),
    };
  });
  if (!tableRows.length) {
    tableRows.push({
      key: "NONE",
      label: "No credited buys or settled sells in this period",
      metal: "—",
      buyCount: 0,
      buyAmount: moneyRef(0),
      buyWeight: ugToWeight(0),
      sellCount: 0,
      sellAmount: moneyRef(0),
      sellWeight: ugToWeight(0),
      netAmount: moneyRef(0),
    });
  }

  const goldBought = buyByMetal.filter((row) => row._id.metal === "GOLD").reduce((sum, row) => sum + Number(row.quantityUg ?? 0), 0);
  const silverBought = buyByMetal.filter((row) => row._id.metal === "SILVER").reduce((sum, row) => sum + Number(row.quantityUg ?? 0), 0);
  const { rows, meta } = paginateRows(tableRows, req.query);
  return {
    ...envelope,
    summary: [
      summaryMoney("BUY_COLLECTED", "Buy collections", buys.amountPaise, "Credited buy orders (creditedAt) in this period."),
      summaryCount("BUY_COUNT", "Buys credited", buys.count),
      summaryMoney("SELL_SETTLED", "Sell settlements", sells.amountPaise, "Sells executed or payable (executedAt) in this period."),
      summaryCount("SELL_COUNT", "Sells settled", sells.count),
      summaryMoney("NET_INFLOW", "Net inflow", buys.amountPaise - sells.amountPaise, "Buy collections minus sell settlements."),
      summaryWeight("GOLD_BOUGHT", "Gold bought", goldBought, "Gold grams credited in this period. Not mixed with silver."),
      summaryWeight("SILVER_BOUGHT", "Silver bought", silverBought, "Silver grams credited in this period. Not mixed with gold."),
      summaryMoney("COUNTER_BUYS", "Counter buy collections", buys.counterAmountPaise ?? 0, "Buys placed by staff at the counter."),
      summaryMoney(
        "OPEN_PAYABLES",
        "Open sell payables",
        payables.reduce((sum, row) => sum + (row.outstandingPaise ?? 0), 0),
        "Live unpaid sell payouts, not limited to this period.",
      ),
    ],
    charts: {
      tradingTrend: {
        chartType: "line",
        title: "Buy collections and sell settlements",
        yAxis: { type: "currency", label: "Amount" },
        series: [
          { key: "BUYS", name: "Buy collections", data: buildCurrencyTrendPoints(buyDaily, from, to, trendGroupBy) },
          { key: "SELLS", name: "Sell settlements", data: buildCurrencyTrendPoints(sellDaily, from, to, trendGroupBy) },
        ],
      },
      metalMix: {
        chartType: "bar",
        title: "Collections by metal",
        yAxis: { type: "currency", label: "Buy collections" },
        series: [
          {
            key: "BUYS",
            name: "Buy collections",
            data: tableRows
              .filter((row) => row.key !== "NONE")
              .map((row) => ({
                x: row.label,
                y: row.buyAmount.amountPaise,
                yDisplay: row.buyAmount.amountDisplay,
              })),
          },
        ],
      },
    },
    columns: [
      { key: "label", label: "Metal", type: "text", sticky: true },
      { key: "buyCount", label: "Buys", type: "count", align: "right" },
      { key: "buyAmount", label: "Buy collections", type: "currency", align: "right" },
      { key: "buyWeight", label: "Bought", type: "weight", align: "right" },
      { key: "sellCount", label: "Sells", type: "count", align: "right" },
      { key: "sellAmount", label: "Sell settlements", type: "currency", align: "right" },
      { key: "sellWeight", label: "Sold", type: "weight", align: "right" },
      { key: "netAmount", label: "Net", type: "currency", align: "right", emphasis: true },
    ],
    rows,
    meta,
  };
}

export async function buildDigitalMetalsOrdersReport(req) {
  assertDigitalMetalsReports(req);
  const envelope = baseEnvelope(req, "DIGITAL_METALS_ORDERS", "Digital metals orders");
  const { from, to } = envelope.period;
  const base = scopeMatch(req);
  const created = dateMatch("createdAt", { from, to });
  const trendGroupBy = reportTrendGroupBy(from, to, req.query);

  const [buys, sells, buyDaily, sellDaily] = await Promise.all([
    DigitalMetalBuyOrder.find({ ...base, ...created })
      .select("_id customerId metal finenessPpm quantityUg totalPayablePaise status createdAt assisted")
      .sort({ createdAt: -1 })
      .lean(),
    DigitalMetalSellOrder.find({ ...base, ...created })
      .select("_id customerId metal finenessPpm quantityUg settlementPaise status payoutMethod createdAt")
      .sort({ createdAt: -1 })
      .lean(),
    dailyAmount(DigitalMetalBuyOrder, { ...base, ...created }, "createdAt", "totalPayablePaise"),
    dailyAmount(DigitalMetalSellOrder, { ...base, ...created }, "createdAt", "settlementPaise"),
  ]);

  const customers = await customerMap(base.tenantId, [
    ...buys.map((row) => row.customerId),
    ...sells.map((row) => row.customerId),
  ]);

  const statusCounts = new Map();
  const bump = (side, status) => {
    const key = `${side}:${status}`;
    statusCounts.set(key, (statusCounts.get(key) ?? 0) + 1);
  };
  for (const row of buys) bump("Buy", row.status);
  for (const row of sells) bump("Sell", row.status);

  const tableRows = [
    ...buys.map((row) => ({
      key: row._id,
      side: "Buy",
      orderId: row._id,
      customer: customerCell(customers.get(row.customerId), row.customerId),
      metal: metalLabel(row.metal, row.finenessPpm),
      weight: ugToWeight(row.quantityUg),
      amount: moneyRef(row.totalPayablePaise),
      channel: row.assisted?.byUserId ? "Counter" : "App",
      status: statusBadge(row.status),
      placedAt: istYmd(row.createdAt),
      sortAt: row.createdAt,
      drilldownPath: `/digital-metals/purchases/${row._id}`,
    })),
    ...sells.map((row) => ({
      key: row._id,
      side: "Sell",
      orderId: row._id,
      customer: customerCell(customers.get(row.customerId), row.customerId),
      metal: metalLabel(row.metal, row.finenessPpm),
      weight: ugToWeight(row.quantityUg),
      amount: moneyRef(row.settlementPaise),
      channel: row.payoutMethod === "CASH" ? "Cash payout" : "Bank payout",
      status: statusBadge(row.status),
      placedAt: istYmd(row.createdAt),
      sortAt: row.createdAt,
      drilldownPath: `/digital-metals/sells/${row._id}`,
    })),
  ]
    .sort((a, b) => new Date(b.sortAt) - new Date(a.sortAt))
    .map(({ sortAt, ...row }) => row);

  const pendingBuys = buys.filter((row) => ["QUOTE_ACCEPTED", "PAYMENT_PENDING", "PAYMENT_VERIFIED"].includes(row.status)).length;
  const failedBuys = buys.filter((row) => ["PAYMENT_FAILED", "EXPIRED", "REFUND_REVIEW"].includes(row.status)).length;
  const pendingSells = sells.filter((row) => ["RESERVED", "PENDING_APPROVAL"].includes(row.status)).length;
  const { rows, meta } = paginateRows(tableRows, req.query);

  return {
    ...envelope,
    summary: [
      summaryCount("BUYS_PLACED", "Buy orders placed", buys.length, "createdAt in the selected period."),
      summaryCount("SELLS_PLACED", "Sell orders placed", sells.length, "createdAt in the selected period."),
      summaryCount("BUYS_CREDITED", "Buys credited", buys.filter((row) => row.status === "CREDITED").length),
      summaryCount("PENDING_BUYS", "Buys still open", pendingBuys),
      summaryCount("FAILED_BUYS", "Buys failed or expired", failedBuys),
      summaryCount("PENDING_SELLS", "Sells awaiting approval", pendingSells),
    ],
    charts: {
      placedTrend: {
        chartType: "line",
        title: "Orders placed",
        yAxis: { type: "count", label: "Orders" },
        series: [
          { key: "BUYS", name: "Buy orders", data: buildCountTrendPoints(buyDaily, from, to, trendGroupBy) },
          { key: "SELLS", name: "Sell orders", data: buildCountTrendPoints(sellDaily, from, to, trendGroupBy) },
        ],
      },
      statusDistribution: {
        chartType: "bar",
        title: "Orders by status",
        yAxis: { type: "count", label: "Orders" },
        series: [
          {
            key: "STATUS",
            name: "Orders",
            data: [...statusCounts.entries()].map(([key, count]) => ({
              x: key.replace(":", " · ").replaceAll("_", " ").toLowerCase(),
              y: count,
              yDisplay: String(count),
              statusKey: key,
            })),
          },
        ],
      },
    },
    columns: [
      { key: "side", label: "Side", type: "text" },
      { key: "customer", label: "Customer", type: "customer", sticky: true },
      { key: "metal", label: "Metal", type: "text" },
      { key: "weight", label: "Weight", type: "weight", align: "right" },
      { key: "amount", label: "Amount", type: "currency", align: "right" },
      { key: "channel", label: "Channel", type: "text" },
      { key: "status", label: "Status", type: "badge" },
      { key: "placedAt", label: "Placed", type: "date" },
    ],
    rows,
    meta,
  };
}

export async function buildDigitalMetalsHoldingsReport(req) {
  assertDigitalMetalsReports(req);
  const envelope = baseEnvelope(req, "DIGITAL_METALS_HOLDINGS", "Digital metals holdings & liability");
  const base = scopeMatch(req);
  const [wallets, rates] = await Promise.all([
    DigitalMetalWallet.find({
      ...base,
      $or: [{ heldUg: { $gt: 0 } }, { reservedUg: { $gt: 0 } }],
    })
      .select("customerId metal finenessPpm heldUg reservedUg pendingBuyUg")
      .lean(),
    currentSellRates(base.tenantId),
  ]);
  const customers = await customerMap(base.tenantId, wallets.map((row) => row.customerId));

  const tableRows = wallets
    .map((row) => {
      const rate = rateFor(rates, row.metal, row.finenessPpm);
      const heldUg = Number(row.heldUg ?? 0);
      const reservedUg = Number(row.reservedUg ?? 0);
      return {
        key: `${row.customerId}:${row.metal}:${row.finenessPpm}`,
        customer: customerCell(customers.get(row.customerId), row.customerId),
        metal: metalLabel(row.metal, row.finenessPpm),
        held: ugToWeight(heldUg),
        reserved: ugToWeight(reservedUg),
        available: ugToWeight(Math.max(0, heldUg - reservedUg)),
        sellRate: rate?.sellRatePerGramPaise ? moneyRef(rate.sellRatePerGramPaise) : moneyRef(0),
        value: moneyRef(valueAt(heldUg, rate?.sellRatePerGramPaise)),
        drilldownPath: `/customers/${row.customerId}`,
      };
    })
    .sort((a, b) => b.value.amountPaise - a.value.amountPaise);

  const goldUg = wallets.filter((row) => row.metal === "GOLD").reduce((sum, row) => sum + Number(row.heldUg ?? 0), 0);
  const silverUg = wallets.filter((row) => row.metal === "SILVER").reduce((sum, row) => sum + Number(row.heldUg ?? 0), 0);
  const reservedUg = wallets.reduce((sum, row) => sum + Number(row.reservedUg ?? 0), 0);
  const liabilityPaise = tableRows.reduce((sum, row) => sum + row.value.amountPaise, 0);
  const holders = new Set(wallets.map((row) => row.customerId));
  const { rows, meta } = paginateRows(tableRows, req.query);

  const byMetal = DEFAULT_DIGITAL_METAL_ASSETS.map((asset) => {
    const held = wallets
      .filter((row) => row.metal === asset.metal && row.finenessPpm === asset.finenessPpm)
      .reduce((sum, row) => sum + Number(row.heldUg ?? 0), 0);
    const rate = rateFor(rates, asset.metal, asset.finenessPpm);
    return {
      x: metalLabel(asset.metal, asset.finenessPpm),
      y: valueAt(held, rate?.sellRatePerGramPaise),
      yDisplay: moneyRef(valueAt(held, rate?.sellRatePerGramPaise)).amountDisplay,
    };
  });

  return {
    ...envelope,
    summary: [
      summaryCount("HOLDERS", "Customers holding metal", holders.size, "Live wallet snapshot, not limited to the selected period."),
      summaryWeight("GOLD_HELD", "Gold held", goldUg, "Gold grams in customer wallets. Not mixed with silver."),
      summaryWeight("SILVER_HELD", "Silver held", silverUg, "Silver grams in customer wallets. Not mixed with gold."),
      summaryWeight("RESERVED", "Reserved for sell or redemption", reservedUg),
      summaryMoney(
        "LIABILITY",
        "Liability at today's sell rate",
        liabilityPaise,
        "Held weight valued at the current customer sell rate.",
      ),
    ],
    charts: {
      liabilityByMetal: {
        chartType: "bar",
        title: "Liability by metal",
        subtitle: "Valued at the current customer sell rate",
        yAxis: { type: "currency", label: "Liability" },
        series: [{ key: "LIABILITY", name: "Liability", data: byMetal }],
      },
    },
    columns: [
      { key: "customer", label: "Customer", type: "customer", sticky: true },
      { key: "metal", label: "Metal", type: "text" },
      { key: "held", label: "Held", type: "weight", align: "right" },
      { key: "reserved", label: "Reserved", type: "weight", align: "right" },
      { key: "available", label: "Available", type: "weight", align: "right" },
      { key: "sellRate", label: "Sell rate / g", type: "currency", align: "right" },
      { key: "value", label: "Value", type: "currency", align: "right", emphasis: true },
    ],
    rows,
    meta,
  };
}

export async function buildDigitalMetalsRedemptionReport(req) {
  assertDigitalMetalsReports(req);
  const envelope = baseEnvelope(req, "DIGITAL_METALS_REDEMPTION", "Digital metals redemption");
  const { from, to } = envelope.period;
  const base = scopeMatch(req);
  const created = dateMatch("createdAt", { from, to });
  const trendGroupBy = reportTrendGroupBy(from, to, req.query);

  const [orders, daily] = await Promise.all([
    DigitalMetalRedemptionOrder.find({ ...base, ...created })
      .select("_id customerId metal finenessPpm quantityUg chargeTotalPaise status fulfilmentMode createdAt completedAt")
      .sort({ createdAt: -1 })
      .lean(),
    dailyAmount(DigitalMetalRedemptionOrder, { ...base, ...created }, "createdAt", "chargeTotalPaise"),
  ]);
  const customers = await customerMap(base.tenantId, orders.map((row) => row.customerId));
  const tableRows = orders.map((row) => ({
    key: row._id,
    customer: customerCell(customers.get(row.customerId), row.customerId),
    metal: metalLabel(row.metal, row.finenessPpm),
    weight: ugToWeight(row.quantityUg),
    charges: moneyRef(row.chargeTotalPaise ?? 0),
    fulfilment: row.fulfilmentMode === "DELIVERY" ? "Delivery" : "Pickup",
    status: statusBadge(row.status),
    placedAt: istYmd(row.createdAt),
    drilldownPath: `/digital-metals/redemption/orders/${row._id}`,
  }));

  const completed = orders.filter((row) => row.status === "COMPLETED");
  const open = orders.filter((row) => REDEMPTION_OPEN.includes(row.status));
  const cancelled = orders.filter((row) => ["CANCELLED", "EXPIRED"].includes(row.status));
  const goldUg = completed.filter((row) => row.metal === "GOLD").reduce((sum, row) => sum + Number(row.quantityUg ?? 0), 0);
  const silverUg = completed.filter((row) => row.metal === "SILVER").reduce((sum, row) => sum + Number(row.quantityUg ?? 0), 0);
  const statusCounts = new Map();
  for (const row of orders) statusCounts.set(row.status, (statusCounts.get(row.status) ?? 0) + 1);
  const { rows, meta } = paginateRows(tableRows, req.query);

  return {
    ...envelope,
    summary: [
      summaryCount("PLACED", "Redemptions placed", orders.length, "createdAt in the selected period."),
      summaryCount("OPEN", "Still in fulfilment", open.length),
      summaryCount("COMPLETED", "Completed", completed.length),
      summaryCount("CANCELLED", "Cancelled or expired", cancelled.length),
      summaryMoney("CHARGES", "Redemption charges", orders.reduce((sum, row) => sum + Number(row.chargeTotalPaise ?? 0), 0)),
      summaryWeight("GOLD_OUT", "Gold handed over", goldUg, "Completed gold redemptions in this period."),
      summaryWeight("SILVER_OUT", "Silver handed over", silverUg, "Completed silver redemptions in this period."),
    ],
    charts: {
      placedTrend: {
        chartType: "line",
        title: "Redemptions placed",
        yAxis: { type: "count", label: "Orders" },
        series: [{ key: "PLACED", name: "Redemptions", data: buildCountTrendPoints(daily, from, to, trendGroupBy) }],
      },
      statusDistribution: {
        chartType: "bar",
        title: "Redemptions by status",
        yAxis: { type: "count", label: "Orders" },
        series: [
          {
            key: "STATUS",
            name: "Orders",
            data: [...statusCounts.entries()].map(([status, count]) => ({
              x: status.replaceAll("_", " ").toLowerCase(),
              y: count,
              yDisplay: String(count),
              statusKey: status,
            })),
          },
        ],
      },
    },
    columns: [
      { key: "customer", label: "Customer", type: "customer", sticky: true },
      { key: "metal", label: "Metal", type: "text" },
      { key: "weight", label: "Weight", type: "weight", align: "right" },
      { key: "charges", label: "Charges", type: "currency", align: "right" },
      { key: "fulfilment", label: "Fulfilment", type: "text" },
      { key: "status", label: "Status", type: "badge" },
      { key: "placedAt", label: "Placed", type: "date" },
    ],
    rows,
    meta,
  };
}
