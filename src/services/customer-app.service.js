import {
  Branch,
  Customer,
  LedgerEntry,
  Message,
  Payment,
  PaymentLink,
  Redemption,
  Scheme,
  Tenant,
} from "../models/index.js";
import { errors } from "../lib/app-error.js";
import {
  assertCustomerProfileCompleteFields,
  mergeCustomerProfileFields,
  profileCompletionUpdateOps,
} from "../lib/customer-profile-completion.js";
import { mobileLookupVariants } from "../lib/mobile.js";
import { customerNotificationDedupeKey } from "../lib/customer-notification-dto.js";
import {
  customerProfileDto,
  enrichPayableRange,
  isCustomerProfileComplete,
  buildNotificationContext,
  countUnreadDedupedNotifications,
  dedupeCustomerNotificationRows,
  mapNotification,
  mapPastSchemeRow,
  paymentPollStatusDto,
  publicPayPageDto,
  tenantBrandingDto,
  tenantResolveRow,
} from "../lib/customer-app-dto.js";
import { moneyRef, weightRef, rateRef } from "../lib/money.js";
import { monthKey, today } from "../lib/date.js";
import { CUSTOMER_APP_ACTIVE_SCHEME_STATUSES } from "../lib/scheme-enrollment-status.js";
import {
  PaymentMode,
  PaymentStatus,
  SchemeStatus,
  RedemptionStatus,
  ValueBasis,
} from "../constants/enums.js";
import { payableRangeWithReservations, settleOpenSchemeGatewayCheckouts } from "./payment.service.js";
import * as schemes from "./scheme.service.js";
import {
  mapCustomerPaymentListItem,
  mapCustomerSchemeDetail,
  mapHomeSchemeCard,
} from "../lib/customer-scheme-detail-dto.js";
import { paginate } from "../lib/pagination.js";
import { getPublicLink } from "./payment.service.js";
import { currentGoldRate } from "./tenant.service.js";
import { listCustomerStorefrontGoldRates, listCustomerStorefrontSilverRates } from "./ecommerce.service.js";
import { listCustomerDigitalMetalsRates } from "./digital-metals-phase2.service.js";
import { enrichCustomerKycRecord } from "../lib/customer-kyc-enrichment.js";
import { isKycMandatoryForEnrolment } from "../lib/kyc-policy.js";
import { paymentRecordedByLabel } from "../lib/payment-scope.js";
import { loadUserMap } from "../lib/relation-maps.js";
import {
  isAllocatedBusinessPayment,
  lifetimePaidPaiseFromLedgerEntries,
  netGoldWeightMgFromLedgerEntries,
} from "../lib/customer-financial-totals.js";
import { buildCustomerGoldValuation } from "../lib/customer-gold-valuation.js";
import {
  aggregateCustomerShopBalanceSummaries,
  buildSchemeShopBalanceSummaries,
} from "../lib/ecommerce-scheme-shop-balance-summary.js";
import {
  buildRecentActivityForHome,
  listCustomerActivityPaginated,
} from "../lib/customer-home-recent-activity.js";
import {
  isPositiveNetContributionPayment,
  netAmountPaiseFromDoc,
  netCollectionStatusFilter,
  paymentNetFieldsFromDoc,
  sumNetAmountPaise,
  sumNetWeightMg,
} from "../lib/payment-net-aggregation.js";

