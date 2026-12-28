import { z } from "zod";
import * as E from "../constants/enums.js";
import { cursorQuery } from "./common.validators.js";

const enumSchema = (enumeration) => z.enum(Object.values(enumeration));

const makingChargeBody = z
  .object({
    fixedPaise: z.number().int().min(0).optional(),
    perGramPaise: z.number().int().min(0).optional(),
    percentBps: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .optional();

const clearableScheduleIso = z.union([z.string().datetime(), z.null()]).optional();

const offerBody = z
  .object({
    type: enumSchema(E.EcommerceOfferType),
    valuePaise: z.number().int().min(0).optional(),
    percentBps: z.number().int().min(0).max(10_000).optional(),
    startsAt: clearableScheduleIso,
    endsAt: clearableScheduleIso,
  })
  .strict()
  .optional()
  .nullable();

const fixedPricingBody = z
  .object({
    basePricePaise: z.number().int().min(0),
    salePricePaise: z.union([z.number().int().min(0), z.null()]).optional(),
    saleStartsAt: clearableScheduleIso,
    saleEndsAt: clearableScheduleIso,
  })
  .strict()
  .optional();

const stoneLineBody = z.object({
  name: z.string().trim().max(120).optional(),
  chargePaise: z.number().int().min(0),
});

export const ecommerceCategoryCreateBody = z
  .object({
    name: z.string().trim().min(1).max(160),
    slug: z.string().trim().max(120).optional(),
    description: z.string().max(4000).optional(),
    imageUploadId: z.string().optional(),
    schemePurchaseAllowed: z.boolean().optional(),
    displayOrder: z.number().int().optional(),
    active: z.boolean().optional(),
  })
  .strict();

export const ecommerceCategoryPatchBody = ecommerceCategoryCreateBody.partial().extend({
  expectedVersion: z.number().int().positive(),
});

export const ecommerceProductCreateBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    slug: z.string().trim().max(120).optional(),
    sku: z.string().trim().max(64).optional(),
    description: z.string().max(8000).optional(),
    categoryId: z.string().optional().nullable(),
    schemePurchasePolicy: z.enum(["INHERIT", "ALLOW", "DISALLOW"]).optional(),
    imageUploadIds: z.array(z.string()).max(12).optional(),
    featured: z.boolean().optional(),
    purity: enumSchema(E.EcommerceGoldPurity).optional(),
    silverPurity: enumSchema(E.EcommerceSilverPurity).optional(),
    silverWeightMg: z.number().int().min(0).optional(),
    goldWeightMg: z.number().int().min(0).optional(),
    makingChargeMode: enumSchema(E.EcommerceMakingChargeMode).optional(),
    makingCharge: makingChargeBody,
    stones: z.array(stoneLineBody).max(20).optional(),
    stoneChargePaise: z.number().int().min(0).optional(),
    otherChargesPaise: z.number().int().min(0).optional(),
    priceMode: enumSchema(E.EcommercePriceMode),
    fixedPricing: fixedPricingBody,
    offer: offerBody,
    taxClassification: z.string().trim().max(64).optional(),
  })
  .strict();

const ecommercePromotionAudienceFields = {
  audience: z.enum(["ALL_DEVICES", "BRANCH", "CUSTOMERS"]).optional(),
  branchId: z.string().trim().min(1).optional(),
  customerIds: z.array(z.string().trim().min(1)).max(500).optional(),
};

export const ecommercePromotionNotificationIntentBody = z
  .object({
    enabled: z.boolean(),
    kind: z.enum(["NEW_ARRIVAL", "OFFER"]).optional(),
    title: z.string().trim().min(2).max(120).optional(),
    body: z.string().trim().min(2).max(500).optional(),
    ...ecommercePromotionAudienceFields,
  })
  .strict();

export const ecommercePromotionPreviewBody = z
  .object({
    title: z.string().trim().min(2).max(120).optional(),
    body: z.string().trim().min(2).max(500).optional(),
    ...ecommercePromotionAudienceFields,
  })
  .strict();

export const ecommercePromotionSendBody = z
  .object({
    title: z.string().trim().min(2).max(120).optional(),
    body: z.string().trim().min(2).max(500).optional(),
    ...ecommercePromotionAudienceFields,
  })
  .strict();

