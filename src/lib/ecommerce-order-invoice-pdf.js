import { EcommerceProduct } from "../models/index.js";
import { computeComponentTaxPaise } from "./ecommerce-checkout-tax.js";
import { orderUsesCod } from "./ecommerce-cod.js";
import {
  collectPdf,
  createBrandedDoc,
  drawDocumentClose,
  drawDocumentHeader,
  drawInvoiceIntro,
  drawTable,
  drawTotals,
  finishDocument,
  formatDateTime,
  formatInr,
  loadDocumentBrand,
  loadUploadPng,
  sendPdf,
} from "./branded-document-pdf.js";

function safeFilename(orderNumber) {
  const base = String(orderNumber ?? "order-invoice").replace(/[^\w.-]+/g, "_");
  return base.endsWith(".pdf") ? base : `${base}.pdf`;
}

function addressLines(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return [];
  const a = snapshot;
  return [
    a.recipientName,
    a.mobile,
    a.line1,
    a.line2,
    [a.city, a.state, a.pincode].filter(Boolean).join(", "),
    a.country,
  ].filter((line) => line && String(line).trim());
}

function paymentStatusLabel(order) {
  if (orderUsesCod(order)) {
    if (order.courierCod?.collectionStatus === "CONFIRMED") {
      if (order.courierCod?.remittanceStatus === "BANK_RECONCILED") {
        return "COD reconciled";
      }
      return "COD collected";
    }
    return "Cash on delivery";
  }
  if (order.financialSnapshot?.schemePurchase && order.totalPaise === 0) return "Covered by scheme";
  if (order.paidAt) return "Confirmed";
  return String(order.status ?? "Confirmed");
}

async function linePresentation(tenantId, line) {
  const details = [];
  if (line.sku) details.push(`SKU: ${line.sku}`);
  const estimate = line.pricingSnapshot?.estimate;
  const soldMetal = estimate?.silver ?? estimate?.gold;
  if (soldMetal?.purity) details.push(`Purity: ${estimate.silver ? "Silver " : ""}${soldMetal.purity}`);
  if (soldMetal?.weightMg) details.push(`Weight: ${(soldMetal.weightMg / 1000).toFixed(3)} grams`);
  let image = null;
  if (tenantId && line.productId) {
    try {
      const product = await EcommerceProduct.findOne({ _id: line.productId, tenantId })
        .select("imageUploadIds sku purity goldWeightMg")
        .lean();
      if (!soldMetal && product?.purity) details.push(`Purity: ${product.purity}`);
      if (!soldMetal && product?.goldWeightMg) details.push(`Weight: ${(product.goldWeightMg / 1000).toFixed(3)} grams`);
      const uploadId = product?.imageUploadIds?.[0];
      image = await loadUploadPng(tenantId, uploadId, 160);
    } catch {
      image = null;
    }
  }
  return { details, image };
}

