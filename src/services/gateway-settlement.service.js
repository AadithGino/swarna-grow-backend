import { createHash } from "node:crypto";
import { AlertType, PaymentMode, PaymentStatus } from "../constants/enums.js";
import { upsertOperationalAlert } from "../lib/operational-alert.js";
import { errors } from "../lib/app-error.js";
import { createId } from "../lib/ids.js";
import { withTransaction } from "../lib/transaction.js";
import { escapeCsvCell } from "../lib/csv-formula-escape.js";
import { Branch, Payment, PaymentRefund, SettlementItem, SettlementRun, Tenant } from "../models/index.js";
import {
  MAIN_GATEWAY_ACCOUNT_KEY,
  branchGatewayAccountKey,
  branchGatewayAccounts,
  findGatewayAccountById,
  gatewayAccountKeyFilter,
  normalizeGatewayAccountKey,
  parseGatewayAccountKey,
} from "../lib/phonepe-gateway-account.js";
import { SettlementRunStatus, SettlementSourceType } from "../models/gateway-settlement.models.js";
import { GatewayRefundStatus } from "../constants/enums.js";
import { syncSettlementMismatchesForRun } from "./gateway-settlement-resolution.service.js";
import { GATEWAY_SETTLEMENT_MAX_ITEMS } from "../validators/gateway-settlement.validators.js";