export async function resolveTenants(query) {
  if (query.deepLinkToken) {
    const tenant = await Tenant.findOne({ "branding.deepLinkToken": String(query.deepLinkToken) })
      .select("_id code name branding status supportNumber mobile city settings operations integrationSecrets.messageCentral.otpLength integrationSecrets.messageCentral.verifiedAt")
      .lean();
    if (!tenant) throw errors.notFound("Jewellery");
    return {
      resolvedBy: "DEEP_LINK",
      tenantCode: tenant.code,
      tenants: [tenantResolveRow(tenant, "DEEP_LINK")],
    };
  }
  if (query.tenantCode) {
    const tenant = await Tenant.findOne({
      code: String(query.tenantCode).trim().toUpperCase(),
    })
      .select("_id code name branding status supportNumber mobile city settings operations integrationSecrets.messageCentral.otpLength integrationSecrets.messageCentral.verifiedAt")
      .lean();
    if (!tenant) throw errors.notFound("Jewellery");
    return {
      resolvedBy: "TENANT_CODE",
      tenantCode: tenant.code,
      tenants: [tenantResolveRow(tenant, "TENANT_CODE")],
    };
  }
  if (query.mobile) {
    const variants = mobileLookupVariants(query.mobile);
    const customers = await Customer.find({ mobile: { $in: variants } })
      .select("tenantId")
      .lean();
    const tenantIds = [...new Set(customers.map((c) => c.tenantId))];
    if (!tenantIds.length) throw errors.notFound("Jewellery");
    const tenants = await Tenant.find({ _id: { $in: tenantIds } })
      .select("_id code name branding status supportNumber mobile city settings operations integrationSecrets.messageCentral.otpLength integrationSecrets.messageCentral.verifiedAt")
      .lean();
    return {
      resolvedBy: "MOBILE",
      tenantCode: tenants.length === 1 ? tenants[0].code : null,
      tenants: tenants.map((t) => tenantResolveRow(t, "MOBILE")),
    };
  }
  throw errors.validation([{ field: "query", message: "Provide tenantCode, mobile, or deepLinkToken." }]);
}

export async function getAppProfile(auth, tenant) {
  const [customer, branch] = await Promise.all([
    Customer.findOne({ _id: auth.id, tenantId: auth.tenantId }).select("-fcmTokens").lean(),
    auth.branchId
      ? Branch.findOne({ _id: auth.branchId, tenantId: auth.tenantId }).lean()
      : null,
  ]);
  if (!customer) throw errors.notFound("Customer");
  const profile = customerProfileDto(customer, tenant, branch);
  const kycMandatory = isKycMandatoryForEnrolment(tenant);
  if (kycMandatory) {
    profile.kyc = await enrichCustomerKycRecord(customer, profile.kyc);
  } else {
    delete profile.kyc;
  }
  return profile;
}

export async function completeAppProfile(auth, body, { requireComplete = false } = {}) {
  const existing = await Customer.findOne({ _id: auth.id, tenantId: auth.tenantId })
    .select("-fcmTokens")
    .lean();
  if (!existing) throw errors.notFound("Customer");
  const mergedFields = mergeCustomerProfileFields(existing, body);
  if (requireComplete) {
    assertCustomerProfileCompleteFields({ ...existing, ...mergedFields });
  }
  const { $set, $unset } = profileCompletionUpdateOps(existing, mergedFields);
  const update = { $inc: { version: 1 } };
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  const customer = await Customer.findOneAndUpdate(
    { _id: auth.id, tenantId: auth.tenantId },
    update,
    { new: true },
  )
    .select("-fcmTokens")
    .lean();
  const tenant = await Tenant.findById(auth.tenantId).lean();
  const branch = customer.branchId
    ? await Branch.findById(customer.branchId).lean()
    : null;
  const profile = customerProfileDto(customer, tenant, branch);
  if (!isKycMandatoryForEnrolment(tenant)) {
    delete profile.kyc;
  }
  return profile;
}

export async function getHomeRates(req) {
  const { auth, tenant } = req;
  const at = new Date();
  const [schemeRate, storefrontGoldRates, storefrontSilverRates, digitalRates] = await Promise.all([
    tenant.operations?.schemesEnabled === false
      ? null
      : currentGoldRate({ tenantId: auth.tenantId, branchId: auth.branchId }, today()),
    listCustomerStorefrontGoldRates(req, at),
    listCustomerStorefrontSilverRates(req, at),
    listCustomerDigitalMetalsRates(req, at),
  ]);

  return {
    asOf: at.toISOString(),
    schemeGoldRate: schemeRate
      ? {
          purity: schemeRate.purity,
          effectiveDate: schemeRate.effectiveDate,
          ...rateRef(schemeRate.ratePerGramPaise),
        }
      : null,
    storefrontGoldRates,
    storefrontSilverRates,
    digitalMetalRates: digitalRates.items,
  };
}

