import { z } from "zod";
import {
  AUTO_RATE_INTERVALS,
  AUTO_RATE_MAX_ADJUSTMENT_BPS,
  AUTO_RATE_MAX_ADJUSTMENT_PAISE,
  AUTO_RATE_SOURCES,
  NEBULA_ECOMMERCE_PURITIES,
} from "../lib/auto-rates.js";

const adjustment = z
  .object({
    type: z.enum(["NONE", "PERCENT", "PER_GRAM"]),
    bps: z.number().int().min(-AUTO_RATE_MAX_ADJUSTMENT_BPS).max(AUTO_RATE_MAX_ADJUSTMENT_BPS).optional(),
    paisePerGram: z
      .number()
      .int()
      .min(-AUTO_RATE_MAX_ADJUSTMENT_PAISE)
      .max(AUTO_RATE_MAX_ADJUSTMENT_PAISE)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.type === "PERCENT" && value.bps == null) {
      context.addIssue({ code: "custom", path: ["bps"], message: "Enter the percentage to add or take off." });
    }
    if (value.type === "PER_GRAM" && value.paisePerGram == null) {
      context.addIssue({ code: "custom", path: ["paisePerGram"], message: "Enter the rupees per gram to add or take off." });
    }
  });

const city = z.string().trim().min(2).max(80).optional();
const source = z.enum(AUTO_RATE_SOURCES).optional();
const interval = z.enum(AUTO_RATE_INTERVALS).optional();

export const autoRatesSchemeBody = z
  .object({
    enabled: z.boolean(),
    notify: z.boolean().default(false),
    adjustment: adjustment.default({ type: "NONE" }),
    source,
    interval,
    city,
  })
  .strict();

export const autoRatesEcommerceBody = z
  .object({
    enabled: z.boolean(),
    notify: z.boolean().default(false),
    adjustment: adjustment.default({ type: "NONE" }),
    source,
    interval,
    city,
    purities: z
      .array(z.enum(NEBULA_ECOMMERCE_PURITIES))
      .max(NEBULA_ECOMMERCE_PURITIES.length)
      .transform((list) => [...new Set(list)]),
  })
  .strict()
  .refine((value) => !value.enabled || value.purities.length > 0, {
    path: ["purities"],
    message: "Pick at least one purity to update automatically.",
  })
  .superRefine((value, context) => {
    if ((value.source ?? "AKGSMA") !== "NEBULA" && value.purities.includes("24K")) {
      context.addIssue({
        code: "custom",
        path: ["purities"],
        message: "24K is available when the store follows Nebula city rates.",
      });
    }
  });

export const autoRatesDigitalMetalsBody = z
  .object({
    enabled: z.boolean(),
    interval,
    city,
    buyAdjustment: adjustment.default({ type: "NONE" }),
    sellAdjustment: adjustment.default({ type: "NONE" }),
  })
  .strict();
