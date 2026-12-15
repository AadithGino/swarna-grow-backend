import mongoose from "mongoose";
import { baseOptions, integerField, optionalIntegerField } from "./schema-helpers.js";

const airaGoldBoardReadingSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    source: { type: String, required: true, default: "AKGSMA" },
    rateDate: { type: String, required: true },
    gold22kRupees: integerField({ required: true, min: 1 }),
    gold18kRupees: optionalIntegerField({ min: 1 }),
    silverRupees: optionalIntegerField({ min: 1 }),
    fetchedAt: { type: Date, required: true },
  },
  baseOptions,
);
airaGoldBoardReadingSchema.index({ fetchedAt: -1 });
airaGoldBoardReadingSchema.index(
  { rateDate: 1, gold22kRupees: 1, gold18kRupees: 1, silverRupees: 1 },
  { unique: true },
);

const airaSellQuoteSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true, index: true },
    mobile: { type: String, required: true },
    gramsMilli: integerField({ required: true, min: 1 }),
    rateDate: { type: String, required: true },
    rateRupeesPerGram: integerField({ required: true, min: 1 }),
    goldValuePaise: integerField({ required: true, min: 0 }),
    serviceChargePaise: integerField({ required: true, min: 0 }),
    payoutPaise: integerField({ required: true, min: 0 }),
    serviceChargeBps: integerField({ required: true, min: 0 }),
    status: { type: String, enum: ["NEW", "CONTACTED"], default: "NEW" },
    contactedAt: { type: Date, default: null },
    contactedBy: { type: String, default: null },
  },
  baseOptions,
);
airaSellQuoteSchema.index({ tenantId: 1, createdAt: -1 });

export const AiraGoldBoardReading = mongoose.model("AiraGoldBoardReading", airaGoldBoardReadingSchema);
export const AiraSellQuote = mongoose.model("AiraSellQuote", airaSellQuoteSchema);
