import {
  AuditEntityType,
  GrievanceCategory,
  GrievanceMessageType,
  GrievancePriority,
  GrievanceStatus,
} from "../constants/enums.js";
import { Customer, Grievance } from "../models/index.js";
import { createId } from "../lib/ids.js";
import { errors, AppError } from "../lib/app-error.js";
import { withTransaction } from "../lib/transaction.js";
import { writeAudit } from "./audit.service.js";
import { paginate } from "../lib/pagination.js";
import { nextSequence } from "./sequence.service.js";
import { effectiveScope, searchRegex } from "../lib/query-filters.js";
import { now } from "../lib/date.js";
import { alertSupportTicketCreated, alertSupportTicketReply } from "./staff-notifications/staff-alerts.js";
import {
  branchDto,
  customerDto,
  loadBranchMap,
  loadCustomerMap,
  loadUserMap,
  userDto,
} from "../lib/relation-maps.js";

const SLA_HOURS = Object.freeze({ URGENT: 1, HIGH: 4, NORMAL: 24, LOW: 48 });
const TRANSITIONS = Object.freeze({ OPEN: ["IN_PROGRESS"], IN_PROGRESS: ["WAITING_FOR_CUSTOMER", "RESOLVED"], WAITING_FOR_CUSTOMER: ["IN_PROGRESS", "RESOLVED"], RESOLVED: ["CLOSED", "IN_PROGRESS"], CLOSED: [] });
const dueAt = (createdAt, priority) => new Date(new Date(createdAt).getTime() + SLA_HOURS[priority] * 3_600_000);
function grievanceScope(req) {
  if (req.auth.type === "CUSTOMER") {
    return { tenantId: req.auth.tenantId, customerId: req.auth.id };
  }
  return effectiveScope(req);
}

const ACTIVE_GRIEVANCE_STATUSES = [
  GrievanceStatus.OPEN,
  GrievanceStatus.IN_PROGRESS,
  GrievanceStatus.WAITING_FOR_CUSTOMER,
];

async function grievanceListSummary(req, listFilters = {}) {
  const scope = { ...grievanceScope(req), ...listFilters };
  const at = now();
  const startOfToday = at.startOf("day").toDate();
  const activeFilter = { ...scope, status: { $in: ACTIVE_GRIEVANCE_STATUSES } };
  const [open, inProgress, waitingForCustomer, urgent, overdueFirstResponse, resolvedToday] =
    await Promise.all([
      Grievance.countDocuments({ ...scope, status: GrievanceStatus.OPEN }),
      Grievance.countDocuments({ ...scope, status: GrievanceStatus.IN_PROGRESS }),
      Grievance.countDocuments({
        ...scope,
        status: GrievanceStatus.WAITING_FOR_CUSTOMER,
      }),
      Grievance.countDocuments({
        ...activeFilter,
        priority: GrievancePriority.URGENT,
      }),
      Grievance.countDocuments({
        ...activeFilter,
        firstResponseAt: { $exists: false },
        firstResponseDueAt: { $lt: new Date() },
      }),
      Grievance.countDocuments({
        ...scope,
        resolvedAt: { $gte: startOfToday },
      }),
    ]);
  return {
    open,
    inProgress,
    waitingForCustomer,
    urgent,
    overdueFirstResponse,
    resolvedToday,
  };
}

function actorDisplayName(message, customerMap, userMap) {
  if (message.actorType === "SYSTEM") return "System";
  if (message.actorType === "CUSTOMER") {
    return customerMap.get(message.actorId)?.name ?? "Customer";
  }
  return userMap.get(message.actorId)?.name ?? "Staff";
}

function mapGrievanceMessages(row, customerMap, userMap, { forCustomer = false } = {}) {
  return (row.messages ?? [])
    .filter((message) => {
      if (!forCustomer) return true;
      // Customers never see staff-only notes or system events.
      return message.type === GrievanceMessageType.PUBLIC_REPLY;
    })
    .map((message) => ({
      ...message,
      messageType: message.type,
      author: {
        actorType: message.actorType,
        name: actorDisplayName(message, customerMap, userMap),
      },
    }));
}