export const ecommerceProductPatchBody = ecommerceProductCreateBody.partial().extend({
  expectedVersion: z.number().int().positive(),
  status: enumSchema(E.EcommerceProductStatus).optional(),
  notification: ecommercePromotionNotificationIntentBody.optional(),
});

export const ecommerceVersionBody = z
  .object({
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const ecommercePublishProductBody = ecommerceVersionBody.extend({
  notification: ecommercePromotionNotificationIntentBody.optional(),
});

export const ecommerceBannerCreateBody = z
  .object({
    title: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(200).optional(),
    imageUploadId: z.union([z.string().trim().min(1), z.null()]).optional(),
    placement: enumSchema(E.EcommerceBannerPlacement),
    displayOrder: z.number().int().optional(),
    destinationType: enumSchema(E.EcommerceBannerDestination).optional(),
    targetCategoryId: z.string().optional().nullable(),
    targetProductId: z.string().optional().nullable(),
    startsAt: z.string().datetime().optional().nullable(),
    endsAt: z.string().datetime().optional().nullable(),
  })
  .strict();

export const ecommerceBannerPatchBody = ecommerceBannerCreateBody.partial().extend({
  expectedVersion: z.number().int().positive(),
});

const storefrontRateBody = (purities) => z
  .object({
    purity: enumSchema(purities),
    ratePerGramPaise: z.number().int().min(1),
    effectiveTiming: z.enum(["NOW", "SCHEDULED"]).optional(),
    effectiveAt: z.string().datetime().optional(),
    notification: z
      .object({
        enabled: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const timing = value.effectiveTiming ?? (value.effectiveAt ? "SCHEDULED" : "NOW");
    if (timing === "SCHEDULED" && !value.effectiveAt) {
      ctx.addIssue({
        code: "custom",
        message: "effectiveAt is required when effectiveTiming is SCHEDULED.",
        path: ["effectiveAt"],
      });
    }
    if (timing === "NOW" && value.effectiveAt) {
      ctx.addIssue({
        code: "custom",
        message: "Do not send effectiveAt when effectiveTiming is NOW.",
        path: ["effectiveAt"],
      });
    }
  });

export const ecommerceGoldRateBody = storefrontRateBody(E.EcommerceGoldPurity);
export const ecommerceSilverRateBody = storefrontRateBody(E.EcommerceSilverPurity);

const taxRateLine = z.object({
  code: z.string().trim().min(1).max(32),
  label: z.string().trim().max(120).optional(),
  rateBps: z.number().int().min(0).max(10_000),
  active: z.boolean().optional(),
});

const hsnSacMappingLine = z
  .object({
    classification: z.string().trim().min(1).max(64),
    hsnSacCode: z.string().trim().min(4).max(8),
    hsnSacType: enumSchema(E.EcommerceHsnSacType),
  })
  .strict();

export const ecommerceTaxSettingsBody = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    defaultClassification: z.string().trim().max(64).optional().nullable(),
    rates: z.array(taxRateLine).max(20),
    hsnSacMappings: z.array(hsnSacMappingLine).max(40).optional(),
  })
  .strict();

export const ecommerceAddressCreateBody = z
  .object({
    label: z.string().trim().max(80).optional(),
    recipientName: z.string().trim().max(120).optional(),
    mobile: z.string().trim().max(16).optional(),
    line1: z.string().trim().min(2).max(200),
    line2: z.string().trim().max(200).optional(),
    city: z.string().trim().min(2).max(80),
    state: z.string().trim().min(2).max(80),
    pincode: z.string().trim().min(4).max(12),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const ecommerceAddressPatchBody = ecommerceAddressCreateBody
  .partial()
  .extend({ expectedVersion: z.number().int().min(0).optional() })
  .strict();

export const ecommerceCartPutBody = z
  .object({
    expectedVersion: z.number().int().min(0).optional(),
    lines: z
      .array(
        z.object({
          productId: z.string().trim().min(4).max(80),
          quantity: z.number().int().min(1).max(99),
        }),
      )
      .max(50),
  })
  .strict();

const checkoutTaxComponentLine = z
  .object({
    componentKey: z.string().trim().min(1).max(32),
    label: z.string().trim().min(1).max(120),
    rateBps: z.number().int().min(0).max(10_000),
  })
  .strict();

export const ecommerceInventoryPatchBody = z
  .object({
    expectedVersion: z.number().int().min(0).optional(),
    stockPolicy: enumSchema(E.EcommerceStockPolicy),
    quantityOnHand: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export const ecommerceInventoryAdjustBody = z
  .object({
    expectedVersion: z.number().int().min(0),
    deltaQuantity: z.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, {
      message: "deltaQuantity must be non-zero",
    }),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

const checkoutTaxComponentRule = z
  .object({
    supplyCase: enumSchema(E.EcommerceTaxSupplyCase),
    componentLines: z.array(checkoutTaxComponentLine).max(20),
  })
  .strict();

export const ecommerceFulfilmentSettingsPutBody = z
  .object({
    expectedVersion: z.number().int().min(0),
    pickupEnabled: z.boolean().optional(),
    pickupBranchIds: z.array(z.string().trim().min(4).max(80)).max(50).optional(),
    deliveryEnabled: z.boolean().optional(),
    deliveryChargePaise: z.number().int().min(0).max(10_000_000).optional(),
    serviceablePincodes: z.array(z.string().trim().min(4).max(12)).max(5000).optional(),
    maxCartLines: z.number().int().min(1).max(100).optional(),
    maxQuantityPerLine: z.number().int().min(1).max(99).optional(),
    pendingPaymentWindowMinutes: z.number().int().min(5).max(120).optional(),
    schemeCheckoutEnabled: z.boolean().optional(),
    codEnabled: z.boolean().optional(),
    codPincodes: z.array(z.string().trim().min(4).max(12)).max(5000).optional(),
    codAcceptanceWindowMinutes: z.number().int().min(30).max(2880).optional(),
    requireCourierTrackingForShipped: z.boolean().optional(),
    storePolicies: z
      .object({
        version: z.number().int().min(0).optional(),
        publishedAt: z.string().datetime().optional(),
        shippingPolicyText: z.string().trim().max(8000).optional(),
        shippingPolicyApprovedAt: z.string().datetime().optional(),
        returnsPolicyText: z.string().trim().max(8000).optional(),
        returnsPolicyApprovedAt: z.string().datetime().optional(),
        cancellationPolicyText: z.string().trim().max(8000).optional(),
        cancellationPolicyApprovedAt: z.string().datetime().optional(),
        refundContactPolicyText: z.string().trim().max(4000).optional(),
        refundContactPolicyApprovedAt: z.string().datetime().optional(),
        returnEligibilityDays: z.number().int().min(0).max(365).optional(),
        returnExcludedCategoryIds: z.array(z.string().trim().min(4).max(80)).max(200).optional(),
      })
      .optional(),
    checkoutTaxConfig: z
      .object({
        presentation: enumSchema(E.EcommerceCheckoutTaxPresentation).optional(),
        sellerLegalName: z.string().trim().max(200).optional(),
        sellerGstin: z.string().trim().max(15).optional(),
        registeredState: z.string().trim().max(80).optional(),
        defaultPlaceOfSupplyState: z.string().trim().max(80).optional(),
        defaultItemTaxClassification: z.string().trim().max(64).optional(),
        accountantSignOffReference: z.string().trim().max(120).optional(),
        accountantApprovedAt: z.string().datetime().optional(),
        componentLines: z.array(checkoutTaxComponentLine).max(20).optional(),
        componentRules: z.array(checkoutTaxComponentRule).max(10).optional(),
        supportedDestinationStates: z.array(z.string().trim().min(2).max(80)).max(40).optional(),
        deliveryAllPincodes: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ecommerceQuoteCreateBody = z
  .object({
    fulfilmentMode: enumSchema(E.EcommerceFulfilmentMode),
    pickupBranchId: z.string().trim().min(4).max(80).optional(),
    pincode: z.string().trim().min(4).max(12).optional(),
    addressId: z.string().trim().min(4).max(80).optional(),
    paymentMethod: enumSchema(E.EcommercePaymentMethod).optional(),
  })
  .strict();

export const ecommerceCodOrderActionBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const ecommerceCourierCodCollectionBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    reference: z.string().trim().min(2).max(160),
    evidenceNote: z.string().trim().max(500).optional(),
    providerId: z.string().trim().min(1).max(64).optional(),
    trackingReference: z.string().trim().max(120).optional(),
  })
  .strict();

export const ecommerceCodRemittanceBatchCreateBody = z
  .object({
    providerId: z.string().trim().min(1).max(64).optional(),
    statementReference: z.string().trim().min(2).max(160),
  })
  .strict();

export const ecommerceCodRemittanceLineBody = z
  .object({
    grossPaise: z.number().int().min(1),
    feePaise: z.number().int().min(0).optional(),
  })
  .strict();

export const ecommerceCodRemittanceReconcileBody = z
  .object({
    bankCreditReference: z.string().trim().min(2).max(160),
    bankCreditPaise: z.number().int().min(0),
    bankCreditedAt: z.string().datetime().optional(),
  })
  .strict();

export const ecommerceRecordCourierMoneyReceivedBody = z
  .object({
    orderIds: z.array(z.string().trim().min(1).max(80)).min(1).max(100),
    bankCreditReference: z.string().trim().min(2).max(160),
    bankCreditRupees: z.union([z.number(), z.string()]),
    totalCourierFeeRupees: z.union([z.number(), z.string()]).optional(),
    bankCreditedAt: z.string().datetime().optional(),
    statementReference: z.string().trim().min(2).max(160).optional(),
    providerId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const ecommerceOrderCreateBody = z
  .object({
    schemePurchase: z.object({
      schemeId: z.string().min(4).max(80),
      basis: z.enum(["CASH_VALUE", "GOLD_WEIGHT"]),
      applied: z.number().int().positive().safe(),
      topUpPaise: z.number().int().nonnegative().safe(),
      makingChargeWaivedPaise: z.number().int().nonnegative().safe(),
    }).strict().optional(),
    quoteId: z.string().trim().min(4).max(80),
  })
  .strict();

export const ecommercePaymentIntentBody = z
  .object({
    redirectUrl: z.string().url(),
  })
  .strict();

export const ecommerceTestHarnessPaymentBody = z
  .object({
    outcome: z.enum(["COMPLETED", "FAILED"]).optional(),
    paymentAttemptId: z.string().trim().min(4).max(80).optional(),
  })
  .strict();

export const ecommerceOrderFulfilmentTransitionBody = z
  .object({
    targetStatus: enumSchema(E.EcommerceOrderStatus),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ecommerceCancellationReasonBody = z
  .object({
    reason: z.string().trim().min(8).max(2000).optional(),
  })
  .strict();

export const ecommerceCancellationDecisionBody = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    decisionReason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().nonnegative(),
    stockDisposition: enumSchema(E.EcommerceCancellationStockDisposition).optional(),
  })
  .strict();

export const ecommerceAdminInitiateCancellationBody = z
  .object({
    reason: z.string().trim().min(8).max(2000),
    expectedVersion: z.number().int().nonnegative(),
    stockDisposition: enumSchema(E.EcommerceCancellationStockDisposition).optional(),
  })
  .strict();

export const ecommerceCodCancellationManualRefundBody = z
  .object({
    amountPaise: z.number().int().min(1),
    recipient: z.string().trim().min(2).max(200),
    method: z.string().trim().min(2).max(64),
    reference: z.string().trim().min(2).max(120),
    proofNote: z.string().trim().min(8).max(500),
  })
  .strict();

export const ecommercePaymentExceptionRefundManualBody = z
  .object({
    refundId: z.string().trim().min(1).optional(),
    providerRefundReference: z.string().trim().min(4).max(120),
    reason: z.string().trim().min(8).max(500),
    evidenceNote: z.string().trim().min(8).max(2000),
  })
  .strict();

export const ecommercePaymentReconcileRetryBody = z
  .object({
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

export const ecommercePaymentOperationalAckBody = z
  .object({
    resolution: z.enum(["CONTINUE_AWAITING", "ESCALATE_REVIEW"]),
    reason: z.string().trim().min(8).max(500),
    evidenceNote: z.string().trim().min(8).max(2000),
  })
  .strict();

export const ecommerceOrderDeliveryTrackingPatchBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    carrierName: z.string().trim().max(120).optional(),
    trackingNumber: z.string().trim().max(80).optional(),
    trackingUrl: z.string().trim().max(500).optional(),
    dispatchedAt: z.string().datetime().optional(),
    deliveredAt: z.string().datetime().optional(),
  })
  .strict();

export const ecommerceReturnRequestCreateBody = z
  .object({
    items: z.array(z.object({
      productId: z.string().trim().min(1).max(80), quantity: z.number().int().positive().max(99),
    }).strict()).min(1).max(100).optional(),
    reason: z.string().trim().min(8).max(2000),
    kind: enumSchema(E.EcommerceOrderReturnKind).optional(),
    evidenceNote: z.string().trim().max(1000).optional(),
  })
  .strict();

export const ecommerceReturnDecisionBody = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    decisionReason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ecommerceReturnReceivedBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    receiptNote: z.string().trim().max(2000).optional(),
  })
  .strict();

export const ecommerceReturnInspectionBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    inspectionNote: z.string().trim().min(4).max(2000),
    inspectionOutcome: enumSchema(E.EcommerceOrderReturnInspectionOutcome),
    confirmRestockInventory: z.boolean().optional(),
  })
  .strict();

export const ecommerceReturnRefundCaseBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ecommerceReturnManualRefundBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    amountPaise: z.number().int().min(1),
    recipient: z.string().trim().min(2).max(200),
    method: z.string().trim().min(2).max(64),
    reference: z.string().trim().min(2).max(120),
    proofNote: z.string().trim().min(8).max(500),
  })
  .strict();

export const ecommerceReturnResolveBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    resolutionNote: z.string().trim().min(8).max(2000),
    replacementOrderId: z.string().trim().min(4).max(80).optional(),
    manualSettlementNote: z.string().trim().max(2000).optional(),
  })
  .strict();

export const ecommerceAdminOrdersListQuery = cursorQuery.extend({
  status: z.string().trim().max(40).optional(),
  paymentMethod: z.string().trim().max(16).optional(),
  fulfilmentMode: z.string().trim().max(32).optional(),
  createdFrom: z.string().trim().max(32).optional(),
  createdTo: z.string().trim().max(32).optional(),
  paymentException: z.enum(["true", "false"]).optional(),
  needsAction: z.enum(["true"]).optional(),
  codPendingAcceptance: z.enum(["true"]).optional(),
  cancellationPending: z.enum(["true"]).optional(),
  returnPending: z.enum(["true"]).optional(),
  collected: z.enum(["true", "false"]).optional(),
});

export const ecommerceSummaryQuery = z
  .object({
    from: z.string().trim().max(32).optional(),
    to: z.string().trim().max(32).optional(),
    period: z.string().trim().max(32).optional(),
  })
  .passthrough();

export const ecommercePickupConfirmBody = z
  .object({
    code: z.string().trim().regex(/^\d{6}$/).optional(),
    staffHandoverChallengeCode: z.string().trim().regex(/^\d{6}$/).optional(),
    recipientName: z.string().trim().min(2).max(120).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const hasCustomer = Boolean(body.code);
    const hasLegacy = Boolean(body.staffHandoverChallengeCode);
    if (hasCustomer === hasLegacy) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide the customer pickup code or the legacy staff challenge code, not both.",
        path: ["code"],
      });
    }
  });

export const ecommerceDeliveryHandoverBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    proofReference: z.string().trim().min(4).max(160),
    recipientName: z.string().trim().min(2).max(120),
  })
  .strict();

export const ecommerceShipOrderBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    carrierName: z.string().trim().max(120).optional(),
    trackingNumber: z.string().trim().max(80).optional(),
    trackingUrl: z.string().trim().max(500).optional(),
    dispatchedAt: z.string().datetime().optional(),
  })
  .strict();

export const ecommerceConfirmOrderDeliveryBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    proofReference: z.string().trim().min(4).max(160),
    recipientName: z.string().trim().min(2).max(120),
    courierCollectionReference: z.string().trim().min(2).max(160).optional(),
    courierCollectionEvidenceNote: z.string().trim().max(500).optional(),
  })
  .strict();

export const ecommerceReadyForPickupBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ecommerceConfirmPickupCollectionBody = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    pickupCode: z.string().trim().regex(/^\d{6}$/),
    staffHandoverConfirmed: z.literal(true),
    recipientName: z.string().trim().min(2).max(120),
  })
  .strict();

export const ecommerceReportKeyParam = z.object({
  reportKey: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .transform((value) => value.toUpperCase().replace(/-/g, "_"))
    .pipe(
      z.enum([
        "ECOMMERCE_SALES",
        "ECOMMERCE_ORDERS_FULFILMENT",
        "ECOMMERCE_PRODUCTS",
      ]),
    ),
});

