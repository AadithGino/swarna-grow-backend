import { Customer, Payment, Redemption, Scheme } from "../models/index.js";
import { netCollectionStatusFilter } from "../lib/payment-net-aggregation.js";
import { effectiveScope, fuzzyMongoFilter } from "../lib/query-filters.js";
import {
  customerCandidateFilter,
  parseQuery,
  rankCustomers,
  referenceOneTypoRegex,
  referenceRegex,
  referenceScore,
} from "../lib/fuzzy-search.js";

const MIN_QUERY_LEN = 2;
const MAX_QUERY_LEN = 120;
const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 10;

function branchFilter(req) {
  const scope = effectiveScope(req);
  if (scope.branchId) return { branchId: scope.branchId };
  return {};
}

const CUSTOMER_SEARCH_FIELDS = [
  "name",
  "mobile",
  "customerNumber",
  "passbookNumber",
  "email",
];

function mapCustomer(row) {
  return {
    id: row._id,
    kind: "CUSTOMER",
    title: row.name ?? "Customer",
    subtitle: row.mobile ?? row.customerNumber ?? "",
    meta: row.customerNumber ?? undefined,
  };
}

function mapEnrollment(row, customerName) {
  return {
    id: row._id,
    kind: "ENROLLMENT",
    title: row.enrollmentNumber ?? row._id,
    subtitle: [customerName, row.planSnapshot?.name].filter(Boolean).join(" · "),
    meta: row.status,
  };
}

function mapReceipt(row, customerName, enrollmentNo) {
  return {
    id: row._id,
    kind: "RECEIPT",
    title: row.receiptNumber ?? row._id,
    subtitle: [customerName, enrollmentNo].filter(Boolean).join(" · "),
    meta: row.paidAt,
  };
}

function mapRedemption(row, customerName, enrollmentNo) {
  return {
    id: row._id,
    kind: "REDEMPTION",
    title: enrollmentNo ?? row._id,
    subtitle: [customerName, row.status, row.closureType].filter(Boolean).join(" · "),
    meta: row.createdAt,
  };
}

/** How many loosely matching customers to score in memory before picking the best few. */
const CUSTOMER_CANDIDATES = 300;
const REFERENCE_CANDIDATES = 40;

