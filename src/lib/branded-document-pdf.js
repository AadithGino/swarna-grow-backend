import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import sharp from "sharp";
import { Upload } from "../models/index.js";
import { storageProvider } from "../integrations/storage.provider.js";

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/fonts");
const FONT_REGULAR_PATH = path.join(FONT_DIR, "NotoSans-Regular.ttf");
const FONT_BOLD_PATH = path.join(FONT_DIR, "NotoSans-Bold.ttf");
const FONT = "Invoice";
const FONT_BOLD = "Invoice-Bold";

function unicodeFontsAvailable() {
  return fs.existsSync(FONT_REGULAR_PATH) && fs.existsSync(FONT_BOLD_PATH);
}

function applyDocumentFonts(doc) {
  if (!unicodeFontsAvailable()) {
    throw new Error("Invoice fonts are missing from src/assets/fonts");
  }
  doc.registerFont(FONT, FONT_REGULAR_PATH);
  doc.registerFont(FONT_BOLD, FONT_BOLD_PATH);
  doc.font(FONT);
}

export const DEFAULT_PRIMARY = "#730321";
export const DEFAULT_ACCENT = "#C9A227";

const INK = "#1C1C1C";
const MUTED = "#8A8A8A";
const LABEL = "#6B6B6B";
const RULE = "#E4E0D8";
const WHITE = "#FFFFFF";
const PAID = "#2F7D4A";

export function normalizeHex(value, fallback) {
  const raw = String(value ?? "").trim();
  const hex = raw.startsWith("#") ? raw : `#${raw}`;
  return /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex.toUpperCase() : fallback;
}

function channel(hex, index) {
  return Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
}

function luminance(hex) {
  const [r, g, b] = [0, 1, 2].map((i) => channel(hex, i));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function inkOn(hex) {
  return luminance(hex) > 150 ? INK : WHITE;
}

export function mixHex(hex, toward, amount) {
  const mix = (a, b) => Math.round(a + (b - a) * amount);
  const parts = [0, 1, 2].map((i) => mix(channel(hex, i), channel(toward, i)));
  return `#${parts.map((n) => n.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export function formatInr(paise) {
  const formatted = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
  }).format((Number(paise) || 0) / 100);
  if (unicodeFontsAvailable()) return formatted.replace(/\u00a0/g, " ");
  return formatted.replace("₹", "Rs. ").replace(/\u00a0/g, " ");
}

export function formatDate(value) {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

export function formatDateTime(value) {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  });
}

export function tenantAddressLines(tenant) {
  const addr = tenant?.address ?? {};
  return [
    addr.line1,
    addr.line2,
    [addr.city, addr.state, addr.pincode].filter(Boolean).join(", "),
  ].filter((line) => line && String(line).trim());
}

export function shopDisplayName(tenant) {
  return (
    String(tenant?.branding?.displayName ?? "").trim()
    || String(tenant?.displayName ?? "").trim()
    || String(tenant?.name ?? "").trim()
    || "Jeweller"
  );
}

export async function loadUploadPng(tenantId, uploadId, size = 280) {
  if (!tenantId || !uploadId) return null;
  try {
    const upload = await Upload.findOne({ _id: uploadId, tenantId }).lean();
    if (!upload?.objectKey) return null;
    const body = await storageProvider.readObjectBody(upload.objectKey);
    if (!body?.length) return null;
    return sharp(body)
      .rotate()
      .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}

async function loadLogoPng(tenant) {
  return loadUploadPng(tenant?._id, tenant?.branding?.logoUploadId, 360);
}

function usableAccent(accent, primary) {
  if (luminance(accent) > 205) {
    return luminance(primary) > 205 ? DEFAULT_ACCENT : primary;
  }
  return accent;
}

export async function loadDocumentBrand(tenant, overrides = {}) {
  const branding = tenant?.branding ?? {};
  const primary = normalizeHex(overrides.primary ?? branding.primaryColor, DEFAULT_PRIMARY);
  const accent = usableAccent(
    normalizeHex(overrides.accent ?? branding.accentColor, DEFAULT_ACCENT),
    primary,
  );
  const logo = overrides.logo === undefined ? await loadLogoPng(tenant) : overrides.logo;
  return {
    name: overrides.name ?? shopDisplayName(tenant),
    legalName: String(tenant?.name ?? "").trim() || shopDisplayName(tenant),
    primary,
    accent,
    onPrimary: inkOn(primary),
    onAccent: inkOn(accent),
    wash: mixHex(accent, WHITE, 0.88),
    stripe: mixHex(accent, WHITE, 0.94),
    logo,
    gstin: String(overrides.gstin ?? tenant?.gstin ?? "").trim(),
    phone: String(tenant?.supportNumber || tenant?.mobile || "").trim(),
    email: String(tenant?.email ?? "").trim(),
    addressLines: overrides.addressLines ?? tenantAddressLines(tenant),
  };
}

export function platformDocumentBrand({ name, gstin, address }) {
  const primary = DEFAULT_PRIMARY;
  const accent = DEFAULT_ACCENT;
  return {
    name,
    legalName: name,
    primary,
    accent,
    onPrimary: inkOn(primary),
    onAccent: inkOn(accent),
    wash: mixHex(accent, WHITE, 0.88),
    stripe: mixHex(accent, WHITE, 0.94),
    logo: null,
    gstin: String(gstin ?? "").trim(),
    phone: "",
    email: "",
    addressLines: address ? [address] : [],
  };
}

export function createBrandedDoc({ size = "A4", layout = "portrait", title } = {}) {
  const doc = new PDFDocument({
    size,
    layout,
    margin: 42,
    bufferPages: true,
    info: {
      Title: title ?? "Document",
      Author: "Swarna Grow",
    },
  });
  applyDocumentFonts(doc);
  return doc;
}

export function collectPdf(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
}

export function sendPdf(res, buffer, filename, disposition = "attachment") {
  const safe = String(filename ?? "document.pdf").replace(/[^\w.-]+/g, "_");
  const name = safe.endsWith(".pdf") ? safe : `${safe}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `${disposition}; filename="${name}"`);
  res.send(buffer);
}

