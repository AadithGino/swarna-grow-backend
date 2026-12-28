import { Router } from "express";
import * as controller from "../controllers/ecommerce.controller.js";
import * as bookingController from "../controllers/ecommerce-booking.controller.js";
import * as autoRates from "../controllers/auto-rates.controller.js";
import { autoRatesEcommerceBody } from "../validators/auto-rates.validators.js";
import { asyncHandler } from "../lib/async-handler.js";
import { sendSuccess } from "../lib/response.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
import { validate } from "../middlewares/validation.middleware.js";
import { guarded } from "../lib/route.js";
import { requirePermission } from "../middlewares/auth.middleware.js";
import { Permission } from "../constants/permissions.js";
import {
  ecommerceCategoryCreateBody,
  ecommerceCategoryPatchBody,
  ecommerceBannerCreateBody,
  ecommerceBannerPatchBody,
  ecommerceGoldRateBody,
  ecommerceSilverRateBody,
  ecommerceProductCreateBody,
  ecommerceProductPatchBody,
  ecommercePublishProductBody,
  ecommercePromotionPreviewBody,
  ecommercePromotionSendBody,
  ecommerceTaxSettingsBody,
  ecommerceVersionBody,
  ecommerceInventoryPatchBody,
  ecommerceInventoryAdjustBody,
  ecommerceFulfilmentSettingsPutBody,
  ecommerceOrderFulfilmentTransitionBody,
  ecommerceCodOrderActionBody,
  ecommerceCourierCodCollectionBody,
  ecommerceCodRemittanceBatchCreateBody,
  ecommerceCodRemittanceLineBody,
  ecommerceCodRemittanceReconcileBody,
  ecommerceRecordCourierMoneyReceivedBody,
  ecommercePaymentExceptionRefundManualBody,
  ecommercePaymentOperationalAckBody,
  ecommercePaymentReconcileRetryBody,
  ecommerceCancellationDecisionBody,
  ecommerceAdminInitiateCancellationBody,
  ecommerceCodCancellationManualRefundBody,
  ecommerceOrderDeliveryTrackingPatchBody,
  ecommerceReturnDecisionBody,
  ecommerceReturnReceivedBody,
  ecommerceReturnInspectionBody,
  ecommerceReturnResolveBody,
  ecommerceReturnRefundCaseBody,
  ecommerceReturnManualRefundBody,
  ecommerceAdminOrdersListQuery,
  ecommerceSummaryQuery,
  ecommerceReportKeyParam,
  ecommerceDeliveryHandoverBody,
  ecommerceShipOrderBody,
  ecommerceConfirmOrderDeliveryBody,
  ecommerceReadyForPickupBody,
  ecommerceConfirmPickupCollectionBody,
  bookingAdminListQuery,
  bookingManualRefundBody,
  bookingPolicyAssignmentBody,
  bookingPolicyDraftBody,
  bookingRequoteBody,
  bookingStaffCancelBody,
} from "../validators/ecommerce.validators.js";
import { cursorQuery, uploadBody } from "../validators/common.validators.js";
import { uploadCompleteBody } from "../validators/admin-mutation.validators.js";
import { assertEcommerceCatalogUploadDownload, presignUpload } from "../services/upload.service.js";
import * as uploadController from "../controllers/upload.controller.js";
import { UploadPurpose } from "../constants/enums.js";
import { errors } from "../lib/app-error.js";
import {
  reportExportAliasBody,
} from "../validators/admin-mutation.validators.js";

export const adminEcommerceRouter = Router();

adminEcommerceRouter.get(
  "/ecommerce/store-status",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.storeStatus)),
);
adminEcommerceRouter.get(
  "/ecommerce/categories",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listCategories)),
);
adminEcommerceRouter.post(
  "/ecommerce/categories",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceCategoryCreateBody }),
    idempotent,
    asyncHandler(controller.createCategory),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/categories/:categoryId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getCategory)),
);
adminEcommerceRouter.patch(
  "/ecommerce/categories/:categoryId",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceCategoryPatchBody }),
    asyncHandler(controller.patchCategory),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/categories/:categoryId/archive",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceVersionBody }),
    idempotent,
    asyncHandler(controller.archiveCategory),
  ),
);
const ECOMMERCE_CATALOG_UPLOAD_PURPOSES = new Set([
  UploadPurpose.ECOMMERCE_BANNER_IMAGE,
  UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
  UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
]);