export async function buildHome(auth, tenant, query = {}) {
  const includeTrends = query.includeTrends === "true" || query.includeTrends === true;
  const trendMonths = Number(query.trendMonths) || 6;
  const [customer, activeSchemesRaw, pastSchemes, unreadRows, goldRate, ledgers, goldWeightSchemes] =
    await Promise.all([
    Customer.findById(auth.id).lean(),
    Scheme.find({
      tenantId: auth.tenantId,
      customerId: auth.id,
      status: { $in: [...CUSTOMER_APP_ACTIVE_SCHEME_STATUSES] },
    }).lean(),
    Scheme.find({
      tenantId: auth.tenantId,
      customerId: auth.id,
      status: { $in: [SchemeStatus.REDEEMED, SchemeStatus.CLOSED_PREMATURE] },
    })
      .sort({ updatedAt: -1 })
      .limit(5)
      .lean(),
    Message.find({ tenantId: auth.tenantId, customerId: auth.id, readAt: null })
      .select("type schemeId channel readAt createdAt reminderDedupeKey templateParams")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
    currentGoldRate({ tenantId: auth.tenantId, branchId: auth.branchId }, today()),
    LedgerEntry.find({ tenantId: auth.tenantId, customerId: auth.id })
      .select("schemeId type sequence amountPaise weightMg")
      .lean(),
    Scheme.find({
      tenantId: auth.tenantId,
      customerId: auth.id,
      valueBasis: ValueBasis.GOLD_WEIGHT,
    })
      .select("_id")
      .lean(),
  ]);
  const unreadCount = countUnreadDedupedNotifications(unreadRows);
  const activeSchemes = schemes.attachLedgerTotalsFromEntries(activeSchemesRaw, ledgers);
  const hasGoldAccumulationScheme = goldWeightSchemes.length > 0;
  const totalPaidPaise = lifetimePaidPaiseFromLedgerEntries(ledgers);
  const goldSchemeIds = new Set(goldWeightSchemes.map((row) => String(row._id)));
  const goldMg = netGoldWeightMgFromLedgerEntries(ledgers, goldSchemeIds);
  const valuation = buildCustomerGoldValuation({
    hasGoldAccumulationScheme,
    netGoldWeightMg: goldMg,
    ratePerGramPaise: goldRate?.ratePerGramPaise ?? 0,
  });
  const firstName = customer?.name?.trim()?.split(/\s+/)[0] ?? "there";
  const greetingText = greetingFor(firstName);
  const actionCard = pickActionCard(activeSchemes);
  const passbookNumber = customer?.passbookNumber ?? null;
  const homeSchemeSlice = activeSchemes.slice(0, 6);
  const [activeSchemeCards, recentPayments, recentActivity, contributionTrendRows, goldTrendRows] =
    await Promise.all([
    mapActiveSchemeCardsForCustomer(
      auth.tenantId,
      auth.id,
      passbookNumber,
      homeSchemeSlice,
    ),
    recentPaymentsForHome(auth, 8),
    buildRecentActivityForHome(auth, 8),
    includeTrends ? contributionTrend(auth, trendMonths) : undefined,
    hasGoldAccumulationScheme && includeTrends ? goldTrend(auth, trendMonths) : undefined,
  ]);
  const shopSummaryMap = new Map(
    activeSchemeCards
      .filter((card) => card.shopBalanceSummary)
      .map((card) => [String(card.id), card.shopBalanceSummary]),
  );
  const shopBalanceOverview = aggregateCustomerShopBalanceSummaries(shopSummaryMap);
  return {
    tenant: tenantBrandingDto(tenant),
    customer: {
      id: auth.id,
      name: customer?.name,
      profileComplete: isCustomerProfileComplete(customer),
      passbookNumber,
    },
    greeting: {
      text: greetingText,
      subtext:
        tenant?.operations?.schemesEnabled === false
          ? null
          : activeSchemes.length === 0
            ? "Start a scheme to begin saving."
            : `${activeSchemes.length} active scheme${activeSchemes.length === 1 ? "" : "s"}.`,
    },
    hasGoldAccumulationScheme,
    summary: {
      activeSchemeCount: activeSchemes.length,
      pastSchemeCount: pastSchemes.length,
      totalPaid: moneyRef(totalPaidPaise),
      goldAccumulated: hasGoldAccumulationScheme ? weightRef(goldMg) : undefined,
      currentValuation: valuation.currentValuation,
      valuationAvailable: hasGoldAccumulationScheme ? valuation.valuationAvailable : undefined,
      valuationBlocker: hasGoldAccumulationScheme ? valuation.valuationBlocker : undefined,
      shopBalance: shopBalanceOverview ?? undefined,
    },
    goldRate:
      hasGoldAccumulationScheme && goldRate
        ? {
            ...rateRef(goldRate.ratePerGramPaise),
            effectiveDate: goldRate.effectiveDate,
            purity: goldRate.purity ?? "22K",
            movement: goldRate.movement ?? null,
          }
        : null,
    actionCard,
    activeSchemes: activeSchemeCards,
    recentPayments,
    recentActivity,
    pastSchemesPreview: pastSchemes.map((s) => ({
      id: s._id,
      schemeNumber: s.enrollmentNumber,
      status: s.status,
    })),
    quickActions: [
      { key: "PAY", label: "Pay instalment", enabled: activeSchemes.some((s) => ["PENDING_PAYMENT", "ACTIVE"].includes(s.status)) },
      { key: "ENROL", label: "Enrol in plan", enabled: true },
      { key: "PASSBOOK", label: "Passbook", enabled: activeSchemes.length > 0 },
    ],
    unreadNotificationCount: unreadCount,
    contributionTrend: contributionTrendRows,
    goldAccumulationTrend: goldTrendRows,
    emptyState: activeSchemes.length === 0 ? { message: "No active schemes yet.", cta: "Browse plans" } : null,
    cacheTtlSeconds: 60,
  };
}

