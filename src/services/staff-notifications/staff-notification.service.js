/**
 * Staff notifications: the bell in the jeweller admin, plus live alerts over the staff socket.
 *
 * `notifyStaff()` saves the alert and publishes it (Redis channel → every API process → the
 * staff sockets that may see it). It never throws: an alert must never break a payment, a
 * ticket or a KYC submission. Who may see an alert: staff holding its `permission` ("*" sees
 * all); branch-scoped roles only see alerts for their branch or with no branch.
 */
import { logger } from "../../config/logger.js";
import { ROLE_SCOPE } from "../../constants/permissions.js";
import { errors } from "../../lib/app-error.js";
import {
  STAFF_NOTIFICATION_RETENTION_DAYS,
  StaffNotification,
} from "../../models/staff-notification.models.js";
import { publishStaffNotification } from "../../realtime/staff-socket.js";

const pending = new Set();

/** Tests: wait for background notification writes. */
export async function flushStaffNotifications() {
  while (pending.size) await Promise.allSettled([...pending]);
}

/** Keep a background alert in the set flushStaffNotifications waits for. */
export function trackStaffWork(promise) {
  const tracked = Promise.resolve(promise).finally(() => pending.delete(tracked));
  pending.add(tracked);
  return tracked;
}

/** Whether a staff member (auth context: permissions, role, branchId) may see this alert. */
export function staffCanSee(auth, row) {
  const permissions = auth?.permissions ?? [];
  if (!permissions.includes("*") && !permissions.includes(row.permission)) return false;
  const branchScoped = (ROLE_SCOPE[auth?.role] ?? "BRANCH") === "BRANCH";
  if (branchScoped && row.branchId && auth?.branchId && String(row.branchId) !== String(auth.branchId)) return false;
  if (branchScoped && row.branchId && !auth?.branchId) return false;
  return true;
}

/** Mongo filter for the alerts a staff member may see. */
function visibleFilter(auth) {
  const permissions = auth.permissions ?? [];
  const filter = { tenantId: String(auth.tenantId) };
  if (!permissions.includes("*")) filter.permission = { $in: permissions };
  const branchScoped = (ROLE_SCOPE[auth.role] ?? "BRANCH") === "BRANCH";
  if (branchScoped) filter.branchId = auth.branchId ? { $in: [null, String(auth.branchId)] } : null;
  return filter;
}

export function toStaffNotificationDto(row, userId) {
  return {
    id: row._id,
    type: row.type,
    title: row.title,
    body: row.body ?? null,
    link: row.link ?? null,
    branchId: row.branchId ?? null,
    createdAt: row.createdAt,
    read: Array.isArray(row.readBy) && userId ? row.readBy.includes(String(userId)) : false,
  };
}

/**
 * Records an alert and pushes it live. Fire-and-forget by default; pass `{ wait: true }` to await.
 * @param {{ tenantId: string, branchId?: string|null, type: string, title: string, body?: string,
 *   link?: string, permission: string, entityType?: string, entityId?: string, dedupeKey?: string }} input
 */
export function notifyStaff(input, { wait = false } = {}) {
  if (!input?.tenantId || !input?.type || !input?.permission) return Promise.resolve(null);
  const job = (async () => {
    try {
      const row = await StaffNotification.create({
        tenantId: String(input.tenantId),
        branchId: input.branchId ? String(input.branchId) : null,
        type: input.type,
        title: String(input.title).slice(0, 140),
        body: input.body ? String(input.body).slice(0, 400) : null,
        link: input.link ?? null,
        permission: input.permission,
        entityType: input.entityType ?? null,
        entityId: input.entityId ? String(input.entityId) : null,
        dedupeKey: input.dedupeKey ?? null,
        expiresAt: new Date(Date.now() + STAFF_NOTIFICATION_RETENTION_DAYS * 86_400_000),
      });
      await publishStaffNotification(row.toObject());
      return row;
    } catch (error) {
      if (error?.code === 11000) return null; // already notified for this event
      logger.warn({ err: error?.message, type: input.type }, "Staff notification failed");
      return null;
    }
  })();
  const tracked = job.finally(() => pending.delete(tracked));
  pending.add(tracked);
  return wait ? job : Promise.resolve(null);
}

export async function listStaffNotifications(auth, { cursor, limit = 30 } = {}) {
  const size = Math.min(100, Math.max(1, Number(limit) || 30));
  const filter = visibleFilter(auth);
  const listFilter = { ...filter };
  if (cursor) {
    const at = new Date(String(cursor));
    if (!Number.isNaN(at.getTime())) listFilter.createdAt = { $lt: at };
  }
  const [rows, unread] = await Promise.all([
    StaffNotification.find(listFilter).sort({ createdAt: -1 }).limit(size + 1).lean(),
    StaffNotification.countDocuments({ ...filter, readBy: { $ne: String(auth.id) } }),
  ]);
  const page = rows.slice(0, size);
  return {
    data: page.map((row) => toStaffNotificationDto(row, auth.id)),
    meta: { unread, nextCursor: rows.length > size ? page[page.length - 1].createdAt.toISOString() : null },
  };
}

export async function markStaffNotificationRead(auth, id) {
  const row = await StaffNotification.findOneAndUpdate(
    { ...visibleFilter(auth), _id: id },
    { $addToSet: { readBy: String(auth.id) } },
    { new: true },
  ).lean();
  if (!row) throw errors.notFound("Notification");
  return toStaffNotificationDto(row, auth.id);
}

export async function markAllStaffNotificationsRead(auth) {
  const result = await StaffNotification.updateMany(
    { ...visibleFilter(auth), readBy: { $ne: String(auth.id) } },
    { $addToSet: { readBy: String(auth.id) } },
  );
  return { updated: result.modifiedCount ?? 0 };
}
