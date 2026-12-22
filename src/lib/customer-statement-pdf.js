import { PaymentStatus } from "../constants/enums.js";
import {
  isPositiveNetContributionPayment,
  netAmountPaiseFromDoc,
  paymentNetFieldsFromDoc,
} from "./payment-net-aggregation.js";
import {
  collectPdf,
  createBrandedDoc,
  drawDocumentClose,
  drawDocumentHeader,
  drawInvoiceIntro,
  drawTable,
  drawTotals,
  finishDocument,
  formatDate,
  formatInr,
  loadDocumentBrand,
  sendPdf,
} from "./branded-document-pdf.js";

function includeInStatementPdf(payment) {
  if (payment?.status === PaymentStatus.REVERSED) return true;
  return isPositiveNetContributionPayment(payment);
}

export async function renderCustomerStatementPdfBuffer({ tenant, customer, payments }) {
  const brand = await loadDocumentBrand(tenant);
  const header = {
    title: "Statement",
    kicker: "Gold scheme",
    documentNumber: customer.passbookNumber ?? customer.customerNumber,
  };
  const doc = createBrandedDoc({ title: "Customer statement" });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawInvoiceIntro(doc, brand, {
    leftTitle: "Customer",
    leftLines: [
      customer.name,
      customer.mobile,
      customer.passbookNumber ? `Passbook ${customer.passbookNumber}` : null,
      customer.customerNumber ? `Customer no. ${customer.customerNumber}` : null,
    ],
    amountLabel: "Statement",
    amount: "",
    meta: [
      ["Customer no.", customer.customerNumber],
    ],
  });

  const rows = [];
  let netTotal = 0;
  for (const payment of payments ?? []) {
    if (!includeInStatementPdf(payment)) continue;
    const net = paymentNetFieldsFromDoc(payment);
    if (isPositiveNetContributionPayment(payment)) {
      netTotal += net.netAmountPaise;
    }
    rows.push([
      formatDate(payment.paidAt ?? payment.createdAt),
      payment.receiptNumber ?? "—",
      formatInr(net.grossAmountPaise),
      formatInr(net.refundedAmountPaise),
      formatInr(net.netAmountPaise),
      String(payment.mode ?? "—").replaceAll("_", " "),
      payment.status ?? "",
    ]);
  }

  drawTable(doc, brand, header, {
    columns: [
      { label: "Date", width: 72 },
      { label: "Receipt", width: 108 },
      { label: "Gross", width: 68, align: "right" },
      { label: "Refunded", width: 68, align: "right" },
      { label: "Net", width: 68, align: "right" },
      { label: "Mode", width: 79 },
      { label: "Status", width: 60 },
    ],
    rows: rows.length ? rows : [["—", "No payments", "—", "—", "—", "—", "—"]],
  });

  drawTotals(doc, brand, header, [], ["Net retained total", formatInr(netTotal)]);
  await drawDocumentClose(doc, brand, {
    paymentLines: [customer.name, customer.mobile, customer.passbookNumber],
    qrText: `${tenant?.code ?? ""}|${customer.customerNumber}|statement`,
    note: "Amounts are shown in Indian rupees. Reversed payments stay on the statement for the audit trail.",
  });
  finishDocument(doc, brand, "Customer payment statement");
  return done;
}

export async function streamCustomerStatementPdf(res, ctx) {
  const pdf = await renderCustomerStatementPdfBuffer(ctx);
  sendPdf(res, pdf, `${ctx.customer.customerNumber}-statement.pdf`);
}

export function statementNetTotalPaise(payments) {
  return payments
    .filter(isPositiveNetContributionPayment)
    .reduce((sum, row) => sum + netAmountPaiseFromDoc(row), 0);
}
