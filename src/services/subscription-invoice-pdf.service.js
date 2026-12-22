import Decimal from "decimal.js";
import { Invoice, Tenant } from "../models/index.js";
import { errors } from "../lib/app-error.js";
import { MONEY_PAISE_ROUNDING } from "../lib/money.js";
import {
  collectPdf,
  createBrandedDoc,
  drawDocumentHeader,
  drawMetaGrid,
  drawNote,
  drawPartyRow,
  drawTable,
  drawTotals,
  finishDocument,
  formatDate,
  formatInr,
  platformDocumentBrand,
  sendPdf,
  tenantAddressLines,
} from "../lib/branded-document-pdf.js";

const PLATFORM = Object.freeze({
  name: process.env.PLATFORM_BILLING_NAME ?? "Swarna Grow Technologies",
  gstin: process.env.PLATFORM_GSTIN ?? null,
  address:
    process.env.PLATFORM_BILLING_ADDRESS ??
    "Platform billing · India",
});

function safeFilename(reference) {
  const base = String(reference ?? "invoice").replace(/[^\w.-]+/g, "_");
  return base.endsWith(".pdf") ? base : `${base}.pdf`;
}


export async function loadSubscriptionInvoiceForTenant(tenantId, invoiceId) {
  const invoice = await Invoice.findOne({ _id: invoiceId, tenantId }).lean();
  if (!invoice) throw errors.notFound("Invoice");
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) throw errors.notFound("Tenant");
  return { invoice, tenant };
}

/** Prefer persisted subtotal/tax; legacy inclusive totals split with Decimal HALF_UP. */
export function subscriptionInvoiceTaxBreakdown(invoice) {
  const totalPaise = invoice.amountPaise ?? 0;
  if (
    Number.isInteger(invoice.subtotalPaise)
    && Number.isInteger(invoice.taxPaise)
  ) {
    return {
      taxable: invoice.subtotalPaise,
      gst: invoice.taxPaise,
      total: totalPaise || invoice.subtotalPaise + invoice.taxPaise,
    };
  }
  const taxPercent = typeof invoice.taxPercent === "number" ? invoice.taxPercent : 18;
  if (taxPercent <= 0 || totalPaise <= 0) {
    return { taxable: totalPaise, gst: 0, total: totalPaise };
  }
  const gst = new Decimal(totalPaise)
    .mul(taxPercent)
    .div(100 + taxPercent)
    .toDecimalPlaces(0, MONEY_PAISE_ROUNDING)
    .toNumber();
  return { taxable: totalPaise - gst, gst, total: totalPaise };
}

export function displayInvoiceNumber(invoice) {
  const allocated = invoice.invoiceNumber?.trim();
  if (allocated) return allocated;
  if (invoice.reference?.trim()) return invoice.reference.trim();
  return String(invoice._id);
}

export async function renderSubscriptionInvoicePdfBuffer({ invoice, tenant }) {
  const number = displayInvoiceNumber(invoice);
  const taxPercentLabel =
    typeof invoice.taxPercent === "number" ? invoice.taxPercent : 18;
  const period = invoice.dueDate ?? "—";
  const { taxable, gst, total: amountPaise } = subscriptionInvoiceTaxBreakdown(invoice);
  const brand = platformDocumentBrand(PLATFORM);
  const header = {
    title: "Invoice",
    kicker: "Platform billing",
    documentNumber: number,
  };
  const doc = createBrandedDoc({ title: `Invoice ${number}` });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawPartyRow(doc, brand, [
    {
      title: "Sold by",
      lines: [PLATFORM.name, PLATFORM.address, PLATFORM.gstin ? `GSTIN ${PLATFORM.gstin}` : null],
    },
    {
      title: "Bill to",
      lines: [
        tenant.displayName ?? tenant.name ?? "Tenant",
        ...tenantAddressLines(tenant),
        tenant.gstin ? `GSTIN ${tenant.gstin}` : null,
      ],
    },
  ]);
  drawMetaGrid(doc, brand, [
    ["Invoice number", number],
    ["Billing period", period],
    ["Invoice date", formatDate(invoice.createdAt ?? invoice.paidAt)],
    ["Status", invoice.status ?? "ISSUED"],
    invoice.paidAt ? ["Paid on", formatDate(invoice.paidAt)] : null,
    invoice.reference ? ["Reference", invoice.reference] : null,
  ]);
  drawTable(doc, brand, header, {
    columns: [
      { label: "Description", width: 400 },
      { label: "Amount", width: 123, align: "right" },
    ],
    rows: [[`Swarna Grow platform subscription — ${period}`, formatInr(amountPaise)]],
  });
  const totals = [];
  if (PLATFORM.gstin && gst > 0) {
    totals.push(["Taxable value", formatInr(taxable)]);
    totals.push([`GST (${taxPercentLabel}%)`, formatInr(gst)]);
  }
  drawTotals(doc, brand, header, totals, ["Total", formatInr(amountPaise)]);
  drawNote(
    doc,
    "Computer-generated tax invoice for Swarna Grow platform subscription billing. For billing queries, contact your account manager.",
  );
  finishDocument(doc, brand, "Swarna Grow platform billing");
  return done;
}

export async function streamSubscriptionInvoicePdf(res, ctx) {
  const pdf = await renderSubscriptionInvoicePdfBuffer(ctx);
  sendPdf(res, pdf, safeFilename(displayInvoiceNumber(ctx.invoice)));
}