export async function renderEcommerceOrderInvoicePdfBuffer(ctx) {
  const { order, tenant, customer, seller } = ctx;
  const snap = order.financialSnapshot ?? {};
  const orderNumber = order.orderNumber ?? order._id;
  const invoiceDate = order.paidAt ?? order.createdAt;
  const sellerName =
    String(seller?.sellerLegalName ?? "").trim()
    || tenant?.branding?.displayName
    || tenant?.displayName
    || tenant?.name
    || "Seller";
  const sellerGstin = String(seller?.sellerGstin ?? tenant?.gstin ?? "").trim();
  const placeOfSupply =
    snap.placeOfSupplyState ?? snap.destinationState ?? seller?.defaultPlaceOfSupplyState ?? "—";

  const taxBreakdown = computeComponentTaxPaise(
    order.subtotalPaise ?? 0,
    snap.taxComponentLines ?? [],
  );
  if (snap.schemePurchase) {
    for (const tax of taxBreakdown.lines) {
      tax.taxPaise = (order.lines ?? []).reduce((sum, line) =>
        sum + (line.pricingSnapshot?.componentTax?.lines ?? [])
          .filter((entry) => entry.componentKey === tax.componentKey)
          .reduce((total, entry) => total + entry.taxPaise, 0), 0);
    }
  }

  const brand = await loadDocumentBrand(tenant, {
    name: sellerName,
    gstin: sellerGstin,
  });
  const header = {
    title: "Invoice",
    kicker: "Ecommerce tax invoice",
    documentNumber: orderNumber,
  };
  const doc = createBrandedDoc({ title: `Invoice ${orderNumber}` });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);

  const shipLines = addressLines(order.addressSnapshot);
  drawInvoiceIntro(doc, brand, {
    leftTitle: order.fulfilmentMode === "PICKUP" ? "Billing address" : "Shipping address",
    leftLines: shipLines.length
      ? shipLines
      : [
          customer?.name ?? "Customer",
          customer?.mobile,
          customer?.customerNumber ? `Customer no. ${customer.customerNumber}` : null,
        ],
    amountLabel: "Amount",
    amount: formatInr(order.financialSnapshot?.schemePurchase?.grossPaise ?? order.totalPaise ?? 0),
    meta: [
      ["Order Number", `#${orderNumber}`],
      ["Invoice Number", orderNumber],
      ["Order Date", formatDateTime(invoiceDate)],
      ["Status", paymentStatusLabel(order)],
      ["Place of supply", placeOfSupply],
    ],
  });

  const richRows = [];
  for (const line of order.lines ?? []) {
    const presentation = await linePresentation(tenant?._id, line);
    richRows.push({
      cells: [
        line.name ?? "Item",
        String(line.quantity ?? 1),
        formatInr(line.unitPricePaise ?? 0),
        formatInr(line.lineTotalPaise ?? 0),
      ],
      details: presentation.details,
      image: presentation.image,
    });
  }

  drawTable(doc, brand, header, {
    columns: [
      { label: "Items", width: 250 },
      { label: "Qty", width: 60, align: "right" },
      { label: "Price", width: 100, align: "right" },
      { label: "Subtotal", width: 101, align: "right" },
    ],
    richRows: richRows.length ? richRows : [{ cells: ["No items", "—", "—", "—"] }],
  });
  const totals = [["Subtotal", formatInr(order.subtotalPaise ?? 0)]];
  for (const taxLine of taxBreakdown.lines) {
    const rate = (taxLine.rateBps / 100).toFixed(2);
    totals.push([`${taxLine.label} (${rate}%)`, formatInr(taxLine.taxPaise)]);
  }
  if (!taxBreakdown.lines.length && (order.taxPaise ?? 0) > 0) {
    totals.push(["Tax", formatInr(order.taxPaise)]);
  }
  totals.push(["Shipping", formatInr(order.fulfilmentChargePaise ?? 0)]);
  const purchase = order.financialSnapshot?.schemePurchase;
  if (purchase) {
    totals.push(["Making charges waived", formatInr(purchase.makingChargeWaivedPaise)]);
    totals.push(["Scheme contribution", formatInr(purchase.appliedPaise)]);
  }

  drawTotals(
    doc,
    brand,
    header,
    totals,
    ["Grand total", formatInr(purchase?.grossPaise ?? order.totalPaise ?? 0)],
    {
      stamp: order.paidAt ? "PAID" : orderUsesCod(order) ? "COD" : null,
      after: [["Paid by customer", formatInr(order.totalPaise ?? 0)]],
    },
  );

  await drawDocumentClose(doc, brand, {
    paymentLines: [
      customer?.name,
      customer?.mobile,
      ...(shipLines.slice(2, 5)),
      paymentStatusLabel(order),
      order.providerPaymentId ? `Ref ${order.providerPaymentId}` : null,
    ],
    qrText: `${tenant?.code ?? ""}|${orderNumber}|${order._id ?? ""}`,
    note: "Computer-generated tax invoice. Tax lines follow the checkout configuration stored on this order. For support, contact the jeweller named above.",
  });
  finishDocument(doc, brand, "This invoice is issued by the jeweller named above.");
  return done;
}

export async function streamEcommerceOrderInvoicePdf(res, ctx) {
  const pdf = await renderEcommerceOrderInvoicePdfBuffer(ctx);
  sendPdf(res, pdf, safeFilename(ctx.order?.orderNumber ?? ctx.order?._id));
}
