/**
 * Admin panel custom branding (white-labelling).
 *
 * The platform switches it on per jeweller. When on, the jeweller admin shows the shop's own
 * logo, colours and display name (from Settings → Branding) instead of Swarna Grow. The switch
 * lives outside `branding` so the jeweller's own branding saves can never change it.
 */
import { AuditEntityType } from "../constants/enums.js";
import { errors } from "../lib/app-error.js";
import { auditPlatformMutation } from "../lib/platform-audit.js";
import { storageProvider } from "../integrations/storage.provider.js";
import { Tenant, Upload } from "../models/index.js";

const HEX = /^#[0-9a-f]{6}$/i;
export const DEFAULT_PRIMARY = "#730321";
export const DEFAULT_ACCENT = "#C9A227";

function colour(value, fallback) {
  return HEX.test(String(value ?? "").trim()) ? String(value).trim() : fallback;
}

/** What the platform card needs: the switch, and whether the shop has set its branding up. */
export function customBrandingSummary(tenant) {
  const branding = tenant?.branding ?? {};
  return {
    enabled: Boolean(tenant?.customBranding?.enabled),
    updatedAt: tenant?.customBranding?.updatedAt ?? null,
    hasLogo: Boolean(branding.logoUploadId),
    hasColours: HEX.test(String(branding.primaryColor ?? "")),
    displayName: branding.displayName ?? tenant?.displayName ?? tenant?.name ?? null,
    primaryColor: colour(branding.primaryColor, DEFAULT_PRIMARY),
    accentColor: colour(branding.accentColor, DEFAULT_ACCENT),
  };
}

async function logoUrl(uploadId) {
  if (!uploadId) return null;
  const upload = await Upload.findById(uploadId).select("objectKey status").lean();
  if (!upload?.objectKey || ["PENDING", "EXPIRED"].includes(upload.status)) return null;
  try {
    return await storageProvider.presignDownload(upload.objectKey);
  } catch {
    return null;
  }
}

/** The summary plus a signed logo link, for the platform card's preview. */
export async function customBrandingSummaryWithLogo(tenant) {
  return { ...customBrandingSummary(tenant), logoUrl: await logoUrl(tenant?.branding?.logoUploadId) };
}

/** Platform: turn custom branding on or off for one jeweller. */
export async function setCustomBranding(tenantId, enabled, req) {
  const before = await Tenant.findById(tenantId).select("customBranding branding displayName name").lean();
  if (!before) throw errors.notFound("Tenant");
  const updated = await Tenant.findByIdAndUpdate(
    tenantId,
    {
      $set: {
        "customBranding.enabled": Boolean(enabled),
        "customBranding.updatedAt": new Date(),
        "customBranding.updatedBy": req?.auth?.id ?? null,
      },
      // Lets the admin panel drop any cached theme straight away.
      $inc: { version: 1, "branding.revision": 1 },
    },
    { new: true },
  ).select("customBranding branding displayName name version").lean();
  if (req) {
    await auditPlatformMutation({
      req,
      action: enabled ? "PLATFORM_TENANT_CUSTOM_BRANDING_ENABLED" : "PLATFORM_TENANT_CUSTOM_BRANDING_DISABLED",
      entityType: AuditEntityType.TENANT,
      entityId: tenantId,
      tenantId,
      before: { enabled: Boolean(before.customBranding?.enabled) },
      after: { enabled: Boolean(enabled) },
    });
  }
  return { ...customBrandingSummary(updated), version: updated.version };
}

/**
 * Jeweller admin: the theme to apply. When the switch is off only `{ enabled: false }` comes back,
 * so the panel keeps the Swarna Grow look. The logo link is a short-lived signed URL.
 */
export async function adminBrandingTheme(tenantId) {
  const tenant = await Tenant.findById(tenantId).select("customBranding branding displayName name").lean();
  if (!tenant) throw errors.notFound("Tenant");
  if (!tenant.customBranding?.enabled) return { enabled: false };
  const summary = customBrandingSummary(tenant);
  return {
    enabled: true,
    displayName: summary.displayName,
    logoUrl: await logoUrl(tenant.branding?.logoUploadId),
    primaryColor: summary.primaryColor,
    accentColor: summary.accentColor,
    revision: tenant.branding?.revision ?? 1,
  };
}