function byReference(rows, query, field, limit) {
  return rows
    .map((row) => ({ row, score: referenceScore(query, row[field]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.row);
}

/**
 * Search like a search engine: spelling mistakes, sound-alike names ("Sreedevi" / "Shridevi"),
 * any word order, partial words, phone digits, and reference numbers with or without dashes.
 */
export async function globalSearch(req) {
  const query = String(req.query.q ?? "").trim().slice(0, MAX_QUERY_LEN);
  const limit = Math.min(
    Math.max(Number(req.query.limit) || DEFAULT_LIMIT, 1),
    MAX_LIMIT,
  );
  const terms = parseQuery(query);
  if (query.length < MIN_QUERY_LEN || !terms.length) {
    return { query, groups: [] };
  }

  const tenantId = req.auth.tenantId;
  const branch = branchFilter(req);
  const customerScope = { tenantId, ...branch };

  // Customers: stored search keys (typos, sounds) OR the old prefix match (rows without keys yet).
  const candidateOr = [customerCandidateFilter(terms), fuzzyMongoFilter(CUSTOMER_SEARCH_FIELDS, query)].filter(Boolean);
  const candidates = candidateOr.length
    ? await Customer.find({ ...customerScope, $or: candidateOr })
        .select("_id name mobile customerNumber passbookNumber email")
        .limit(CUSTOMER_CANDIDATES)
        .lean()
    : [];
  const ranked = rankCustomers(terms, candidates, Math.max(limit, 10));
  const customers = ranked.slice(0, limit);
  const customerIds = ranked.map((row) => row._id);
  const customerById = new Map(ranked.map((row) => [String(row._id), row]));
  const exactish = (ranked[0]?._score ?? 0) >= 0.9;

  // Reference numbers ignore dashes/spaces ("enr24074" = "ENR-24074"); one typo allowed if nothing matches.
  const refRe = referenceRegex(query);
  const typoRe = referenceOneTypoRegex(query);
  async function findByReference(Model, field, scope, select) {
    if (!refRe) return [];
    const exact = await Model.find({ ...scope, [field]: refRe }).select(select).limit(REFERENCE_CANDIDATES).lean();
    if (exact.length || !typoRe) return exact;
    return Model.find({ ...scope, [field]: typoRe }).select(select).limit(REFERENCE_CANDIDATES).lean();
  }

  const schemeSelect = "_id enrollmentNumber status customerId planSnapshot.name maturityDate";
  const paymentSelect = "_id receiptNumber amountPaise refundedAmountPaise paidAt customerId schemeId";
  const paymentScope = { tenantId, ...branch, ...netCollectionStatusFilter() };

  const [schemesByRef, schemesByCustomer, paymentsByRef, paymentsByCustomer] = await Promise.all([
    findByReference(Scheme, "enrollmentNumber", { tenantId, ...branch }, schemeSelect),
    customerIds.length
      ? Scheme.find({ tenantId, ...branch, customerId: { $in: customerIds.slice(0, limit) } })
          .select(schemeSelect).sort({ enrollmentNumber: 1 }).limit(limit).lean()
      : [],
    findByReference(Payment, "receiptNumber", paymentScope, paymentSelect),
    customerIds.length
      ? Payment.find({ ...paymentScope, customerId: { $in: customerIds.slice(0, limit) } })
          .select(paymentSelect).sort({ paidAt: -1 }).limit(limit).lean()
      : [],
  ]);
  // Reference hits first (best match first), then the matched customers' records.
  const uniq = (rows) => [...new Map(rows.map((row) => [String(row._id), row])).values()];
  const schemes = uniq([...byReference(schemesByRef, query, "enrollmentNumber", limit), ...schemesByCustomer]).slice(0, limit);
  const payments = uniq([...byReference(paymentsByRef, query, "receiptNumber", limit), ...paymentsByCustomer]).slice(0, limit);

  const redemptions = await (async () => {
    const schemeIds = schemesByRef.map((row) => row._id);
    const or = [];
    if (customerIds.length) or.push({ customerId: { $in: customerIds.slice(0, limit) } });
    if (schemeIds.length) or.push({ schemeId: { $in: schemeIds } });
    if (refRe) or.push({ _id: refRe });
    if (!or.length) return [];
    return Redemption.find({ tenantId, ...branch, $or: or })
      .select("_id status closureType mode customerId schemeId createdAt")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  })();

  const extraCustomerIds = new Set(customerIds.map(String));
  for (const row of schemes) if (row.customerId) extraCustomerIds.add(String(row.customerId));
  for (const row of payments) if (row.customerId) extraCustomerIds.add(String(row.customerId));
  for (const row of redemptions) if (row.customerId) extraCustomerIds.add(String(row.customerId));

  const missingCustomerIds = [...extraCustomerIds].filter((id) => !customerById.has(id));
  if (missingCustomerIds.length) {
    const extra = await Customer.find({
      tenantId,
      _id: { $in: missingCustomerIds },
    })
      .select("_id name mobile customerNumber")
      .lean();
    for (const row of extra) customerById.set(String(row._id), row);
  }

  const schemeIds = [...new Set(payments.map((p) => p.schemeId).filter(Boolean))];
  const redemptionSchemeIds = redemptions.map((r) => r.schemeId).filter(Boolean);
  const allSchemeIds = [...new Set([...schemeIds, ...redemptionSchemeIds, ...schemes.map((s) => s._id)])];
  const schemeRows = allSchemeIds.length
    ? await Scheme.find({ tenantId, _id: { $in: allSchemeIds } })
        .select("_id enrollmentNumber")
        .lean()
    : [];
  const schemeById = new Map(schemeRows.map((row) => [String(row._id), row]));

  const customerName = (id) => customerById.get(String(id))?.name ?? "";
  const enrollmentNo = (id) => schemeById.get(String(id))?.enrollmentNumber ?? "";

  const groups = [];
  if (customers.length) {
    groups.push({
      kind: "CUSTOMER",
      label: "Customers",
      items: customers.map((row) => mapCustomer(row)),
    });
  }
  if (schemes.length) {
    groups.push({
      kind: "ENROLLMENT",
      label: "Enrollments",
      items: schemes.map((row) => mapEnrollment(row, customerName(row.customerId))),
    });
  }
  if (payments.length) {
    groups.push({
      kind: "RECEIPT",
      label: "Receipts",
      items: payments.map((row) =>
        mapReceipt(row, customerName(row.customerId), enrollmentNo(row.schemeId)),
      ),
    });
  }
  if (redemptions.length) {
    groups.push({
      kind: "REDEMPTION",
      label: "Redemptions",
      items: redemptions.map((row) =>
        mapRedemption(row, customerName(row.customerId), enrollmentNo(row.schemeId)),
      ),
    });
  }

  // Like "Showing results for …": the closest customer when the query had a spelling mistake.
  const suggestion = !exactish && customers[0] ? customers[0].name ?? null : null;
  return { query, groups, ...(suggestion ? { suggestion } : {}) };
}
