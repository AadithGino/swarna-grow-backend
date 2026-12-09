/**
 * Default Terms & Conditions and Privacy Policy for a jeweller, built from what the jeweller
 * has actually switched on in Settings → Operations (schemes, online store, digital gold,
 * KYC, customer app payments, ...). A section only appears when its module is live, so a
 * shop that runs only gold savings schemes never shows online-store or digital-gold terms.
 *
 * Output is plain HTML with h1/h2/p/ul only; every tenant value is escaped. The platform can
 * replace either page with the jeweller's own HTML (see legal-pages.service.js).
 */
import { escapeHtml } from "./html-sanitize.js";
import { presentDigitalMetalsAccessState } from "./digital-metals-access.js";
import { presentEcommerceAccessState } from "./ecommerce-access.js";
import { isPlanFeatureEnabled } from "./feature-entitlements.js";

const KYC_LABEL = { AADHAAR: "Aadhaar", PAN: "PAN card" };

/** Which modules and rules are live for this tenant; drives both documents. */
export function legalModulesForTenant(tenant) {
  const ops = tenant?.operations ?? {};
  const settings = tenant?.settings ?? {};
  const digitalMetals = presentDigitalMetalsAccessState(tenant).active;
  const kycMandatory = ops.kycMandatory ?? settings.requireKycForEnrolment === true;
  const kycForRedemption = ops.requireKycForRedemption ?? settings.requireKycForRedemption === true;
  const appWrite = ops.customerAppWriteEnabled ?? true;
  return {
    schemes: ops.schemesEnabled !== false,
    ecommerce: presentEcommerceAccessState(tenant).active,
    digitalMetals,
    goldLease: digitalMetals && isPlanFeatureEnabled(tenant, "goldLease"),
    kycMandatory,
    kycForRedemption,
    kycTypes: (ops.kycAllowedTypes?.length ? ops.kycAllowedTypes : ["AADHAAR", "PAN"]).map((t) => KYC_LABEL[t] ?? t),
    onlinePayments: appWrite && (ops.customerAppPaymentsEnabled ?? true),
    selfRegistration: ops.customerSelfRegistrationEnabled ?? true,
    selfEnrol: ops.customerSelfEnrolEnabled ?? true,
    passwordLogin: ops.customerLoginMode === "PASSWORD_ONLY",
    paymentReversalWindowHours: Number(ops.paymentReversalWindowHours ?? 48),
    redemptionApprovalRequired: ops.redemptionApprovalRequired ?? true,
    goldPurity: ops.goldPurity ?? "22K",
    multiSchemePerCustomer: ops.multiSchemePerCustomer ?? settings.oneActiveSchemePerCustomer !== true,
  };
}

/** Shop identity used in both documents. */
export function legalIdentity(tenant) {
  const name = tenant?.displayName || tenant?.branding?.displayName || tenant?.name || "the jeweller";
  const legalName = tenant?.name || name;
  const addr = tenant?.address ?? {};
  const address = [addr.line1, addr.city, addr.state, addr.pincode].filter(Boolean).join(", ");
  return {
    name,
    legalName,
    address,
    city: addr.city || "",
    gstin: tenant?.gstin || "",
    phone: tenant?.supportNumber || tenant?.mobile || "",
    email: tenant?.email || "",
  };
}

const h = (level, text) => `<h${level}>${escapeHtml(text)}</h${level}>`;
const p = (html) => `<p>${html}</p>`;
const ul = (items) => `<ul>${items.filter(Boolean).map((i) => `<li>${i}</li>`).join("")}</ul>`;
const e = escapeHtml;

function contactBlock(id) {
  const lines = [
    `<strong>${e(id.legalName)}</strong>`,
    id.address ? e(id.address) : null,
    id.gstin ? `GSTIN: ${e(id.gstin)}` : null,
    id.phone ? `Phone: <a href="tel:${e(id.phone.replace(/[^\d+]/g, ""))}">${e(id.phone)}</a>` : null,
    id.email ? `Email: <a href="mailto:${e(id.email)}">${e(id.email)}</a>` : null,
  ].filter(Boolean);
  return p(lines.join("<br>"));
}