/** Morning, afternoon or evening in India time; the server clock may be UTC. */
export function greetingFor(firstName, now = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(now),
  );
  const part = hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
  return `Good ${part}, ${firstName}`;
}

function pickActionCard(schemesList) {
  const due = schemesList.find((s) =>
    (s.installments ?? []).some((i) => ["DUE", "OVERDUE"].includes(i.status)),
  );
  if (due) {
    const card = mapHomeSchemeCard(due);
    return {
      type: "PAY_DUE",
      schemeId: due._id,
      title: "Instalment due",
      priority: "HIGH",
      planName: card.planName,
      subtitle: card.nextActionAmount
        ? `${card.nextActionAmount.amountDisplay}${card.nextActionLabel.includes("·") ? ` · ${card.nextActionLabel.split("·").pop()?.trim()}` : ""}`
        : card.nextActionLabel,
    };
  }
  const matured = schemesList.find((s) => s.status === "MATURED");
  if (matured) {
    const card = mapHomeSchemeCard(matured);
    return {
      type: "REDEEM",
      schemeId: matured._id,
      title: "Scheme matured",
      priority: "MEDIUM",
      planName: card.planName,
      subtitle: card.maturityDate ? `Maturity ${card.maturityDate}` : null,
    };
  }
  return null;
}

export async function mapActiveSchemeCardsForCustomer(tenantId, customerId, passbookNumber, schemeRows) {
  if (!schemeRows.length) return [];
  const schemeIds = schemeRows.map((row) => row._id);
  const payments = await Payment.find({
    tenantId,
    customerId,
    schemeId: { $in: schemeIds },
    ...netCollectionStatusFilter(),
  })
    .sort({ paidAt: -1 })
    .lean();
  const recentByScheme = new Map();
  for (const payment of payments) {
    if (!isPositiveNetContributionPayment(payment)) continue;
    const key = String(payment.schemeId);
    const list = recentByScheme.get(key) ?? [];
    if (list.length < 3) {
      const net = paymentNetFieldsFromDoc(payment);
      list.push({
        id: payment._id,
        amount: moneyRef(net.netAmountPaise),
        grossAmount: moneyRef(net.grossAmountPaise),
        refundedAmount: moneyRef(net.refundedAmountPaise),
        netAmount: moneyRef(net.netAmountPaise),
        status: payment.status,
        paidAt: payment.paidAt ?? payment.createdAt,
        receiptNumber: payment.receiptNumber ?? undefined,
      });
    }
    recentByScheme.set(key, list);
  }
  const shopSummaries = await buildSchemeShopBalanceSummaries(tenantId, customerId, schemeRows);
  return schemeRows.map((scheme) => {
    const schemeId = String(scheme._id);
    return mapHomeSchemeCard(scheme, {
      passbookNumber,
      recentPayments: recentByScheme.get(schemeId) ?? [],
      shopBalanceSummary: shopSummaries.get(schemeId) ?? undefined,
    });
  });
}

