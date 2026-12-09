import { z } from "zod";
import { LEGAL_HTML_MAX_LENGTH } from "../lib/html-sanitize.js";

export const publicLegalPageParams = z.object({
  tenantCode: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_-]+$/),
  kind: z.enum(["terms", "privacy"]),
}).strict();

const legalPageInput = z.object({
  customEnabled: z.boolean().optional(),
  customHtml: z.string().max(LEGAL_HTML_MAX_LENGTH).optional(),
}).strict();

export const platformLegalPagesBody = z.object({
  terms: legalPageInput.optional(),
  privacy: legalPageInput.optional(),
}).strict().refine((b) => b.terms || b.privacy, { message: "Send terms or privacy." });