function formatDate(date) {
  const d = date ? new Date(date) : new Date();
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
}

export function buildTemplateTermsHtml(tenant, { updatedAt } = {}) {
  const id = legalIdentity(tenant);
  const m = legalModulesForTenant(tenant);
  const n = e(id.name);
  const parts = [];
  const services = [
    m.schemes ? "gold savings schemes" : null,
    m.ecommerce ? "an online jewellery store" : null,
    m.digitalMetals ? "digital gold and silver" : null,
    m.goldLease ? "gold lease" : null,
  ].filter(Boolean);

  parts.push(h(1, "Terms and Conditions"));
  parts.push(p(`<em>Last updated: ${e(formatDate(updatedAt))}</em>`));
  parts.push(p(`These Terms and Conditions ("Terms") govern your use of the ${n} customer app, website and related services${services.length ? ` (including ${e(services.join(", "))})` : ""}, operated by ${e(id.legalName)} ("we", "us", "our"). By registering, logging in or using any of these services you agree to these Terms. If you do not agree, please do not use the services.`));

  parts.push(h(2, "Eligibility and your account"));
  parts.push(ul([
    "You must be at least 18 years old and capable of entering into a binding contract under Indian law.",
    m.passwordLogin
      ? "You sign in with your registered mobile number and a password. Keep your password confidential; you are responsible for all activity under your account."
      : "You sign in with your registered mobile number and a one-time password (OTP) sent to that number. Never share an OTP with anyone, including our staff.",
    m.selfRegistration
      ? "You may register yourself in the app. The details you give must be true, complete and kept up to date."
      : "Accounts are created by our staff at the store. The details you give must be true, complete and kept up to date.",
    "We may suspend or close an account that is used fraudulently, against these Terms or against the law.",
  ]));

  if (m.kycMandatory || m.kycForRedemption) {
    parts.push(h(2, "KYC (Know Your Customer)"));
    parts.push(p(`To comply with applicable law we may ask for identity documents (${e(m.kycTypes.join(" / "))}).`));
    parts.push(ul([
      m.kycMandatory ? "KYC must be completed before you can join a scheme or plan." : null,
      m.kycForRedemption ? "KYC must be completed before any redemption, sale or delivery of gold." : null,
      "We may refuse or hold a transaction until KYC is verified.",
    ]));
  }

  if (m.schemes) {
    parts.push(h(2, "Gold savings schemes"));
    parts.push(ul([
      "Each scheme has its own plan terms (instalment amount, duration, maturity benefit and redemption rules), shown to you before you join. Those plan terms form part of these Terms.",
      m.multiSchemePerCustomer ? "You may join more than one scheme at a time." : "Only one active scheme per customer is allowed at a time.",
      m.selfEnrol ? "You may join a scheme from the app or at the store." : "Schemes are joined at the store with the help of our staff.",
      `For weight-based plans, gold is credited at the ${e(m.goldPurity)} board rate published by us on the date the payment is confirmed. Gold rates change daily and past rates do not indicate future rates.`,
      "Missed or late instalments may reduce or remove the maturity benefit, as set out in the plan terms.",
      "Schemes are savings plans for purchasing jewellery from us. They are not deposits, investments or collective investment schemes, and amounts paid are not returned in cash except where the plan terms or the law allow.",
      m.redemptionApprovalRequired
        ? "Redemption at maturity, or early redemption where the plan allows it, requires approval by the store and is completed against jewellery purchased from us."
        : "Redemption at maturity, or early redemption where the plan allows it, is completed against jewellery purchased from us.",
      "Making charges, wastage, GST and other charges on the jewellery you choose apply as per store policy at the time of redemption, unless the plan terms say otherwise.",
    ]));
  }

  if (m.onlinePayments) {
    parts.push(h(2, "Payments"));
    parts.push(ul([
      "Online payments are processed by a licensed third-party payment gateway. We do not store your card, UPI PIN or net-banking details.",
      "A payment is credited only after the gateway confirms it. If money is debited but not confirmed, it is either credited to your account or refunded by the gateway as per its timelines.",
      `Payments recorded at the store may be corrected by the store within ${e(String(m.paymentReversalWindowHours))} hours in case of error.`,
      "Receipts are issued in the app for every confirmed payment. Please check them and contact us promptly about any mistake.",
    ]));
  }

  if (m.ecommerce) {
    parts.push(h(2, "Online store"));
    parts.push(ul([
      "Product images are for illustration. Actual weight, size and finish of handcrafted jewellery may vary slightly; the invoice shows the final details.",
      "Prices of gold and silver products depend on the metal rate at the time of order and may change until your order is confirmed.",
      "An order is accepted only when we confirm it. We may cancel an order because of pricing errors, stock or delivery limits, or suspected fraud, and refund any amount paid.",
      "Delivery times are estimates. Risk in the goods passes to you on delivery or collection. Please check the sealed package and report any damage at the time of delivery.",
      "Cancellation, return and exchange are as per the policy shown for each product or order. Customised or engraved items may not be returnable.",
      "Advance bookings, where offered, are governed by the booking terms shown at the time of booking.",
    ]));
  }

  if (m.digitalMetals) {
    parts.push(h(2, "Digital gold and silver"));
    parts.push(ul([
      "Digital gold or silver lets you buy metal in small quantities at our live buy rate and hold it in your account. Buy and sell rates are shown before you confirm and include applicable GST.",
      "Metal you hold is backed by physical metal kept by us or our appointed custodian. You can sell it back at our sell rate or redeem it for jewellery or coins, subject to minimum quantities and charges shown in the app.",
      "Trading may be paused at any time, for example during market disruptions or maintenance.",
      "Separate digital-metal terms shown in the app at the time of purchase also apply and prevail for those transactions.",
      "Digital gold is not regulated by SEBI or RBI. Metal prices can go down as well as up.",
    ]));
  }

  if (m.goldLease) {
    parts.push(h(2, "Gold lease"));
    parts.push(p("Where offered, you may lease digital gold you hold to us for a fixed term in return for the gold return shown at the time you start the lease. The lease terms shown in the app (tenure, return rate, early closure) apply to each lease. Leased gold cannot be sold or redeemed until the lease ends."));
  }

  parts.push(h(2, "Acceptable use"));
  parts.push(ul([
    "Do not misuse the app, try to access other accounts, interfere with its working or use it for unlawful purposes.",
    "All content, logos and trademarks in the app belong to us or our licensors.",
  ]));

  parts.push(h(2, "Limitation of liability"));
  parts.push(p("The services are provided on an \"as available\" basis. To the extent allowed by law, we are not liable for indirect or consequential loss, or for delays or failures caused by events outside our reasonable control, such as network, bank, payment-gateway or power failures. Nothing in these Terms limits your rights as a consumer under Indian law."));

  const extra = String(tenant?.operations?.termsAndConditions ?? "").trim();
  if (extra) {
    parts.push(h(2, "Additional terms from the store"));
    parts.push(extra.split(/\n{2,}/).map((para) => p(e(para).replace(/\n/g, "<br>"))).join(""));
  }

  parts.push(h(2, "Changes to these Terms"));
  parts.push(p("We may update these Terms from time to time. The updated version will be posted on this page with a new date. Continued use after an update means you accept the updated Terms."));

  parts.push(h(2, "Governing law and disputes"));
  parts.push(p(`These Terms are governed by the laws of India. Subject to your rights as a consumer, courts at ${id.city ? e(id.city) : "the place of our registered office"} shall have jurisdiction.`));

  parts.push(h(2, "Contact and grievances"));
  parts.push(p("For questions or complaints about these Terms or our services, contact us:"));
  parts.push(contactBlock(id));

  return parts.join("\n");
}

