import { CUSTOMER_SEARCH_KEY_FIELDS, customerSearchKeys } from "../lib/fuzzy-search.js";
import mongoose from "mongoose";
import {
  CustomerStatus,
  KycStatus,
  KycType,
  NomineeRelationship,
} from "../constants/enums.js";
import {
  baseOptions,
  branchField,
  enumField,
  stringId,
  tenantField,
  versionField,
} from "./schema-helpers.js";

const kycSchema = new mongoose.Schema(
  {
    type: enumField(KycType),
    status: enumField(KycStatus, { default: KycStatus.NOT_SUBMITTED }),
    numberMasked: String,
    frontUploadId: String,
    backUploadId: String,
    submittedAt: Date,
    verifiedAt: Date,
    verifiedBy: String,
    rejectionReason: String,
  },
  { _id: false },
);
const nomineeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    relationship: enumField(NomineeRelationship, { required: true }),
    mobile: String,
    address: String,
    /** YYYY-MM-DD; the app used to pack this into `address`. */
    dateOfBirth: String,
    /** True when the nominee lives at the customer's address. */
    sameAddressAsCustomer: Boolean,
    /** Free-text note for the branch, kept apart from the address. */
    notes: String,
  },
  { _id: false },
);
const customerSchema = new mongoose.Schema(
  {
    _id: stringId("cus"),
    tenantId: tenantField,
    branchId: branchField,
    customerNumber: { type: String, required: true },
    passbookNumber: String,
    name: { type: String, required: true, trim: true },
    mobile: { type: String, required: true },
    email: String,
    address: String,
    passwordHash: { type: String, select: false },
    mustSetPassword: { type: Boolean, default: false },
    passwordSetAt: Date,
    status: enumField(CustomerStatus, { default: CustomerStatus.ACTIVE }),
    kyc: { type: kycSchema, default: () => ({}) },
    nominee: { type: nomineeSchema, default: null },
    fcmTokens: {
      type: [
        {
          tokenHash: String,
          tokenSealed: { type: String, select: false },
          deviceId: String,
          platform: String,
          updatedAt: Date,
        },
      ],
      select: false,
      default: [],
    },
    profileCompletedAt: Date,
    createdBy: String,
    // Demo Builder (plan section 4.1): inherited from the owning tenant at creation time by
    // every creation/import path once demo-provision.service.js lands (phase 3). Not yet set
    // by anything in this codebase.
    isDemo: { type: Boolean, default: false },
    securityVersion: { type: Number, default: 0, validate: { validator: (value) => value == null || Number.isSafeInteger(value), message: "{PATH} must be a safe integer" } },
    /** Internal mutex for one-active-scheme enrolment — not customer profile version. */
    enrolmentSerializationVersion: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: (value) => value == null || Number.isSafeInteger(value),
        message: "{PATH} must be a safe integer",
      },
    },
    version: versionField,
    /** Typo-tolerant search keys (words, sound keys, digits). Kept in sync by the hooks below. */
    searchKeys: { type: [String], select: false, default: undefined },
  },
  baseOptions,
);

/* ---- keep searchKeys in sync with name / mobile / numbers / email ---- */
const touchesSearchFields = (update) => {
  if (!update) return false;
  const sets = [update, update.$set, update.$setOnInsert, update.$unset].filter(Boolean);
  return sets.some((part) => CUSTOMER_SEARCH_KEY_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(part, field)));
};
customerSchema.pre("save", function setSearchKeys(next) {
  if (this.isNew || CUSTOMER_SEARCH_KEY_FIELDS.some((field) => this.isModified(field))) {
    this.searchKeys = customerSearchKeys(this);
  }
  next();
});
customerSchema.pre("insertMany", function setManySearchKeys(next, docs) {
  for (const doc of Array.isArray(docs) ? docs : [docs]) {
    if (doc && typeof doc === "object") doc.searchKeys = customerSearchKeys(doc);
  }
  next();
});
async function refreshSearchKeysAfterUpdate(query) {
  if (!touchesSearchFields(query.getUpdate())) return;
  const session = query.getOptions()?.session ?? null;
  const rows = await query.model
    .find(query.getFilter())
    .select(CUSTOMER_SEARCH_KEY_FIELDS.join(" "))
    .limit(500)
    .session(session)
    .lean();
  if (!rows.length) return;
  await query.model.bulkWrite(
    rows.map((row) => ({ updateOne: { filter: { _id: row._id }, update: { $set: { searchKeys: customerSearchKeys(row) } } } })),
    { session },
  );
}
for (const op of ["findOneAndUpdate", "updateOne", "updateMany"]) {
  customerSchema.post(op, async function afterUpdate() {
    await refreshSearchKeysAfterUpdate(this);
  });
}

customerSchema.index({ tenantId: 1, mobile: 1 }, { unique: true });
customerSchema.index(
  { tenantId: 1, branchId: 1, status: 1 },
  { partialFilterExpression: { "fcmTokens.0": { $exists: true } } },
);
customerSchema.index({ tenantId: 1, customerNumber: 1 }, { unique: true });
customerSchema.index(
  { tenantId: 1, passbookNumber: 1 },
  {
    unique: true,
    partialFilterExpression: {
      passbookNumber: { $exists: true, $type: "string", $gt: "" },
    },
  },
);
customerSchema.index({ tenantId: 1, branchId: 1, status: 1, createdAt: -1 });
customerSchema.index({ tenantId: 1, searchKeys: 1 });
customerSchema.index({
  tenantId: 1,
  name: "text",
  mobile: "text",
  customerNumber: "text",
});
export const Customer = mongoose.model("Customer", customerSchema);