function istBusinessDate(date = new Date()) {
  const ist = new Date(date.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const y = ist.getFullYear();
  const m = String(ist.getMonth() + 1).padStart(2, "0");
  const d = String(ist.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function checksumPayload(payload) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export async function runDailyGatewaySettlementForTenant({
  tenantId,
  businessDate = istBusinessDate(),
  leaseOwner = "scheduler",
  runId: expectedRunId,
  gatewayAccountKey = MAIN_GATEWAY_ACCOUNT_KEY,
}) {
  let claimed;
  let accountKey = normalizeGatewayAccountKey(gatewayAccountKey);
  if (expectedRunId) {
    claimed = await SettlementRun.findOne({ _id: expectedRunId, tenantId, provider: "PHONEPE" });
    if (!claimed) {
      return { outcome: "RUN_NOT_FOUND", runId: expectedRunId };
    }
    businessDate = claimed.businessDate ?? businessDate;
    accountKey = normalizeGatewayAccountKey(claimed.gatewayAccountKey);
  } else {
    claimed = await SettlementRun.findOne({
      tenantId,
      businessDate,
      provider: "PHONEPE",
      gatewayAccountKey: gatewayAccountKeyFilter(accountKey),
    });
  }
  if (!claimed) {
    claimed = await SettlementRun.create({
      _id: createId("stl"),
      tenantId,
      businessDate,
      provider: "PHONEPE",
      gatewayAccountKey: accountKey,
      sourceType: SettlementSourceType.UPLOAD,
      status: SettlementRunStatus.RUNNING,
      startedAt: new Date(),
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 15 * 60_000),
    });
  } else if (claimed.leaseExpiresAt && claimed.leaseExpiresAt > new Date()) {
    return { outcome: "LEASE_BUSY", runId: claimed._id };
  } else {
    claimed = await SettlementRun.findOneAndUpdate(
      { _id: claimed._id },
      {
        $set: {
          leaseOwner,
          leaseExpiresAt: new Date(Date.now() + 15 * 60_000),
          status: SettlementRunStatus.RUNNING,
          startedAt: new Date(),
        },
      },
      { new: true },
    );
  }

  const from = new Date(`${businessDate}T00:00:00+05:30`);
  const to = new Date(`${businessDate}T23:59:59.999+05:30`);
  // Each PhonePe account sends its own statement, so only that account's money is compared.
  const captures = await Payment.find({
    tenantId,
    mode: PaymentMode.ONLINE_GATEWAY,
    status: { $in: [PaymentStatus.SUCCESS, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REVERSED] },
    paidAt: { $gte: from, $lte: to },
    gatewayAccountKey: gatewayAccountKeyFilter(accountKey),
  }).select("_id branchId amountPaise refundedAmountPaise providerTransactionId").lean();
  const dayRefunds = await PaymentRefund.find({
    tenantId,
    status: GatewayRefundStatus.COMPLETED,
    completedAt: { $gte: from, $lte: to },
  }).select("_id paymentId amountPaise providerRefundId").lean();
  const refundPaymentIds = [...new Set(dayRefunds.map((row) => row.paymentId).filter(Boolean))];
  const accountPaymentIds = refundPaymentIds.length
    ? new Set((await Payment.find({
      tenantId,
      _id: { $in: refundPaymentIds },
      gatewayAccountKey: gatewayAccountKeyFilter(accountKey),
    }).select("_id").lean()).map((row) => row._id))
    : new Set();
  const refunds = dayRefunds.filter((row) => accountPaymentIds.has(row.paymentId));

  const expectedCapturePaise = captures.reduce(
    (sum, row) => sum + row.amountPaise - (row.refundedAmountPaise ?? 0),
    0,
  );
  const expectedRefundPaise = refunds.reduce((sum, row) => sum + row.amountPaise, 0);

  const uploadItems = await SettlementItem.find({ tenantId, runId: claimed._id }).lean();
  if (!uploadItems.length) {
    await SettlementRun.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: SettlementRunStatus.MISSING_STATEMENT,
          expectedCapturePaise,
          expectedRefundPaise,
          completedAt: new Date(),
        },
      },
    );
    await upsertOperationalAlert({
      tenantId,
      type: AlertType.GATEWAY_SETTLEMENT_MISSING,
      entityId: `${claimed._id}:${businessDate}`,
      title: "PhonePe settlement statement missing",
      message: accountKey === MAIN_GATEWAY_ACCOUNT_KEY
        ? `No settlement upload exists for business date ${businessDate}.`
        : `No settlement upload exists for business date ${businessDate} on a branch PhonePe account.`,
      metadata: { businessDate, gatewayAccountKey: accountKey },
    });
    return { outcome: "MISSING_STATEMENT", runId: claimed._id };
  }

  let providerCapturePaise = 0;
  let providerRefundPaise = 0;
  const mismatches = [];
  for (const item of uploadItems) {
    if (item.providerRefundId) {
      providerRefundPaise += item.settledAmountPaise ?? 0;
      const match = refunds.find((row) => row.providerRefundId === item.providerRefundId);
      if (!match) mismatches.push({ itemId: item._id, reason: "UNKNOWN_REFUND", branchId: null });
      else if (match.amountPaise !== item.settledAmountPaise) {
        const payment = await Payment.findById(match.paymentId).select("branchId").lean();
        mismatches.push({
          itemId: item._id,
          reason: "REFUND_AMOUNT_MISMATCH",
          branchId: payment?.branchId ?? null,
        });
      }
    } else {
      providerCapturePaise += item.settledAmountPaise ?? 0;
      const match = captures.find(
        (row) => row.providerTransactionId === item.providerTransactionId
          || row._id === item.matchedPaymentId,
      );
      if (!match) mismatches.push({ itemId: item._id, reason: "UNKNOWN_CAPTURE", branchId: null });
      else if ((match.amountPaise - (match.refundedAmountPaise ?? 0)) !== item.settledAmountPaise) {
        mismatches.push({ itemId: item._id, reason: "CAPTURE_AMOUNT_MISMATCH", branchId: match.branchId ?? null });
      }
    }
  }

  await syncSettlementMismatchesForRun({
    tenantId,
    runId: claimed._id,
    mismatches,
  });

  const status = mismatches.length
    ? SettlementRunStatus.MISMATCH
    : SettlementRunStatus.MATCHED;
  await SettlementRun.updateOne(
    { _id: claimed._id },
    {
      $set: {
        status,
        expectedCapturePaise,
        expectedRefundPaise,
        providerCapturePaise,
        providerRefundPaise,
        mismatchCapturePaise: providerCapturePaise - expectedCapturePaise,
        mismatchRefundPaise: providerRefundPaise - expectedRefundPaise,
        completedAt: new Date(),
      },
    },
  );
  if (status === SettlementRunStatus.MISMATCH) {
    await upsertOperationalAlert({
      tenantId,
      type: AlertType.GATEWAY_SETTLEMENT_MISMATCH,
      entityId: claimed._id,
      title: "PhonePe settlement mismatch",
      message: "Uploaded settlement totals or line items did not match gateway captures/refunds.",
      metadata: { businessDate, mismatchCount: mismatches.length, gatewayAccountKey: accountKey },
    });
  }
  return { outcome: status, runId: claimed._id, mismatches: mismatches.length, gatewayAccountKey: accountKey };
}