function mapHomeRecentPaymentRow(payment, schemeMap) {
  const scheme = schemeMap.get(String(payment.schemeId));
  const net = paymentNetFieldsFromDoc(payment);
  const status = payment.status ?? PaymentStatus.SUCCESS;
  const displayPaise = status === PaymentStatus.PENDING ? net.grossAmountPaise : net.netAmountPaise;
  return {
    id: payment._id,
    amount: moneyRef(displayPaise),
    grossAmount: moneyRef(net.grossAmountPaise),
    refundedAmount: moneyRef(net.refundedAmountPaise),
    netAmount: moneyRef(net.netAmountPaise),
    status,
    statusLabel: status === PaymentStatus.PENDING ? "Confirming payment" : undefined,
    paidAt: payment.paidAt ?? payment.createdAt,
    createdAt: payment.createdAt ?? payment.paidAt,
    receiptNumber: payment.receiptNumber ?? undefined,
    schemeId: payment.schemeId,
    schemeNumber: scheme?.enrollmentNumber ?? "",
    schemeName: scheme?.planSnapshot?.displayName ?? scheme?.planSnapshot?.name ?? "",
  };
}

async function recentPaymentsForHome(auth, limit = 8) {
  const [settledRows, pendingRows] = await Promise.all([
    Payment.find({
      tenantId: auth.tenantId,
      customerId: auth.id,
      ...netCollectionStatusFilter(),
    })
      .sort({ paidAt: -1 })
      .limit(limit * 2)
      .lean(),
    Payment.find({
      tenantId: auth.tenantId,
      customerId: auth.id,
      status: PaymentStatus.PENDING,
      mode: PaymentMode.ONLINE_GATEWAY,
    })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean(),
  ]);
  const contributing = settledRows.filter(isPositiveNetContributionPayment);
  const merged = [...pendingRows, ...contributing].sort((a, b) => {
    const ta = new Date(a.paidAt ?? a.createdAt).getTime();
    const tb = new Date(b.paidAt ?? b.createdAt).getTime();
    return tb - ta;
  }).slice(0, limit);
  if (!merged.length) return [];
  const schemeIds = [...new Set(merged.map((row) => row.schemeId))];
  const schemeDocs = await Scheme.find({ _id: { $in: schemeIds } })
    .select("_id enrollmentNumber planSnapshot.name planSnapshot.displayName")
    .lean();
  const schemeMap = new Map(schemeDocs.map((row) => [String(row._id), row]));
  return merged.map((payment) => mapHomeRecentPaymentRow(payment, schemeMap));
}

async function contributionTrend(auth, months) {
  const since = new Date();
  since.setMonth(since.getMonth() - months);
  const rows = await Payment.aggregate([
    {
      $match: {
        tenantId: auth.tenantId,
        customerId: auth.id,
        ...netCollectionStatusFilter(),
        paidAt: { $gte: since },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
        amountPaise: sumNetAmountPaise(),
      },
    },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ month: r._id, amount: moneyRef(r.amountPaise) }));
}

async function goldTrend(auth, months) {
  const since = new Date();
  since.setMonth(since.getMonth() - months);
  const rows = await Payment.aggregate([
    {
      $match: {
        tenantId: auth.tenantId,
        customerId: auth.id,
        ...netCollectionStatusFilter(),
        paidAt: { $gte: since },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
        weightMg: sumNetWeightMg(),
      },
    },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ month: r._id, weight: weightRef(r.weightMg) }));
}

async function paymentBlockForScheme(scheme) {
  if (scheme.valueBasis !== ValueBasis.GOLD_WEIGHT) return null;
  const rate = await currentGoldRate(
    { tenantId: scheme.tenantId, branchId: scheme.branchId },
    today(),
  );
  if (rate) return null;
  return {
    code: "GOLD_RATE_NOT_SET",
    message:
      "Today's gold rate is not published yet. Payments will open once your jeweller sets the rate.",
  };
}

