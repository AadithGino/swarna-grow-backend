import { moneyRef } from "../lib/money.js";
import { dateMatch } from "../lib/query-filters.js";
import { applyAdminBuyOrderBranchFilter, applyAdminCustomerScopeFilter } from "../lib/digital-metals-admin-scope.js";
import {
  DigitalMetalBuyOrder,
  DigitalMetalPayable,
  DigitalMetalSellOrder,
} from "../models/index.js";

export function applyDigitalMetalOrderListFilters(filter, query = {}) {
  const metal = String(query.metal ?? "").trim().toUpperCase();
  if (metal === "GOLD" || metal === "SILVER") filter.metal = metal;
  Object.assign(filter, dateMatch("createdAt", query));
  return filter;
}

function periodBlock(query = {}) {
  const from = query.from ? String(query.from).slice(0, 10) : null;
  const to = query.to ? String(query.to).slice(0, 10) : null;
  return { from, to };
}

export async function summarizeAdminBuyOrders(req) {
  const filter = { tenantId: req.auth.tenantId };
  await applyAdminBuyOrderBranchFilter(req, filter);
  applyDigitalMetalOrderListFilters(filter, req.query);
  const [placed, credited, pending, attention, byMetal] = await Promise.all([
    DigitalMetalBuyOrder.countDocuments(filter),
    DigitalMetalBuyOrder.aggregate([
      { $match: { ...filter, status: "CREDITED" } },
      { $group: { _id: null, count: { $sum: 1 }, amountPaise: { $sum: "$totalPayablePaise" } } },
    ]),
    DigitalMetalBuyOrder.countDocuments({ ...filter, status: { $in: ["QUOTE_ACCEPTED", "PAYMENT_PENDING", "PAYMENT_VERIFIED"] } }),
    DigitalMetalBuyOrder.countDocuments({ ...filter, status: { $in: ["PAYMENT_FAILED", "REFUND_REVIEW"] } }),
    DigitalMetalBuyOrder.aggregate([
      { $match: { ...filter, status: "CREDITED" } },
      { $group: { _id: "$metal", quantityUg: { $sum: "$quantityUg" } } },
    ]),
  ]);
  const creditedRow = credited[0] ?? { count: 0, amountPaise: 0 };
  const paise = (value) => Math.round(Number(value ?? 0));
  const ug = (metal) => String(Math.round(Number(byMetal.find((row) => row._id === metal)?.quantityUg ?? 0)));
  return {
    period: periodBlock(req.query),
    placedCount: placed,
    creditedCount: creditedRow.count,
    collected: moneyRef(paise(creditedRow.amountPaise)),
    paymentPendingCount: pending,
    needsAttentionCount: attention,
    goldCreditedUg: ug("GOLD"),
    silverCreditedUg: ug("SILVER"),
  };
}

export async function summarizeAdminSellOrders(req) {
  const filter = { tenantId: req.auth.tenantId };
  await applyAdminCustomerScopeFilter(req, filter, { customerIdQuery: req.query.customerId });
  applyDigitalMetalOrderListFilters(filter, req.query);
  const [placed, settledOrders, payableOrders] = await Promise.all([
    DigitalMetalSellOrder.countDocuments(filter),
    DigitalMetalSellOrder.find({ ...filter, status: { $in: ["PAYABLE_OPEN", "EXECUTED"] } })
      .select("payableId settlementPaise")
      .lean(),
    DigitalMetalSellOrder.find({ ...filter, status: "PAYABLE_OPEN" })
      .select("payableId settlementPaise")
      .lean(),
  ]);
  const payableIds = [...new Set([...settledOrders, ...payableOrders].map((row) => row.payableId).filter(Boolean))];
  const payables = payableIds.length
    ? await DigitalMetalPayable.find({ tenantId: req.auth.tenantId, _id: { $in: payableIds } })
        .select("_id status outstandingPaise amountPaise")
        .lean()
    : [];
  const payableById = new Map(payables.map((row) => [row._id, row]));
  const paid = settledOrders.filter((row) => {
    const payable = row.payableId ? payableById.get(row.payableId) : null;
    return payable?.status === "SETTLED" || Number(payable?.outstandingPaise ?? 1) <= 0;
  });
  const pending = payableOrders.filter((row) => {
    const payable = row.payableId ? payableById.get(row.payableId) : null;
    if (!payable) return true;
    return payable.status === "OPEN" && Number(payable.outstandingPaise ?? 0) > 0;
  });
  const paise = (value) => Math.round(Number(value ?? 0));
  return {
    period: periodBlock(req.query),
    placedCount: placed,
    paidCount: paid.length,
    paid: moneyRef(paise(paid.reduce((sum, row) => sum + Number(row.settlementPaise ?? 0), 0))),
    paymentPendingCount: pending.length,
    paymentPending: moneyRef(paise(pending.reduce((sum, row) => sum + Number(payableById.get(row.payableId)?.outstandingPaise ?? row.settlementPaise ?? 0), 0))),
    settlement: moneyRef(paise(settledOrders.reduce((sum, row) => sum + Number(row.settlementPaise ?? 0), 0))),
  };
}