function contentBox(doc) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  return { left, right, width: right - left };
}

function drawLogoMark(doc, brand, x, y, size, wide = false) {
  if (brand.logo) {
    try {
      const w = wide ? size * 2.4 : size;
      doc.image(brand.logo, x, y, { fit: [w, size], align: "left", valign: "center" });
      return size;
    } catch {
      // Fall through to the wordmark when the logo cannot be drawn.
    }
  }
  doc.save();
  doc.circle(x + size / 2, y + size / 2, size / 2 - 1).lineWidth(1.4).strokeColor(brand.accent).stroke();
  doc.circle(x + size / 2, y + size / 2, size / 2 - 8).lineWidth(0.6).strokeColor(brand.accent).stroke();
  const initials = brand.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase() || "SG";
  doc.font(FONT_BOLD).fontSize(size > 50 ? 16 : 11).fillColor(brand.primary);
  doc.text(initials, x, y + size / 2 - 8, { width: size, align: "center" });
  doc.restore();
  return size;
}

export function drawDocumentHeader(doc, brand, { title, kicker, documentNumber, compact = false }) {
  const { left, right, width } = contentBox(doc);
  const top = compact ? 28 : 36;
  const logoSize = compact ? 36 : 68;
  drawLogoMark(doc, brand, left, top, logoSize, true);

  if (!compact && !brand.logo) {
    doc.font(FONT_BOLD).fontSize(13).fillColor(brand.primary);
    doc.text(brand.name, left, top + logoSize + 6, { width: 220 });
  }

  const titleText = String(title ?? "Invoice").toUpperCase();
  const rightColW = Math.min(280, width * 0.52);
  const rightColX = right - rightColW;
  let titleSize = compact ? 16 : 28;
  doc.font(FONT).fontSize(titleSize).fillColor("#B0B0B0");
  while (titleSize > 11 && doc.widthOfString(titleText) > rightColW) {
    titleSize -= 1;
    doc.fontSize(titleSize);
  }
  doc.text(titleText, rightColX, top, { width: rightColW, align: "right", lineBreak: false });
  const titleBottom = doc.y;

  if (!compact) {
    let y = Math.max(top + 34, titleBottom + 4);
    doc.font(FONT_BOLD).fontSize(9).fillColor(INK);
    doc.text(String(brand.legalName || brand.name).toUpperCase(), rightColX, y, { width: rightColW, align: "right" });
    y = doc.y + 2;
    doc.font(FONT).fontSize(8.5).fillColor(LABEL);
    for (const line of brand.addressLines) {
      doc.text(String(line), rightColX, y, { width: rightColW, align: "right" });
      y = doc.y + 1;
    }
    if (brand.gstin) {
      doc.text(`GSTIN: ${brand.gstin}`, rightColX, y, { width: rightColW, align: "right" });
      y = doc.y + 1;
    }
    if (brand.email) {
      doc.text(brand.email, rightColX, y, { width: rightColW, align: "right" });
      y = doc.y + 1;
    }
    if (brand.phone) {
      doc.text(`Phone: ${brand.phone}`, rightColX, y, { width: rightColW, align: "right" });
      y = doc.y + 1;
    }
    if (kicker) {
      doc.font(FONT).fontSize(8).fillColor(MUTED);
      doc.text(String(kicker), rightColX, y, { width: rightColW, align: "right" });
    }
  } else if (documentNumber) {
    doc.font(FONT).fontSize(8).fillColor(LABEL);
    doc.text(String(documentNumber), rightColX, top + 20, { width: rightColW, align: "right" });
  }

  const ruleY = Math.max(doc.y, top + logoSize + (compact || brand.logo ? 10 : 22)) + 12;
  doc.moveTo(left, ruleY).lineTo(right, ruleY).lineWidth(1.1).strokeColor(brand.accent).stroke();
  doc.y = ruleY + 16;
  doc.fillColor(INK);
  return doc.y;
}