export async function getSchemeDetailForApp(req) {
  await settleOpenSchemeGatewayCheckouts(req.auth.tenantId, req.params.schemeId);
  const raw = await schemes.getScheme(req);
  let payableRange;
  if (["PENDING_PAYMENT", "ACTIVE", "LOCKED", "DEFAULTED"].includes(raw.status)) {
    try {
      const payReq = {
        ...req,
        query: {
          ...req.query,
          targetCycle: req.query?.targetCycle ?? monthKey(),
        },
      };
      payableRange = await payableRangeForApp(payReq);
    } catch {
      payableRange = undefined;
    }
  }
  const [customer, paymentBlock] = await Promise.all([
    Customer.findById(req.auth.id).select("passbookNumber").lean(),
    paymentBlockForScheme(raw),
  ]);
  return mapCustomerSchemeDetail({
    ...raw,
    payableRange,
    passbookNumber: customer?.passbookNumber ?? null,
    paymentBlock,
  });
}

export async function payableRangeForApp(req) {
  await settleOpenSchemeGatewayCheckouts(req.auth.tenantId, req.params.schemeId);
  const quote = await payableRangeWithReservations(req, undefined, {
    applyPhonePeCheckoutLimit: true,
    ignoreOpenCheckouts: true,
  });
  const scheme = await Scheme.findOne({
    _id: req.params.schemeId,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
  }).lean();
  return enrichPayableRange(quote, scheme);
}

export async function listSchemesForApp(req) {
  const result = await schemes.listSchemes(req);
  if (req.query.group === "PAST") {
    const schemeIds = result.data.map((s) => s._id);
    const redemptions = await Redemption.find({
      tenantId: req.auth.tenantId,
      schemeId: { $in: schemeIds },
      status: RedemptionStatus.COMPLETED,
    }).lean();
    const byScheme = new Map(redemptions.map((r) => [r.schemeId, r]));
    result.data = result.data.map((s) => mapPastSchemeRow(s, byScheme.get(s._id)));
  } else {
    result.data = await schemes.attachLedgerTotals(req.auth.tenantId, result.data);
    const customer = await Customer.findById(req.auth.id).select("passbookNumber").lean();
    result.data = await mapActiveSchemeCardsForCustomer(
      req.auth.tenantId,
      req.auth.id,
      customer?.passbookNumber ?? null,
      result.data,
    );
  }
  return result;
}

async function refreshFixedSchemeGatewayPoll(link, payment, { pollSource = "CUSTOMER_SCHEME_PAY_POLL" } = {}) {
  if (!link?.schemeId || !payment?._id) return payment;
  if (payment.status !== "PENDING" || payment.mode !== "ONLINE_GATEWAY") return payment;
  try {
    const { reconcileGatewayPayment } = await import("./phonepe-reconcile.service.js");
    const result = await reconcileGatewayPayment(payment, {
      source: pollSource,
      leaseWorkerLabel: "customer-poll",
    });
    if (result?.outcome === "LEASE_BUSY") {
      await reconcileGatewayPayment(payment, { source: pollSource });
    }
  } catch {
    /* best-effort */
  }
  let refreshed = await Payment.findById(payment._id).lean();
  if (refreshed?.status === "PENDING") {
    const {
      detachStalePendingFixedHoldsAfterReconcile,
      FIXED_GATEWAY_CHECKOUT_GRACE_MS,
    } = await import("../lib/fixed-payment-reservation.js");
    await detachStalePendingFixedHoldsAfterReconcile(link.tenantId, link.schemeId, {
      graceMs: FIXED_GATEWAY_CHECKOUT_GRACE_MS,
    });
    refreshed = await Payment.findById(payment._id).lean();
  }
  return refreshed ?? payment;
}

