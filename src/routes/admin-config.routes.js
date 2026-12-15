import { z } from "zod";
import * as dataBackup from "../controllers/data-backup.controller.js";
import * as usageReports from "../controllers/usage-reports.controller.js";
import * as autoRates from "../controllers/auto-rates.controller.js";
import { autoRatesSchemeBody } from "../validators/auto-rates.validators.js";
import { dataBackupRunParams, dataBackupSettingsBody } from "../validators/data-backup.validators.js";
import { Router } from "express";
import * as controller from "../controllers/operations.controller.js";
import * as upload from "../controllers/upload.controller.js";
import { presignUpload } from "../services/upload.service.js";
import { sendSuccess } from "../lib/response.js";
import { adminBrandingTheme } from "../services/custom-branding.service.js";
import {
  listStaffNotifications,
  markAllStaffNotificationsRead,
  markStaffNotificationRead,
} from "../services/staff-notifications/staff-notification.service.js";
import { asyncHandler } from "../lib/async-handler.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
import { validate } from "../middlewares/validation.middleware.js";
import {
  branchCreateBody,
  branchUpdateBody,
  goldRateBody,
  tenantOperationsPatchBody,
  uploadBody,
} from "../validators/common.validators.js";
import {
  alertDismissBody,
  branchActionBody,
  subscriptionUpgradeRequestBody,
  tenantSettingsBrandingPatchBody,
  tenantSettingsProfilePatchBody,
  staffUpdatePatchBody,
  uploadCompleteBody,
} from "../validators/admin-mutation.validators.js";
import { Permission } from "../constants/permissions.js";
import { guarded } from "../lib/route.js";

