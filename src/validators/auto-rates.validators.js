import { z } from "zod";
import {
  AUTO_RATE_ECOMMERCE_PURITIES,
  AUTO_RATE_MAX_ADJUSTMENT_BPS,
  AUTO_RATE_MAX_ADJUSTMENT_PAISE,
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

export const autoRatesSchemeBody = z
  .object({
    enabled: z.boolean(),
    notify: z.boolean().default(false),
    adjustment: adjustment.default({ type: "NONE" }),
  })
  .strict();

export const autoRatesEcommerceBody = z
  .object({
    enabled: z.boolean(),
    notify: z.boolean().default(false),
    adjustment: adjustment.default({ type: "NONE" }),
    purities: z
      .array(z.enum(AUTO_RATE_ECOMMERCE_PURITIES))
      .max(AUTO_RATE_ECOMMERCE_PURITIES.length)
      .transform((list) => [...new Set(list)]),
  })
  .strict()
  .refine((value) => !value.enabled || value.purities.length > 0, {
    path: ["purities"],
    message: "Pick at least one purity to update automatically.",
  });
