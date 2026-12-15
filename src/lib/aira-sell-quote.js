import Decimal from "decimal.js";

/** Three percent of the gold value, taken off what the seller receives. */
export const AIRA_SERVICE_CHARGE_BPS = 300;

export function quoteAiraSell({ gramsMilli, rateRupeesPerGram }) {
  const grams = new Decimal(gramsMilli).div(1000);
  const rate = new Decimal(rateRupeesPerGram);
  const goldValuePaise = grams.mul(rate).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const serviceChargePaise = goldValuePaise
    .mul(AIRA_SERVICE_CHARGE_BPS)
    .div(10_000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const payoutPaise = goldValuePaise.minus(serviceChargePaise);
  return {
    gramsMilli,
    rateRupeesPerGram,
    goldValuePaise: goldValuePaise.toNumber(),
    serviceChargePaise: serviceChargePaise.toNumber(),
    payoutPaise: payoutPaise.toNumber(),
    serviceChargeBps: AIRA_SERVICE_CHARGE_BPS,
  };
}

export function rupeesFromPaise(paise) {
  return new Decimal(paise).div(100).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}
