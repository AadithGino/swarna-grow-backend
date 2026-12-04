/**
 * Issue a real Session + refresh token, with a short-lived access JWT for refresh testing.
 *
 * Usage:
 *   node --env-file=.env scripts/issue-test-session-tokens.js --tenant WAVOO --name Aadith
 *   node --env-file=.env scripts/issue-test-session-tokens.js --customer cus_xxx --access-ttl 10m
 */
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { UserType } from "../src/constants/enums.js";
import { env } from "../src/config/env.js";
import { Customer, Tenant, User } from "../src/models/index.js";
import { issueSession } from "../src/services/token.service.js";

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function signAccessTokenShort(subject, expiresIn) {
  return jwt.sign(
    {
      typ: subject.type,
      tid: subject.tenantId ?? undefined,
      bid: subject.branchId ?? null,
      rol: subject.role,
      per: subject.permissions ?? [],
      did: subject.deviceId,
      sv: subject.securityVersion ?? 0,
      sid: subject.sessionId ?? undefined,
    },
    env.JWT_ACCESS_SECRET,
    {
      subject: subject.id,
      expiresIn,
      issuer: "swarnagrow",
      audience: "swarnagrow-clients",
      jwtid: crypto.randomUUID(),
    },
  );
}

async function main() {
  const tenantCode = (argValue("--tenant") ?? "WAVOO").trim().toUpperCase();
  const name = argValue("--name") ?? "Aadith";
  const customerId = argValue("--customer");
  const userId = argValue("--user");
  const accessTtl = argValue("--access-ttl") ?? "10m";
  const platform = argValue("--platform") ?? "web";
  const deviceId = argValue("--device-id") ?? "cursor-refresh-test";

  await connectDatabase();

  const tenant = await Tenant.findOne({ code: tenantCode }).lean();
  if (!tenant) throw new Error(`Tenant ${tenantCode} not found`);

  let record;
  let subjectType;
  if (userId) {
    record = await User.findById(userId).lean();
    subjectType = record?.type ?? UserType.TENANT_USER;
    if (!record || record.tenantId !== tenant._id) throw new Error("User not found on tenant");
  } else if (customerId) {
    record = await Customer.findById(customerId).lean();
    subjectType = UserType.CUSTOMER;
    if (!record || record.tenantId !== tenant._id) throw new Error("Customer not found on tenant");
  } else {
    record = await Customer.findOne({ tenantId: tenant._id, name: new RegExp(`^${name}$`, "i") }).lean();
    subjectType = UserType.CUSTOMER;
    if (!record) {
      record = await User.findOne({ tenantId: tenant._id, name: new RegExp(name, "i") }).lean();
      subjectType = UserType.TENANT_USER;
    }
    if (!record) throw new Error(`No customer or user matching "${name}" on ${tenantCode}`);
  }

  const mobileClient = platform !== "web";
  const subject = {
    id: record._id,
    type: subjectType,
    tenantId: record.tenantId,
    branchId: record.branchId ?? null,
    role: subjectType === UserType.CUSTOMER ? "CUSTOMER" : record.role,
    permissions: subjectType === UserType.CUSTOMER ? [] : record.permissions ?? [],
    mobileClient,
    securityVersion: record.securityVersion ?? 0,
  };

  const issued = await issueSession(subject, { deviceId, platform, appVersion: "test-harness" }, {
    ip: "127.0.0.1",
    headers: { "user-agent": "issue-test-session-tokens" },
  });

  const accessToken = signAccessTokenShort(
    { ...subject, deviceId, sessionId: issued.sessionId },
    accessTtl,
  );

  const decoded = jwt.decode(accessToken);
  const refreshPath = subjectType === UserType.CUSTOMER ? "/api/v1/app/auth/refresh" : "/api/v1/auth/refresh";

  const out = {
    tenantCode,
    subjectType,
    subjectId: record._id,
    name: record.name,
    mobile: record.mobile,
    sessionId: issued.sessionId,
    refreshExpiresAt: issued.expiresAt.toISOString(),
    accessExpiresAt: decoded?.exp ? new Date(decoded.exp * 1000).toISOString() : null,
    accessToken,
    refreshToken: issued.refreshToken,
    refreshEndpoint: `POST ${refreshPath}`,
    refreshBody: { refreshToken: issued.refreshToken },
    curlRefresh: `curl -sS -X POST "http://127.0.0.1:${env.PORT ?? 4050}${refreshPath}" -H "Content-Type: application/json" -d '${JSON.stringify({ refreshToken: issued.refreshToken })}'`,
  };

  console.log(JSON.stringify(out, null, 2));

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});