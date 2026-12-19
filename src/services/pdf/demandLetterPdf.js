const currency = (value) =>
  `Ksh. ${Number(value ?? 0).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}/=`;

const formatDate = (date) =>
  date
    ? new Date(date).toLocaleDateString("en-KE", {
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : "-";

/**
 * Parses the deadline days from the demandPeriod string.
 * Supports "7 days", "14 days", "21 days", or any custom number (e.g., "10 days").
 * Defaults to 7 if not provided or unparseable.
 */
const parseDeadlineDays = (periodStr) => {
  if (!periodStr) return 7;
  const match = String(periodStr).match(/(\d+)/);
  return match ? parseInt(match[1], 10) : 7;
};

/**
 * Collects every applicable reference invoice number for the demand letter.
 * Checks, in order:
 *   1. demandLetter.referenceInvoices (array of strings or invoice objects)
 *   2. demandLetter.invoices (array of invoice objects/strings)
 *   3. demandLetter.previousInvoiceRef (single string)
 *   4. demandLetter.invoice (single invoice object)
 * Returns a de-duplicated array of trimmed, non-empty strings.
 */
const collectReferenceInvoices = (demandLetter) => {
  const raw = [];

  const pushValue = (value) => {
    if (value == null) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) raw.push(trimmed);
      return;
    }
    if (typeof value === "object") {
      const num =
        value.invoiceNumber ??
        value.invoiceNo ??
        value.number ??
        value.ref ??
        value.reference;
      if (num != null) {
        const trimmed = String(num).trim();
        if (trimmed) raw.push(trimmed);
      }
    }
  };

  if (Array.isArray(demandLetter.referenceInvoices)) {
    demandLetter.referenceInvoices.forEach(pushValue);
  }
  if (Array.isArray(demandLetter.invoices)) {
    demandLetter.invoices.forEach(pushValue);
  }
  if (demandLetter.previousInvoiceRef) {
    pushValue(demandLetter.previousInvoiceRef);
  }
  if (demandLetter.invoice) {
    pushValue(demandLetter.invoice);
  }

  // De-duplicate while preserving order
  const seen = new Set();
  const unique = [];
  for (const value of raw) {
    if (!seen.has(value)) {
      seen.add(value);
      unique.push(value);
    }
  }
  return unique;
};

/**
 * Formal, landlord-voice demand letter styled to match the approved sample PDF:
 * serif typography, navy color scheme, centered letterhead with double rule,
 * right-aligned date on the reference row, payment details table with a
 * light-blue label column, signature rule and a bordered IMPORTANT callout.
 * IMPORTANT: The status (e.g., DRAFT, GENERATED) is intentionally excluded
 * from this template — no status heading, badge, label or value is rendered.
 */
