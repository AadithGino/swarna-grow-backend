import { maturityGoldRules } from "./maturity-gold-benefit.js";
import { PaymentPattern, ValueBasis } from "../constants/enums.js";
import { moneyRef } from "./money.js";
import { maskMobile } from "./mobile.js";
import { buildAmountSummary, planBenefitLabel } from "./plan-amount-summary.js";
import { normalizePlanFinancialRules } from "./plan-amount-normalize.js";
import { monthKey } from "./date.js";
import {
  customerHasRequiredProfileFields,
  hasNonEmptyCustomerAddress,
} from "./customer-profile-completion.js";
import { isKycMandatoryForEnrolment } from "./kyc-policy.js";
import { isOneActiveSchemePerCustomerEnforced } from "./tenant-enrolment-policy.js";
import { resolveIncludedBenefitPaise } from "./redemption-benefit-accounting.js";
import { normalizePhonePeEnvironment, phonePeSdkWebGatewayUrl } from "./phonepe-gateway-url.js";
import { env } from "../config/env.js";

export function withId(doc) {
  if (!doc || typeof doc !== "object") return doc;
  const id = doc.id ?? doc._id;
  if (!id) return doc;
  const rest = { ...doc };
  delete rest._id;
  return { ...rest, id: String(id) };
}

export function tenantPortalCapabilitiesDto(tenant) {
  if (!tenant) {
    return {
      customerSelfEnrol: true,
      schemesEnabled: true,
      customerSelfRegistration: true,
      kycMandatory: false,
      multiScheme: true,
      customerLoginMode: "OTP_ONLY",
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
    };
  }
  const ops = tenant.operations ?? {};
  return {
    customerSelfEnrol: ops.customerSelfEnrolEnabled !== false,
    schemesEnabled: ops.schemesEnabled !== false,
    customerSelfRegistration: ops.customerSelfRegistrationEnabled !== false,
    kycMandatory: isKycMandatoryForEnrolment(tenant),
    multiScheme: !isOneActiveSchemePerCustomerEnforced(tenant),
    customerLoginMode: ops.customerLoginMode ?? "OTP_ONLY",
    customerAppWriteEnabled: ops.customerAppWriteEnabled !== false,
    customerAppPaymentsEnabled:
      ops.customerAppWriteEnabled !== false &&
      ops.customerAppPaymentsEnabled !== false,
  };
}

/** One line for the store card, e.g. "12 MG Road, Kochi, Kerala 682016". */
function formatTenantAddress(address) {
  if (!address) return null;
  const tail = [address.state, address.pincode].filter(Boolean).join(" ");
  const line = [address.line1, address.city, tail].map((part) => String(part ?? "").trim()).filter(Boolean).join(", ");
  return line || null;
}

export function tenantBrandingDto(tenant) {
  if (!tenant) return null;
  const branding = tenant.branding ?? {};
  const primary = branding.primaryColor ?? "#730321";
  const accent = branding.accentColor ?? "#C9A227";
  const mc = tenant.integrationSecrets?.messageCentral;
  const mcVerified = Boolean(mc?.verifiedAt);
  return {
    tenantCode: tenant.code,
    displayName: branding.displayName ?? tenant.name,
    appDisplayName: branding.appDisplayName ?? branding.displayName ?? tenant.name,
    logoUrl: branding.logoUploadId ? `/uploads/${branding.logoUploadId}` : null,
    primaryColor: primary,
    accentColor: accent,
    foregroundColor: branding.foregroundColor ?? "#FFFFFF",
    contrastColor: branding.contrastColor ?? primary,
    splashBackgroundColor: branding.splashBackgroundColor ?? null,
    splashTagline: branding.splashTagline ?? null,
    splashEnabled: branding.splashEnabled !== false,
    otpLength: mcVerified ? Number(mc.otpLength ?? 6) : 6,
    /** Indian SMS only unless Message Central is verified (UAE selection is not implied). */
    authCountryCode: mcVerified ? String(mc.countryCode ?? "91").replace(/\D/g, "") || "91" : "91",
    supportNumber: tenant.supportNumber ?? tenant.mobile ?? null,
    city: tenant.city ?? branding.city ?? null,
    customerAppDesign: branding.customerAppDesign === "PORTAL" ? "PORTAL" : "DEFAULT",
    storeAddress: formatTenantAddress(tenant.address),
    storeHours: branding.storeHours || null,
    storeMapUrl: branding.storeMapUrl || null,
    whatsappNumber: branding.whatsappNumber || null,
    ...tenantPortalCapabilitiesDto(tenant),
  };
}

