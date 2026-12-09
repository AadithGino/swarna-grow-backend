import { z } from "zod";

export const dataBackupSettingsBody = z.object({
  enabled: z.boolean(),
  recipients: z
    .array(z.string().trim().toLowerCase().email().max(254))
    .max(5, "Up to 5 email addresses.")
    .transform((list) => [...new Set(list)]),
  frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
}).strict().refine((value) => !value.enabled || value.recipients.length > 0, {
  path: ["recipients"],
  message: "Add at least one email address to switch backups on.",
});

export const dataBackupRunParams = z.object({ runId: z.string().trim().min(4).max(80) });

/** Link codes are 43-character base64url strings. */
export const backupLinkParams = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9_-]{20,100}$/) });
