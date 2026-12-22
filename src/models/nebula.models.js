import mongoose from "mongoose";
import { baseOptions, integerField, optionalIntegerField } from "./schema-helpers.js";

const nebulaMetalRateReadingSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    source: { type: String, required: true, default: "NEBULA" },
    city: { type: String, required: true },
    rateDate: { type: String, required: true },
    gold24kRupees: optionalIntegerField({ min: 1 }),
    gold22kRupees: integerField({ required: true, min: 1 }),
    gold18kRupees: optionalIntegerField({ min: 1 }),
    confidence: String,
    stale: { type: Boolean, default: false },
    lastVerifiedAt: Date,
    fetchedAt: { type: Date, required: true },
  },
  baseOptions,
);
nebulaMetalRateReadingSchema.index({ city: 1, fetchedAt: -1 });
nebulaMetalRateReadingSchema.index({ city: 1, rateDate: -1, fetchedAt: -1 });

export const NebulaMetalRateReading = mongoose.model("NebulaMetalRateReading", nebulaMetalRateReadingSchema);
