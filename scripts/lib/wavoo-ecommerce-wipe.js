/** Deletes WAVOO online-store data only (keeps schemes, customers, plans). */
export async function wipeTenantEcommerceStore(tenantId) {
  const models = await import("../../src/models/index.js");
  const { UploadPurpose } = await import("../../src/constants/enums.js");

  const orderIds = (
    await models.EcommerceOrder.find({ tenantId }).select("_id").lean()
  ).map((r) => r._id);

  if (orderIds.length) {
    await models.EcommerceOrderEvent.deleteMany({ tenantId, orderId: { $in: orderIds } });
    if (models.EcommercePaymentAttemptEvent) {
      await models.EcommercePaymentAttemptEvent.deleteMany({
        tenantId,
        orderId: { $in: orderIds },
      });
    }
    await models.EcommercePaymentAttempt.deleteMany({ tenantId, orderId: { $in: orderIds } });
    await models.EcommercePaymentExceptionRefund.deleteMany({ tenantId, orderId: { $in: orderIds } });
    await models.EcommerceOrderCancellationRequest.deleteMany({ tenantId, orderId: { $in: orderIds } });
    await models.EcommerceOrderReturnRequest.deleteMany({ tenantId, orderId: { $in: orderIds } });
    await models.EcommerceStockReservation.deleteMany({ tenantId, orderId: { $in: orderIds } });
  }

  await models.EcommerceOrder.deleteMany({ tenantId });
  await models.EcommercePriceQuote.deleteMany({ tenantId });
  await models.EcommerceCart.deleteMany({ tenantId });
  await models.EcommerceCustomerAddress.deleteMany({ tenantId });
  await models.EcommerceBooking.deleteMany({ tenantId });
  await models.EcommerceSchemeReservation.deleteMany({ tenantId });
  await models.EcommercePromotionCampaign.deleteMany({ tenantId });
  await models.EcommerceInventoryAdjustment.deleteMany({ tenantId });
  await models.EcommerceCodRemittanceLine.deleteMany({ tenantId });
  await models.EcommerceCodRemittanceBatch.deleteMany({ tenantId });
  await models.EcommerceStockReservation.deleteMany({ tenantId });
  await models.EcommerceInventory.deleteMany({ tenantId });
  await models.EcommerceBanner.deleteMany({ tenantId });
  await models.EcommerceProduct.deleteMany({ tenantId });
  await models.EcommerceCategory.deleteMany({ tenantId });

  const ecommercePurposes = [
    UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
    UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
    UploadPurpose.ECOMMERCE_BANNER_IMAGE,
  ];
  await models.Upload.deleteMany({ tenantId, purpose: { $in: ecommercePurposes } });

  return { ordersRemoved: orderIds.length };
}