function safeSourceFileName(name) {
  if (!name) return undefined;
  const base = String(name).replace(/\\/g, "/").split("/").pop() ?? "";
  return base.trim().slice(0, 200) || undefined;
}

export function formatSettlementItemsForCsvExport(items = []) {
  const header = "providerTransactionId,providerRefundId,settledAmountPaise";
  const lines = items.map((row) => [
    escapeCsvCell(row.providerTransactionId ?? ""),
    escapeCsvCell(row.providerRefundId ?? ""),
    escapeCsvCell(row.settledAmountPaise ?? ""),
  ].join(","));
  return [header, ...lines].join("\n");
}

export async function uploadGatewaySettlementStatement(req) {
  const businessDate = String(req.body.businessDate ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
    throw errors.business("SETTLEMENT_DATE_INVALID", "businessDate must be YYYY-MM-DD.");
  }
  const rows = req.body.items;
  if (!Array.isArray(rows) || !rows.length) {
    throw errors.business("SETTLEMENT_ITEMS_REQUIRED", "items array is required.");
  }
  if (rows.length > GATEWAY_SETTLEMENT_MAX_ITEMS) {
    throw errors.business("SETTLEMENT_TOO_MANY_ROWS", `Upload exceeds ${GATEWAY_SETTLEMENT_MAX_ITEMS} rows.`);
  }
  for (const row of rows) {
    if (!row.providerTransactionId && !row.providerRefundId) {
      throw errors.business("SETTLEMENT_ROW_INVALID", "Each row needs providerTransactionId or providerRefundId.");
    }
    if (!Number.isSafeInteger(row.settledAmountPaise) || row.settledAmountPaise <= 0) {
      throw errors.business("SETTLEMENT_AMOUNT_INVALID", "Each settledAmountPaise must be a positive integer.");
    }
  }
  const sourceFileName = safeSourceFileName(req.body.sourceFileName);
  const accountKey = await assertTenantGatewayAccountKey(req.auth.tenantId, req.body.gatewayAccountKey);
  const checksum = checksumPayload({
    businessDate,
    rows,
    sourceFileName,
    ...(accountKey === MAIN_GATEWAY_ACCOUNT_KEY ? {} : { gatewayAccountKey: accountKey }),
  });
  let run = await SettlementRun.findOne({
    tenantId: req.auth.tenantId,
    businessDate,
    provider: "PHONEPE",
    gatewayAccountKey: gatewayAccountKeyFilter(accountKey),
  });
  if (run?.inputChecksum === checksum) {
    const existingItems = await SettlementItem.countDocuments({
      tenantId: req.auth.tenantId,
      runId: run._id,
    });
    if (existingItems === rows.length && existingItems > 0) {
      return { runId: run._id, duplicate: true };
    }
  }
  await withTransaction(async (session) => {
    if (!run) {
      const created = await SettlementRun.create(
        [
          {
            _id: createId("stl"),
            tenantId: req.auth.tenantId,
            businessDate,
            provider: "PHONEPE",
            gatewayAccountKey: accountKey,
            sourceType: SettlementSourceType.UPLOAD,
            status: SettlementRunStatus.PENDING,
            inputChecksum: checksum,
            sourceFileName,
          },
        ],
        { session },
      );
      run = created[0];
    } else {
      await SettlementItem.deleteMany({ tenantId: req.auth.tenantId, runId: run._id }).session(session);
      await SettlementRun.updateOne(
        { _id: run._id },
        { $set: { inputChecksum: checksum, status: SettlementRunStatus.PENDING, sourceFileName } },
      ).session(session);
    }
    await SettlementItem.insertMany(
      rows.map((row) => ({
        _id: createId("sti"),
        tenantId: req.auth.tenantId,
        runId: run._id,
        providerTransactionId: row.providerTransactionId,
        providerRefundId: row.providerRefundId,
        expectedAmountPaise: row.expectedAmountPaise,
        settledAmountPaise: row.settledAmountPaise,
        matchedPaymentId: row.matchedPaymentId,
        matchedRefundId: row.matchedRefundId,
      })),
      { session },
    );
  });
  const persistedItems = await SettlementItem.countDocuments({
    tenantId: req.auth.tenantId,
    runId: run._id,
  });
  if (persistedItems !== rows.length) {
    throw errors.business(
      "SETTLEMENT_UPLOAD_INCOMPLETE",
      "Settlement upload did not persist all statement rows.",
      { expected: rows.length, actual: persistedItems },
    );
  }
  return { runId: run._id, duplicate: false, gatewayAccountKey: accountKey };
}

