/**
 * Client Excel for migrating existing scheme customers (gold-weight / cash).
 *
 * Usage: npm run template:scheme-migration
 * Output: docs/templates/SwarnaGrow_Scheme_Migration_Intake.xlsx
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, "../docs/templates");
const OUT_FILE = path.join(OUT_DIR, "SwarnaGrow_Scheme_Migration_Intake.xlsx");

const SCHEME_HEADERS = [
  "customer_name",
  "mobile_10_digit",
  "address",
  "city",
  "state",
  "pincode",
  "plan_code",
  "client_scheme_ref",
  "scheme_start_date",
  "scheme_end_date",
  "accumulated_gold_grams",
  "accumulated_gold_mg",
  "total_paid_inr",
  "migration_gold_rate_inr_per_gram_22k",
  "gold_purity",
  "branch_code",
  "scheme_status_client",
  "client_notes",
];

const EXAMPLE_ROW = {
  customer_name: "Priya Nair (sample — delete or replace)",
  mobile_10_digit: "9847012345",
  address: "House name, street, landmark",
  city: "Kochi",
  state: "Kerala",
  pincode: "682001",
  plan_code: "KADGOLD12",
  client_scheme_ref: "PB-12345 / old passbook no.",
  scheme_start_date: "2025-06-15",
  scheme_end_date: "2026-06-15",
  accumulated_gold_grams: 3.245,
  accumulated_gold_mg: "",
  total_paid_inr: 23500,
  migration_gold_rate_inr_per_gram_22k: 7250,
  gold_purity: "22K",
  branch_code: "MAIN",
  scheme_status_client: "Active",
  client_notes: "Optional — e.g. last payment date, staff name",
};

const INSTRUCTIONS = [
  ["SwarnaGrow — Scheme customer data (migration intake)"],
  [],
  ["Fill one row per customer scheme in the “Schemes” sheet. Do not rename the sheet or column headers."],
  [],
  ["Who should fill this"],
  ["Jewellery staff who maintain passbooks / registers. One row = one running scheme per customer."],
  ["If a customer has two active schemes, use two rows (same name and mobile, different client_scheme_ref)."],
  [],
  ["Required every row"],
  ["• customer_name — full name as on passbook."],
  ["• mobile_10_digit — 10-digit Indian mobile only (no +91, no spaces)."],
  ["• address — postal address (line 1 is enough; city/state/pincode if you split them)."],
  ["• scheme_start_date — when the scheme started (YYYY-MM-DD)."],
  ["• scheme_end_date — maturity / expected end (YYYY-MM-DD). For open-ended flex schemes, use your expected closure date."],
  [],
  ["Gold accumulation (22K gold-weight schemes)"],
  ["Provide EITHER:"],
  ["• accumulated_gold_grams — total scheme gold balance in grams (e.g. 3.245), OR"],
  ["• accumulated_gold_mg — same balance in milligrams (e.g. 3245) if you do not use grams."],
  ["If you only have cash totals, fill total_paid_inr AND migration_gold_rate_inr_per_gram_22k; we convert to gold weight on import."],
  ["• total_paid_inr — optional cross-check; total amount customer has paid so far."],
  ["• gold_purity — usually 22K (default)."],
  [],
  ["Plan & branch"],
  ["• plan_code — SwarnaGrow plan code (for Kairali Adivad: KADGOLD12 or KADGOLD11 unless we confirm another)."],
  ["• branch_code — store branch if known (e.g. MAIN); leave blank if single showroom."],
  ["• client_scheme_ref — your passbook / receipt / account number (helps match duplicates)."],
  ["• scheme_status_client — Active / Matured / Closed (your register status)."],
  [],
  ["Dates"],
  ["Use Excel date cells or text YYYY-MM-DD. Do not use DD-MM-YYYY unless consistent in the whole file."],
  [],
  ["Return the completed file to SwarnaGrow. We import into your live tenant and confirm counts before go-live."],
];

function colLetter(n) {
  let s = "";
  let x = n;
  while (x > 0) {
    const m = (x - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

function addListColumn(sheet, col, values) {
  values.forEach((v, i) => {
    sheet.getCell(i + 1, col).value = v;
  });
  return `$${colLetter(col)}$1:$${colLetter(col)}$${values.length}`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const wb = new ExcelJS.Workbook();
  wb.creator = "SwarnaGrow";
  wb.created = new Date();

  const lists = wb.addWorksheet("_lists", { state: "veryHidden" });
  const purity = addListColumn(lists, 1, ["22K", "18K", "24K"]);
  const status = addListColumn(lists, 2, ["Active", "Matured", "Closed", "Defaulted"]);
  const plans = addListColumn(lists, 3, ["KADGOLD12", "KADGOLD11", "KAD11G2K", "KAD11G5K", "KAD11G10K", "OTHER"]);

  const inst = wb.addWorksheet("Instructions");
  inst.getColumn(1).width = 105;
  for (const [i, row] of INSTRUCTIONS.entries()) {
    const cell = inst.getCell(i + 1, 1);
    cell.value = row[0] ?? "";
    if (i === 0) cell.font = { bold: true, size: 14 };
    const text = String(row[0] ?? "");
    if (text.endsWith(")") || text.includes("—") || text.endsWith(":")) {
      cell.font = { ...(cell.font ?? {}), bold: true };
    }
  }

  const schemes = wb.addWorksheet("Schemes");
  schemes.views = [{ state: "frozen", ySplit: 1 }];
  const headerRow = schemes.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0D4F4C" },
  };
  headerRow.alignment = { vertical: "middle", wrapText: true };
  schemes.rowHeight = 22;

  SCHEME_HEADERS.forEach((h, idx) => {
    schemes.getCell(1, idx + 1).value = h;
    schemes.getColumn(idx + 1).width = Math.min(36, Math.max(12, h.length + 3));
  });

  const example = schemes.getRow(2);
  SCHEME_HEADERS.forEach((h, idx) => {
    example.getCell(idx + 1).value = EXAMPLE_ROW[h] ?? "";
  });
  example.font = { italic: true, color: { argb: "FF666666" } };

  const dataStart = 3;
  const dataEnd = 5000;
  const validations = [
    { header: "gold_purity", formula: purity },
    { header: "scheme_status_client", formula: status },
    { header: "plan_code", formula: plans },
  ];
  for (const v of validations) {
    const colIdx = SCHEME_HEADERS.indexOf(v.header) + 1;
    for (let r = dataStart; r <= dataEnd; r++) {
      schemes.getCell(r, colIdx).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [v.formula],
        showErrorMessage: true,
        errorTitle: "Pick from list",
        error: "Choose a value from the dropdown.",
      };
    }
  }

  schemes.getColumn(SCHEME_HEADERS.indexOf("address") + 1).alignment = { wrapText: true, vertical: "top" };
  schemes.getColumn(SCHEME_HEADERS.indexOf("client_notes") + 1).alignment = { wrapText: true, vertical: "top" };

  const legend = wb.addWorksheet("Column reference");
  legend.columns = [
    { header: "Column", key: "col", width: 34 },
    { header: "Required", key: "req", width: 12 },
    { header: "Format", key: "fmt", width: 22 },
    { header: "Description", key: "desc", width: 72 },
  ];
  const refRows = [
    ["customer_name", "Yes", "Text", "Customer full name."],
    ["mobile_10_digit", "Yes", "10 digits", "Primary login mobile; unique per customer."],
    ["address", "Yes", "Text", "Full address or line 1."],
    ["city / state / pincode", "No", "Text", "Optional split address."],
    ["plan_code", "Yes", "List", "Target SwarnaGrow plan (e.g. KADGOLD12)."],
    ["client_scheme_ref", "Strongly recommended", "Text", "Your passbook / scheme account number."],
    ["scheme_start_date", "Yes", "YYYY-MM-DD", "Enrolment / first payment month."],
    ["scheme_end_date", "Yes", "YYYY-MM-DD", "Maturity or planned closure."],
    ["accumulated_gold_grams", "Yes*", "Decimal grams", "*Required unless accumulated_gold_mg OR cash+rate pair."],
    ["accumulated_gold_mg", "Yes*", "Integer mg", "*Optional alternative to grams."],
    ["total_paid_inr", "No / Yes if no gold", "₹ number", "Total contributions; used if gold weight unknown."],
    ["migration_gold_rate_inr_per_gram_22k", "With total_paid", "₹/g", "22K rate to convert cash to gold when grams not given."],
    ["gold_purity", "No", "22K default", "Tenant purity for weight."],
    ["branch_code", "No", "Text", "Branch code in SwarnaGrow (e.g. MAIN)."],
    ["scheme_status_client", "No", "List", "Your ledger status."],
    ["client_notes", "No", "Text", "Internal notes."],
  ];
  for (const row of refRows) {
    legend.addRow({ col: row[0], req: row[1], fmt: row[2], desc: row[3] });
  }
  legend.getRow(1).font = { bold: true };

  await wb.xlsx.writeFile(OUT_FILE);
  console.log(`Wrote ${OUT_FILE}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});