export function ensureSpace(doc, brand, header, needed = 48) {
  const bottom = doc.page.height - 46;
  if (doc.y + needed <= bottom) return;
  doc.addPage();
  drawDocumentHeader(doc, brand, { ...header, compact: true });
}

export function drawInvoiceIntro(doc, brand, { leftTitle, leftLines, amountLabel, amount, meta }) {
  const { left, width } = contentBox(doc);
  const colW = width * 0.48;
  const top = doc.y;
  doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
  doc.text(String(leftTitle ?? "CUSTOMER").toUpperCase(), left, top, { width: colW });
  doc.font(FONT).fontSize(9).fillColor(INK);
  let y = doc.y + 4;
  for (const line of leftLines ?? []) {
    if (!line) continue;
    doc.text(String(line), left, y, { width: colW });
    y = doc.y + 2;
  }

  const rightW = width * 0.5;
  const rightX = left + width - rightW;
  doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
  doc.text(String(amountLabel ?? "AMOUNT").toUpperCase(), rightX, top, { width: rightW, align: "right" });
  let metaY = top + 12;
  if (amount) {
    doc.font(FONT_BOLD).fontSize(20).fillColor(INK);
    doc.text(String(amount), rightX, metaY, { width: rightW, align: "right" });
    metaY = doc.y + 8;
  }
  for (const [label, value] of meta ?? []) {
    if (value == null || value === "") continue;
    const line = label ? `${label}: ${value}` : String(value);
    doc.font(FONT).fontSize(9).fillColor(INK);
    doc.text(line, rightX, metaY, { width: rightW, align: "right" });
    metaY = doc.y + 3;
  }
  doc.y = Math.max(y, metaY) + 14;
}

export function drawPartyRow(doc, brand, parties) {
  const { left, width } = contentBox(doc);
  const gap = 18;
  const colW = (width - gap) / 2;
  const top = doc.y;
  let maxBottom = top;
  parties.slice(0, 2).forEach((party, index) => {
    const x = left + index * (colW + gap);
    const align = index === 1 ? "right" : "left";
    doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
    doc.text(String(party.title ?? "").toUpperCase(), x, top, { width: colW, align });
    doc.font(FONT).fontSize(9).fillColor(INK);
    let y = doc.y + 4;
    for (const line of party.lines ?? []) {
      if (!line) continue;
      doc.text(String(line), x, y, { width: colW, align });
      y = doc.y + 2;
    }
    maxBottom = Math.max(maxBottom, y);
  });
  doc.y = maxBottom + 14;
  doc.fillColor(INK);
}

