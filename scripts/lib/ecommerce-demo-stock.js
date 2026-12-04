/**
 * Demo shop stock — cloned Wavoo catalog often has quantity 1 (or 0), which blocks
 * multi-qty checkout and looks "sold out" when reservations linger.
 */
import { EcommerceStockPolicy, EcommerceProductStatus } from "../../src/constants/enums.js";
import { createId } from "../../src/lib/ids.js";
import { sumActiveReservations } from "../../src/lib/ecommerce-inventory.js";
import {
  EcommerceInventory,
  EcommerceProduct,
  EcommerceStockReservation,
} from "../../src/models/index.js";

export const DEMO_ECOMMERCE_QUANTITY_ON_HAND = 25;

/**
 * @param {string} tenantId
 * @param {{ quantityOnHand?: number; releaseQuoteReservations?: boolean }} [opts]
 */
export async function applyDemoStockToTenant(tenantId, opts = {}) {
  const quantityOnHand = opts.quantityOnHand ?? DEMO_ECOMMERCE_QUANTITY_ON_HAND;
  const releaseQuoteReservations = opts.releaseQuoteReservations !== false;

  const products = await EcommerceProduct.find({
    tenantId,
    status: EcommerceProductStatus.PUBLISHED,
  })
    .select("_id")
    .lean();

  let updated = 0;
  let created = 0;
  let reservationsReleased = 0;

  if (releaseQuoteReservations) {
    const res = await EcommerceStockReservation.updateMany(
      {
        tenantId,
        releasedAt: null,
        $or: [{ bookingId: null }, { bookingId: "" }, { bookingId: { $exists: false } }],
      },
      { $set: { releasedAt: new Date() }, $inc: { version: 1 } },
    );
    reservationsReleased = res.modifiedCount ?? 0;
  }

  for (const product of products) {
    const reserved = await sumActiveReservations(tenantId, product._id);
    const targetOnHand = Math.max(quantityOnHand, reserved + 1);

    let row = await EcommerceInventory.findOne({ tenantId, productId: product._id });
    if (!row) {
      await EcommerceInventory.create({
        _id: createId("einv"),
        tenantId,
        productId: product._id,
        stockPolicy: EcommerceStockPolicy.QUANTITY_TRACKED,
        quantityOnHand: targetOnHand,
        reservedQuantity: 0,
        version: 1,
      });
      created += 1;
      continue;
    }

    const policy = row.stockPolicy ?? EcommerceStockPolicy.MADE_TO_ORDER;
    const needsPolicy = policy !== EcommerceStockPolicy.QUANTITY_TRACKED;
    const needsQty = (row.quantityOnHand ?? 0) < targetOnHand;

    if (needsPolicy || needsQty) {
      row.stockPolicy = EcommerceStockPolicy.QUANTITY_TRACKED;
      row.quantityOnHand = targetOnHand;
      row.version = (row.version ?? 1) + 1;
      await row.save();
      updated += 1;
    }
  }

  return {
    products: products.length,
    inventoryUpdated: updated,
    inventoryCreated: created,
    reservationsReleased,
    quantityOnHand,
  };
}