export function buildDemandLetterHtml(demandLetter) {
  if (!demandLetter) {
    throw new Error("Demand Letter not found");
  }

  const tenant = demandLetter.tenant;
  const landlord = demandLetter.landlord;
  const property = demandLetter.property;
  const unit = demandLetter.unit;
  const invoice = demandLetter.invoice;

  if (!tenant) throw new Error("Tenant not found on Demand Letter");
  if (!landlord) throw new Error("Landlord not found on Demand Letter");

  const paymentFrequency = tenant.paymentPolicy
    ? tenant.paymentPolicy.charAt(0) + tenant.paymentPolicy.slice(1).toLowerCase()
    : "agreed";

  const deadlineDays = parseDeadlineDays(demandLetter.demandPeriod);
  const displayDeadline = demandLetter.demandPeriod || `${deadlineDays} days`;

  // Format values for the letter
  const outstandingAmountStr = currency(demandLetter.outstandingAmount);
  const rentAmountStr = currency(tenant.rent);
  const dueDateStr = formatDate(demandLetter.dueDate);
  const issueDateStr = formatDate(demandLetter.issueDate);
  const rentalPeriodStr = demandLetter.rentalPeriod || "the agreed period";

  // Reference invoices — display ALL applicable, de-duplicated invoice numbers
  // near the top on the "Our Ref" line. Never repeated elsewhere in the letter
  // and never diverted into the notes section.
  const referenceInvoices = collectReferenceInvoices(demandLetter);
  const referenceInvoicesLine = referenceInvoices.length
    ? referenceInvoices.join(", ")
    : "-";

  const landlordName = (landlord.name ?? "-").toString();
  const propertyLine = property
    ? `${property.name ?? ""}${
        unit?.unitNo ? ` · ${unit.unitNo}` : ""
      }`.trim()
    : "";
  const propertyAddress = property?.address ?? "";
  const contactLine =
    landlord.phone || landlord.email
      ? `Tel: ${landlord.phone ?? "-"} · ${landlord.email ?? "-"}`
      : "";

  const tenantAddressLines = [
    tenant.POBox ? `${tenant.POBox}` : "",
    unit?.unitNo ? `Unit ${unit.unitNo}` : "",
    tenant.contact ? `Tel: ${tenant.contact}` : "",
  ].filter(Boolean);

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    @page {
      size: A4;
      margin: 40px;
    }
    body {
      font-family: 'Times New Roman', 'Liberation Serif', Georgia, serif;
      color: #1f2933;
      line-height: 1.55;
      font-size: 13px;
      margin: 0;
      padding: 0;
    }

    /* ---------- Letterhead ---------- */
    .letterhead {
      text-align: center;
      margin-bottom: 0;
      padding-bottom: 12px;
      border-bottom: 3px double #1f3a5f;
    }
    .letterhead .landlord-name {
      text-transform: uppercase;
      font-weight: bold;
      font-size: 24px;
      letter-spacing: 0.5px;
      color: #1f3a5f;
      margin-bottom: 8px;
    }
    .letterhead .property-line {
      font-style: italic;
      font-size: 13px;
      color: #2c4a6e;
      margin-bottom: 6px;
    }
    .letterhead .property-address {
      font-size: 13px;
      color: #2c4a6e;
      margin-bottom: 6px;
    }
    .letterhead .contact-line {
      font-size: 12px;
      color: #4a5a6a;
    }

    /* ---------- Reference row ---------- */
    .ref-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-top: 18px;
      font-size: 13px;
      color: #1f2933;
    }
    .ref-left .ref-item {
      display: block;
      margin-bottom: 4px;
    }
    .ref-right {
      text-align: right;
      white-space: nowrap;
      padding-left: 20px;
    }

    /* ---------- Addressee ---------- */
    .to-section {
      margin-top: 24px;
      margin-bottom: 20px;
      font-size: 13px;
      line-height: 1.7;
    }
    .to-section .to-label {
      font-weight: bold;
      text-transform: uppercase;
      font-size: 11px;
      letter-spacing: 1px;
      color: #1f3a5f;
      margin-bottom: 6px;
    }
    .to-section .tenant-name {
      font-weight: bold;
      font-size: 14px;
    }

    .salutation {
      margin: 0 0 16px 0;
      font-size: 13px;
    }

    /* ---------- Subject ---------- */
    .subject {
      font-weight: bold;
      font-size: 14px;
      margin: 20px 0;
      text-decoration: underline;
      text-align: center;
      line-height: 1.4;
      color: #1f3a5f;
    }

    /* ---------- Body ---------- */
    .body-text {
      margin: 0 0 16px 0;
      text-align: justify;
      font-size: 13px;
      line-height: 1.65;
    }
    ul {
      margin: 4px 0 16px 24px;
      padding: 0;
      list-style: disc;
    }
    li {
      margin-bottom: 10px;
      font-size: 13px;
      line-height: 1.55;
    }

    /* ---------- Notes (dedicated notes block, italic with left bar) ---------- */
    .notes-block {
      margin: 18px 0;
      padding: 4px 0 4px 12px;
      border-left: 3px solid #c9d4e0;
      font-style: italic;
      font-size: 12px;
      color: #4a5a6a;
    }

    /* ---------- Payment details ---------- */
    .payment-details-title {
      font-weight: bold;
      text-transform: uppercase;
      letter-spacing: 1.5px;
      font-size: 12px;
      color: #1f3a5f;
      margin: 24px 0 10px 0;
    }
    .details-table {
      width: 100%;
      border-collapse: collapse;
      margin: 0 0 22px 0;
      font-size: 13px;
    }
    .details-table td {
      padding: 12px 14px;
      border: 1px solid #c9d4e0;
      vertical-align: middle;
    }
    .details-table td.label-cell {
      font-weight: normal;
      width: 42%;
      background-color: #eef2f8;
      color: #1f3a5f;
    }
    .details-table td.value-cell {
      background-color: #ffffff;
      font-weight: bold;
      text-align: right;
      color: #1f3a5f;
    }

    /* ---------- Closing ---------- */
    .closing {
      margin-top: 22px;
      font-size: 13px;
      line-height: 1.6;
    }
    .signature-block {
      margin-top: 48px;
      width: 220px;
    }
    .signature-block .signature-rule {
      border-top: 1px solid #1f2933;
      margin-bottom: 6px;
    }
    .signature-block .signature-name {
      font-weight: bold;
      font-size: 14px;
      color: #1f2933;
    }
    .signature-block .signature-title {
      font-style: italic;
      font-size: 13px;
      color: #4a5a6a;
    }

    /* ---------- IMPORTANT callout ---------- */
    .footer-note {
      margin-top: 30px;
      font-size: 12px;
      color: #1f2933;
      background-color: #f7fafc;
      border: 1px solid #c9d4e0;
      border-left: 4px solid #1f3a5f;
      padding: 12px 16px;
    }
    .footer-note .footer-label {
      font-weight: bold;
      text-transform: uppercase;
      color: #1f3a5f;
    }
  </style>
