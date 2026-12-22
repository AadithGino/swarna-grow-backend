import { formatMetalAssetLabel, ugToGramsDisplay } from "./digital-metals-document-pdf-fields.js";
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
  sendPdf,
} from "./branded-document-pdf.js";

function metalLabel(order) {
  return formatMetalAssetLabel(order.metal, order.finenessPpm);
}

export async function renderDigitalMetalBuyInvoicePdfBuffer({ order, tenant, customer }) {
  const brand = await loadDocumentBrand(tenant);
  const snap = order.snapshot ?? {};
  const ratePaise = snap.rateSnapshot?.buyRatePerGramPaise;
  const header = {
    title: "Invoice",
    kicker: "Digital metal purchase",
    documentNumber: order._id,
  };
  const doc = createBrandedDoc({ title: `Digital metal invoice ${order._id}` });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawInvoiceIntro(doc, brand, {
    leftTitle: "Buyer",
    leftLines: [
      customer?.name ?? "Customer",
      customer?.mobile,
      customer?.passbookNumber ? `Passbook ${customer.passbookNumber}` : null,
      customer?.customerNumber ? `Customer no. ${customer.customerNumber}` : null,
    ],
    amountLabel: "Amount",
    amount: formatInr(order.totalPayablePaise),
    meta: [
      ["Order Number", order._id],
      ["Invoice Date", formatDateTime(order.creditedAt ?? order.createdAt)],
      ["Status", order.status ?? "CREDITED"],
    ],
  });

  drawTable(doc, brand, header, {
    columns: [
      { label: "Items", width: 230 },
      { label: "Qty", width: 80, align: "right" },
      { label: "Price", width: 100, align: "right" },
      { label: "Subtotal", width: 101, align: "right" },
    ],
    richRows: [
      {
        cells: [
          metalLabel(order),
          ugToGramsDisplay(order.quantityUg),
          ratePaise != null ? formatInr(ratePaise) : "—",
          formatInr(snap.metalSubtotalPaise ?? order.totalPayablePaise),
        ],
        details: [
          `Metal: ${order.metal ?? "GOLD"}`,
          ratePaise != null ? `Buy rate: ${formatInr(ratePaise)} / g` : null,
        ].filter(Boolean),
      },
    ],
  });
  const totals = [];
  if (snap.feePaise) totals.push(["Purchase fee", formatInr(snap.feePaise)]);
  if (Array.isArray(snap.taxLines)) {
    for (const line of snap.taxLines) {
      totals.push([line.code ?? line.label ?? "Tax", formatInr(line.amountPaise ?? 0)]);
    }
  }
  drawTotals(doc, brand, header, totals, ["Grand total", formatInr(order.totalPayablePaise)], {
    stamp: order.status === "CREDITED" ? "PAID" : null,
    after: [["Paid by customer", formatInr(order.totalPayablePaise)]],
  });
  await drawDocumentClose(doc, brand, {
    paymentLines: [customer?.name, customer?.mobile, "Digital metal purchase", order._id],
    qrText: `${tenant?.code ?? ""}|${order._id}`,
    note: "This invoice reflects the immutable purchase snapshot at acceptance. Digital metal is held in your jewellery account until you sell or redeem it.",
  });
  finishDocument(doc, brand, "Digital metal purchase invoice");
  return done;
}

export async function streamDigitalMetalBuyInvoicePdf(res, ctx) {
  const pdf = await renderDigitalMetalBuyInvoicePdfBuffer(ctx);
  sendPdf(res, pdf, `digital-metal-${ctx.order._id}.pdf`, "inline");
}