export function buildTemplatePrivacyHtml(tenant, { updatedAt } = {}) {
  const id = legalIdentity(tenant);
  const m = legalModulesForTenant(tenant);
  const n = e(id.name);
  const parts = [];

  parts.push(h(1, "Privacy Policy"));
  parts.push(p(`<em>Last updated: ${e(formatDate(updatedAt))}</em>`));
  parts.push(p(`This Privacy Policy explains how ${e(id.legalName)} ("we", "us", "our") collects, uses and protects your personal data when you use the ${n} customer app, website and services. We process personal data in line with the Digital Personal Data Protection Act, 2023 and other applicable Indian law.`));

  parts.push(h(2, "Data we collect"));
  parts.push(ul([
    "<strong>Identity and contact:</strong> name, mobile number, email address (if given), date of birth and nominee details you provide.",
    (m.kycMandatory || m.kycForRedemption) ? `<strong>KYC:</strong> ${e(m.kycTypes.join(" / "))} details and document images, used only to verify your identity and meet legal requirements.` : null,
    m.ecommerce ? "<strong>Delivery:</strong> delivery and billing addresses and order history." : null,
    (m.schemes || m.digitalMetals) ? `<strong>Account activity:</strong> ${e([m.schemes ? "schemes joined, instalments and redemptions" : null, m.digitalMetals ? "digital gold and silver holdings, buys and sells" : null].filter(Boolean).join("; "))}.` : null,
    m.onlinePayments ? "<strong>Payments:</strong> transaction reference, amount, status and payment method type. Card, UPI and bank credentials are handled by the payment gateway, not by us." : null,
    "<strong>Device and usage:</strong> app version, device type, notification token and basic logs used to keep the service secure and working.",
  ]));

  parts.push(h(2, "How we use your data"));
  parts.push(ul([
    "To create and manage your account and sign you in (including sending OTPs).",
    m.schemes ? "To run your savings schemes: record payments, credit gold, send reminders and process redemptions." : null,
    m.ecommerce ? "To process, deliver and support your store orders." : null,
    m.digitalMetals ? "To execute digital gold and silver transactions and keep your holdings statement." : null,
    "To send receipts, service messages and, where you allow it, offers by SMS, WhatsApp or app notification.",
    "To prevent fraud, meet tax, accounting and anti-money-laundering obligations, and respond to lawful requests.",
  ]));

  parts.push(h(2, "Who we share it with"));
  parts.push(p("We do not sell your personal data. We share it only as needed with:"));
  parts.push(ul([
    "Our technology provider, which hosts and operates the app on our behalf under contract and only on our instructions.",
    m.onlinePayments ? "Licensed payment gateways and banks, to process payments and refunds." : null,
    "SMS, WhatsApp and notification service providers, to deliver OTPs and messages.",
    m.ecommerce ? "Courier and logistics partners, to deliver orders." : null,
    m.digitalMetals ? "Custodians and trading partners for digital metals, where applicable." : null,
    "Government, tax or law-enforcement authorities when required by law.",
  ]));

  parts.push(h(2, "How long we keep it"));
  parts.push(p("We keep your data while your account is active and afterwards only as long as needed for the purposes above or as required by law (for example, tax and accounting records). You can ask us to delete your account from the app; some records may be retained where the law requires."));

  parts.push(h(2, "Your rights"));
  parts.push(ul([
    "Access a summary of your personal data and how it is used.",
    "Correct or update inaccurate data.",
    "Ask us to erase data that is no longer needed, subject to legal retention.",
    "Withdraw consent for optional uses such as marketing messages.",
    "Nominate another person to exercise your rights in case of death or incapacity.",
    "Raise a grievance with us, and if unresolved, with the Data Protection Board of India.",
  ]));

  parts.push(h(2, "Security"));
  parts.push(p("We use reasonable technical and organisational safeguards, including encrypted connections, access controls and audit logs, to protect your data. No system is completely secure, so please keep your login details and OTPs private."));

  parts.push(h(2, "Children"));
  parts.push(p("Our services are meant for adults. We do not knowingly collect data from anyone under 18 without verifiable parental consent."));

  parts.push(h(2, "Changes to this policy"));
  parts.push(p("We may update this policy from time to time. The updated version will be posted on this page with a new date."));

  parts.push(h(2, "Contact and grievance officer"));
  parts.push(p("For privacy questions, requests or complaints, contact us:"));
  parts.push(contactBlock(id));

  return parts.join("\n");
}
