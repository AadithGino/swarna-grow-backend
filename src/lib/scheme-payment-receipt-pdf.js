import { Customer } from "../models/index.js";
import { paymentGrossGoldAccrualDto } from "./payment-gold-dto.js";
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
} from "./branded-document-pdf.js";

function modeLabel(mode) {
  return String(mode ?? "—").replaceAll("_", " ");
}

export async function renderSchemePaymentReceiptPdfBuffer({ tenant, payment }) {
  const brand = await loadDocumentBrand(tenant);
  let customer = payment.customer ?? null;
  if (payment.customerId && tenant?._id) {
    try {
      const row = await Customer.findOne({ _id: payment.customerId, tenantId: tenant._id })
        .select("name mobile customerNumber passbookNumber")
        .lean();
      if (row) customer = { ...customer, ...row };
    } catch {
      // Receipt rendering still works from the payment payload when the lookup is unavailable.
    }
  }
  const gold = paymentGrossGoldAccrualDto(payment);
  const header = {
    title: "Receipt",
    kicker: "Gold scheme payment",
    documentNumber: payment.receiptNumber,
  };

  const doc = createBrandedDoc({ title: `Receipt ${payment.receiptNumber}` });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawInvoiceIntro(doc, brand, {
    leftTitle: "Received from",
    leftLines: [
      customer?.name ?? payment.customer?.name ?? "Customer",
      customer?.mobile ?? payment.customer?.mobile,
      customer?.passbookNumber ? `Passbook ${customer.passbookNumber}` : null,
      customer?.customerNumber || payment.customer?.customerNumber
        ? `Customer no. ${customer?.customerNumber ?? payment.customer?.customerNumber}`
        : null,
      payment.scheme?.planName,
      payment.scheme?.enrollmentNumber ? `Enrolment ${payment.scheme.enrollmentNumber}` : null,
    ],
    amountLabel: "Amount",
    amount: formatInr(payment.amountPaise),
    meta: [
      ["Receipt Number", payment.receiptNumber],
      ["Paid on", formatDateTime(payment.paidAt ?? payment.createdAt)],
      ["Status", payment.status ?? "—"],
      ["Mode", modeLabel(payment.mode)],
    ],
  });

  drawTable(doc, brand, header, {
    columns: [
      { label: "Particulars", width: 280 },
      { label: "Details", width: 231, align: "right" },
    ],
    richRows: [
      {
        cells: ["Scheme instalment", formatInr(payment.amountPaise)],
        details: [
          payment.scheme?.planName,
          payment.branch?.name ? `Branch: ${payment.branch.name}` : null,
          payment.collectedBy?.name ? `Collected by: ${payment.collectedBy.name}` : null,
        ].filter(Boolean),
      },
    ],
  });
  const totals = [];
  if (gold?.ratePerGramPaise > 0) totals.push(["Gold rate", `${gold.ratePerGram.ratePerGramDisplay} / g`]);
  if (gold?.weightMg > 0) totals.push(["Gold booked", gold.weight.weightDisplay]);
  if (payment.refundedAmountPaise > 0) totals.push(["Refunded", formatInr(payment.refundedAmountPaise)]);
  drawTotals(doc, brand, header, totals, ["Amount received", formatInr(payment.amountPaise)], {
    stamp: String(payment.status ?? "").toUpperCase() === "SUCCESS" ? "PAID" : null,
  });

  await drawDocumentClose(doc, brand, {
    paymentLines: [
      customer?.name ?? payment.customer?.name,
      customer?.mobile ?? payment.customer?.mobile,
      modeLabel(payment.mode),
      payment.receiptNumber ? `Ref ${payment.receiptNumber}` : null,
    ],
    qrText: `${tenant?.code ?? ""}|${payment.receiptNumber}|${payment._id ?? ""}`,
    note: "This is a computer-generated receipt for a scheme payment. Keep it with your passbook records. Thank you for saving with us.",
  });
  finishDocument(doc, brand, "Thank you for saving with us.");
  return done;
}