async function enrichGrievanceList(tenantId, rows) {
  if (!rows.length) return rows;
  const [customerMap, branchMap, userMap] = await Promise.all([
    loadCustomerMap(tenantId, rows.map((row) => row.customerId)),
    loadBranchMap(tenantId, rows.map((row) => row.branchId)),
    loadUserMap(rows.map((row) => row.assigneeId)),
  ]);
  return rows.map((row) => ({
    ...row,
    customer: customerDto(customerMap.get(row.customerId)),
    branch: branchDto(branchMap.get(row.branchId)),
    assignee: userDto(userMap.get(row.assigneeId)),
    firstResponseOverdue: !row.firstResponseAt && row.firstResponseDueAt < new Date(),
  }));
}

async function enrichGrievanceDetail(tenantId, row, { forCustomer = false } = {}) {
  const { presentGrievanceRelatedEntity } = await import("../lib/grievance-related-entity.js");
  const [customerMap, branchMap, userMap, relatedEntity] = await Promise.all([
    loadCustomerMap(tenantId, [row.customerId]),
    loadBranchMap(tenantId, [row.branchId]),
    loadUserMap([
      row.assigneeId,
      ...(row.messages ?? []).map((message) => message.actorId),
    ]),
    row.relatedEntity?.type && row.relatedEntity?.id
      ? presentGrievanceRelatedEntity(tenantId, row.relatedEntity)
      : null,
  ]);
  return {
    ...row,
    customer: customerDto(customerMap.get(row.customerId)),
    branch: branchDto(branchMap.get(row.branchId)),
    assignee: userDto(userMap.get(row.assigneeId)),
    firstResponseOverdue: !row.firstResponseAt && row.firstResponseDueAt < new Date(),
    messages: mapGrievanceMessages(row, customerMap, userMap, { forCustomer }),
    relatedEntity: relatedEntity ?? row.relatedEntity ?? null,
  };
}
export async function createGrievance(req) {
  const created = await withTransaction(async (session) => {
    const { validateGrievanceUploadReferences } = await import("./upload.service.js");
    const { assertGrievanceRelatedEntityForCustomer } = await import("../lib/grievance-related-entity.js");
    const grievanceId = createId("grievance");
    await validateGrievanceUploadReferences(req, req.body.attachmentUploadIds, session, grievanceId);
    if (req.body.relatedEntity) {
      await assertGrievanceRelatedEntityForCustomer(req, req.body.relatedEntity, session);
    }
    const createdAt = new Date();
    const number = await nextSequence(req.auth.tenantId, `grievance:${createdAt.getFullYear()}`, session);
    const row = (await Grievance.create([{
      _id: grievanceId,
      tenantId: req.auth.tenantId,
      branchId: req.auth.branchId,
      customerId: req.auth.id,
      ticketNumber: `SG-${createdAt.getFullYear()}-${String(number).padStart(6, "0")}`,
      ...req.body,
      priority: GrievancePriority.NORMAL,
      firstResponseDueAt: dueAt(createdAt, GrievancePriority.NORMAL),
      messages: [{
        type: GrievanceMessageType.PUBLIC_REPLY,
        actorType: "CUSTOMER",
        actorId: req.auth.id,
        body: req.body.description,
        attachmentUploadIds: req.body.attachmentUploadIds,
      }],
    }], { session }))[0];
    const auditEventId = await writeAudit({ req, action: "GRIEVANCE_CREATED", entityType: AuditEntityType.GRIEVANCE, entityId: row._id, after: row.toObject(), session });
    return { ...row.toObject(), auditEventId };
  });
  // Live alert + bell for staff, after the ticket is saved.
  if (req.auth?.type === "CUSTOMER") alertSupportTicketCreated(created);
  return created;
}

const ACCOUNT_DELETION_SUBJECT = "Delete my account (app profile)";

function buildAccountDeletionDescription(customer, reason) {
  const lines = [
    "The customer requested deletion of their SwarnaGrow customer account and personal data held for this jeweller.",
    "",
    `Customer ID: ${customer._id}`,
    `Mobile: ${customer.mobile ?? "—"}`,
    `Name: ${customer.name ?? "—"}`,
  ];
  if (reason?.trim()) {
    lines.push("", `Customer reason: ${reason.trim()}`);
  }
  lines.push(
    "",
    "Auto-created for Google Play / Apple App Store account-deletion requirements.",
    "Staff: verify identity, resolve active schemes/orders/KYC per policy, then delete or anonymize the customer record and confirm with the customer.",
  );
  return lines.join("\n");
}