function assertEcommerceCatalogUploadPurpose(req, _res, next) {
  if (!ECOMMERCE_CATALOG_UPLOAD_PURPOSES.has(req.body?.purpose)) {
    next(
      errors.validation([
        { field: "purpose", message: "This upload purpose is not allowed on the ecommerce catalog endpoint." },
      ]),
    );
    return;
  }
  next();
}

async function assertEcommerceCatalogUploadOnComplete(req, _res, next) {
  try {
    await assertEcommerceCatalogUploadDownload(req);
    next();
  } catch (err) {
    next(err);
  }
}

adminEcommerceRouter.post(
  "/ecommerce/uploads/presign",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: uploadBody }),
    assertEcommerceCatalogUploadPurpose,
    idempotent,
    asyncHandler(async (req, res) => sendSuccess(res, await presignUpload(req), {}, 201)),
  ),
);
adminEcommerceRouter.put(
  "/ecommerce/uploads/:uploadId/content",
  ...guarded(Permission.ECOMMERCE_WRITE, asyncHandler(uploadController.putContent)),
);
adminEcommerceRouter.post(
  "/ecommerce/uploads/:uploadId/complete",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: uploadCompleteBody }),
    assertEcommerceCatalogUploadOnComplete,
    idempotent,
    asyncHandler(uploadController.complete),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/uploads/:uploadId",
  ...guarded(
    Permission.ECOMMERCE_READ,
    asyncHandler(async (req, res) => {
      await assertEcommerceCatalogUploadDownload(req);
      return uploadController.download(req, res);
    }),
  ),
);

