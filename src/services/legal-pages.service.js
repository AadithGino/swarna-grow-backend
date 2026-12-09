/**
 * Public Terms & Conditions and Privacy Policy per jeweller.
 *
 * - Public:   GET /public/legal/:tenantCode/:kind   (kind = terms | privacy)
 * - Platform: GET/PUT /platform/tenants/:tenantId/legal-pages
 *
 * Default content is generated from the jeweller's operations toggles (lib/legal-templates.js).
 * When the platform turns on "custom" for a page and saves the jeweller's own HTML, that HTML
 * (sanitized on save and again on read) is served instead and the template never shows.
 */
import { AuditEntityType } from "../constants/enums.js";
import { errors } from "../lib/app-error.js";
import { auditPlatformMutation } from "../lib/platform-audit.js";
import { hasVisibleText, sanitizeLegalHtml } from "../lib/html-sanitize.js";
import {
  buildTemplatePrivacyHtml,
  buildTemplateTermsHtml,
  legalIdentity,
  legalModulesForTenant,
} from "../lib/legal-templates.js";
import { attachSubscriptionCatalogPlan } from "../lib/subscription-plan-for-tenant.js";
import { storageProvider } from "../integrations/storage.provider.js";
import { Tenant, Upload } from "../models/index.js";

export const LEGAL_KINDS = ["terms", "privacy"];
const TITLES = { terms: "Terms and Conditions", privacy: "Privacy Policy" };
const TENANT_FIELDS = "_id code name displayName email mobile supportNumber gstin address branding operations settings subscription featureFlags status isDemo legalPages updatedAt";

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

function customFor(tenant, kind) {
  const lp = tenant?.legalPages ?? {};
  const enabled = kind === "terms" ? lp.termsCustomEnabled === true : lp.privacyCustomEnabled === true;
  const html = sanitizeLegalHtml(kind === "terms" ? lp.termsHtml : lp.privacyHtml);
  return { enabled, html, usable: enabled && hasVisibleText(html) };
}

function templateFor(tenant, kind) {
  const opts = { updatedAt: tenant?.updatedAt };
  return kind === "terms" ? buildTemplateTermsHtml(tenant, opts) : buildTemplatePrivacyHtml(tenant, opts);
}

/** The page a visitor sees: the jeweller's own HTML when switched on, else the template. */
function resolvePage(tenant, kind) {
  const custom = customFor(tenant, kind);
  if (custom.usable) {
    return { source: "CUSTOM", html: custom.html, updatedAt: tenant.legalPages?.updatedAt ?? null };
  }
  return { source: "TEMPLATE", html: templateFor(tenant, kind), updatedAt: tenant.updatedAt ?? null };
}

function assertKind(kind) {
  if (!LEGAL_KINDS.includes(kind)) throw errors.notFound("Page");
}

export async function getPublicLegalPage(tenantCode, kind) {
  assertKind(kind);
  const code = String(tenantCode ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,40}$/.test(code)) throw errors.notFound("Jewellery");
  const raw = await Tenant.findOne({ code }).select(TENANT_FIELDS).lean();
  // Cancelled shops and private demo tenants have no public legal pages.
  if (!raw || raw.status === "CANCELLED" || raw.isDemo) throw errors.notFound("Jewellery");
  const tenant = await attachSubscriptionCatalogPlan(raw);
  const page = resolvePage(tenant, kind);
  const id = legalIdentity(tenant);
  return {
    kind,
    title: TITLES[kind],
    source: page.source,
    html: page.html,
    updatedAt: page.updatedAt,
    tenant: {
      code: tenant.code,
      name: id.name,
      logoUrl: await logoUrl(tenant.branding?.logoUploadId),
      primaryColor: tenant.branding?.primaryColor ?? null,
      supportNumber: id.phone || null,
      email: id.email || null,
    },
  };
}

function platformView(tenant) {
  const lp = tenant.legalPages ?? {};
  const pages = {};
  for (const kind of LEGAL_KINDS) {
    const custom = customFor(tenant, kind);
    pages[kind] = {
      customEnabled: custom.enabled,
      customHtml: custom.html,
      /** What visitors see right now. */
      activeSource: custom.usable ? "CUSTOM" : "TEMPLATE",
      /** Generated preview, also used as the "start from template" draft. */
      templateHtml: templateFor(tenant, kind),
      publicPath: `/legal/${tenant.code}/${kind}`,
    };
  }
  return {
    tenantCode: tenant.code,
    modules: legalModulesForTenant(tenant),
    terms: pages.terms,
    privacy: pages.privacy,
    updatedAt: lp.updatedAt ?? null,
    updatedBy: lp.updatedBy ?? null,
  };
}

async function loadForPlatform(tenantId) {
  const raw = await Tenant.findById(tenantId).select(TENANT_FIELDS).lean();
  if (!raw) throw errors.notFound("Tenant");
  return attachSubscriptionCatalogPlan(raw);
}

export async function getLegalPagesForPlatform(tenantId) {
  return platformView(await loadForPlatform(tenantId));
}

/**
 * Body: { terms?: { customEnabled?, customHtml? }, privacy?: { customEnabled?, customHtml? } }.
 * Turning custom on needs visible text, so a page can never go blank.
 */
export async function setLegalPagesForPlatform(tenantId, body, req) {
  const before = await loadForPlatform(tenantId);
  const set = {};
  const changes = {};
  for (const kind of LEGAL_KINDS) {
    const input = body?.[kind];
    if (!input) continue;
    const prefix = kind === "terms" ? "terms" : "privacy";
    const currentHtml = sanitizeLegalHtml(before.legalPages?.[`${prefix}Html`]);
    const nextHtml = input.customHtml !== undefined ? sanitizeLegalHtml(input.customHtml) : currentHtml;
    const nextEnabled = input.customEnabled !== undefined
      ? input.customEnabled === true
      : before.legalPages?.[`${prefix}CustomEnabled`] === true;
    if (nextEnabled && !hasVisibleText(nextHtml)) {
      throw errors.business(
        "LEGAL_PAGE_EMPTY",
        `Add the jeweller's own ${TITLES[kind]} before switching it on.`,
        { kind },
      );
    }
    set[`legalPages.${prefix}Html`] = nextHtml;
    set[`legalPages.${prefix}CustomEnabled`] = nextEnabled;
    changes[kind] = {
      customEnabled: nextEnabled,
      htmlLength: nextHtml.length,
      htmlChanged: nextHtml !== currentHtml,
    };
  }
  if (!Object.keys(set).length) return platformView(before);
  set["legalPages.updatedAt"] = new Date();
  set["legalPages.updatedBy"] = req?.auth?.id ?? null;

  const updated = await Tenant.findByIdAndUpdate(tenantId, { $set: set, $inc: { version: 1 } }, { new: true })
    .select(TENANT_FIELDS)
    .lean();
  if (req) {
    await auditPlatformMutation({
      req,
      action: "PLATFORM_TENANT_LEGAL_PAGES_UPDATED",
      entityType: AuditEntityType.TENANT,
      entityId: tenantId,
      tenantId,
      before: {
        terms: { customEnabled: before.legalPages?.termsCustomEnabled === true },
        privacy: { customEnabled: before.legalPages?.privacyCustomEnabled === true },
      },
      after: changes,
    });
  }
  return platformView(await attachSubscriptionCatalogPlan(updated));
}
