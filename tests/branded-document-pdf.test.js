import test from "node:test";
import assert from "node:assert/strict";
import { normalizeHex, loadDocumentBrand } from "../src/lib/branded-document-pdf.js";
import { renderSchemePaymentReceiptPdfBuffer } from "../src/lib/scheme-payment-receipt-pdf.js";
import { renderEcommerceOrderInvoicePdfBuffer } from "../src/lib/ecommerce-order-invoice-pdf.js";
import { renderDigitalMetalBuyInvoicePdfBuffer } from "../src/lib/digital-metals-buy-invoice-pdf.js";
import { renderCustomerStatementPdfBuffer } from "../src/lib/customer-statement-pdf.js";
import { renderDigitalMetalStatementPdfBuffer } from "../src/lib/digital-metals-statement-pdf.js";
import { renderSellAcknowledgementPdf } from "../src/lib/digital-metals-document-pdf.js";

const tenant = {
  _id: "tnt_preview",
  name: "Wavoo Jewellers",
  displayName: "Wavoo",
  gstin: "32AAAAA0000A1Z5",
  mobile: "9847033600",
  address: { line1: "MG Road", city: "Kochi", state: "Kerala", pincode: "682001" },
  branding: {
    displayName: "Wavoo Jewellers",
    primaryColor: "#0F4C5C",
    accentColor: "#C9A227",
  },
};

function assertPdf(buffer) {
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 4).toString(), "%PDF");
  assert.ok(buffer.length > 800);
}

test("brand colours fall back when settings are missing or invalid", async () => {
  assert.equal(normalizeHex("0f4c5c", "#000000"), "#0F4C5C");
  assert.equal(normalizeHex("nope", "#730321"), "#730321");
  const brand = await loadDocumentBrand(tenant);
  assert.equal(brand.primary, "#0F4C5C");
  assert.equal(brand.accent, "#C9A227");
  assert.equal(brand.name, "Wavoo Jewellers");
  assert.equal(brand.logo, null);
});

test("scheme, ecommerce, digital metal, and statement PDFs render", async () => {
  const receipt = await renderSchemePaymentReceiptPdfBuffer({
    tenant,
    payment: {
      receiptNumber: "RCP-2026-0001",
      amountPaise: 500000,
      paidAt: new Date("2026-12-01T10:00:00+05:30"),
      mode: "CASH",
      status: "SUCCESS",
      weightMg: 650,
      ratePerGramPaise: 765000,
      customer: { name: "Asha", mobile: "9999999999", customerNumber: "C-1" },
      scheme: { planName: "Smart Gold", enrollmentNumber: "WAV - SMART - 001" },
    },
  });
  assertPdf(receipt);

  const ecommerce = await renderEcommerceOrderInvoicePdfBuffer({
    tenant,
    customer: { name: "Asha", customerNumber: "C-1", mobile: "9999999999" },
    seller: { sellerLegalName: "Wavoo Jewellers", sellerGstin: tenant.gstin },
    order: {
      _id: "ord_1",
      orderNumber: "ORD-1001",
      status: "PAID",
      paidAt: new Date("2026-12-02T10:00:00+05:30"),
      subtotalPaise: 100000,
      taxPaise: 3000,
      totalPaise: 103000,
      lines: [{ name: "Gold coin", sku: "GC-1", quantity: 1, unitPricePaise: 100000, lineTotalPaise: 100000 }],
      financialSnapshot: {
        placeOfSupplyState: "Kerala",
        taxComponentLines: [{ componentKey: "cgst", label: "CGST", rateBps: 150 }],
      },
      addressSnapshot: { recipientName: "Asha", line1: "MG Road", city: "Kochi", state: "Kerala", pincode: "682001" },
    },
  });
  assertPdf(ecommerce);

  const metal = await renderDigitalMetalBuyInvoicePdfBuffer({
    tenant,
    customer: { name: "Asha", customerNumber: "C-1", mobile: "9999999999" },
    order: {
      _id: "dmbo_1",
      metal: "GOLD",
      finenessPpm: 999000,
      quantityUg: 1_000_000,
      totalPayablePaise: 780000,
      status: "CREDITED",
      creditedAt: new Date("2026-12-03T10:00:00+05:30"),
      snapshot: {
        metalSubtotalPaise: 765000,
        feePaise: 0,
        taxLines: [{ code: "GST", amountPaise: 15000 }],
        rateSnapshot: { buyRatePerGramPaise: 765000 },
      },
    },
  });
  assertPdf(metal);

  const statement = await renderCustomerStatementPdfBuffer({
    tenant,
    customer: { name: "Asha", customerNumber: "C-1", passbookNumber: "WAV - SMART - 001", mobile: "9999999999" },
    payments: [{
      paidAt: new Date("2026-12-01T10:00:00+05:30"),
      receiptNumber: "RCP-2026-0001",
      amountPaise: 500000,
      status: "SUCCESS",
      mode: "CASH",
    }],
  });
  assertPdf(statement);

  const metalStatement = await renderDigitalMetalStatementPdfBuffer({
    tenant,
    customer: { name: "Asha", customerNumber: "C-1" },
    documentNumber: "DMS-1",
    fromBusinessDate: "2026-12-01",
    toBusinessDate: "2026-12-31",
    lines: [{ createdAt: new Date("2026-12-03T10:00:00+05:30"), entryType: "BUY_CREDIT", quantityUgDelta: 1000000, reservedUgDelta: 0 }],
    openingByAsset: [{ metal: "GOLD", finenessPpm: 999000, heldUg: 0, reservedUg: 0 }],
    closingByAsset: [{ metal: "GOLD", finenessPpm: 999000, heldUg: 1000000, reservedUg: 0 }],
  });
  assertPdf(metalStatement);

  const sell = await renderSellAcknowledgementPdf({
    tenant,
    customer: { name: "Asha" },
    documentNumber: "SELL-1",
    order: {
      _id: "dmso_1",
      metal: "GOLD",
      finenessPpm: 999000,
      quantityUg: 500000,
      status: "SETTLED",
      snapshot: { settlementPaise: 350000, rateSnapshot: { sellRatePerGramPaise: 700000 } },
    },
  });
  assertPdf(sell);
});
