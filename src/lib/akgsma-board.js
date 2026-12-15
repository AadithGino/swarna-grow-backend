/** Pull the daily board off the AKGSMA homepage. The association publishes HTML, not JSON. */

function stripHtml(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&#8377;|&rupee;/g, "₹")
    .replace(/\s+/g, " ")
    .trim();
}

function rupees(match) {
  if (!match) return null;
  const value = Number(String(match[1]).replace(/,/g, ""));
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export function parseAkgsmaBoard(html) {
  const text = stripHtml(html);
  const dateMatch = text.match(/Today'?s Rate\s*\((\d{1,2})\/(\d{1,2})\/(\d{4})\)/i);
  const gold22 = text.match(/22K916\s*\(1\s*gm\)\s*[-–]\s*₹?\s*([\d,]+)/i);
  const gold18 = text.match(/18K750\s*\(1\s*gm\)\s*[-–]\s*₹?\s*([\d,]+)/i);
  const silver = text.match(/(?:^|[^A-Za-z])Silver\s*\(1\s*gm\)\s*[-–]\s*₹?\s*([\d,]+)/i);
  const gold22kRupees = rupees(gold22);
  if (!dateMatch || gold22kRupees == null) return null;
  const rateDate = `${dateMatch[3]}-${dateMatch[2].padStart(2, "0")}-${dateMatch[1].padStart(2, "0")}`;
  return {
    rateDate,
    gold22kRupees,
    gold18kRupees: rupees(gold18),
    silverRupees: rupees(silver),
  };
}