/* Store orders placed by staff for a customer at the counter. */
export const ecommerceCounterQuoteBody = z
  .object({
    lines: z
      .array(
        z
          .object({
            productId: z.string().trim().min(1).max(80),
            quantity: z.number().int().min(1).max(99),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    fulfilmentMode: z.enum(["BRANCH_PICKUP", "DELIVERY"]),
    pickupBranchId: z.string().trim().min(1).max(80).optional(),
    addressId: z.string().trim().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.fulfilmentMode === "BRANCH_PICKUP" && !body.pickupBranchId) {
      ctx.addIssue({ code: "custom", path: ["pickupBranchId"], message: "Choose the pickup branch." });
    }
    if (body.fulfilmentMode === "DELIVERY" && !body.addressId) {
      ctx.addIssue({ code: "custom", path: ["addressId"], message: "Choose a delivery address." });
    }
  });

export const ecommerceCounterOrderBody = z
  .object({
    quoteId: z.string().trim().min(1).max(80),
    paymentMode: z.enum(["CASH", "UPI", "CARD"]),
    paymentReference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(500).optional(),
    customerConsent: z.literal(true),
  })
  .strict();

export const ecommerceSchemePurchasePreviewQuery = z.object({
  schemeId: z.string().trim().min(4).max(80),
  basis: z.enum(["CASH_VALUE", "GOLD_WEIGHT"]),
}).strict();

// ---- Advance ornament booking ----
const bookingId = z.string().trim().min(1).max(80);
const shortReason = z.string().trim().min(8).max(500);

export const bookingPreviewQuery = z.object({
  productId: bookingId,
  pickupBranchId: bookingId,
}).strict();

export const bookingAvailabilityQuery = z.object({
  productId: bookingId,
}).strict();

export const bookingCreateBody = z.object({
  productId: bookingId,
  pickupBranchId: bookingId,
  acceptedPolicyVersionId: bookingId,
  acceptedAdvancePaise: z.number().int().min(0),
  acceptedEstimateTotalPaise: z.number().int().min(0),
  acceptedRatePerGramPaise: z.number().int().min(0).nullable(),
}).strict();

export const bookingPaymentIntentBody = z.object({
  redirectUrl: z.string().trim().url().max(2000),
  clientPlatform: z.string().trim().max(40).optional(),
  checkoutChannel: z.string().trim().max(40).optional(),
}).strict();

export const bookingCustomerCancelBody = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict();

export const bookingStaffCancelBody = z.object({
  reason: shortReason,
  waiveFee: z.boolean().default(false),
}).strict();

export const bookingRequoteBody = z.object({ reason: shortReason }).strict();

export const bookingAdminListQuery = cursorQuery.extend({
  status: z.enum(Object.values(E.EcommerceBookingStatus)).optional(),
  refundStatus: z.enum(Object.values(E.EcommerceBookingRefundStatus)).optional(),
  pickupBranchId: bookingId.optional(),
  q: z.string().trim().max(80).optional(),
});

export const bookingManualRefundBody = z.object({
  providerRefundReference: z.string().trim().min(4).max(120),
  reason: shortReason,
  evidenceNote: shortReason,
}).strict();

export const bookingPolicyDraftBody = z.object({
  policyKey: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  advance: z.object({
    mode: z.enum(Object.values(E.EcommerceBookingAdvanceMode)),
    percentBps: z.number().int().min(1).max(10_000).optional(),
    fixedPaise: z.number().int().min(1).optional(),
    minPaise: z.number().int().min(0).optional(),
  }).strict(),
  rateRule: z.enum(Object.values(E.EcommerceBookingRateRule)),
  rateProtectionHours: z.number().int().min(0).max(24 * 30).default(0),
  advanceWindowMinutes: z.number().int().min(5).max(24 * 60).default(30),
  balanceWindowHours: z.number().int().min(1).max(24 * 90).default(72),
  eligiblePickupBranchIds: z.array(bookingId).max(200).default([]),
  reminderHoursBeforeDue: z.array(z.number().int().min(1).max(24 * 30)).max(5).default([]),
  cancellationFeeBps: z.number().int().min(0).max(10_000).default(0),
  terms: z.object({ text: z.string().max(20_000) }).strict().default({ text: "" }),
}).strict();

export const bookingPolicyAssignmentBody = z.object({
  scopeType: z.enum(Object.values(E.EcommerceBookingPolicyScope)),
  scopeId: bookingId,
  bookingEnabled: z.boolean(),
  policyVersionId: bookingId.nullable().optional(),
}).strict();
