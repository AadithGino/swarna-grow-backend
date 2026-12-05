import { z } from "zod";

/** Micrograms as a decimal-digit string (or safe integer); service re-validates bounds. */
const quantityUg = z.union([
  z.string().trim().regex(/^\d{1,13}$/, "quantityUg must be a whole number of micrograms"),
  z.number().int().positive(),
]);
const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const leaseStatusList = z.string().trim().max(60).regex(/^[A-Z_,]+$/, "Invalid status filter");

export const goldLeaseQuoteBody = z.object({ quantityUg }).strict();

export const goldLeaseCustomerCreateBody = z
  .object({
    quantityUg,
    quoteRateVersionId: z.string().trim().min(1).max(80),
    termsVersionAccepted: z.string().trim().min(1).max(40),
  })
  .strict();

export const goldLeaseAdminCreateBody = z
  .object({
    quantityUg,
    quoteRateVersionId: z.string().trim().min(1).max(80),
    customerConsent: z.literal(true),
    remarks: z.string().trim().max(500).optional(),
  })
  .strict();

export const goldLeaseCloseBody = z
  .object({ reason: z.string().trim().max(500).optional() })
  .strict();

export const goldLeaseCreditBody = z
  .object({ remarks: z.string().trim().max(500).optional() })
  .strict();

export const goldLeaseSettingsPatchBody = z
  .object({
    expectedVersion: z.number().int().min(0),
    termMonths: z.number().int().min(1).max(60).optional(),
    minQuantityUg: quantityUg.optional(),
    monthlyBps: z.number().int().min(1).max(1_000).optional(),
    payAccruedOnEarlyClose: z.boolean().optional(),
    customerSelfServe: z.boolean().optional(),
    termsText: z.string().max(20_000).optional(),
  })
  .strict();

export const goldLeaseListQuery = z
  .object({
    status: leaseStatusList.optional(),
    customerId: z.string().trim().min(1).max(80).optional(),
    branchId: z.string().trim().min(1).max(80).optional(),
    cursor: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const goldLeaseCustomerListQuery = z
  .object({
    status: leaseStatusList.optional(),
    cursor: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const goldLeaseReturnsDueQuery = z
  .object({
    upTo: dateString.optional(),
    branchId: z.string().trim().min(1).max(80).optional(),
    cursor: z.string().trim().max(160).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();
