/**
 * Staff realtime channel: namespace "/staff" on the existing Socket.IO server (path /realtime).
 *
 * Auth: a jeweller staff access token, checked like the REST API (live session, active user).
 * Each connection joins `staff:{tenantId}`. Alerts are published on a Redis channel so that
 * every API process (and alerts raised by background workers) reaches the sockets it holds;
 * each process then checks, per connection, whether that staff member may see the alert.
 * Without Redis it falls back to this process only. Best-effort: never throws.
 */
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { connectRedis, getRedis, redisReady } from "../config/redis.js";
import { UserStatus, UserType } from "../constants/enums.js";
import { verifyAccessToken } from "../services/token.service.js";

export const STAFF_NOTIFY_CHANNEL = "sg:staff-notify";
export const StaffSocketEvent = Object.freeze({ NOTIFICATION: "notification.new" });

/** @type {import("socket.io").Namespace | null} */
let nsp = null;
let subscriber = null;

export function staffRoom(tenantId) {
  return `staff:${tenantId}`;
}

/** Delivers one alert to the staff sockets in this process that may see it. */
export async function deliverLocally(row) {
  if (!nsp || !row?.tenantId) return 0;
  const { staffCanSee, toStaffNotificationDto } = await import("../services/staff-notifications/staff-notification.service.js");
  const sockets = await nsp.in(staffRoom(row.tenantId)).fetchSockets();
  let sent = 0;
  for (const socket of sockets) {
    const auth = socket.data?.auth;
    if (!auth || !staffCanSee(auth, row)) continue;
    socket.emit(StaffSocketEvent.NOTIFICATION, toStaffNotificationDto(row, auth.id));
    sent += 1;
  }
  return sent;
}

export async function publishStaffNotification(row) {
  try {
    // Background workers may not have opened the shared client yet.
    if (!redisReady() && getRedis().status === "wait") await connectRedis().catch(() => false);
    if (redisReady()) {
      await getRedis().publish(STAFF_NOTIFY_CHANNEL, JSON.stringify(row));
      return true;
    }
    await deliverLocally(row);
    return true;
  } catch (err) {
    logger.warn({ err: err?.message }, "Staff notification publish failed");
    return false;
  }
}

async function authenticate(token) {
  const claims = verifyAccessToken(token);
  if (claims.typ !== UserType.TENANT_USER || !claims.tid || !claims.sid) throw new Error("FORBIDDEN");
  const { Session, User } = await import("../models/index.js");
  const [live, user] = await Promise.all([
    Session.exists({ _id: claims.sid, userId: claims.sub, tenantId: claims.tid, revokedAt: null, expiresAt: { $gt: new Date() } }),
    User.findById(claims.sub).select("status tenantId securityVersion").lean(),
  ]);
  if (!live || !user || user.status !== UserStatus.ACTIVE || String(user.tenantId) !== String(claims.tid)) {
    throw new Error("UNAUTHENTICATED");
  }
  if ((claims.sv ?? 0) !== (user.securityVersion ?? 0)) throw new Error("UNAUTHENTICATED");
  return {
    id: claims.sub,
    tenantId: claims.tid,
    branchId: claims.bid ?? null,
    role: claims.rol,
    permissions: claims.per ?? [],
  };
}

async function subscribe() {
  if (subscriber || !redisReady()) return;
  try {
    subscriber = getRedis().duplicate();
    subscriber.on("error", (err) => logger.warn({ err: err?.message }, "Staff notify subscriber error"));
    await subscriber.subscribe(STAFF_NOTIFY_CHANNEL);
    subscriber.on("message", (channel, message) => {
      if (channel !== STAFF_NOTIFY_CHANNEL) return;
      try {
        void deliverLocally(JSON.parse(message));
      } catch (err) {
        logger.warn({ err: err?.message }, "Bad staff notification message");
      }
    });
  } catch (err) {
    logger.warn({ err: err?.message }, "Staff notify subscribe failed; alerts stay local to this process");
    subscriber = null;
  }
}

/** Adds the "/staff" namespace to the Socket.IO server created for customers. */
export async function attachStaffSocket(io) {
  if (!io || nsp) return nsp;
  nsp = io.of("/staff");
  nsp.use(async (socket, next) => {
    try {
      const raw = socket.handshake.auth?.token ?? socket.handshake.headers?.authorization ?? "";
      const token = String(raw).replace(/^Bearer\s+/i, "").trim();
      if (!token) return next(new Error("UNAUTHENTICATED"));
      socket.data.auth = await authenticate(token);
      return next();
    } catch (err) {
      return next(new Error(err?.code === "TOKEN_EXPIRED" ? "TOKEN_EXPIRED" : "UNAUTHENTICATED"));
    }
  });
  nsp.on("connection", (socket) => {
    socket.join(staffRoom(socket.data.auth.tenantId));
  });
  await subscribe();
  logger.info({ namespace: "/staff", redis: redisReady(), cors: env.corsOrigins?.length ?? 0 }, "Staff Socket.IO attached");
  return nsp;
}

/** Tests only. */
export function _resetStaffSocket() {
  nsp = null;
  if (subscriber) {
    try { subscriber.disconnect(); } catch { /* ignore */ }
  }
  subscriber = null;
}