export function tenantResolveRow(tenant, resolvedBy) {
  return {
    id: tenant._id,
    ...tenantBrandingDto(tenant),
    resolvedBy,
    status: tenant.status ?? "ACTIVE",
  };
}

export function otpRequestDto(payload) {
  return {
    otpId: payload.otpId,
    channel: payload.channel ?? "SMS",
    maskedMobile: payload.maskedMobile,
    resendAvailableInSeconds: payload.resendAvailableInSeconds ?? 30,
    attemptsAllowed: payload.attemptsAllowed ?? 5,
    isRegistered: Boolean(payload.isRegistered),
    purpose: payload.purpose === "SIGNUP" || payload.purpose === "LOGIN" ? payload.purpose : undefined,
    expiresInSeconds: payload.expiresInSeconds,
    otpLength: payload.otpLength != null ? Number(payload.otpLength) : undefined,
    authCountryCode: payload.authCountryCode != null ? String(payload.authCountryCode) : undefined,
  };
}

/** True when all required profile fields are present (name, mobile, address, branch). */
export function isCustomerProfileComplete(customer) {
  if (!customer) return false;
  return customerHasRequiredProfileFields(customer);
}

export function customerProfileDto(customer, tenant, branch) {
  if (!customer) return null;
  const kyc = customer.kyc ?? {};
  const verified = kyc.status === "VERIFIED";
  return {
    id: customer._id,
    tenantId: customer.tenantId,
    customerNumber: customer.customerNumber,
    passbookNumber: customer.passbookNumber ?? null,
    name: customer.name,
    mobile: customer.mobile,
    mobileImmutable: true,
    email: customer.email ?? null,
    address: parseAddress(customer.address),
    branch: branch
      ? { id: branch._id, code: branch.code, name: branch.name }
      : null,
    memberSince: customer.createdAt,
    profileComplete: isCustomerProfileComplete(customer),
    profileCompleteness: profileCompleteness(customer),
    kyc: {
      status: kyc.status ?? "NOT_SUBMITTED",
      statusLabel: kycStatusLabel(kyc.status),
      type: kyc.type ?? null,
      numberMasked: kyc.numberMasked ?? null,
      canUpdate: !verified,
      verifiedAt: kyc.verifiedAt ?? null,
      rejectionReason: kyc.status === "REJECTED" ? (kyc.rejectionReason ?? null) : null,
    },
    nominee: mapNomineeDto(customer.nominee),
    nomineeEditable: true,
    status: customer.status,
    version: customer.version ?? 1,
    tenant: tenantBrandingDto(tenant),
  };
}

function parseAddress(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  return { line1: String(raw) };
}

function profileCompleteness(customer) {
  const slots = [
    Boolean(String(customer.name ?? "").trim() && customer.name !== "Customer"),
    hasNonEmptyCustomerAddress(customer.address),
    Boolean(customer.branchId),
  ];
  const filled = slots.filter(Boolean).length;
  return { filled, total: slots.length, complete: isCustomerProfileComplete(customer) };
}

function kycStatusLabel(status) {
  const map = {
    NOT_SUBMITTED: "Not submitted",
    SUBMITTED: "Under review",
    PENDING: "Under review",
    VERIFIED: "Verified",
    REJECTED: "Rejected",
  };
  return map[status] ?? status ?? "Not submitted";
}

const NOMINEE_RELATIONSHIP_LABEL = {
  SPOUSE: "Spouse",
  PARENT: "Parent",
  CHILD: "Child",
  SIBLING: "Sibling",
  RELATIVE: "Relative",
  FRIEND: "Friend",
  OTHER: "Other",
};