export const adminConfigRouter = Router();
adminConfigRouter.get("/settings/profile", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.settingsProfile)));
adminConfigRouter.get("/settings/branding", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.settingsBranding)));
adminConfigRouter.get("/settings/operations", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.settingsOperations)));
adminConfigRouter.patch(
  "/settings/profile",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: tenantSettingsProfilePatchBody }),
    idempotent,
    asyncHandler(controller.patchSettingsProfile),
  ),
);
adminConfigRouter.patch(
  "/settings/branding",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: tenantSettingsBrandingPatchBody }),
    idempotent,
    asyncHandler(controller.patchSettingsBranding),
  ),
);
adminConfigRouter.patch(
  "/settings/operations",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: tenantOperationsPatchBody }),
    idempotent,
    asyncHandler(controller.patchSettingsOperations),
  ),
);
// Emailed data backups (Settings → Data backup). Changing them or downloading needs settings.write.
adminConfigRouter.get("/settings/data-backup", ...guarded(Permission.SETTINGS_READ, asyncHandler(dataBackup.getSettings)));
// Admin panel theme: the shop's logo, colours and name when the platform has turned custom branding
// on; `{ enabled: false }` otherwise. Any signed-in staff member (it styles their own panel).
adminConfigRouter.get("/branding/theme", asyncHandler(async (req, res) => {
  sendSuccess(res, await adminBrandingTheme(req.auth.tenantId));
}));
const notificationIdParam = z.object({ notificationId: z.string().min(4).max(80) });
// Staff notifications (the admin bell): only alerts this staff member may see.
adminConfigRouter.get("/notifications", asyncHandler(async (req, res) => {
  const page = await listStaffNotifications(req.auth, { cursor: req.query.cursor, limit: req.query.limit });
  sendSuccess(res, page.data, page.meta);
}));
adminConfigRouter.post("/notifications/read-all", asyncHandler(async (req, res) => {
  sendSuccess(res, await markAllStaffNotificationsRead(req.auth));
}));
adminConfigRouter.post("/notifications/:notificationId/read", validate({ params: notificationIdParam }), asyncHandler(async (req, res) => {
  sendSuccess(res, await markStaffNotificationRead(req.auth, req.params.notificationId));
}));
// OTP usage: counts per day/purpose, and recent OTPs (masked numbers, searchable by number).
adminConfigRouter.get("/settings/otp-usage", ...guarded(Permission.SETTINGS_READ, validate({ query: usageReports.rangeQuery }), asyncHandler(usageReports.otpUsage)));
adminConfigRouter.get("/settings/otp-usage/events", ...guarded(Permission.SETTINGS_READ, validate({ query: usageReports.otpEventsQuery }), asyncHandler(usageReports.otpEvents)));
adminConfigRouter.put(
  "/settings/data-backup",
  ...guarded(Permission.SETTINGS_WRITE, validate({ body: dataBackupSettingsBody }), idempotent, asyncHandler(dataBackup.putSettings)),
);
adminConfigRouter.post(
  "/settings/data-backup/run-now",
  ...guarded(Permission.SETTINGS_WRITE, validate({ body: z.object({}).strict() }), idempotent, asyncHandler(dataBackup.runNow)),
);
adminConfigRouter.get("/settings/data-backup/runs", ...guarded(Permission.SETTINGS_READ, asyncHandler(dataBackup.listRuns)));
adminConfigRouter.post(
  "/settings/data-backup/runs/:runId/download",
  ...guarded(Permission.SETTINGS_WRITE, validate({ params: dataBackupRunParams, body: z.object({}).strict() }), asyncHandler(dataBackup.download)),
);
adminConfigRouter.post(
  "/settings/data-backup/runs/:runId/revoke-link",
  ...guarded(Permission.SETTINGS_WRITE, validate({ params: dataBackupRunParams, body: z.object({}).strict() }), idempotent, asyncHandler(dataBackup.revokeLink)),
);
adminConfigRouter.get("/branches", ...guarded(Permission.BRANCH_READ, asyncHandler(controller.branches)));
adminConfigRouter.post(
  "/branches",
  ...guarded(
    Permission.BRANCH_WRITE,
    validate({ body: branchCreateBody }),
    idempotent,
    asyncHandler(controller.createBranch),
  ),
);
adminConfigRouter.get(
  "/branches/:branchId/performance/summary",
  ...guarded(Permission.BRANCH_READ, asyncHandler(controller.branchPerformanceSummary)),
);
adminConfigRouter.get(
  "/branches/:branchId/performance/:section",
  ...guarded(Permission.BRANCH_READ, asyncHandler(controller.branchPerformanceSection)),
);
adminConfigRouter.get("/branches/:branchId", ...guarded(Permission.BRANCH_READ, asyncHandler(controller.branchDetail)));
adminConfigRouter.patch(
  "/branches/:branchId",
  ...guarded(
    Permission.BRANCH_WRITE,
    validate({ body: branchUpdateBody }),
    idempotent,
    asyncHandler(controller.updateBranch),
  ),
);
adminConfigRouter.post(
  "/branches/:branchId/deactivate",
  ...guarded(
    Permission.BRANCH_WRITE,
    validate({ body: branchActionBody }),
    idempotent,
    asyncHandler(controller.setBranchActive(false)),
  ),
);
adminConfigRouter.post(
  "/branches/:branchId/activate",
  ...guarded(
    Permission.BRANCH_WRITE,
    validate({ body: branchActionBody }),
    idempotent,
    asyncHandler(controller.setBranchActive(true)),
  ),
);
adminConfigRouter.get("/access/summary", ...guarded(Permission.STAFF_READ, asyncHandler(controller.accessSummary)));
adminConfigRouter.get("/staff", ...guarded(Permission.STAFF_READ, asyncHandler(controller.staff)));
adminConfigRouter.post("/staff", ...guarded(Permission.STAFF_WRITE, idempotent, asyncHandler(controller.createStaff)));
adminConfigRouter.get(
  "/staff/:staffId/performance/summary",
  ...guarded(Permission.STAFF_READ, asyncHandler(controller.staffPerformanceSummary)),
);
adminConfigRouter.get(
  "/staff/:staffId/performance/:section",
  ...guarded(Permission.STAFF_READ, asyncHandler(controller.staffPerformanceSection)),
);
adminConfigRouter.get("/staff/:staffId", ...guarded(Permission.STAFF_READ, asyncHandler(controller.staffDetail)));
adminConfigRouter.patch(
  "/staff/:staffId",
  ...guarded(
    Permission.STAFF_WRITE,
    validate({ body: staffUpdatePatchBody }),
    idempotent,
    asyncHandler(controller.updateStaff),
  ),
);
adminConfigRouter.post("/staff/:staffId/deactivate", ...guarded(Permission.STAFF_WRITE, idempotent, asyncHandler(controller.deactivateStaff)));
adminConfigRouter.post("/staff/:staffId/activate", ...guarded(Permission.STAFF_WRITE, idempotent, asyncHandler(controller.activateStaff)));
adminConfigRouter.post("/staff/:staffId/transfer-branch", ...guarded(Permission.STAFF_WRITE, idempotent, asyncHandler(controller.transferStaff)));
adminConfigRouter.post("/staff/:staffId/reset-password", ...guarded(Permission.STAFF_WRITE, idempotent, asyncHandler(controller.resetStaffPassword)));
adminConfigRouter.post("/gold-rate", ...guarded(Permission.GOLD_RATE_WRITE, validate({ body: goldRateBody }), idempotent, asyncHandler(controller.goldRate)));
adminConfigRouter.get("/gold-rate/current", ...guarded(Permission.GOLD_RATE_READ, asyncHandler(controller.currentRate)));
adminConfigRouter.get("/gold-rate/history", ...guarded(Permission.GOLD_RATE_READ, asyncHandler(controller.rateHistory)));
// Follow the AKGSMA board for scheme rates (settings, today's board and what would be applied).
adminConfigRouter.get("/gold-rate/auto", ...guarded(Permission.GOLD_RATE_READ, asyncHandler(autoRates.getAutoRates)));
adminConfigRouter.put(
  "/gold-rate/auto",
  ...guarded(Permission.GOLD_RATE_WRITE, validate({ body: autoRatesSchemeBody }), idempotent, asyncHandler(autoRates.putAutoRates("scheme"))),
);
adminConfigRouter.get(
  "/gold-rate/notifications",
  ...guarded(Permission.GOLD_RATE_READ, asyncHandler(controller.goldRateNotifications)),
);
adminConfigRouter.get("/subscription", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.subscription)));
adminConfigRouter.get("/subscription/available-plans", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.availablePlans)));
adminConfigRouter.post(
  "/subscription/upgrade-request",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: subscriptionUpgradeRequestBody }),
    idempotent,
    asyncHandler(controller.upgradeRequest),
  ),
);
adminConfigRouter.get("/subscription/usage", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.subscriptionUsage)));
adminConfigRouter.get("/subscription/invoices", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.subscriptionInvoices)));
adminConfigRouter.get(
  "/subscription/invoices/:invoiceId/pdf",
  ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.subscriptionInvoicePdf)),
);
adminConfigRouter.get("/alerts", ...guarded(Permission.SETTINGS_READ, asyncHandler(controller.alerts)));
adminConfigRouter.post(
  "/alerts/:alertId/dismiss",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: alertDismissBody }),
    idempotent,
    asyncHandler(controller.dismissAlert),
  ),
);
adminConfigRouter.post("/uploads/presign", ...guarded(Permission.SETTINGS_WRITE, validate({ body: uploadBody }), idempotent, asyncHandler(async (req, res) => sendSuccess(res, await presignUpload(req), {}, 201))));
adminConfigRouter.put(
  "/uploads/:uploadId/content",
  ...guarded(Permission.SETTINGS_WRITE, asyncHandler(upload.putContent)),
);
adminConfigRouter.post(
  "/uploads/:uploadId/complete",
  ...guarded(
    Permission.SETTINGS_WRITE,
    validate({ body: uploadCompleteBody }),
    idempotent,
    asyncHandler(upload.complete),
  ),
);
adminConfigRouter.get("/uploads/:uploadId", ...guarded(Permission.SETTINGS_READ, asyncHandler(upload.download)));