/** A statement can be uploaded for the main account or for any of the tenant's branch accounts. */
async function assertTenantGatewayAccountKey(tenantId, key) {
  const accountKey = normalizeGatewayAccountKey(key);
  if (accountKey === MAIN_GATEWAY_ACCOUNT_KEY) return accountKey;
  const tenant = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  const { accountId, branchId } = parseGatewayAccountKey(accountKey);
  const row = findGatewayAccountById(tenant, accountId);
  if (!row || row.branchId !== branchId) {
    throw errors.business("SETTLEMENT_ACCOUNT_UNKNOWN", "Choose one of this jeweller's PhonePe accounts.");
  }
  return accountKey;
}

/** PhonePe accounts a jeweller can upload statements for (no secrets). */
export async function listGatewayAccounts(req) {
  const tenantId = req.auth.tenantId;
  const tenant = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  const rows = branchGatewayAccounts(tenant);
  const branches = rows.length
    ? await Branch.find({ tenantId, _id: { $in: [...new Set(rows.map((row) => row.branchId))] } }).select("_id name code").lean()
    : [];
  const branchName = new Map(branches.map((row) => [row._id, row.name]));
  return [
    { gatewayAccountKey: MAIN_GATEWAY_ACCOUNT_KEY, label: "Main account", branchId: null, branchName: null, current: true },
    ...rows.map((row) => ({
      gatewayAccountKey: branchGatewayAccountKey(row),
      label: `${branchName.get(row.branchId) ?? "Branch"} account${row.retiredAt ? " (old)" : ""}`,
      branchId: row.branchId,
      branchName: branchName.get(row.branchId) ?? null,
      current: !row.retiredAt,
    })),
  ];
}

export async function listSettlementRuns(req) {
  const filter = { tenantId: req.auth.tenantId };
  if (req.query.gatewayAccountKey) filter.gatewayAccountKey = gatewayAccountKeyFilter(String(req.query.gatewayAccountKey));
  return SettlementRun.find(filter)
    .sort({ businessDate: -1 })
    .limit(Number(req.query.limit ?? 30))
    .lean();
}

export async function getSettlementRun(req) {
  const run = await SettlementRun.findOne({
    _id: req.params.runId,
    tenantId: req.auth.tenantId,
  }).lean();
  if (!run) throw errors.notFound("Settlement run");
  const items = await SettlementItem.find({ tenantId: req.auth.tenantId, runId: run._id }).lean();
  return { ...run, items };
}

/**
 * Accounts to check for a day: the main account always (as before), every branch account that is
 * switched on, and any other account that took money that day (for example one paused today).
 */
async function settlementAccountKeysForDay(tenantId, businessDate) {
  const tenant = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  const keys = new Set([MAIN_GATEWAY_ACCOUNT_KEY]);
  for (const row of branchGatewayAccounts(tenant)) {
    if (row.active && !row.retiredAt) keys.add(branchGatewayAccountKey(row));
  }
  const from = new Date(`${businessDate}T00:00:00+05:30`);
  const to = new Date(`${businessDate}T23:59:59.999+05:30`);
  const used = await Payment.distinct("gatewayAccountKey", {
    tenantId,
    mode: PaymentMode.ONLINE_GATEWAY,
    paidAt: { $gte: from, $lte: to },
  });
  for (const key of used) if (key) keys.add(normalizeGatewayAccountKey(key));
  return [...keys];
}

export async function runDailyGatewaySettlementBatch() {
  const tenants = await Tenant.find({ status: "ACTIVE" }).select("_id").lean();
  let processed = 0;
  for (const tenant of tenants) {
    try {
      for (const gatewayAccountKey of await settlementAccountKeysForDay(tenant._id, istBusinessDate())) {
        await runDailyGatewaySettlementForTenant({ tenantId: tenant._id, gatewayAccountKey });
      }
      processed += 1;
    } catch {
      await upsertOperationalAlert({
        tenantId: tenant._id,
        type: AlertType.GATEWAY_SETTLEMENT_FAILURE,
        entityId: istBusinessDate(),
        title: "PhonePe settlement run failed",
        message: "Daily settlement verification failed for this tenant.",
        metadata: { businessDate: istBusinessDate() },
      });
    }
  }
  return { processed, tenants: tenants.length };
}