function mapAccountDeletionTicket(row, { alreadyRequested = false } = {}) {
  return {
    grievanceId: row._id,
    ticketNumber: row.ticketNumber,
    category: row.category,
    status: row.status,
    priority: row.priority,
    subject: row.subject,
    createdAt: row.createdAt,
    alreadyRequested,
    message:
      "Your deletion request was received. Support will process it after verifying your identity and any open schemes or orders.",
  };
}

export async function getCustomerAccountDeletionRequest(req) {
  if (req.auth.type !== "CUSTOMER") {
    throw errors.forbidden("This endpoint is for signed-in customers only.");
  }
  const row = await Grievance.findOne({
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
    category: GrievanceCategory.ACCOUNT_DELETION,
    status: { $in: ACTIVE_GRIEVANCE_STATUSES },
  })
    .sort({ createdAt: -1 })
    .lean();
  return {
    active: row ? mapAccountDeletionTicket(row) : null,
    policyUrl: "/privacy-policy",
  };
}

/** Play / App Store: in-app account deletion request → support ticket in admin Grievances. */
export async function requestCustomerAccountDeletion(req) {
  if (req.auth.type !== "CUSTOMER") {
    throw errors.forbidden("This endpoint is for signed-in customers only.");
  }
  return withTransaction(async (session) => {
    const customer = await Customer.findOne({
      _id: req.auth.id,
      tenantId: req.auth.tenantId,
    })
      .session(session)
      .lean();
    if (!customer) throw errors.notFound("Customer");

    const existing = await Grievance.findOne({
      tenantId: req.auth.tenantId,
      customerId: req.auth.id,
      category: GrievanceCategory.ACCOUNT_DELETION,
      status: { $in: ACTIVE_GRIEVANCE_STATUSES },
    })
      .session(session)
      .lean();
    if (existing) {
      return mapAccountDeletionTicket(existing, { alreadyRequested: true });
    }

    const grievanceId = createId("grievance");
    const createdAt = new Date();
    const priority = GrievancePriority.HIGH;
    const number = await nextSequence(req.auth.tenantId, `grievance:${createdAt.getFullYear()}`, session);
    const description = buildAccountDeletionDescription(customer, req.body.reason);
    const row = (
      await Grievance.create(
        [
          {
            _id: grievanceId,
            tenantId: req.auth.tenantId,
            branchId: customer.branchId ?? req.auth.branchId ?? null,
            customerId: customer._id,
            ticketNumber: `SG-${createdAt.getFullYear()}-${String(number).padStart(6, "0")}`,
            category: GrievanceCategory.ACCOUNT_DELETION,
            priority,
            subject: ACCOUNT_DELETION_SUBJECT,
            description,
            attachmentUploadIds: [],
            firstResponseDueAt: dueAt(createdAt, priority),
            messages: [
              {
                type: GrievanceMessageType.PUBLIC_REPLY,
                actorType: "CUSTOMER",
                actorId: customer._id,
                body: description,
                attachmentUploadIds: [],
              },
            ],
          },
        ],
        { session },
      )
    )[0];
    await writeAudit({
      req,
      action: "GRIEVANCE_CREATED",
      entityType: AuditEntityType.GRIEVANCE,
      entityId: row._id,
      after: row.toObject(),
      session,
      metadata: { source: "ACCOUNT_DELETION_REQUEST" },
    });
    return mapAccountDeletionTicket(row.toObject(), { alreadyRequested: false });
  });
}

