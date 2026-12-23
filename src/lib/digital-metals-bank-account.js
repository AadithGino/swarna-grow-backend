import { unseal } from "./crypto.js";

export function unsealAccountNumberSafe(sealed) {
  if (!sealed) return null;
  try {
    const value = String(unseal(sealed) ?? "").replace(/\s/g, "");
    return value || null;
  } catch {
    return null;
  }
}

export function publicDestinationSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return snapshot ?? null;
  const src = typeof snapshot.toObject === "function" ? snapshot.toObject() : snapshot;
  return {
    destinationId: src.destinationId ?? null,
    accountHolderName: src.accountHolderName ?? "",
    accountLast4: src.accountLast4 ?? "",
    ifsc: src.ifsc ?? "",
    bankName: src.bankName ?? "",
    verificationStatus: src.verificationStatus ?? null,
    verifiedAt: src.verifiedAt ?? null,
  };
}

export function adminAccountNumberFromDestination(row) {
  return unsealAccountNumberSafe(row?.accountNumberSealed);
}

export function adminAccountNumberFromSnapshot(snapshot, destination = null) {
  const fromSnapshot = unsealAccountNumberSafe(snapshot?.accountNumberSealed);
  if (fromSnapshot) return fromSnapshot;
  const live = adminAccountNumberFromDestination(destination);
  if (!live) return null;
  const last4 = snapshot?.accountLast4 != null ? String(snapshot.accountLast4) : "";
  if (last4 && live.slice(-4) !== last4) return null;
  return live;
}

export function adminDestinationSnapshot(snapshot, destination = null) {
  const pub = publicDestinationSnapshot(snapshot);
  if (!pub) return pub;
  const accountNumber = adminAccountNumberFromSnapshot(snapshot, destination);
  return accountNumber ? { ...pub, accountNumber } : pub;
}