</head>
<body>
  <div class="letterhead">
    <div class="landlord-name">${landlordName}</div>
    ${propertyLine ? `<div class="property-line">${propertyLine}</div>` : ""}
    ${propertyAddress ? `<div class="property-address">${propertyAddress}</div>` : ""}
    ${contactLine ? `<div class="contact-line">${contactLine}</div>` : ""}
  </div>

  <div class="ref-row">
    <div class="ref-left">
      <span class="ref-item">Letter No: ${demandLetter.letterNumber ?? "-"}</span>
      <span class="ref-item">Our Ref: ${referenceInvoicesLine}</span>
    </div>
    <div class="ref-right">${issueDateStr}</div>
  </div>

  <div class="to-section">
    <div class="to-label">TO</div>
    <div class="tenant-name">${tenant.fullName ?? "-"}</div>
    ${tenantAddressLines.map((line) => `<div>${line}</div>`).join("")}
  </div>

  <p class="salutation">Dear Sir/Madam,</p>

  <div class="subject">
    RE: DEMAND FOR OUTSTANDING RENT BALANCE OF ${outstandingAmountStr} FOR ${rentalPeriodStr.toUpperCase()}
  </div>

  <p class="body-text">
    The Landlord, ${landlordName}, the lawful landlord and owner of the premises you currently occupy at ${property?.name ?? "the property"}${unit?.unitNo ? ` (${unit.unitNo})` : ""}, writes to formally demand payment of the outstanding rent balance of ${outstandingAmountStr} for the rental period (${rentalPeriodStr}), pursuant to the tenancy agreement executed between us.
  </p>

  <p class="body-text">
    As per the terms of the said agreement, you are required to pay rent equivalent to ${rentAmountStr} every ${paymentFrequency}, payable in advance on or before the due date of each payment period.
  </p>

  <p class="body-text">
    However, our records indicate that you have failed to remit the full rent payment for ${rentalPeriodStr}, which was due on ${dueDateStr}. This has resulted in an outstanding balance of ${outstandingAmountStr}, which remains unpaid to date.
  </p>

  <p class="body-text">
    We hereby demand that you settle the aforementioned outstanding balance in full within ${displayDeadline} from the date of this letter. Failure to comply with this demand shall leave the Landlord with no option but to take further legal action to recover the arrears, which may include but is not limited to:
  </p>
  <ul>
    <li>Initiating eviction proceedings in accordance with the law;</li>
    <li>Filing a civil suit for recovery of the outstanding amount plus interest and legal costs;</li>
    <li>Reporting the matter to relevant authorities including credit reference bureaus.</li>
  </ul>

  <p class="body-text">
    Kindly note that the Landlord reserves the right to charge interest on the outstanding balance at the prevailing market rate and to recover all legal costs incurred in pursuing this matter. If payment has already been made, please disregard this notice and contact us with proof of payment.
  </p>

  ${demandLetter.notes ? `<div class="notes-block">${demandLetter.notes}</div>` : ""}

  <div class="payment-details-title">
    PAYMENT DETAILS
  </div>
  <table class="details-table">
    <tr>
      <td class="label-cell">Outstanding Amount</td>
      <td class="value-cell">${outstandingAmountStr}</td>
    </tr>
    <tr>
      <td class="label-cell">Rental Period</td>
      <td class="value-cell">${rentalPeriodStr}</td>
    </tr>
    <tr>
      <td class="label-cell">Due Date</td>
      <td class="value-cell">${dueDateStr}</td>
    </tr>
    <tr>
      <td class="label-cell">Payment Deadline</td>
      <td class="value-cell">${displayDeadline} from date of this letter</td>
    </tr>
  </table>

  <p class="body-text">
    We trust that you will treat this matter with the urgency it deserves.
  </p>

  <div class="closing">
    Yours faithfully,
  </div>

  <div class="signature-block">
    <div class="signature-rule"></div>
    <div class="signature-name">${landlordName}</div>
    <div class="signature-title">Landlord</div>
  </div>

  <div class="footer-note">
    <span class="footer-label">IMPORTANT:</span> This is a formal demand for payment. Failure to respond may result in legal action without further notice.
  </div>
</body>
</html>
  `;
}

/**
 * Puppeteer footerTemplate for the demand letter -- renders on every
 * printed page via page.pdf({ displayHeaderFooter: true, footerTemplate }).
 * Must be self-contained inline CSS; external stylesheets are not applied
 * inside header/footer templates.
 */
export function buildDemandLetterFooterTemplate(demandLetter) {
  return `
    <div style="font-family: 'Times New Roman', 'Liberation Serif', Georgia, serif; font-size: 10px; color: #4a5a6a; text-align: center; width: 100%; padding-top: 5px; margin-top: 10px;">
      Letter Number: ${demandLetter?.letterNumber ?? "-"} · Generated on: ${formatDate(demandLetter?.generatedAt ?? demandLetter?.issueDate)} · Page <span class="pageNumber"></span> of <span class="totalPages"></span>
    </div>
  `;
}