export async function publicPayStatus(linkToken) {
  let link = await getPublicLink(linkToken, false);
  let payment = link.paymentId ? await Payment.findById(link.paymentId).lean() : null;
  payment = await (
    await import("./payment.service.js")
  ).maybeCompleteMockGatewayPayment({
    tenantId: link.tenantId,
    link,
    payment,
  });
  payment = await refreshFixedSchemeGatewayPoll(link, payment, {
    pollSource: "PUBLIC_PAY_LINK_STATUS",
  });
  if (payment?.status === "SUCCESS") {
    link = (await PaymentLink.findById(link._id).lean()) ?? link;
  }
  const [tenant, customer, scheme] = await Promise.all([
    Tenant.findById(link.tenantId).lean(),
    Customer.findById(link.customerId).select("name mobile").lean(),
    Scheme.findById(link.schemeId).lean(),
  ]);
  const canPay = !["PAID", "EXPIRED", "CANCELLED"].includes(link.status);
  const page = publicPayPageDto({
    link,
    tenant,
    customer,
    scheme,
    canPay,
    message: canPay ? null : "This payment link is no longer active.",
  });
  const poll = paymentPollStatusDto({ link, payment, scheme });
  return { ...page, poll };
}

export async function authenticatedLinkStatus(auth, linkId) {
  let link = await PaymentLink.findOne({
    _id: linkId,
    tenantId: auth.tenantId,
    customerId: auth.id,
  }).lean();
  if (!link) throw errors.notFound("Payment link");
  let payment = link.paymentId ? await Payment.findById(link.paymentId).lean() : null;
  payment = await (
    await import("./payment.service.js")
  ).maybeCompleteMockGatewayPayment({
    tenantId: link.tenantId,
    link,
    payment,
  });
  payment = await refreshFixedSchemeGatewayPoll(link, payment);
  if (payment?.status === "SUCCESS") {
    link = (await PaymentLink.findById(link._id).lean()) ?? link;
  }
  const scheme =
    payment?.status === "SUCCESS"
      ? await Scheme.findById(link.schemeId).lean()
      : null;
  return paymentPollStatusDto({ link, payment, scheme });
}

export async function listActivityForApp(req) {
  const { items, meta } = await listCustomerActivityPaginated(req.auth, {
    cursor: req.query?.cursor,
    limit: req.query?.limit,
  });
  return { data: items, meta };
}

export async function listPaymentsForApp(req) {
  const scope = { tenantId: req.auth.tenantId, customerId: req.auth.id };
  const result = await paginate(Payment, {
    scope,
    filters: {},
    cursor: req.query.cursor,
    limit: Math.min(Number(req.query.limit) || 50, 100),
    sort: "paidAt:desc",
  });
  const activeSchemeCount = await Scheme.countDocuments({
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
    status: { $in: ["ACTIVE", "LOCKED", "DEFAULTED"] },
  });
  const paidThisYear = await paidThisYearSummary(scope);
  if (!result.data.length) {
    return {
      data: [],
      meta: {
        ...result.meta,
        summary: { totalPaidPaise: 0, successCount: 0, activeSchemeCount, ...paidThisYear },
      },
    };
  }
  const schemeIds = [...new Set(result.data.map((row) => row.schemeId).filter(Boolean))];
  const staffIds = [...new Set(result.data.map((row) => row.collectedBy).filter(Boolean))];
  const [schemeDocs, staffMap] = await Promise.all([
    Scheme.find({ _id: { $in: schemeIds } })
      .select("_id enrollmentNumber planSnapshot paymentPattern valueBasis")
      .lean(),
    loadUserMap(staffIds),
  ]);
  const schemeMap = new Map(schemeDocs.map((row) => [String(row._id), row]));
  const data = result.data.map((payment) => {
    const scheme = schemeMap.get(String(payment.schemeId)) ?? {
      _id: payment.schemeId,
      enrollmentNumber: "",
      planSnapshot: {},
      paymentPattern: "FIXED",
    };
    const collector = staffMap.get(payment.collectedBy);
    const enriched = {
      ...payment,
      recordedByLabel: paymentRecordedByLabel(payment, collector),
    };
    return mapCustomerPaymentListItem(enriched, scheme);
  });
  const collectedRows = result.data.filter(isAllocatedBusinessPayment);
  const totalPaidPaise = collectedRows.reduce(
    (sum, row) => sum + netAmountPaiseFromDoc(row),
    0,
  );
  return {
    data,
    meta: {
      ...result.meta,
      summary: {
        totalPaidPaise,
        successCount: collectedRows.length,
        activeSchemeCount,
        ...paidThisYear,
      },
    },
  };
}