export function drawMetaGrid(doc, brand, rows) {
  const items = (rows ?? []).filter((row) => row && row[1] != null && row[1] !== "");
  if (!items.length) return;
  const { left, width } = contentBox(doc);
  let y = doc.y;
  for (const [label, value] of items) {
    doc.font(FONT).fontSize(9).fillColor(LABEL);
    doc.text(String(label), left, y, { width: width * 0.38 });
    doc.font(FONT_BOLD).fontSize(9).fillColor(INK);
    doc.text(String(value), left + width * 0.38, y, { width: width * 0.62 });
    y = Math.max(doc.y, y + 14) + 2;
  }
  doc.y = y + 8;
}

export function drawSectionLabel(doc, brand, label) {
  const { left, width } = contentBox(doc);
  doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
  doc.text(String(label).toUpperCase(), left, doc.y, { width });
  doc.y += 8;
}

function fitColumns(columns, width) {
  const sum = columns.reduce((total, col) => total + col.width, 0) || width;
  let used = 0;
  return columns.map((col, index) => {
    const next = index === columns.length - 1 ? width - used : Math.round((col.width / sum) * width);
    used += next;
    return { ...col, width: next };
  });
}

export function drawTable(doc, brand, header, { columns, rows, richRows }) {
  const { left, width } = contentBox(doc);
  const fitted = fitColumns(columns, width);
  const drawHead = () => {
    const y = doc.y;
    doc.rect(left, y, width, 22).fill(brand.wash);
    doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
    let x = left;
    for (const col of fitted) {
      doc.text(String(col.label).toUpperCase(), x + 8, y + 7, {
        width: col.width - 16,
        align: col.align ?? "left",
        lineBreak: false,
      });
      x += col.width;
    }
    doc.y = y + 22;
  };

  drawHead();
  const source = richRows ?? rows.map((row) => ({ cells: row }));
  source.forEach((row, rowIndex) => {
    const cells = row.cells ?? row;
    const detailH = (row.details ?? []).length * 11;
    const imageH = row.image ? 52 : 0;
    const heights = fitted.map((col, i) =>
      doc.heightOfString(String(cells[i] ?? "—"), {
        width: col.width - 16,
        align: col.align ?? "left",
      }),
    );
    const rowH = Math.max(28, Math.max(...heights) + detailH + 14, imageH + 12);
    const pageBefore = doc.bufferedPageRange().count;
    ensureSpace(doc, brand, header, rowH + 24);
    if (doc.bufferedPageRange().count !== pageBefore) drawHead();
    const y = doc.y;
    if (rowIndex % 2 === 1) doc.rect(left, y, width, rowH).fill("#FCFBF8");
    let x = left;
    fitted.forEach((col, i) => {
      const textX = x + 8 + (i === 0 && row.image ? 46 : 0);
      const textW = col.width - 16 - (i === 0 && row.image ? 46 : 0);
      if (i === 0 && row.image) {
        try {
          doc.image(row.image, x + 8, y + 8, { fit: [38, 38] });
        } catch {
          // Keep the row readable if a product image cannot be drawn.
        }
      }
      doc.font(i === 0 ? FONT_BOLD : FONT).fontSize(9).fillColor(INK);
      doc.text(String(cells[i] ?? "—"), textX, y + 8, {
        width: textW,
        align: col.align ?? "left",
      });
      if (i === 0 && row.details?.length) {
        doc.font(FONT).fontSize(7.5).fillColor(MUTED);
        let detailY = doc.y + 1;
        for (const detail of row.details) {
          doc.text(String(detail), textX, detailY, { width: textW });
          detailY = doc.y + 1;
        }
      }
      x += col.width;
    });
    doc.y = y + rowH;
  });
  doc.y += 14;
}

export function drawPaidStamp(doc, label = "PAID", x, y) {
  const cx = x + 52;
  const cy = y + 22;
  doc.save();
  doc.rotate(-16, { origin: [cx, cy] });
  doc.roundedRect(cx - 44, cy - 16, 88, 32, 3).lineWidth(2).strokeColor(PAID).stroke();
  doc.font(FONT_BOLD).fontSize(14).fillColor(PAID);
  doc.text(label, cx - 44, cy - 7, { width: 88, align: "center" });
  doc.restore();
  doc.fillColor(INK);
}

