import { formatMetalAssetLabel, ugToGramsDisplay } from "./digital-metals-document-pdf-fields.js";
import {
  collectPdf,
  createBrandedDoc,
  drawDocumentClose,
  drawDocumentHeader,
  drawInvoiceIntro,
  drawSectionLabel,
  drawTable,
  ensureSpace,
  finishDocument,
  formatDateTime,
  loadDocumentBrand,
} from "./branded-document-pdf.js";

function balanceRows(rows) {
  return (rows ?? []).map((row) => [
    formatMetalAssetLabel(row.metal, row.finenessPpm),
    ugToGramsDisplay(row.heldUg),
    ugToGramsDisplay(row.reservedUg),
  ]);
}

export async function renderDigitalMetalStatementPdfBuffer({
  tenant,
  customer,
  documentNumber,
  fromBusinessDate,
  toBusinessDate,
  lines,
  openingByAsset,
  closingByAsset,
}) {
  const brand = await loadDocumentBrand(tenant);
  const header = {
    title: "Statement",
    kicker: "Digital metal",
    documentNumber,
  };
  const doc = createBrandedDoc({ title: "Digital metal statement" });
  const done = collectPdf(doc);
  drawDocumentHeader(doc, brand, header);
  drawInvoiceIntro(doc, brand, {
    leftTitle: "Customer",
    leftLines: [
      customer?.name ?? "Customer",
      customer?.mobile,
      customer?.passbookNumber ? `Passbook ${customer.passbookNumber}` : null,
      customer?.customerNumber ? `Customer no. ${customer.customerNumber}` : null,
    ],
    amountLabel: "Period",
    amount: "",
    meta: [
      ["Document no.", documentNumber || "—"],
      ["From", fromBusinessDate ?? "—"],
      ["To", toBusinessDate ?? "—"],
    ],
  });

  const balanceColumns = [
    { label: "Metal", width: 243 },
    { label: "Held", width: 140, align: "right" },
    { label: "Reserved", width: 140, align: "right" },
  ];

  drawSectionLabel(doc, brand, "Opening balances");
  drawTable(doc, brand, header, {
    columns: balanceColumns,
    rows: balanceRows(openingByAsset).length ? balanceRows(openingByAsset) : [["—", "—", "—"]],
  });

  drawSectionLabel(doc, brand, "Activity");
  const activity = (lines ?? []).map((row) => [
    row.createdAt ? formatDateTime(row.createdAt) : "—",
    String(row.entryType ?? "—").replaceAll("_", " "),
    ugToGramsDisplay(row.quantityUgDelta),
    ugToGramsDisplay(row.reservedUgDelta),
  ]);
  drawTable(doc, brand, header, {
    columns: [
      { label: "When", width: 150 },
      { label: "Entry", width: 153 },
      { label: "Quantity", width: 110, align: "right" },
      { label: "Reserved", width: 110, align: "right" },
    ],
    rows: activity.length ? activity : [["—", "No activity in this period", "—", "—"]],
  });

  ensureSpace(doc, brand, header, 80);
  drawSectionLabel(doc, brand, "Closing balances");
  drawTable(doc, brand, header, {
    columns: balanceColumns,
    rows: balanceRows(closingByAsset).length ? balanceRows(closingByAsset) : [["—", "—", "—"]],
  });

  await drawDocumentClose(doc, brand, {
    paymentLines: [customer?.name, customer?.mobile],
    qrText: `${tenant?.code ?? ""}|${documentNumber || "statement"}`,
    note: "Indicative only. Sale value is not a guaranteed redemption price. Reservations reduce available quantity. Balances reflect journal evidence through the stated IST period end only.",
  });
  finishDocument(doc, brand, "Digital metal statement");
  return done;
}