/** Start of the current calendar year in India (UTC+05:30), as a UTC instant. */
function startOfIndianYear(now = new Date()) {
  const istYear = new Date(now.getTime() + 330 * 60_000).getUTCFullYear();
  return new Date(Date.UTC(istYear, 0, 1) - 330 * 60_000);
}

/**
 * Paid-this-year totals across every payment, not just the current page, so the
 * app's "Paid this year" stays right once the list is paged.
 */
async function paidThisYearSummary(scope, now = new Date()) {
  const rows = await Payment.find({ ...scope, paidAt: { $gte: startOfIndianYear(now) } }).lean();
  const collected = rows.filter(isAllocatedBusinessPayment);
  return {
    paidThisYearPaise: collected.reduce((sum, row) => sum + netAmountPaiseFromDoc(row), 0),
    paidThisYearCount: collected.length,
  };
}

export async function getPaymentForApp(req) {
  const payment = await Payment.findOne({
    _id: req.params.paymentId,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
  }).lean();
  if (!payment) throw errors.notFound("Payment");
  const scheme = await Scheme.findOne({ _id: payment.schemeId })
    .select("_id enrollmentNumber planSnapshot paymentPattern")
    .lean();
  if (!scheme) throw errors.notFound("Scheme");
  return mapCustomerPaymentListItem(payment, scheme);
}

export async function listNotifications(auth) {
  const limit = Number(auth.limit) || 50;
  // Optional cursor for "Load older": items created before this time.
  const before = auth.before ? new Date(auth.before) : null;
  const olderThan = before && !Number.isNaN(before.getTime()) ? { createdAt: { $lt: before } } : {};
  const rows = await Message.find({ tenantId: auth.tenantId, customerId: auth.id, ...olderThan })
    .sort({ createdAt: -1 })
    .limit(Math.min(limit * 3, 150))
    .lean();
  const unreadRows = await Message.find({
    tenantId: auth.tenantId,
    customerId: auth.id,
    readAt: null,
  })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
  const unreadCount = countUnreadDedupedNotifications(unreadRows);
  const deduped = dedupeCustomerNotificationRows(rows).slice(0, limit);
  const paymentIds = [
    ...new Set(
      deduped
        .map((row) => row.templateParams?.paymentId)
        .filter(Boolean)
        .map(String),
    ),
  ];
  const schemeIds = [
    ...new Set(deduped.map((row) => row.schemeId).filter(Boolean).map(String)),
  ];
  const [payments, schemes] = await Promise.all([
    paymentIds.length
      ? Payment.find({ _id: { $in: paymentIds }, customerId: auth.id })
          .select("_id amountPaise receiptNumber schemeId")
          .lean()
      : [],
    schemeIds.length
      ? Scheme.find({ _id: { $in: schemeIds }, customerId: auth.id })
          .select("_id enrollmentNumber planSnapshot")
          .lean()
      : [],
  ]);
  const ctx = buildNotificationContext({ payments, schemes });
  const oldest = deduped.length ? deduped[deduped.length - 1].createdAt : null;
  return {
    items: deduped.map((row) => mapNotification(row, ctx)),
    unreadCount,
    /** Pass as `before` to load older items; null when there may be no more. */
    nextBefore: rows.length >= Math.min(limit * 3, 150) || deduped.length >= limit ? oldest : null,
  };
}

export async function markNotificationRead(auth, messageId) {
  const row = await Message.findOne({
    _id: messageId,
    tenantId: auth.tenantId,
    customerId: auth.id,
  }).lean();
  if (!row) throw errors.notFound("Notification");
  const now = new Date();
  const dedupeKey = customerNotificationDedupeKey(row);
  const unread = await Message.find({
    tenantId: auth.tenantId,
    customerId: auth.id,
    readAt: null,
  }).lean();
  const ids = unread
    .filter((candidate) => customerNotificationDedupeKey(candidate) === dedupeKey)
    .map((candidate) => candidate._id);
  if (ids.length) {
    await Message.updateMany({ _id: { $in: ids } }, { $set: { readAt: now } });
  }
  return { read: true, readAt: now.toISOString() };
}
