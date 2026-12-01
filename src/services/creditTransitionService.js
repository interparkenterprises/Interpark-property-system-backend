import prisma from '../lib/prisma.js';
import { generateInvoiceNumber } from '../utils/invoiceHelpers.js';
import { getPolicyMonths } from './rentCalculation.js';
import { isTenantFrozenOn } from './tenantFreeze.js';
import {
  APP_TIMEZONE, toDateKey, todayKeyInAppTimezone, hasPeriodStarted,
  resolvePeriodWindow, dateKeyToUtcNoon
} from './billingPeriodUtils.js';

const CREDIT = 'CREDIT';
const DEFAULT_BATCH_LIMIT = 200;
const EPSILON = 0.01;
const OPEN_INVOICE_STATUSES = ['UNPAID', 'PARTIAL', 'OVERDUE'];

export class CreditTransitionDeferred extends Error {
  constructor(reason, details = {}) {
    super(`CREDIT transition deferred: ${reason}`);
    this.name = 'CreditTransitionDeferred';
    this.reason = reason;
    this.details = details;
  }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Local anchor helpers.
//
// These mirror the private helpers in paymentReport.controller.js
// (parsePaymentPeriodToDate / normalizeToMonthStart / resolveNextBillingAnchor)
// so the credit transition resolves the SAME target period the controller
// would resolve for the next billing anchor. They are pure date/lookup
// helpers — no payment-allocation or invoice-generation logic is duplicated.
// ---------------------------------------------------------------------------

function normalizeToMonthStart(date) {
  const d = new Date(date);
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function parsePaymentPeriodToDate(paymentPeriod) {
  if (!paymentPeriod) return null;
  if (paymentPeriod instanceof Date) return paymentPeriod;

  const monthNames = [
    'january','february','march','april','may','june',
    'july','august','september','october','november','december'
  ];

  // "Month YYYY" / "Month YYYY - Month YYYY" form FIRST (same priority as
  // the controller's parser — `new Date("February 2027 - April 2027")`
  // is engine-dependent and must not be relied on).
  const match = String(paymentPeriod).match(/^([A-Za-z]+)\s+(\d{4})/);
  if (match) {
    const mIdx = monthNames.indexOf(match[1].toLowerCase());
    if (mIdx >= 0) {
      return new Date(parseInt(match[2], 10), mIdx, 1);
    }
  }

  const iso = new Date(paymentPeriod);
  if (!isNaN(iso.getTime())) return iso;

  return null;
}

/**
 * Resolve the billing period a tenant's credit should be applied to.
 * Same strategy as resolveNextBillingAnchor() in the controller:
 *   1. Earliest open invoice (UNPAID/PARTIAL/OVERDUE) → its period.
 *   2. Otherwise step forward from the latest invoice / PREPAID report.
 *   3. Otherwise the tenant's rentStart month.
 * Returns a Date at the start of the anchor month (never null for a
 * tenant with a valid rentStart).
 */
async function resolveCreditTargetAnchor(tx, tenant, policyMonths) {
  // 1. Earliest open invoice
  const earliestOpenInvoice = await tx.invoice.findFirst({
    where: { tenantId: tenant.id, status: { in: OPEN_INVOICE_STATUSES } },
    orderBy: { dueDate: 'asc' },
    select: { paymentPeriod: true, dueDate: true }
  });

  if (earliestOpenInvoice) {
    const anchor = parsePaymentPeriodToDate(earliestOpenInvoice.paymentPeriod)
      || new Date(earliestOpenInvoice.dueDate);
    if (anchor && !isNaN(anchor.getTime())) {
      return normalizeToMonthStart(anchor);
    }
  }

  // 2. Latest period covered by an invoice or PREPAID report → step forward
  const [latestInvoice, latestPrepaid] = await Promise.all([
    tx.invoice.findFirst({
      where: { tenantId: tenant.id },
      orderBy: { dueDate: 'desc' },
      select: { paymentPeriod: true, dueDate: true }
    }),
    tx.paymentReport.findFirst({
      where: { tenantId: tenant.id, status: 'PREPAID' },
      orderBy: { paymentPeriod: 'desc' },
      select: { paymentPeriod: true }
    })
  ]);

  const candidates = [];
  if (latestInvoice) {
    const d = parsePaymentPeriodToDate(latestInvoice.paymentPeriod)
      || new Date(latestInvoice.dueDate);
    if (d && !isNaN(d.getTime())) candidates.push(d);
  }
  if (latestPrepaid?.paymentPeriod) {
    const d = new Date(latestPrepaid.paymentPeriod);
    if (!isNaN(d.getTime())) candidates.push(d);
  }

  if (candidates.length > 0) {
    const latest = new Date(Math.max(...candidates.map(d => d.getTime())));
    return new Date(latest.getFullYear(), latest.getMonth() + policyMonths, 1);
  }

  // 3. Nothing at all — fall back to rentStart
  const rentStart = tenant.rentStart ? new Date(tenant.rentStart) : new Date();
  return new Date(rentStart.getFullYear(), rentStart.getMonth(), 1);
}

/**
 * Find a non-cancelled invoice that already covers the target period.
 * Matched by the canonical paymentPeriod label, falling back to an open
 * invoice whose dueDate falls inside the period window.
 */
async function findInvoiceForPeriod(tx, tenantId, periodLabel, window) {
  const select = { id: true, invoiceNumber: true, status: true, totalDue: true,
                   amountPaid: true, balance: true, paymentPeriod: true };

  const byLabel = await tx.invoice.findFirst({
    where: { tenantId, paymentPeriod: periodLabel, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'asc' },
    select
  });
  if (byLabel) return { invoice: byLabel, matchedBy: 'PERIOD_LABEL' };

  const windowStart = dateKeyToUtcNoon(window.startKey);
  const windowEnd = dateKeyToUtcNoon(window.endKeyInclusive);
  const byDueDate = await tx.invoice.findFirst({
    where: {
      tenantId,
      status: { in: OPEN_INVOICE_STATUSES },
      dueDate: { gte: windowStart, lte: windowEnd }
    },
    orderBy: { createdAt: 'asc' },
    select
  });
  if (byDueDate) return { invoice: byDueDate, matchedBy: 'DUE_DATE_WINDOW' };

  return { invoice: null, matchedBy: null };
}

/**
 * Transition one CREDIT payment report into PARTIAL (or PAID) once the
 * billing period it is meant to cover becomes active.
 *
 * Idempotency:
 *  - The row is claimed atomically with a conditional updateMany
 *    (status CREDIT → target status). Only one runner can win.
 *  - If an invoice already covers the target period, the credit is
 *    applied to that invoice instead of creating a duplicate.
 *  - If the credit only partially covers an existing invoice's balance,
 *    the row REMAINS CREDIT with the reduced balance (matching the
 *    controller's single rolling credit-balance-row semantics).
 *
 * Cash semantics (mirrors the controller's LONG-TERM FIX convention):
 *  - PaymentReport.amountPaid on the transitioned row records the credit
 *    applied to the period; `arrears` records the outstanding balance.
 *  - No new cash receipt is recorded anywhere.
 */
export async function transitionCreditReport(paymentReportId, options = {}) {
  const { generatePdf = false } = options;
  const todayKey = todayKeyInAppTimezone();

  // Charge computation lives in the controller (single source of truth for
  // the period charges). Imported lazily, following the same convention
  // prepaidTransitionService.js uses for the controller.
  const { computeExpectedChargesForPolicy } = await import('../controllers/paymentReport.controller.js');

  const outcome = await prisma.$transaction(async (tx) => {
    // 1. Fresh read of the credit row
    const credit = await tx.paymentReport.findUnique({
      where: { id: paymentReportId },
      select: { id: true, tenantId: true, amountPaid: true, status: true, notes: true }
    });
    if (!credit) return { action: 'NOT_FOUND', paymentReportId };
    if (credit.status !== CREDIT) return { action: 'ALREADY_TRANSITIONED', paymentReportId };

    const creditAmount = round2(credit.amountPaid);
    if (creditAmount <= EPSILON) {
      return { action: 'SKIPPED_ZERO_CREDIT', paymentReportId };
    }

    const tenant = await tx.tenant.findUnique({
      where: { id: credit.tenantId },
      select: { id: true, fullName: true, paymentPolicy: true, rentStart: true, status: true,
                isFrozen: true,
                freezePeriods: { select: { id: true, startDate: true, endDate: true, reason: true } } }
    });
    if (!tenant) throw new CreditTransitionDeferred('TENANT_NOT_FOUND',
      { paymentReportId, tenantId: credit.tenantId });
    if (tenant.status === 'LEFT') {
      // Business rule: credits of departed tenants are settled offline
      // (refund), not applied to future billing periods.
      return { action: 'SKIPPED_TENANT_LEFT', paymentReportId, tenantId: tenant.id };
    }

    // 2. Resolve the target billing period from the tenant's own policy
    const policy = tenant.paymentPolicy || 'MONTHLY';
    const policyMonths = getPolicyMonths(policy);
    const anchor = await resolveCreditTargetAnchor(tx, tenant, policyMonths);
    const startKey = toDateKey(anchor);

    // 3. Period not started yet → the credit stays a future CREDIT
    if (!startKey || !hasPeriodStarted(startKey, todayKey)) {
      return { action: 'NOT_DUE', paymentReportId, tenantId: tenant.id,
               targetPeriodStartKey: startKey };
    }

    // 4. Freeze guard — a frozen tenant must not be billed or transitioned
    if (isTenantFrozenOn(tenant, anchor) || isTenantFrozenOn(tenant, new Date())) {
      throw new CreditTransitionDeferred('TENANT_FROZEN',
        { paymentReportId, tenantId: tenant.id, periodStartKey: startKey });
    }

    // 5. Full period obligation (rent + SC + VAT, withholding applied),
    //    computed by the exact same function the normal PARTIAL workflow uses.
    const expected = await computeExpectedChargesForPolicy(tenant.id, anchor, policy);
    const periodLabel = expected.paymentPeriodLabel;
    const totalDue = round2(toScalar(expected.totalDue));
    const rentAmount = round2(toScalar(expected.rent, 'amount'));
    const serviceChargeAmount = round2(toScalar(expected.serviceCharge, 'amount'));
    const vatAmount = round2(toScalar(expected.vat, 'total'));

    const window = resolvePeriodWindow(anchor, policyMonths);

    // 6. Existing invoice already covering this period?
    const { invoice: existing, matchedBy } = await findInvoiceForPeriod(
      tx, tenant.id, periodLabel, window
    );

    if (existing) {
      if (!OPEN_INVOICE_STATUSES.includes(existing.status)) {
        // Period already fully settled by another workflow. The credit
        // stays available as CREDIT for the NEXT period — do not consume it.
        return { action: 'PERIOD_ALREADY_SETTLED', paymentReportId, tenantId: tenant.id,
                 matchedBy, invoiceId: existing.id, invoiceNumber: existing.invoiceNumber };
      }

      const applied = round2(Math.min(creditAmount, num(existing.balance)));
      if (applied <= EPSILON) {
        return { action: 'PERIOD_ALREADY_SETTLED', paymentReportId, tenantId: tenant.id,
                 matchedBy, invoiceId: existing.id, invoiceNumber: existing.invoiceNumber };
      }

      const newInvoiceBalance = round2(num(existing.balance) - applied);
      const newInvoiceStatus = newInvoiceBalance <= EPSILON ? 'PAID' : 'PARTIAL';

      if (creditAmount - applied > EPSILON) {
        // Partial consumption: the row remains the tenant's rolling CREDIT
        // balance with the leftover amount. No status flip, no new invoice.
        await tx.paymentReport.update({
          where: { id: credit.id },
          data: { amountPaid: round2(creditAmount - applied), updatedAt: new Date() }
        });
        await tx.invoice.update({
          where: { id: existing.id },
          data: {
            amountPaid: round2(num(existing.amountPaid) + applied),
            balance: newInvoiceBalance,
            status: newInvoiceStatus,
            updatedAt: new Date(),
            notes: `${existing.notes ? existing.notes + '. ' : ''}Applied Ksh ${applied.toFixed(2)} from credit balance (report ${credit.id}).`
          }
        });
        return { action: 'CREDIT_PARTIALLY_APPLIED_TO_EXISTING_INVOICE',
                 paymentReportId, tenantId: tenant.id, matchedBy,
                 invoiceId: existing.id, invoiceNumber: existing.invoiceNumber,
                 applied, remainingCredit: round2(creditAmount - applied) };
      }

      // Full consumption: claim the row CREDIT → invoice's status, atomically
      const claim = await tx.paymentReport.updateMany({
        where: { id: credit.id, status: CREDIT },
        data: { status: newInvoiceStatus, arrears: newInvoiceBalance }
      });
      if (claim.count !== 1) return { action: 'ALREADY_TRANSITIONED', paymentReportId };

      await tx.invoice.update({
        where: { id: existing.id },
        data: {
          amountPaid: round2(num(existing.amountPaid) + applied),
          balance: newInvoiceBalance,
          status: newInvoiceStatus,
          paymentReportId: existing.paymentReportId || credit.id,
          updatedAt: new Date(),
          notes: `${existing.notes ? existing.notes + '. ' : ''}Settled by automatic CREDIT transition of report ${credit.id}.`
        }
      });

      return { action: 'TRANSITIONED_APPLIED_TO_EXISTING_INVOICE', paymentReportId,
               tenantId: tenant.id, tenantName: tenant.fullName, periodLabel, policy,
               matchedBy, invoiceId: existing.id, invoiceNumber: existing.invoiceNumber,
               creditApplied: applied, outstandingBalance: newInvoiceStatus === 'PAID' ? 0 : newInvoiceBalance };
    }

    // 7. No invoice for the period yet — create a PARTIAL (or PAID) invoice
    //    following the exact same structure as the normal PARTIAL workflow.
    const newStatus = creditAmount + EPSILON >= totalDue ? 'PAID' : 'PARTIAL';
    const amountApplied = newStatus === 'PAID' ? totalDue : creditAmount;
    const outstanding = round2(totalDue - amountApplied);

    // Atomic claim — only one runner may flip this CREDIT row
    const claim = await tx.paymentReport.updateMany({
      where: { id: credit.id, status: CREDIT },
      data: { status: newStatus, arrears: outstanding }
    });
    if (claim.count !== 1) return { action: 'ALREADY_TRANSITIONED', paymentReportId };

    const invoiceNumber = await generateInvoiceNumber();
    const created = await tx.invoice.create({
      data: {
        invoiceNumber,
        tenantId: tenant.id,
        paymentReportId: credit.id,
        issueDate: new Date(),
        dueDate: dateKeyToUtcNoon(window.endKeyInclusive),
        paymentPeriod: periodLabel,
        rent: rentAmount,
        serviceCharge: serviceChargeAmount,
        vat: vatAmount,
        totalDue,
        amountPaid: amountApplied,
        balance: outstanding,
        status: newStatus,
        paymentPolicy: policy,
        notes:
          `Auto-generated ${policy} invoice from credit balance transition. ` +
          `Credit report ${credit.id} carried Ksh ${creditAmount.toFixed(2)} intended for this period; ` +
          `it became active on ${window.startKey} and the credit was applied automatically. ` +
          `Outstanding balance: Ksh ${outstanding.toFixed(2)}. ` +
          `No new cash receipt was recorded by this process.`
      },
      select: { id: true, invoiceNumber: true, totalDue: true, amountPaid: true,
                balance: true, status: true, paymentPeriod: true, dueDate: true }
    });

    // Credit exceeded the full period obligation → park the remainder back
    // as the tenant's rolling CREDIT balance (same shape the controller uses).
    let remainingCredit = 0;
    if (creditAmount - totalDue > EPSILON) {
      remainingCredit = round2(creditAmount - totalDue);
      await tx.paymentReport.create({
        data: {
          tenantId: tenant.id,
          amountPaid: remainingCredit,
          status: CREDIT,
          paymentPeriod: new Date(),
          datePaid: new Date(),
          rent: 0,
          serviceCharge: 0,
          vat: 0,
          totalDue: 0,
          arrears: 0,
          notes: 'Credit balance for overpayment'
        }
      });
    }

    return { action: 'TRANSITIONED_INVOICE_CREATED', paymentReportId,
             tenantId: tenant.id, tenantName: tenant.fullName, periodLabel, policy,
             periodStartKey: window.startKey, periodEndKey: window.endKeyInclusive,
             invoiceId: created.id, invoiceNumber: created.invoiceNumber,
             totalDue, creditApplied: amountApplied, outstandingBalance: outstanding,
             remainingCredit, paymentStatus: newStatus };
  }, {
    timeout: 15000,
    maxWait: 7000
  });

  // 8. PDF after commit — reuse the existing invoice PDF pipeline
  if (generatePdf && outcome.action === 'TRANSITIONED_INVOICE_CREATED') {
    try {
      const { attachInvoicePdf } = await import('./prepaidInvoicePdf.js');
      const pdfUrl = await attachInvoicePdf(outcome.invoiceId);
      if (pdfUrl) outcome.pdfUrl = pdfUrl;
    } catch (pdfError) {
      outcome.pdfError = pdfError.message;
    }
  }

  return outcome;
}

// Local scalar flattener (same contract as toScalarNumber in the controller —
// kept here so the charge objects can be read without importing more of the
// controller's private surface).
function toScalar(value, objectKey = 'amount') {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'object') {
    const n = Number(value[objectKey]);
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Batch runner — finds eligible CREDIT rows whose target billing period has
 * become active and transitions them. Safe to run repeatedly (idempotent).
 */
export async function runCreditToPartialTransition(options = {}) {
  const { now = new Date(), limit = DEFAULT_BATCH_LIMIT, tenantId = null,
          dryRun = false, generatePdf = false } = options;

  const startedAt = new Date();
  const summary = {
    startedAt, finishedAt: null, durationMs: 0,
    timezone: APP_TIMEZONE, referenceDateKey: todayKeyInAppTimezone(now), dryRun,
    identified: 0, due: 0, notDue: 0,
    transitioned: 0, invoicesCreated: 0, appliedToExisting: 0,
    partiallyApplied: 0, skipped: 0, deferred: 0, errors: 0,
    deferredReasons: {}, errorDetails: [], transitions: [], pdfErrors: 0
  };

  const candidates = await prisma.paymentReport.findMany({
    where: { status: CREDIT, ...(tenantId ? { tenantId } : {}) },
    orderBy: { paymentPeriod: 'asc' },
    take: limit,
    select: { id: true, tenantId: true, amountPaid: true, paymentPeriod: true }
  });

  summary.identified = candidates.length;

  for (const candidate of candidates) {
    // A zero/negative rolling balance row is never eligible.
    if (round2(candidate.amountPaid) <= EPSILON) { summary.skipped += 1; continue; }

    // Dry-run eligibility probe: resolve the target anchor the same way the
    // real transition would, without claiming anything.
    if (dryRun) {
      try {
        const { computeExpectedChargesForPolicy } = await import('../controllers/paymentReport.controller.js');
        const tenant = await prisma.tenant.findUnique({
          where: { id: candidate.tenantId },
          select: { id: true, paymentPolicy: true, rentStart: true }
        });
        if (!tenant) { summary.skipped += 1; continue; }
        const policy = tenant.paymentPolicy || 'MONTHLY';
        const anchor = await resolveCreditTargetAnchor(prisma, tenant, getPolicyMonths(policy));
        const startKey = toDateKey(anchor);
        const due = startKey && hasPeriodStarted(startKey, summary.referenceDateKey);
        if (due) {
          summary.due += 1;
          summary.transitions.push({ paymentReportId: candidate.id, tenantId: candidate.tenantId,
            targetPeriodStartKey: startKey, action: 'WOULD_TRANSITION',
            creditAmount: round2(candidate.amountPaid) });
        } else {
          summary.notDue += 1;
        }
      } catch (error) {
        summary.errors += 1;
        summary.errorDetails.push({ paymentReportId: candidate.id, message: error?.message || String(error) });
      }
      continue;
    }

    try {
      const outcome = await transitionCreditReport(candidate.id, { generatePdf });
      summary.transitions.push(outcome);

      switch (outcome.action) {
        case 'TRANSITIONED_INVOICE_CREATED':
          summary.transitioned += 1; summary.invoicesCreated += 1;
          summary.due += 1; break;
        case 'TRANSITIONED_APPLIED_TO_EXISTING_INVOICE':
          summary.transitioned += 1; summary.appliedToExisting += 1;
          summary.due += 1; break;
        case 'CREDIT_PARTIALLY_APPLIED_TO_EXISTING_INVOICE':
          summary.partiallyApplied += 1; summary.due += 1; break;
        case 'NOT_DUE':
          summary.notDue += 1; break;
        case 'SKIPPED_ZERO_CREDIT':
        case 'SKIPPED_TENANT_LEFT':
        case 'PERIOD_ALREADY_SETTLED':
        case 'ALREADY_TRANSITIONED':
        case 'NOT_FOUND':
          summary.skipped += 1; break;
        default: break;
      }
      if (outcome.pdfError) summary.pdfErrors += 1;
    } catch (error) {
      if (error instanceof CreditTransitionDeferred) {
        summary.deferred += 1;
        summary.deferredReasons[error.reason] = (summary.deferredReasons[error.reason] || 0) + 1;
        summary.transitions.push({ paymentReportId: candidate.id, tenantId: candidate.tenantId,
          action: 'DEFERRED', reason: error.reason, details: error.details });
        console.warn(`[credit-transition] deferred report=${candidate.id} tenant=${candidate.tenantId} reason=${error.reason}`, error.details);
      } else {
        summary.errors += 1;
        summary.errorDetails.push({ paymentReportId: candidate.id, tenantId: candidate.tenantId,
          message: error?.message || String(error) });
        console.error(`[credit-transition] error report=${candidate.id} tenant=${candidate.tenantId}`, error);
      }
    }
  }

  summary.finishedAt = new Date();
  summary.durationMs = summary.finishedAt - startedAt;

  console.log('[credit-transition] run complete ' + JSON.stringify({
    timezone: summary.timezone, referenceDateKey: summary.referenceDateKey,
    dryRun: summary.dryRun, identified: summary.identified, due: summary.due,
    notDue: summary.notDue, transitioned: summary.transitioned,
    invoicesCreated: summary.invoicesCreated, appliedToExisting: summary.appliedToExisting,
    partiallyApplied: summary.partiallyApplied, skipped: summary.skipped,
    deferred: summary.deferred, errors: summary.errors, durationMs: summary.durationMs
  }));

  return summary;
}

export default { runCreditToPartialTransition, transitionCreditReport, CreditTransitionDeferred };