export function drawTotals(doc, brand, header, lines, grand, options = {}) {
  const { left, width } = contentBox(doc);
  const boxW = Math.min(250, width * 0.48);
  const boxX = left + width - boxW;
  const after = options.after ?? [];
  const blockH = 8 + lines.length * 16 + (grand ? 32 : 0) + after.length * 16 + 8;
  ensureSpace(doc, brand, header, Math.max(blockH, options.stamp ? 78 : 0) + 8);
  const top = doc.y;
  if (options.stamp) drawPaidStamp(doc, options.stamp, left + 4, top + 4);
  let y = top;
  doc.font(FONT).fontSize(9).fillColor(INK);
  for (const [label, value] of lines) {
    doc.font(FONT).fontSize(9).fillColor(INK);
    doc.text(String(label), boxX, y, { width: boxW * 0.55 });
    doc.text(String(value), boxX + boxW * 0.55, y, { width: boxW * 0.45 - 10, align: "right" });
    y += 16;
  }
  if (grand) {
    y += 4;
    doc.rect(boxX, y, boxW, 24).fill(brand.accent);
    doc.font(FONT_BOLD).fontSize(10).fillColor(brand.onAccent);
    doc.text(String(grand[0]), boxX + 10, y + 7, { width: boxW * 0.52 });
    doc.text(String(grand[1]), boxX, y + 7, {
      width: boxW - 10,
      align: "right",
    });
    y += 30;
  }
  for (const [label, value] of after) {
    doc.font(FONT).fontSize(9).fillColor(INK);
    doc.text(String(label), boxX, y, { width: boxW * 0.55 });
    doc.text(String(value), boxX + boxW * 0.55, y, { width: boxW * 0.45 - 10, align: "right" });
    y += 16;
  }
  doc.y = Math.max(y, top + (options.stamp ? 78 : 0)) + 16;
  doc.fillColor(INK);
}

export function drawNote(doc, text) {
  if (!text) return;
  const { left, width } = contentBox(doc);
  doc.font(FONT).fontSize(8).fillColor(MUTED);
  doc.text(String(text), left, doc.y, { width });
  doc.y += 8;
  doc.fillColor(INK);
}

export function drawHighlightAmount(doc, brand, label, amount) {
  drawInvoiceIntro(doc, brand, {
    leftTitle: label,
    leftLines: [],
    amountLabel: label,
    amount,
    meta: [],
  });
}

export async function drawDocumentClose(doc, brand, { paymentLines, qrText, note }) {
  const { left, width } = contentBox(doc);
  ensureSpace(doc, brand, { title: "Document" }, 150);
  const top = doc.y + 8;
  let y = top;
  if (paymentLines?.length) {
    doc.font(FONT_BOLD).fontSize(8).fillColor(LABEL);
    doc.text("PAYMENT INFORMATION", left, y, { width: width * 0.55 });
    y = doc.y + 4;
    doc.font(FONT).fontSize(9).fillColor(INK);
    for (const line of paymentLines) {
      if (!line) continue;
      doc.text(String(line), left, y, { width: width * 0.55 });
      y = doc.y + 2;
    }
  }
  const qrTop = y + 10;
  let qrBottom = qrTop;
  if (qrText) {
    try {
      const png = await QRCode.toBuffer(String(qrText), {
        type: "png",
        margin: 1,
        width: 220,
        color: { dark: brand.accent, light: "#FFFFFF" },
      });
      doc.image(png, left, qrTop, { width: 86, height: 86 });
      qrBottom = qrTop + 86;
    } catch {
      qrBottom = qrTop;
    }
  }
  if (note) {
    doc.font(FONT).fontSize(8).fillColor(MUTED);
    doc.text(String(note), left + 104, qrTop + 8, { width: width - 104 });
  }
  doc.y = Math.max(doc.y, qrBottom) + 8;
}

export function finishDocument(doc, brand, footerNote) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const { left, right, width } = contentBox(doc);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 28;
    doc.moveTo(left, y - 8).lineTo(right, y - 8).lineWidth(0.6).strokeColor(RULE).stroke();
    doc.font(FONT).fontSize(7.5).fillColor(MUTED);
    doc.text(brand.name, left, y, { width: width * 0.55, lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, left, y, {
      width,
      align: "right",
      lineBreak: false,
    });
    void footerNote;
    doc.page.margins.bottom = savedBottom;
  }
  doc.end();
}
