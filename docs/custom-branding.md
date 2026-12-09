# Custom branding (admin panel white-labelling)

The platform can switch a jeweller's admin panel to the shop's own branding. When it's on, the
admin panel shows the shop's logo, colours and display name instead of Swarna Grow.

- **The switch:** `tenant.customBranding.enabled`, off by default. Only the platform can change it
  (`PUT /platform/tenants/:tenantId/custom-branding { enabled }`, audited as
  `PLATFORM_TENANT_CUSTOM_BRANDING_ENABLED` or `_DISABLED`). It lives outside `tenant.branding`, so
  the jeweller's own branding saves can't change it.
- **The branding itself:** what the jeweller sets in Settings → Branding (`branding.logoUploadId`,
  `primaryColor`, `accentColor`, `displayName`).
- **What the admin reads:** `GET /admin/branding/theme`, open to any signed-in staff member.
  - When the switch is on, it returns `{ enabled: true, displayName, logoUrl, primaryColor, accentColor, revision }`.
    The logo link is a short-lived signed URL.
  - When it's off, it returns `{ enabled: false }`.
- **Platform tenant detail:** `customBranding` holds the switch, whether a logo and colours are set,
  and a signed logo link for the preview.

## Admin panel

- **Theme colours:** brand colours are CSS variables in `app/globals.css` (`--wine*`, `--gold*`,
  `--side-*`, `--sk-maroon*`), set to the Swarna Grow values.
  - `src/lib/tenant-theme.ts` builds every shade from the two shop colours and keeps text readable:
    the primary colour is darkened until white text passes 4.5:1, gold text until it passes on white,
    and the sidebar is always a deep shade of the primary.
  - `TenantBrandingProvider` (inside `AdminShell`) applies these variables to `<html>` and also
    changes the tab title and icon.
  - When the admin closes, or the switch goes off, the provider removes everything it applied.
- **Logo and name:** the sidebar shows the shop's logo on a white tile (or its initials when there's no logo) and its name.
- **Always Swarna Grow:**
  - the platform panel
  - the jeweller login screen (the shop isn't known before login)
  - the customer web portal (it has its own branding)
  - the backup download page and emails
- **Mock mode:** open the admin with `?mockBranding=1` to preview (it's remembered for the tab), and `?mockBranding=0` to switch back.