export async function listGrievances(req) {
  const filters = {};
  for (const key of ["status", "category", "priority", "assigneeId"]) if (req.query[key]) filters[key] = req.query[key];
  if (req.query.overdueOnly === "true" || req.query.overdueOnly === true) {
    filters.firstResponseAt = { $exists: false };
    filters.firstResponseDueAt = { $lt: new Date() };
    filters.status = { $in: ACTIVE_GRIEVANCE_STATUSES };
  }
  const pattern = searchRegex(req.query.q);
  if (pattern) {
    const matchedCustomers = await Customer.find({
      tenantId: req.auth.tenantId,
      ...(req.scope.branchId ? { branchId: req.scope.branchId } : {}),
      $or: [{ name: pattern }, { mobile: pattern }, { customerNumber: pattern }],
    }).select("_id").lean();
    filters.$or = [
      { ticketNumber: pattern },
      { subject: pattern },
      { customerId: { $in: matchedCustomers.map((row) => row._id) } },
    ];
  }
  const sort = req.query.sort ?? "createdAt:desc";
  const page = await paginate(Grievance, {
    scope: grievanceScope(req),
    filters,
    cursor: req.query.cursor,
    limit: req.query.limit,
    sort,
  });
  const includeSummary =
    req.query.includeSummary === "true" || req.query.includeSummary === true;
  if (includeSummary) {
    page.meta = {
      ...page.meta,
      summary: await grievanceListSummary(req, filters),
    };
  }
  page.data = await enrichGrievanceList(req.auth.tenantId, page.data);
  if (req.auth.type === "CUSTOMER") {
    // Staff-only notes must never leave the server for a customer.
    page.data = page.data.map((row) => ({
      ...row,
      messages: (row.messages ?? []).filter((message) => message.type === GrievanceMessageType.PUBLIC_REPLY),
    }));
  }
  return page;
}
export async function getGrievance(req) {
  const row = await Grievance.findOne({ _id: req.params.grievanceId ?? req.params.id, ...grievanceScope(req) }).lean();
  if (!row) throw errors.notFound("Grievance");
  return enrichGrievanceDetail(req.auth.tenantId, row, {
    forCustomer: req.auth.type === "CUSTOMER",
  });
}
export async function addGrievanceMessage(req) {
  let ticketForAlert = null;
  const result = await withTransaction(async (session) => {
    const row = await Grievance.findOne({ _id: req.params.grievanceId, ...grievanceScope(req) }).session(session);
    if (!row) throw errors.notFound("Grievance");
    if (req.body.expectedVersion && req.body.expectedVersion !== row.version) {
      throw new AppError("VERSION_CONFLICT", "This grievance changed. Refresh and try again.", 409);
    }
    if (req.auth.type === "CUSTOMER" && req.body.messageType === GrievanceMessageType.INTERNAL_NOTE) throw errors.forbidden();
    const { validateGrievanceUploadReferences } = await import("./upload.service.js");
    await validateGrievanceUploadReferences(req, req.body.attachmentUploadIds, session, row._id);
    const messageType = req.auth.type === "CUSTOMER" ? GrievanceMessageType.PUBLIC_REPLY : req.body.messageType;
    const message = {
      type: messageType,
      actorType: req.auth.type === "CUSTOMER" ? "CUSTOMER" : "USER",
      actorId: req.auth.id,
      body: req.body.body,
      attachmentUploadIds: req.body.attachmentUploadIds ?? [],
      createdAt: new Date(),
    };
    row.messages.push(message);
    if (req.auth.type !== "CUSTOMER" && message.type === GrievanceMessageType.PUBLIC_REPLY) {
      if (!row.firstResponseAt) row.firstResponseAt = new Date();
      // Surface the reply in the customer app: move into "awaiting customer" when allowed.
      if (row.status === GrievanceStatus.OPEN && TRANSITIONS.OPEN.includes(GrievanceStatus.IN_PROGRESS)) {
        row.status = GrievanceStatus.IN_PROGRESS;
      }
      if (
        row.status === GrievanceStatus.IN_PROGRESS
        && TRANSITIONS.IN_PROGRESS.includes(GrievanceStatus.WAITING_FOR_CUSTOMER)
      ) {
        row.status = GrievanceStatus.WAITING_FOR_CUSTOMER;
      }
    }
    if (req.auth.type === "CUSTOMER" && row.status === GrievanceStatus.WAITING_FOR_CUSTOMER) {
      if (TRANSITIONS.WAITING_FOR_CUSTOMER.includes(GrievanceStatus.IN_PROGRESS)) {
        row.status = GrievanceStatus.IN_PROGRESS;
      }
    }
    row.version += 1;
    await row.save({ session });
    if (req.auth.type === "CUSTOMER") ticketForAlert = row.toObject();
    const auditEventId = await writeAudit({
      req,
      action: message.type === GrievanceMessageType.INTERNAL_NOTE ? "GRIEVANCE_NOTE_ADDED" : "GRIEVANCE_REPLIED",
      entityType: AuditEntityType.GRIEVANCE,
      entityId: row._id,
      metadata: { messageType: message.type, status: row.status },
      session,
    });
    return { message: row.messages.at(-1), version: row.version, status: row.status, auditEventId };
  });
  if (ticketForAlert) alertSupportTicketReply(ticketForAlert, result.message?.createdAt);
  return result;
}
export async function mutateGrievance(req, action) {
  return withTransaction(async (session) => {
    const row = await Grievance.findOne({
      _id: req.params.grievanceId,
      ...req.scope,
    }).session(session);
    if (!row) throw errors.notFound("Grievance");
    if (
      req.body.expectedVersion != null &&
      req.body.expectedVersion !== row.version
    ) {
      throw new AppError(
        "VERSION_CONFLICT",
        "This grievance changed. Refresh and try again.",
        409,
        { current: { id: row._id, version: row.version, status: row.status } },
      );
    }
    const before = row.toObject();
    if (action === "assign") {
      row.assigneeId =
        req.body.assigneeId == null ? undefined : req.body.assigneeId;
    }
    if (action === "priority") {
      row.priority = req.body.priority;
      if (!row.firstResponseAt) {
        row.firstResponseDueAt = dueAt(row.createdAt, row.priority);
      }
    }
    if (action === "status") {
      const next = req.body.status;
      if (!TRANSITIONS[row.status].includes(next)) {
        throw errors.business(
          "GRIEVANCE_STATUS_INVALID",
          "This grievance cannot move to the requested status.",
        );
      }
      row.status = next;
      if (next === GrievanceStatus.RESOLVED) {
        row.resolvedAt = new Date();
        row.resolutionCode = req.body.resolutionCode;
        row.resolutionSummary = req.body.resolutionSummary;
      }
      if (next === GrievanceStatus.CLOSED) row.closedAt = new Date();
      if (next !== GrievanceStatus.RESOLVED && next !== GrievanceStatus.CLOSED) {
        row.resolutionCode = undefined;
        row.resolutionSummary = undefined;
      }
    }
    row.version += 1;
    await row.save({ session });
    const auditEventId = await writeAudit({
      req,
      action: `GRIEVANCE_${action.toUpperCase()}_UPDATED`,
      entityType: AuditEntityType.GRIEVANCE,
      entityId: row._id,
      before,
      after: row.toObject(),
      session,
    });
    return { ...row.toObject(), auditEventId };
  });
}
export async function reopenGrievance(req) { return withTransaction(async (session) => { const row = await Grievance.findOne({ _id: req.params.grievanceId, tenantId: req.auth.tenantId, customerId: req.auth.id }).session(session); if (!row) throw errors.notFound("Grievance"); if (row.status !== GrievanceStatus.RESOLVED || !row.resolvedAt || Date.now() - row.resolvedAt.getTime() > 7 * 86_400_000) throw errors.business("GRIEVANCE_REOPEN_WINDOW_EXPIRED", "This grievance can no longer be reopened."); if (req.body.expectedVersion !== row.version) throw new AppError("VERSION_CONFLICT", "This grievance changed. Refresh and try again.", 409); row.status = GrievanceStatus.IN_PROGRESS; row.resolvedAt = undefined; row.resolutionCode = undefined; row.resolutionSummary = undefined; row.version += 1; await row.save({ session }); const auditEventId = await writeAudit({ req, action: "GRIEVANCE_REOPENED", entityType: AuditEntityType.GRIEVANCE, entityId: row._id, after: row.toObject(), session }); const reopened = row.toObject(); return { ...reopened, messages: (reopened.messages ?? []).filter((message) => message.type === GrievanceMessageType.PUBLIC_REPLY), auditEventId }; }); }
