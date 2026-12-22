import { formatInrFromPaise, ugToGramsDisplay, sellAcknowledgementPdfRows } from "./digital-metals-document-pdf-fields.js";
import {
  collectPdf,
  createBrandedDoc,
  drawDocumentClose,
  drawDocumentHeader,
  drawInvoiceIntro,
  drawMetaGrid,
  finishDocument,
  loadDocumentBrand,
} from "./branded-document-pdf.js";

async function renderSimpleDoc({ tenant, customer, title, kicker, rows, documentNumber, note }) {
  const brand = await loadDocumentBrand(tenant);
  const header = {
    title,
    kicker: kicker ?? "Digital metal",
    documentNumber,
  };
  const doc = createBrandedDoc({ title });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawInvoiceIntro(doc, brand, {
    leftTitle: "Customer",
    leftLines: customer
      ? [
          customer.name ?? "Customer",
          customer.mobile,
          customer.passbookNumber ? `Passbook ${customer.passbookNumber}` : null,
          customer.customerNumber ? `Customer no. ${customer.customerNumber}` : null,
        ]
      : ["Account holder on file"],
    amountLabel: "Document",
    amount: "",
    meta: [
      ["Document no.", documentNumber || "—"],
      ["Type", title],
    ],
  });
  drawMetaGrid(
    doc,
    brand,
    rows.map(([label, value]) => [label, value ?? "—"]),
  );
  await drawDocumentClose(doc, brand, {
    paymentLines: customer ? [customer.name, customer.mobile] : [],
    qrText: `${tenant?.code ?? ""}|${documentNumber || title}`,
    note: note
      ?? "Confidential customer record. Do not share bank account numbers or pickup codes via this document.",
  });
  finishDocument(doc, brand, "Computer-generated digital metal record.");
  return done;
}

export function renderRedemptionChargeReceiptPdf(ctx) {
  const o = ctx.order ?? {};
  return renderSimpleDoc({
    tenant: ctx.tenant,
    customer: ctx.customer,
    title: "Charge receipt",
    documentNumber: ctx.documentNumber,
    rows: [
      ["Order", o._id],
      ["Charge total", formatInrFromPaise(o.chargeTotalPaise)],
      ["Metal quantity", ugToGramsDisplay(o.quantityUg)],
      ["Note", "Minting/delivery charge only; metal was purchased separately."],
    ],
  });
}

export function renderPhysicalHandoverReceiptPdf(ctx) {
  return renderSimpleDoc({
    tenant: ctx.tenant,
    customer: ctx.customer,
    title: "Handover receipt",
    documentNumber: ctx.documentNumber,
    rows: [
      ["Event", ctx.event?._id],
      ["Redemption order", ctx.event?.redemptionOrderId],
      ["Quantity", ugToGramsDisplay(ctx.event?.quantityUg)],
      ["Business date (IST)", ctx.event?.businessDate],
      ["Mode", ctx.event?.fulfilmentMode],
    ],
  });
}

export function renderSellAcknowledgementPdf(ctx) {
  const o = ctx.order ?? {};
  return renderSimpleDoc({
    tenant: ctx.tenant,
    customer: ctx.customer,
    title: "Sale acknowledgement",
    documentNumber: ctx.documentNumber,
    rows: sellAcknowledgementPdfRows(o),
  });
}

export function renderPayoutReceiptPdf(ctx) {
  const p = ctx.payout ?? {};
  return renderSimpleDoc({
    tenant: ctx.tenant,
    customer: ctx.customer,
    title: "Payout receipt",
    documentNumber: ctx.documentNumber,
    rows: [
      ["Payout", p._id],
      ["Amount", formatInrFromPaise(p.amountPaise)],
      ["Status", p.status],
      ["Reference", p.settlementReference ?? "Manual evidence on file"],
      ["Note", "Bank details are not reproduced on this document."],
    ],
  });
}
