/**
 * Builds a jeweller's backup zip on local disk:
 *   data.xlsx            one sheet per dataset (amounts in ₹, weights in grams)
 *   json/<dataset>.json  full documents as stored (amounts in paise, weights in mg)
 *   manifest.json        generation time and row counts
 *   README.txt           what the files are
 *
 * Rows stream from MongoDB cursors straight into the JSON files and the streaming Excel writer,
 * so memory stays flat however many customers a jeweller has.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import archiver from "archiver";
import ExcelJS from "exceljs";
import { BACKUP_DATASETS, cleanDocument, datasetColumns, datasetFilter } from "./datasets.js";

const EXCEL_ROWS_PER_SHEET = 1_000_000;
const EXCEL_CELL_LIMIT = 32_000;

function getPath(doc, dotted) {
  let value = doc;
  for (const part of dotted.split(".")) {
    if (value == null) return undefined;
    value = value[part];
  }
  return value;
}

/** Excel header: "amountPaise" → "amount (₹)", "weightMg" → "weight (g)". */
export function columnHeader(column) {
  if (/Paise$/.test(column)) return `${column.replace(/Paise$/, "")} (₹)`;
  if (/Mg$/.test(column)) return `${column.replace(/Mg$/, "")} (g)`;
  return column;
}

export function excelCell(column, value) {
  if (value == null) return null;
  if (typeof value === "number" && /Paise$/.test(column)) return value / 100;
  if (typeof value === "number" && /Mg$/.test(column)) return value / 1000;
  if (value instanceof Date) return value;
  if (typeof value === "object" && typeof value.toHexString === "function") return value.toString();
  if (typeof value === "object") {
    const text = JSON.stringify(value);
    return text.length > EXCEL_CELL_LIMIT ? `${text.slice(0, EXCEL_CELL_LIMIT)}…` : text;
  }
  if (typeof value === "string" && value.length > EXCEL_CELL_LIMIT) return `${value.slice(0, EXCEL_CELL_LIMIT)}…`;
  return value;
}

function sheetName(base, part) {
  const name = part > 1 ? `${base} (${part})` : base;
  return name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
}

async function writeChunk(stream, text) {
  if (!stream.write(text)) await once(stream, "drain");
}

function readme(tenant, generatedAt) {
  return [
    `Swarna Grow data backup for ${tenant.name ?? tenant.code ?? tenant._id}`,
    `Generated: ${generatedAt.toISOString()} (UTC)`,
    "",
    "data.xlsx  One sheet per dataset. Amounts are in rupees (₹) and weights in grams.",
    "json/      The same data as JSON, as stored: amounts in paise (₹1 = 100), weights in milligrams.",
    "manifest.json  Row count for every dataset.",
    "",
    "Left out on purpose: passwords, sessions, OTPs, payment gateway credentials and raw gateway",
    "responses. KYC numbers appear masked; ID document images are not included.",
    "",
  ].join("\n");
}

/**
 * @param {{ tenant: { _id: string; name?: string; code?: string }; now?: Date; datasets?: typeof BACKUP_DATASETS; workDir?: string }} args
 * @returns {Promise<{ zipPath: string; fileName: string; sizeBytes: number; rowCounts: Record<string, number>; workDir: string }>}
 */
export async function buildTenantBackup({ tenant, now = new Date(), datasets = BACKUP_DATASETS, workDir }) {
  const dir = workDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), "swarna-backup-")));
  const jsonDir = path.join(dir, "json");
  await fsp.mkdir(jsonDir, { recursive: true });
  const xlsxPath = path.join(dir, "data.xlsx");
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: xlsxPath, useStyles: true, useSharedStrings: false });
  workbook.creator = "Swarna Grow";
  workbook.created = now;
  const ctx = { tenantId: tenant._id, now };
  const rowCounts = {};

  for (const dataset of datasets) {
    const columns = datasetColumns(dataset);
    const jsonStream = fs.createWriteStream(path.join(jsonDir, `${dataset.key}.json`), { encoding: "utf8" });
    await writeChunk(jsonStream, "[");
    let part = 1;
    let sheet = null;
    const openSheet = () => {
      sheet = workbook.addWorksheet(sheetName(dataset.sheet, part));
      sheet.columns = columns.map((column) => ({ header: columnHeader(column), key: column, width: Math.min(40, Math.max(12, columnHeader(column).length + 2)) }));
      sheet.getRow(1).font = { bold: true };
      sheet.getRow(1).commit();
    };
    openSheet();
    let count = 0;
    let sheetRows = 0;
    // No sort: sorting a large result set happens in memory and MongoDB rejects it past its limit.
    // secondaryPreferred reads from a replica when one exists, so 5 AM backups don't load the primary
    // (it falls back to the primary on a standalone server).
    const cursor = dataset.model
      .find(datasetFilter(dataset, ctx))
      .read("secondaryPreferred")
      .lean()
      .cursor({ batchSize: 500 });
    for await (const raw of cursor) {
      const doc = cleanDocument(dataset, raw);
      await writeChunk(jsonStream, `${count ? "," : ""}\n${JSON.stringify(doc)}`);
      if (sheetRows >= EXCEL_ROWS_PER_SHEET) {
        sheet.commit();
        part += 1;
        sheetRows = 0;
        openSheet();
      }
      sheet.addRow(columns.map((column) => excelCell(column, getPath(doc, column)))).commit();
      sheetRows += 1;
      count += 1;
    }
    sheet.commit();
    await writeChunk(jsonStream, count ? "\n]\n" : "]\n");
    jsonStream.end();
    await once(jsonStream, "finish");
    rowCounts[dataset.key] = count;
  }
  await workbook.commit();

  const manifest = {
    product: "Swarna Grow",
    tenantId: tenant._id,
    tenantName: tenant.name ?? null,
    generatedAt: now.toISOString(),
    units: { json: { money: "paise", weight: "milligrams" }, excel: { money: "rupees", weight: "grams" } },
    datasets: datasets.map((dataset) => ({ key: dataset.key, sheet: dataset.sheet, rows: rowCounts[dataset.key] })),
  };
  await fsp.writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await fsp.writeFile(path.join(dir, "README.txt"), readme(tenant, now));

  const date = istDate(now);
  const code = String(tenant.code ?? tenant._id).replace(/[^A-Za-z0-9_-]/g, "");
  const fileName = `SwarnaGrow-backup-${code}-${date}.zip`;
  const zipPath = path.join(dir, fileName);
  const output = fs.createWriteStream(zipPath);
  const archive = archiver("zip", { zlib: { level: 9 } });
  const done = once(output, "close");
  archive.on("warning", (error) => { if (error.code !== "ENOENT") throw error; });
  archive.pipe(output);
  archive.file(xlsxPath, { name: "data.xlsx" });
  archive.directory(jsonDir, "json");
  archive.file(path.join(dir, "manifest.json"), { name: "manifest.json" });
  archive.file(path.join(dir, "README.txt"), { name: "README.txt" });
  await archive.finalize();
  await done;
  const { size } = await fsp.stat(zipPath);
  return { zipPath, fileName, sizeBytes: size, rowCounts, workDir: dir };
}

/** YYYY-MM-DD in IST. */
export function istDate(date = new Date()) {
  return new Date(date.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

export async function removeWorkDir(dir) {
  if (!dir || !dir.startsWith(os.tmpdir())) return;
  await fsp.rm(dir, { recursive: true, force: true });
}