adminEcommerceRouter.get(
  "/ecommerce/banners",
  ...guarded(Permission.ECOMMERCE_READ, validate({ query: cursorQuery }), asyncHandler(controller.listBanners)),
);
adminEcommerceRouter.post(
  "/ecommerce/banners",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceBannerCreateBody }),
    idempotent,
    asyncHandler(controller.createBanner),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/banners/:bannerId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getBanner)),
);
adminEcommerceRouter.patch(
  "/ecommerce/banners/:bannerId",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceBannerPatchBody }),
    asyncHandler(controller.patchBanner),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/banners/:bannerId/publish",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceVersionBody }),
    idempotent,
    asyncHandler(controller.publishBanner),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/banners/:bannerId/unpublish",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceVersionBody }),
    idempotent,
    asyncHandler(controller.unpublishBanner),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/banners/:bannerId/archive",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceVersionBody }),
    idempotent,
    asyncHandler(controller.archiveBanner),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/products",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listProducts)),
);
adminEcommerceRouter.post(
  "/ecommerce/products",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceProductCreateBody }),
    idempotent,
    asyncHandler(controller.createProduct),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/products/:productId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getProduct)),
);
adminEcommerceRouter.patch(
  "/ecommerce/products/:productId",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceProductPatchBody }),
    asyncHandler(controller.patchProduct),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/products/:productId/publish",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommercePublishProductBody }),
    idempotent,
    asyncHandler(controller.publishProduct),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/products/:productId/notifications/preview",
  ...guarded(
    Permission.ECOMMERCE_READ,
    validate({ body: ecommercePromotionPreviewBody }),
    asyncHandler(controller.previewProductPromotion),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/products/:productId/notifications",
  requirePermission(Permission.ECOMMERCE_WRITE, Permission.MESSAGE_SEND),
  validate({ body: ecommercePromotionSendBody }),
  idempotent,
  asyncHandler(controller.sendProductPromotion),
);
adminEcommerceRouter.post(
  "/ecommerce/categories/:categoryId/notifications/preview",
  ...guarded(
    Permission.ECOMMERCE_READ,
    validate({ body: ecommercePromotionPreviewBody }),
    asyncHandler(controller.previewCategoryPromotion),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/categories/:categoryId/notifications",
  requirePermission(Permission.ECOMMERCE_WRITE, Permission.MESSAGE_SEND),
  validate({ body: ecommercePromotionSendBody }),
  idempotent,
  asyncHandler(controller.sendCategoryPromotion),
);
adminEcommerceRouter.get(
  "/ecommerce/notifications",
  ...guarded(Permission.ECOMMERCE_READ, validate({ query: cursorQuery }), asyncHandler(controller.listEcommercePromotionCampaigns)),
);
adminEcommerceRouter.get(
  "/ecommerce/notifications/:campaignId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getEcommercePromotionCampaign)),
);
adminEcommerceRouter.post(
  "/ecommerce/products/:productId/archive",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceVersionBody }),
    idempotent,
    asyncHandler(controller.archiveProduct),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/products/:productId/price-preview",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.previewProductPrice)),
);
adminEcommerceRouter.post(
  "/ecommerce/gold-rates",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceGoldRateBody }),
    idempotent,
    asyncHandler(controller.setGoldRate),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/gold-rates/history",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.goldRateHistory)),
);
adminEcommerceRouter.get(
  "/ecommerce/gold-rates/current",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.goldRatesCurrent)),
);
adminEcommerceRouter.post(
  "/ecommerce/silver-rates",
  ...guarded(Permission.ECOMMERCE_WRITE, validate({ body: ecommerceSilverRateBody }), idempotent, asyncHandler(controller.setSilverRate)),
);
adminEcommerceRouter.get(
  "/ecommerce/silver-rates/history",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.silverRateHistory)),
);
adminEcommerceRouter.get(
  "/ecommerce/silver-rates/current",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.silverRatesCurrent)),
);
// Follow the AKGSMA board or Nebula city rates for store rates.
adminEcommerceRouter.get(
  "/ecommerce/gold-rates/auto",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(autoRates.getAutoRates)),
);
adminEcommerceRouter.put(
  "/ecommerce/gold-rates/auto",
  ...guarded(Permission.ECOMMERCE_WRITE, validate({ body: autoRatesEcommerceBody }), idempotent, asyncHandler(autoRates.putAutoRates("ecommerce"))),
);
adminEcommerceRouter.get(
  "/ecommerce/tax-settings",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.taxSettings)),
);
adminEcommerceRouter.put(
  "/ecommerce/tax-settings",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceTaxSettingsBody }),
    asyncHandler(controller.putTaxSettings),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/inventory",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listInventory)),
);
adminEcommerceRouter.get(
  "/ecommerce/inventory/:productId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getInventoryProduct)),
);
adminEcommerceRouter.patch(
  "/ecommerce/inventory/:productId",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceInventoryPatchBody }),
    asyncHandler(controller.patchInventoryProduct),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/inventory/:productId/adjust",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceInventoryAdjustBody }),
    idempotent,
    asyncHandler(controller.adjustInventoryProduct),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/fulfilment-settings",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getFulfilmentSettings)),
);
adminEcommerceRouter.put(
  "/ecommerce/fulfilment-settings",
  ...guarded(
    Permission.ECOMMERCE_WRITE,
    validate({ body: ecommerceFulfilmentSettingsPutBody }),
    asyncHandler(controller.putFulfilmentSettings),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/payment-exceptions",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listPaymentExceptions)),
);
adminEcommerceRouter.get(
  "/ecommerce/summary",
  requirePermission(Permission.ECOMMERCE_READ, Permission.REPORT_READ),
  validate({ query: ecommerceSummaryQuery }),
  asyncHandler(controller.getEcommerceWorkspaceSummary),
);
adminEcommerceRouter.get(
  "/ecommerce/reports/:reportKey",
  requirePermission(Permission.ECOMMERCE_READ, Permission.REPORT_READ),
  validate({ params: ecommerceReportKeyParam, query: cursorQuery }),
  asyncHandler(controller.ecommerceReport),
);
adminEcommerceRouter.post(
  "/ecommerce/reports/:reportKey/export",
  requirePermission(Permission.ECOMMERCE_READ, Permission.REPORT_EXPORT),
  validate({ params: ecommerceReportKeyParam, body: reportExportAliasBody }),
  idempotent,
  asyncHandler(async (req, res) => {
      req.body = {
        type: req.params.reportKey,
        filters: req.body.filters ?? {},
        format: req.body.format ?? "CSV",
      };
      const { createExport } = await import("../controllers/analytics.controller.js");
      return createExport(req, res);
    }),
);
adminEcommerceRouter.get(
  "/ecommerce/orders",
  ...guarded(
    Permission.ECOMMERCE_READ,
    validate({ query: ecommerceAdminOrdersListQuery }),
    asyncHandler(controller.listOrders),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/returns",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listOrderReturns)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getOrder)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/invoice.pdf",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.adminOrderInvoicePdf)),
);
adminEcommerceRouter.get(
  "/ecommerce/cancellation-requests",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listCancellationRequests)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/cancellation",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getOrderCancellation)),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/cancellation/decision",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCancellationDecisionBody }),
    asyncHandler(controller.decideOrderCancellation),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/cancellation/initiate",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    idempotent,
    validate({ body: ecommerceAdminInitiateCancellationBody }),
    asyncHandler(controller.adminInitiateOrderCancellation),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/scheme/release-backing",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    idempotent,
    validate({ body: ecommerceAdminInitiateCancellationBody }),
    asyncHandler(controller.adminReleaseInvalidSchemeBacking),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/cancellation/cod-manual-refund",
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    idempotent,
    validate({ body: ecommerceCodCancellationManualRefundBody }),
    asyncHandler(controller.recordOrderCodCancellationManualRefund),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/payment-attempts",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listOrderPaymentAttempts)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/payment-attempt-events",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listOrderPaymentAttemptEvents)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/payment-exception-refund",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getOrderPaymentExceptionRefund)),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/payment-exception-refund/initiate",
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    asyncHandler(controller.initiateOrderPaymentExceptionRefund),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/payment-exception-refund/record-manual",
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    validate({ body: ecommercePaymentExceptionRefundManualBody }),
    asyncHandler(controller.recordOrderPaymentExceptionRefundManual),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/fulfilment-transition",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceOrderFulfilmentTransitionBody }),
    asyncHandler(controller.transitionOrderFulfilment),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/ship",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceShipOrderBody }),
    idempotent,
    asyncHandler(controller.shipOrder),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/confirm-delivery",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceConfirmOrderDeliveryBody }),
    idempotent,
    asyncHandler(controller.confirmOrderDelivery),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/ready-for-pickup",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceReadyForPickupBody }),
    idempotent,
    asyncHandler(controller.markOrderReadyForPickup),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/confirm-pickup-collection",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceConfirmPickupCollectionBody }),
    idempotent,
    asyncHandler(controller.confirmPickupCollection),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/staff-handover-challenge/reveal",
  ...guarded(Permission.ECOMMERCE_FULFILMENT_OPERATE, asyncHandler(controller.revealStaffHandoverChallenge)),
);
adminEcommerceRouter.patch(
  "/ecommerce/orders/:orderId/delivery-tracking",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceOrderDeliveryTrackingPatchBody }),
    asyncHandler(controller.patchOrderDeliveryTracking),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/return-requests",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listReturnRequests)),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/decision",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceReturnDecisionBody }),
    asyncHandler(controller.decideReturnRequest),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/received",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceReturnReceivedBody }),
    asyncHandler(controller.recordReturnReceived),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/inspection",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceReturnInspectionBody }),
    asyncHandler(controller.recordReturnInspection),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/resolve",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceReturnResolveBody }),
    asyncHandler(controller.resolveReturnRequest),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/refund-case",
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    validate({ body: ecommerceReturnRefundCaseBody }),
    asyncHandler(controller.createReturnRefundCase),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/return-requests/:returnRequestId/record-manual-refund",
  idempotent,
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    validate({ body: ecommerceReturnManualRefundBody }),
    asyncHandler(controller.recordReturnManualRefund),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/cod/accept",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCodOrderActionBody }),
    asyncHandler(controller.acceptCodOrder),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/cod/reject",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCodOrderActionBody }),
    asyncHandler(controller.rejectCodOrder),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/courier-cod/confirm-collection",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCourierCodCollectionBody }),
    idempotent,
    asyncHandler(controller.confirmCourierCodCollection),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/courier-cod/summary",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getCourierCodSummary)),
);
adminEcommerceRouter.get(
  "/ecommerce/courier-cod/orders",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listCourierCodOrders)),
);
adminEcommerceRouter.post(
  "/ecommerce/courier-cod/remittance-batches",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCodRemittanceBatchCreateBody }),
    idempotent,
    asyncHandler(controller.createCodRemittanceBatch),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/courier-cod/remittance-batches",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listCodRemittanceBatches)),
);
adminEcommerceRouter.get(
  "/ecommerce/courier-cod/remittance-batches/:batchId",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getCodRemittanceBatch)),
);
adminEcommerceRouter.post(
  "/ecommerce/courier-cod/remittance-batches/:batchId/orders/:orderId/lines",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCodRemittanceLineBody }),
    idempotent,
    asyncHandler(controller.addOrderToCodRemittanceBatch),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/courier-cod/remittance-batches/:batchId/reconcile",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceCodRemittanceReconcileBody }),
    idempotent,
    asyncHandler(controller.reconcileCodRemittanceBatch),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/courier-cod/record-money-received",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceRecordCourierMoneyReceivedBody }),
    idempotent,
    asyncHandler(controller.recordCourierMoneyReceived),
  ),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/events",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.listOrderEvents)),
);
adminEcommerceRouter.get(
  "/ecommerce/orders/:orderId/payment-attempts/:paymentAttemptId/provider-status",
  ...guarded(Permission.ECOMMERCE_READ, asyncHandler(controller.getOrderPaymentAttemptProviderStatus)),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/payment-attempts/:paymentAttemptId/reconcile-retry",
  ...guarded(
    Permission.ECOMMERCE_PAYMENT_OPERATE,
    validate({ body: ecommercePaymentReconcileRetryBody }),
    asyncHandler(controller.retryOrderPaymentAttemptReconcile),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/payment-attempts/:paymentAttemptId/operational-ack",
  ...guarded(
    Permission.ECOMMERCE_PAYMENT_OPERATE,
    validate({ body: ecommercePaymentOperationalAckBody }),
    asyncHandler(controller.acknowledgeOrderPaymentAttemptOperational),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/pickup-code",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceVersionBody }),
    asyncHandler(controller.issuePickupCode),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/orders/:orderId/delivery-handover",
  ...guarded(
    Permission.ECOMMERCE_FULFILMENT_OPERATE,
    validate({ body: ecommerceDeliveryHandoverBody }),
    asyncHandler(controller.recordDeliveryHandover),
  ),
);

// ---- Advance ornament booking ----
adminEcommerceRouter.get(
  "/ecommerce/bookings",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, validate({ query: bookingAdminListQuery }), asyncHandler(bookingController.listBookings)),
);
adminEcommerceRouter.get(
  "/ecommerce/bookings/:bookingId",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, asyncHandler(bookingController.getBooking)),
);
adminEcommerceRouter.post(
  "/ecommerce/bookings/:bookingId/bill",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, idempotent, asyncHandler(bookingController.billBooking)),
);
adminEcommerceRouter.post(
  "/ecommerce/bookings/:bookingId/requote",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, validate({ body: bookingRequoteBody }), idempotent, asyncHandler(bookingController.requoteBooking)),
);
adminEcommerceRouter.post(
  "/ecommerce/bookings/:bookingId/cancel",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, validate({ body: bookingStaffCancelBody }), idempotent, asyncHandler(bookingController.staffCancelBooking)),
);
adminEcommerceRouter.post(
  "/ecommerce/bookings/:bookingId/refunds/:refundId/manual",
  ...guarded(
    Permission.ECOMMERCE_REFUND_OPERATE,
    validate({ body: bookingManualRefundBody }),
    idempotent,
    asyncHandler(bookingController.recordBookingManualRefund),
  ),
);
adminEcommerceRouter.post(
  "/ecommerce/bookings/:bookingId/refunds/:refundId/retry",
  ...guarded(Permission.ECOMMERCE_REFUND_OPERATE, idempotent, asyncHandler(bookingController.retryBookingRefund)),
);
adminEcommerceRouter.get(
  "/ecommerce/booking-policies",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, asyncHandler(bookingController.listBookingPolicies)),
);
adminEcommerceRouter.get(
  "/ecommerce/booking-policy-assignments",
  ...guarded(Permission.ECOMMERCE_BOOKING_OPERATE, asyncHandler(bookingController.listBookingPolicyAssignments)),
);
adminEcommerceRouter.post(
  "/ecommerce/booking-policies",
  ...guarded(Permission.ECOMMERCE_BOOKING_POLICY_PUBLISH, validate({ body: bookingPolicyDraftBody }), idempotent, asyncHandler(bookingController.createBookingPolicyDraft)),
);
adminEcommerceRouter.post(
  "/ecommerce/booking-policies/:policyVersionId/publish",
  ...guarded(Permission.ECOMMERCE_BOOKING_POLICY_PUBLISH, idempotent, asyncHandler(bookingController.publishBookingPolicy)),
);
adminEcommerceRouter.put(
  "/ecommerce/booking-policy-assignments",
  ...guarded(Permission.ECOMMERCE_BOOKING_POLICY_PUBLISH, validate({ body: bookingPolicyAssignmentBody }), idempotent, asyncHandler(bookingController.setBookingPolicyAssignment)),
);