function mapNomineeDto(nominee) {
  if (!nominee) return null;
  return {
    ...nominee,
    relationshipLabel: NOMINEE_RELATIONSHIP_LABEL[nominee.relationship] ?? nominee.relationship,
    // Newer apps store notes apart from the address; older ones only had the address.
    notes: nominee.notes ?? nominee.address ?? null,
  };
}

function monthDistanceBetween(from, to) {
  return (
    (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
    Number(to.slice(5, 7)) -
    Number(from.slice(5, 7))
  );
}

function formatTargetCycleLabel(cycleKey) {
  if (!cycleKey || cycleKey.length < 7) return cycleKey ?? "";
  const [year, month] = cycleKey.split("-");
  const date = new Date(Number(year), Number(month) - 1, 1);
  return date.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

function buildTargetCycleOptions(scheme, quote) {
  const plan = scheme?.planSnapshot;
  const capped = plan?.flexibleRules?.cappedPhase;
  if (quote?.phase !== "CAPPED" || !capped?.allowFutureCyclePayment) {
    return { allowFutureCycleSelection: false, targetCycleOptions: [] };
  }
  const current = monthKey();
  const maxAdvance = capped.maxAdvanceCycles ?? 0;
  const currentRow = scheme?.cycles?.find((row) => row.cycle === current);
  const currentComplete = (currentRow?.remainingPaise ?? 0) <= 0;
  const targetCycleOptions = (scheme?.cycles ?? [])
    .map((row) => {
      const distance = monthDistanceBetween(current, row.cycle);
      const remainingPaise = Math.max(0, (row.capPaise ?? 0) - (row.paidPaise ?? 0));
      if (distance < 0 || remainingPaise <= 0) return null;
      if (distance > 0) {
        if (!currentComplete) return null;
        if (distance > maxAdvance) return null;
        for (const other of scheme.cycles ?? []) {
          const d = monthDistanceBetween(current, other.cycle);
          const otherRemaining = Math.max(0, (other.capPaise ?? 0) - (other.paidPaise ?? 0));
          if (d > 0 && d < distance && otherRemaining > 0) return null;
        }
      }
      return {
        cycle: row.cycle,
        label: formatTargetCycleLabel(row.cycle),
        remaining: moneyRef(remainingPaise),
        isCurrentCycle: distance === 0,
      };
    })
    .filter(Boolean);
  return {
    allowFutureCycleSelection: targetCycleOptions.length > 1,
    targetCycleOptions,
  };
}

function fixedPaymentHints(scheme, quote) {
  if (quote?.model !== "FIXED") return null;
  const pr = scheme?.planSnapshot?.paymentRules ?? {};
  const bits = [];
  if (pr.partialPaymentAllowed) bits.push("Partial instalment payments are allowed.");
  if (pr.advancePaymentAllowed) {
    const max = Number(pr.maxAdvanceInstallments ?? 0);
    bits.push(
      max > 0
        ? `You can pay the current due instalment plus up to ${max} future instalment(s) in one online payment.`
        : "Only the current due instalment can be paid online.",
    );
  }
  return bits.length ? bits.join(" ") : null;
}

export function enrichPayableRange(quote, scheme) {
  const helperBits = [];
  if (quote.contributionIsOptional) {
    helperBits.push("Contributions are optional in this phase.");
    helperBits.push("Unused monthly allowance does not carry forward.");
    helperBits.push("Paid amounts remain in your scheme permanently.");
  }
  const fixedHints = fixedPaymentHints(scheme, quote);
  if (fixedHints) helperBits.push(fixedHints);
  if (quote.gatewayCheckoutMaxReason === "PHONEPE_CHECKOUT_CEILING" && quote.gatewayCheckoutMaxPaise) {
    helperBits.push(
      `Online checkout is limited to ${moneyRef(quote.gatewayCheckoutMaxPaise).amountDisplay} per transaction for this payment provider.`,
    );
  }
  const maxPayablePaise = quote.maxPayablePaise ?? 0;
  const remainingPaise = quote.remainingPaise ?? maxPayablePaise;
  const cycleCapPaise =
    quote.capPaise ??
    (quote.phase === "CAPPED" && remainingPaise >= 0 && quote.paidPaise != null
      ? remainingPaise + Number(quote.paidPaise)
      : null);
  const paidThisCyclePaise =
    quote.paidPaise ??
    (cycleCapPaise != null ? Math.max(0, Number(cycleCapPaise) - remainingPaise) : null);
  const quickAmounts = buildQuickAmounts({ ...quote, maxPayablePaise: remainingPaise });
  const positionVersion =
    quote.expectedPositionVersion ??
    quote.positionVersion ??
    scheme?.positionVersion ??
    scheme?.version ??
    0;
  const cycleSelection = buildTargetCycleOptions(scheme, quote);
  return {
    model: quote.model,
    phase: quote.phase ?? null,
    targetCycle: quote.targetCycle ?? null,
    contributionIsOptional: quote.contributionIsOptional !== false,
    payable: quote.payable !== false,
    minPayable: moneyRef(quote.minPayablePaise ?? 0),
    maxPayable: moneyRef(remainingPaise),
    suggested: moneyRef(
      Math.min(
        quote.suggestedPaise ??
          (quote.model === "FIXED" ? quote.minPayablePaise : null) ??
          remainingPaise,
        remainingPaise,
      ),
    ),
    cycleCap: cycleCapPaise != null ? moneyRef(cycleCapPaise) : null,
    paidThisCycle: paidThisCyclePaise != null ? moneyRef(paidThisCyclePaise) : null,
    remainingThisCycle: moneyRef(remainingPaise),
    multipleOfPaise: quote.paymentIncrementPaise ?? 1,
    multipleOf: moneyRef(quote.paymentIncrementPaise ?? 1),
    isMandatory: quote.isMandatory === true,
    maxReason:
      quote.maxReason ??
      (remainingPaise === 0 ? "CYCLE_CAP_REACHED" : quote.payable === false ? "NOTHING_DUE" : null),
    finalRemainderException: Boolean(quote.allowFinalRemainderBelowMinimum || quote.finalRemainderBelowMinimum),
    helperText: helperBits.join(" "),
    quickAmounts,
    nextCycleAction: quote.nextCycleAction ?? null,
    positionVersion,
    paidMoneyNeverExpires: true,
    unusedAllowanceCarriesForward: false,
    allowFutureCycleSelection: cycleSelection.allowFutureCycleSelection,
    targetCycleOptions: cycleSelection.targetCycleOptions,
    advancePaymentAllowed:
      quote.advancePaymentAllowed ??
      Boolean(scheme?.planSnapshot?.paymentRules?.advancePaymentAllowed),
    maxAdvanceInstallments:
      quote.maxAdvanceInstallments ??
      scheme?.planSnapshot?.paymentRules?.maxAdvanceInstallments ??
      null,
    partialPaymentAllowed:
      quote.partialPaymentAllowed ??
      Boolean(scheme?.planSnapshot?.paymentRules?.partialPaymentAllowed),
    currentInstallmentNumber: quote.currentInstallmentNumber ?? quote.installmentNumber ?? null,
    reservedPaise: quote.reservedPaise ?? 0,
    gatewayCheckoutMaxPaise: quote.gatewayCheckoutMaxPaise ?? null,
    gatewayCheckoutMaxReason: quote.gatewayCheckoutMaxReason ?? null,
    allowedAmountsPaise: quote.allowedAmountsPaise ?? null,
    expectedPositionVersion: positionVersion,
    reservationExpiresAt: quote.reservationExpiresAt ?? null,
  };
}

function buildQuickAmounts(quote) {
  const max = quote.maxPayablePaise ?? 0;
  const min = quote.minPayablePaise ?? 0;
  if (max <= 0) return [];
  const candidates = [min, max];
  if (max > min) candidates.push(Math.round((min + max) / 2));
  const minimum = quote.phase === "CAPPED" && !quote.allowFinalRemainderBelowMinimum
    ? quote.phaseMinimumPaymentPaise ?? 0
    : 0;
  const leavesSmallRemainder = (n) => max - n > 0 && max - n < minimum;
  return [...new Set(candidates.filter((n) => n > 0 && !leavesSmallRemainder(n)))].map((n) => moneyRef(n));
}

export function publicPayPageDto({ link, tenant, customer, scheme, canPay, message }) {
  const branding = tenantBrandingDto(tenant);
  return {
    linkId: link._id,
    status: link.status,
    jeweller: branding,
    customerName: customer?.name ?? null,
    maskedMobile: customer?.mobile ? maskMobile(customer.mobile) : null,
    schemeLabel: scheme?.enrollmentNumber ?? scheme?.planSnapshot?.displayName ?? scheme?.planSnapshot?.name ?? null,
    installmentLabel: scheme?.paymentPattern === "FIXED" ? "Fixed instalment" : "Flexible contribution",
    dueDate: link.dueDate ?? link.expiresAt ?? null,
    amount: moneyRef(link.amountPaise ?? 0),
    canPay: Boolean(canPay),
    expiredOrCancelledMessage: message ?? null,
    supportNumber: branding?.supportNumber ?? null,
    expiresAt: link.expiresAt,
  };
}

/** Gold bought by a paid instalment, for the success screen; omitted for cash schemes. */
function receiptGold(payment) {
  const mg = Number(payment?.weightMg);
  if (!Number.isFinite(mg) || mg <= 0) return {};
  const rate = Number(payment?.ratePerGramPaise);
  return {
    goldCreditedMg: Math.round(mg),
    ...(Number.isFinite(rate) && rate > 0 ? { goldRatePaise: Math.round(rate) } : {}),
  };
}

export function paymentPollStatusDto({ link, payment, scheme }) {
  const state = derivePaymentUiState(link, payment);
  return {
    linkId: link._id,
    status: state,
    processing: state === "PROCESSING",
    paid: state === "PAID",
    failed: state === "FAILED",
    receipt: payment?.status === "SUCCESS"
      ? { paymentId: payment._id, receiptNumber: payment.receiptNumber, paidAt: payment.paidAt, ...receiptGold(payment) }
      : null,
    updatedScheme: scheme ? withId(scheme) : null,
    retryAfterSeconds: state === "PROCESSING" ? 3 : null,
  };
}

export function derivePaymentIntentUiState(intent, payment) {
  if (intent.status === "SUCCEEDED" || payment?.status === "SUCCESS") return "PAID";
  if (intent.status === "EXPIRED") return "EXPIRED";
  if (intent.status === "CANCELLED") return "CANCELLED";
  if (intent.status === "FAILED" || payment?.status === "FAILED" || payment?.status === "REVERSED") {
    return "FAILED";
  }
  return "PROCESSING";
}

export function paymentIntentPollDto({ intent, payment, scheme }) {
  const state = derivePaymentIntentUiState(intent, payment);
  return {
    intentId: intent._id,
    status: state,
    processing: state === "PROCESSING",
    paid: state === "PAID",
    failed: state === "FAILED",
    receipt: payment?.status === "SUCCESS"
      ? { paymentId: payment._id, receiptNumber: payment.receiptNumber, paidAt: payment.paidAt, ...receiptGold(payment) }
      : null,
    updatedScheme: scheme ? withId(scheme) : null,
    retryAfterSeconds: state === "PROCESSING" ? 3 : null,
  };
}

/** UI poll status — maps link + payment storage states. */
export function derivePaymentUiState(link, payment) {
  if (link.status === "PAID" || payment?.status === "SUCCESS") return "PAID";
  if (link.status === "EXPIRED") return "EXPIRED";
  if (link.status === "CANCELLED") return "CANCELLED";
  if (payment?.status === "FAILED" || payment?.status === "REVERSED") return "FAILED";
  if (payment?.status === "PENDING") return "PROCESSING";
  return "PROCESSING";
}

export function paymentLinkDto(link, token) {
  const linkId = link._id ?? link.id;
  return {
    id: linkId,
    paymentLinkId: linkId,
    token: token ?? undefined,
    gatewayUrl: link.url ?? (token ? `/pay/${token}` : undefined),
    amount: moneyRef(link.amountPaise ?? 0),
    status: link.status,
    expiresAt: link.expiresAt,
    transactionId: link.paymentId ?? null,
  };
}

/** PhonePe SDK checkout payload for fixed-scheme app clients (Flutter). */
export function paymentLinkSdkCheckoutDto(linkRow, linkToken, extras = {}) {
  const linkId = linkRow._id ?? linkRow.id ?? linkRow.paymentLinkId;
  const sdkToken = extras.sdkToken ?? extras.token ?? null;
  const phonePeEnvironment = normalizePhonePeEnvironment(extras.phonePeEnvironment);
  const gatewayUrl =
    extras.gatewayUrl
    ?? (sdkToken ? phonePeSdkWebGatewayUrl(sdkToken, phonePeEnvironment) : null)
    ?? (linkRow.url ?? (linkToken ? `/pay/${linkToken}` : undefined));
  return {
    checkoutKind: "SDK_ORDER",
    provider: "PHONEPE",
    id: linkId,
    paymentLinkId: linkId,
    schemeId: linkRow.schemeId ?? extras.schemeId ?? null,
    token: sdkToken,
    sdkToken,
    merchantOrderId: extras.merchantOrderId ?? linkId,
    providerOrderId: extras.providerOrderId ?? null,
    paymentId: extras.paymentId ?? linkRow.paymentId ?? null,
    amount: moneyRef(linkRow.amountPaise ?? 0),
    status: linkRow.status ?? "CREATED",
    expiresAt: linkRow.expiresAt ?? null,
    statusPollUrl: linkId ? `/app/payments/${linkId}/status` : null,
    retryAfterSeconds: extras.retryAfterSeconds ?? 3,
    linkToken: linkToken ?? undefined,
    gatewayUrl,
    paymentUrl: gatewayUrl,
    phonePeEnvironment,
  };
}

export function paymentIntentAppDto(intent, extras = {}) {
  const positionVersion = intent.positionVersion ?? extras.positionVersion ?? 0;
  const sdkToken = extras.token ?? extras.sdkToken ?? null;
  const hostedUrl = extras.redirectUrl ?? extras.paymentUrl ?? null;
  const phonePeEnvironment = normalizePhonePeEnvironment(extras.phonePeEnvironment);
  const sdkGatewayUrl =
    extras.gatewayUrl ?? (sdkToken ? phonePeSdkWebGatewayUrl(sdkToken, phonePeEnvironment) : null);
  const checkoutKind = hostedUrl ? "HOSTED_REDIRECT" : sdkToken ? "SDK_ORDER" : null;
  const paymentUrl = hostedUrl ?? sdkGatewayUrl;
  return {
    checkoutKind,
    provider: checkoutKind ? "PHONEPE" : null,
    phonePeEnvironment: checkoutKind ? phonePeEnvironment : null,
    id: intent._id,
    intentId: intent._id,
    schemeId: intent.schemeId,
    targetCycle: intent.targetCycle ?? null,
    amount: moneyRef(intent.amountPaise ?? 0),
    status: intent.status,
    positionVersion,
    expiresAt: intent.reservationExpiresAt ?? extras.expiresAt ?? null,
    paymentUrl,
    gatewayUrl: paymentUrl ?? undefined,
    token: sdkToken,
    sdkToken,
    merchantOrderId: extras.merchantOrderId ?? intent._id,
    statusPollUrl: `/app/payment-intents/${intent._id}`,
    paymentId: intent.paymentId ?? extras.paymentId ?? null,
    providerOrderId: intent.providerOrderId ?? extras.providerOrderId ?? null,
    retryAfterSeconds: extras.retryAfterSeconds ?? 3,
    auditEventId: extras.auditEventId ?? null,
  };
}

export function paymentIntentCancelDto(intent, payment, scheme) {
  return {
    intentId: intent._id,
    intentStatus: intent.status,
    paymentId: payment?._id ?? intent.paymentId,
    paymentStatus: payment?.status ?? "FAILED",
    positionVersion: scheme?.positionVersion ?? null,
    reservationReleased: intent.status === "CANCELLED",
  };
}

export function enrolPaymentResponse(paymentType, payload) {
  if (paymentType === "FIXED_PAYMENT_LINK") {
    return { paymentType, paymentLink: payload };
  }
  return { paymentType: "FLEXIBLE_PAYMENT_INTENT", paymentIntent: payload };
}

function valueBasisLabel(valueBasis) {
  if (valueBasis === ValueBasis.GOLD_WEIGHT) return "Gold savings";
  return "Rupee savings";
}

function paymentPatternLabel(plan) {
  if (plan.oneTimeRules) return "One upfront payment";
  if (plan.collectionRules) return "Scheduled collections";
  if (plan.paymentPattern === PaymentPattern.FLEXIBLE) return "Pay as you like, then monthly";
  return "Fixed monthly";
}

function buildFlexibleSummary(plan) {
  if (plan.paymentPattern !== PaymentPattern.FLEXIBLE) return null;
  const flex = plan.flexibleRules ?? {};
  const phase = flex.flexiblePhase ?? {};
  const free = flex.flexiblePhaseCycles ?? null;
  const capped = flex.cappedPhaseCycles ?? null;
  const explainer =
    String(plan.description ?? "").trim() ||
    (free != null && capped != null
      ? `Contribute any amount for the first ${free} cycles. From cycle ${(free ?? 0) + 1}, pay up to your snapshotted monthly average (plus plan rules).`
      : null);
  return {
    freeWindowMonths: free,
    lockWindowMonths: capped,
    explainer,
    minPerPayment:
      phase.minimumPaymentPaise != null ? moneyRef(phase.minimumPaymentPaise) : null,
    maxPerPayment:
      phase.maximumPaymentPaise != null ? moneyRef(phase.maximumPaymentPaise) : null,
  };
}

function buildPlanHighlights(plan) {
  const highlights = [];
  const benefit = planBenefitLabel(plan);
  if (plan.oneTimeRules) {
    highlights.push("One full payment at enrolment");
  } else if (plan.collectionRules) {
    highlights.push(`Choose ${plan.collectionRules.frequencies.map((frequency) => frequency.toLowerCase()).join(", ")} collection`);
  } else if (plan.paymentPattern === PaymentPattern.FIXED) {
    const count = plan.installmentCount ?? plan.durationMonths;
    if (count) highlights.push(`${count} monthly payments`);
    const rules = plan.amountRules ?? {};
    if (rules.amountMode === "JEWELLER_FIXED") highlights.push("Same instalment every month");
    if (rules.amountMode === "CUSTOMER_CHOSEN") highlights.push("You choose your monthly amount within plan limits");
  } else {
    const flex = plan.flexibleRules ?? {};
    if (flex.flexiblePhaseCycles) {
      highlights.push(`${flex.flexiblePhaseCycles} flexible contribution cycles`);
    }
    if (flex.cappedPhaseCycles) {
      highlights.push(`${flex.cappedPhaseCycles} capped cycles after averaging`);
    }
    highlights.push("Paid amounts never expire");
  }
  if (benefit) highlights.push(benefit);
  return highlights;
}

function mapPlanEnrolUi(plan, enrolCheck) {
  const rules = plan.amountRules ?? {};
  const schedule = plan.scheduleRules ?? {};
  return {
    amountMode: rules.amountMode ?? null,
    fixedAmount: rules.fixedAmountPaise != null ? moneyRef(rules.fixedAmountPaise) : null,
    slabs: Array.isArray(rules.slabsPaise) ? rules.slabsPaise.map((p) => moneyRef(p)) : [],
    minInstallment:
      rules.minInstallmentPaise != null ? moneyRef(rules.minInstallmentPaise) : null,
    maxInstallment:
      rules.maxInstallmentPaise != null ? moneyRef(rules.maxInstallmentPaise) : null,
    multipleOf: rules.multipleOfPaise != null ? moneyRef(rules.multipleOfPaise) : null,
    firstInstallmentModeDefault: schedule.firstInstallmentModeDefault ?? "COLLECT_NOW",
    firstInstallmentModeEditable: schedule.firstInstallmentModeEditable !== false,
    firstInstallmentRequired:
      enrolCheck?.firstInstallmentRequired ??
      (schedule.firstInstallmentModeDefault !== "START_NEXT_CYCLE"),
    termsText: plan.termsText ?? null,
  };
}

export function mapCustomerPlanListItem(plan, enrolCheck) {
  normalizePlanFinancialRules(plan);
  const id = String(plan._id ?? plan.id ?? "");
  const amountSummary =
    plan.amountSummary && typeof plan.amountSummary === "object" && plan.amountSummary.label
      ? plan.amountSummary
      : buildAmountSummary(plan);
  const goldBonus = maturityGoldRules(plan);
  const benefitLabel = planBenefitLabel(plan);
  const paymentPattern = plan.paymentPattern;
  const rules = plan.amountRules ?? {};
  return {
    id,
    code: plan.code,
    displayName: plan.displayName ?? plan.name,
    name: plan.displayName ?? plan.name,
    description: plan.description ?? null,
    valueBasis: plan.valueBasis,
    valueBasisLabel: valueBasisLabel(plan.valueBasis),
    paymentPattern,
    paymentPatternLabel: paymentPatternLabel(plan),
    ...(plan.oneTimeRules ? { installmentCount: 1 } : {}),
    durationMonths: plan.durationMonths,
    amountSummary,
    amountRules: {
      amountMode: rules.amountMode ?? amountSummary.amountMode ?? null,
      fixedAmountPaise: rules.fixedAmountPaise ?? null,
      slabsPaise: rules.slabsPaise ?? [],
      minInstallmentPaise: rules.minInstallmentPaise ?? null,
      maxInstallmentPaise: rules.maxInstallmentPaise ?? null,
      multipleOfPaise: rules.multipleOfPaise ?? null,
    },
    scheduleRules: plan.scheduleRules ?? null,
    ...(plan.collectionRules ? { collectionRules: plan.collectionRules } : {}),
    ...(plan.oneTimeRules ? { oneTimeRules: plan.oneTimeRules } : {}),
    termsText: plan.termsText ?? null,
    enrol: mapPlanEnrolUi(plan, enrolCheck),
    benefitLabel,
    benefitType: goldBonus || plan.oneTimeRules ? "GOLD_BENEFIT" : plan.benefit?.type ?? null,
    ...(goldBonus ? { maturityGoldBonus: goldBonus } : {}),
    highlights: buildPlanHighlights(plan),
    flexibleSummary: buildFlexibleSummary(plan),
    canEnrol: enrolCheck?.canEnrol ?? true,
    blockedReason: enrolCheck?.canEnrol === false ? enrolCheck.blockers?.[0]?.message ?? null : null,
  };
}

export function mapPastSchemeRow(scheme, redemption) {
  const displayMode =
    scheme.displayMode ??
    (scheme.paymentPattern === "FIXED"
      ? "FIXED"
      : scheme.flexiblePhase === "FLEXIBLE"
        ? "FLEXIBLE_FREE_WINDOW"
        : "FLEXIBLE_LOCK_WINDOW");
  return {
    id: scheme._id,
    schemeNumber: scheme.enrollmentNumber,
    planName: scheme.planSnapshot?.displayName ?? scheme.planSnapshot?.name,
    closureType: redemption?.closureType ?? (scheme.status === "CLOSED_PREMATURE" ? "PREMATURE" : "MATURITY"),
    closedAt: redemption?.completedAt ?? scheme.updatedAt,
    finalValue: moneyRef(redemption?.settlementPaise ?? scheme.totals?.amountPaidPaise ?? 0),
    benefitReceived: moneyRef(resolveIncludedBenefitPaise(redemption)),
    redemptionMode: redemption?.mode ?? null,
    billNumber: redemption?.billNumber ?? null,
    closureReceiptUrl: redemption?.receiptUrl ?? null,
    passbookAvailable: true,
    displayMode,
  };
}

export {
  mapCustomerNotification as mapNotification,
  buildNotificationContext,
  countUnreadDedupedNotifications,
  dedupeCustomerNotificationRows,
} from "./customer-notification-dto.js";

export { maskMobile };
