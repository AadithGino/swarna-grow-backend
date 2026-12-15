import Decimal from "decimal.js";
import { sendSuccess } from "../lib/response.js";
import {
  createAiraSellQuote,
  getPublicAiraGoldRate,
  listAiraSellQuotes,
  markAiraSellQuoteContacted,
} from "../services/aira-gold.service.js";

export async function publicGoldRate(_req, res) {
  return sendSuccess(res, await getPublicAiraGoldRate());
}

export async function publicCreateSellQuote(req, res) {
  const gramsMilli = new Decimal(req.body.grams).mul(1000).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  const quote = await createAiraSellQuote({ mobile: req.body.mobile, gramsMilli });
  return sendSuccess(res, quote, {}, 201);
}

export async function adminListSellQuotes(req, res) {
  const quotes = await listAiraSellQuotes(req.auth.tenantId, { status: req.query.status });
  return sendSuccess(res, { quotes });
}

export async function adminContactSellQuote(req, res) {
  const quote = await markAiraSellQuoteContacted({
    tenantId: req.auth.tenantId,
    quoteId: req.params.quoteId,
    userId: req.auth.id,
  });
  return sendSuccess(res, quote);
}
