# Client intake templates

## Ecommerce products

**File:** [SwarnaGrow_Ecommerce_Product_Intake.xlsx](./SwarnaGrow_Ecommerce_Product_Intake.xlsx)

Share this workbook with the jeweller so they can list shop products. They paste **Google Drive** image share links (Viewer access). Only product fields — no tax, banners, or payment setup.

Regenerate after column changes:

```bash
npm run template:ecommerce-products
```

Import into the database is a separate internal script (not included in the template).

## Scheme migration (existing passbook customers)

**File:** [SwarnaGrow_Scheme_Migration_Intake.xlsx](./SwarnaGrow_Scheme_Migration_Intake.xlsx)

Share with the jeweller to collect **name, mobile, address, scheme dates, and current gold weight** (or cash paid + 22K rate) for bulk import into SwarnaGrow.

Regenerate:

```bash
npm run template:scheme-migration
```