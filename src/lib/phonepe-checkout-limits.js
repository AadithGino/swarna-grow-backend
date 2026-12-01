/**
 * Optional per-checkout ceiling, only when PHONEPE_CHECKOUT_MAX_PAISE is set (0 or unset = none).
 * PhonePe sandbox merchants accept amounts well above ₹5,000, so there is no environment default.
 */
export function phonePeCheckoutMaxPaise() {
  const raw = process.env.PHONEPE_CHECKOUT_MAX_PAISE?.trim();
  if (!raw || raw === "0") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lowers maxPayablePaise so customer UI + validation match PhonePe acceptance. */
export function clampPayableQuoteToPhonePe(quote) {
  if (!quote) return quote;
  const cap = phonePeCheckoutMaxPaise();
  if (!cap) return quote;
  const prevMax = quote.maxPayablePaise ?? 0;
  if (prevMax <= cap) return quote;
  const nextMax = cap;
  const nextRemaining =
    quote.remainingPaise != null ? Math.min(quote.remainingPaise, cap) : nextMax;
  const allowedAmountsPaise = quote.allowedAmountsPaise?.length
    ? quote.allowedAmountsPaise.filter((amount) => amount <= cap)
    : quote.allowedAmountsPaise;
  return {
    ...quote,
    maxPayablePaise: nextMax,
    remainingPaise: nextRemaining,
    remainingPayablePaise: Math.min(quote.remainingPayablePaise ?? nextMax, cap),
    allowedAmountsPaise,
    ...(quote.allowedAmountsPaise?.length && !allowedAmountsPaise.length ? { payable: false } : {}),
    gatewayCheckoutMaxPaise: cap,
    gatewayCheckoutMaxReason: "PHONEPE_CHECKOUT_CEILING",
  };
}
