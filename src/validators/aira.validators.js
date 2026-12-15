import { z } from "zod";

export const airaSellQuoteBody = z.object({
  mobile: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit mobile number."),
  grams: z.string().trim().regex(/^\d{1,4}(\.\d{1,3})?$/, "Enter gold in grams, up to 3 decimal places."),
}).superRefine((body, ctx) => {
  const grams = Number(body.grams);
  if (!Number.isFinite(grams) || grams <= 0 || grams > 5000) {
    ctx.addIssue({ code: "custom", path: ["grams"], message: "Enter between 0.001 g and 5000 g." });
  }
});

export const airaSellQuoteListQuery = z.object({
  status: z.enum(["NEW", "CONTACTED"]).optional(),
});

export const airaSellQuoteIdParam = z.object({
  quoteId: z.string().trim().min(4).max(80),
});
