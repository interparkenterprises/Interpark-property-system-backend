import prisma from "../lib/prisma.js";
import { generatePDF } from '../utils/pdfGenerator.js';
import { processCommissionForIncome } from '../services/commissionService.js';
import { generateInvoiceNumber } from '../utils/invoiceHelpers.js';
import { cleanReceiptNotes, generateReceiptHTML } from '../utils/receiptTemplate.js';
import { uploadToStorage } from '../utils/storage.js';
import { createReceiptRevisionFilename, deleteReceiptSnapshot, readReceiptSnapshot, receiptDownloadFilename, writeReceiptSnapshot } from '../utils/receiptSnapshotStorage.js';
import { hasPreparedDocumentPermissions } from '../services/preparedDocumentAccess.js';
import { getPolicyMonths, addBillingPeriod, getBaseRent } from '../services/rentCalculation.js';
import path from 'path';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import permissionService from "../services/permissionService.js";
import { isTenantFrozenOn, getFreezePeriodFor } from '../services/tenantFreeze.js';

// Helper: Compute expected rent & service charge for a tenant at a given period
async function computeExpectedCharges(tenantId, periodStart = null) {
  const now = periodStart ? new Date(periodStart) : new Date();
  const year = now.getFullYear();
  const month = now.getMonth();

  const periodStartOfMonth = new Date(year, month, 1);
  const periodEndOfMonth = new Date(year, month + 1, 0);

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: {
      unit: {
        include: { property: true }
      },
      serviceCharge: true
    }
  });

  if (!tenant) throw new Error('Tenant not found');

  // Determine expected rent (account for escalation if needed)
  let expectedRent = tenant.rent;
  
  // Check for escalation
  if (tenant.escalationRate && tenant.escalationFrequency && new Date(tenant.rentStart) <= periodStartOfMonth) {
    const monthsElapsed = Math.floor(
      (periodStartOfMonth - new Date(tenant.rentStart)) / (30.44 * 24 * 60 * 60 * 1000)
    );
    
    let escalationIntervalMonths = 12;
    if (tenant.escalationFrequency === 'BI_ANNUALLY') {
      escalationIntervalMonths = 6;
    } else if (tenant.escalationFrequency === 'BI_ENNIAL') {
      escalationIntervalMonths = 24;
    }
    
    const escalationsApplied = Math.floor(monthsElapsed / escalationIntervalMonths);
    
    if (escalationsApplied > 0) {
      expectedRent = tenant.rent * Math.pow(1 + tenant.escalationRate / 100, escalationsApplied);
    }
  }

  // Get base rent (excluding VAT) for service charge calculation
  const baseRent = getBaseRent(expectedRent, tenant.vatType, tenant.vatRate);

  // Compute service charge based on BASE RENT
  let serviceChargeBase = 0;
  const sc = tenant.serviceCharge;
  if (sc) {
    switch (sc.type) {
      case 'FIXED':
        serviceChargeBase = sc.fixedAmount || 0;
        break;
      case 'PERCENTAGE':
        serviceChargeBase = baseRent * (sc.percentage || 0) / 100;
        break;
      case 'PER_SQ_FT':
        const sqFt = tenant.unit?.sizeSqFt || 0;
        serviceChargeBase = sqFt * (sc.perSqFtRate || 0);
        break;
      default:
        serviceChargeBase = 0;
    }
  }

  // Calculate VAT on Rent
  let vatOnRent = 0;
  const rentVatType = tenant.vatType || 'NOT_APPLICABLE';
  const rentVatRate = tenant.vatRate || 0;

  if (rentVatType === 'EXCLUSIVE') {
    vatOnRent = expectedRent * rentVatRate / 100;
  } else if (rentVatType === 'INCLUSIVE') {
    vatOnRent = (expectedRent * rentVatRate) / (100 + rentVatRate);
  }

  // Calculate VAT on Service Charge
  const scVatType = sc?.vatType || 'NOT_APPLICABLE';
  const scVatRate = sc?.vatRate || 0;

  let vatOnServiceCharge = 0;
  let serviceChargeExclusive = serviceChargeBase;
  let serviceChargeInclusive = serviceChargeBase;
  let serviceChargeAmount = serviceChargeBase;

  if (scVatType === 'EXCLUSIVE') {
    vatOnServiceCharge = (serviceChargeBase * scVatRate) / 100;
    serviceChargeExclusive = serviceChargeBase;
    serviceChargeInclusive = serviceChargeBase + vatOnServiceCharge;
    serviceChargeAmount = serviceChargeInclusive;
  } else if (scVatType === 'INCLUSIVE') {
    vatOnServiceCharge = (serviceChargeBase * scVatRate) / (100 + scVatRate);
    serviceChargeExclusive = serviceChargeBase - vatOnServiceCharge;
    serviceChargeInclusive = serviceChargeBase;
    serviceChargeAmount = serviceChargeInclusive;
  } else {
    vatOnServiceCharge = 0;
    serviceChargeExclusive = serviceChargeBase;
    serviceChargeInclusive = serviceChargeBase;
    serviceChargeAmount = serviceChargeBase;
  }

  // =============================================
  // WITHHOLDING TAX CALCULATIONS
  // =============================================
  const isExempt = tenant.isWithholdingTaxExempt || false;
  const withholdingTaxRate = tenant.withholdingTaxRate || 0;
  const withholdingVatRate = tenant.withholdingVatRate || 0;

  // Calculate WHT on base rent (excluding VAT)
  const wht = calculateWithholdingTaxOnAmount(
    expectedRent, // Use base rent (excluding VAT)
    withholdingTaxRate,
    isExempt
  );

  // Calculate WH VAT on VAT amount
  const whVat = calculateWithholdingVatOnVat(
    vatOnRent,
    withholdingVatRate,
    isExempt
  );

  // Calculate Total Due (WITH withholding tax deductions)
  let totalDueWithoutWithholding;
  let totalDueWithWithholding;

  if (rentVatType === 'EXCLUSIVE') {
    // Rent (exclusive) + VAT on Rent + Service Charge (inclusive of its VAT)
    totalDueWithoutWithholding = expectedRent + vatOnRent + serviceChargeAmount;
    // After withholding: net rent + net VAT + service charge
    const netRent = expectedRent - wht.amount;
    const netVat = vatOnRent - whVat.amount;
    totalDueWithWithholding = netRent + netVat + serviceChargeAmount;
  } else if (rentVatType === 'INCLUSIVE') {
    // Rent (inclusive) + Service Charge (inclusive of its VAT)
    // For inclusive VAT, WHT is calculated on the base rent (excluding VAT)
    const baseRentForWHT = getBaseRent(expectedRent, rentVatType, rentVatRate);
    const whtInclusive = calculateWithholdingTaxOnAmount(
      baseRentForWHT,
      withholdingTaxRate,
      isExempt
    );
    const whVatInclusive = calculateWithholdingVatOnVat(
      vatOnRent,
      withholdingVatRate,
      isExempt
    );
    totalDueWithoutWithholding = expectedRent + serviceChargeAmount;
    const netRent = expectedRent - whtInclusive.amount;
    const netVat = vatOnRent - whVatInclusive.amount;
    totalDueWithWithholding = netRent + netVat + serviceChargeAmount;
  } else {
    // NOT_APPLICABLE: rent + service charge
    totalDueWithoutWithholding = expectedRent + serviceChargeBase;
    const whtNoVat = calculateWithholdingTaxOnAmount(
      expectedRent,
      withholdingTaxRate,
      isExempt
    );
    totalDueWithWithholding = (expectedRent - whtNoVat.amount) + serviceChargeBase;
  }

  const totalVat = vatOnRent + vatOnServiceCharge;

  return {
    rent: {
      amount: parseFloat(expectedRent.toFixed(2)),
      vatType: rentVatType,
      vatRate: rentVatRate,
      vatAmount: parseFloat(vatOnRent.toFixed(2)),
      totalWithVat: parseFloat((expectedRent + vatOnRent).toFixed(2))
    },
    serviceCharge: {
      amount: parseFloat(serviceChargeAmount.toFixed(2)),
      exclusiveAmount: parseFloat(serviceChargeExclusive.toFixed(2)),
      inclusiveAmount: parseFloat(serviceChargeInclusive.toFixed(2)),
      vatType: scVatType,
      vatRate: scVatRate,
      vatAmount: parseFloat(vatOnServiceCharge.toFixed(2)),
      hasVat: scVatType !== 'NOT_APPLICABLE' && scVatRate > 0,
      type: sc?.type || null,
      percentage: sc?.percentage || null,
      fixedAmount: sc?.fixedAmount || null,
      perSqFtRate: sc?.perSqFtRate || null,
      baseRentUsed: parseFloat(baseRent.toFixed(2))
    },
    vat: {
      total: parseFloat(totalVat.toFixed(2)),
      rent: parseFloat(vatOnRent.toFixed(2)),
      serviceCharge: parseFloat(vatOnServiceCharge.toFixed(2)),
      hasRentVat: rentVatType !== 'NOT_APPLICABLE' && rentVatRate > 0,
      hasServiceChargeVat: scVatType !== 'NOT_APPLICABLE' && scVatRate > 0
    },
    totalDue: parseFloat(totalDueWithWithholding.toFixed(2)),
    totalDueWithoutWithholding: parseFloat(totalDueWithoutWithholding.toFixed(2)),
    withholdingTax: {
      rent: {
        amount: wht.amount,
        rate: wht.rate,
        applicable: wht.applicable,
        isExempt: wht.isExempt
      },
      vat: {
        amount: whVat.amount,
        rate: whVat.rate,
        applicable: whVat.applicable,
        isExempt: whVat.isExempt
      },
      totalWithheld: parseFloat((wht.amount + whVat.amount).toFixed(2)),
      isExempt: isExempt
    },
    periodStart: periodStartOfMonth,
    periodEnd: periodEndOfMonth,
    calculationSummary: {
      rentAmount: parseFloat(expectedRent.toFixed(2)),
      baseRentUsed: parseFloat(baseRent.toFixed(2)),
      serviceChargeBase: parseFloat(serviceChargeBase.toFixed(2)),
      serviceChargeUsed: parseFloat(serviceChargeAmount.toFixed(2)),
      vatOnRent: parseFloat(vatOnRent.toFixed(2)),
      vatOnServiceCharge: parseFloat(vatOnServiceCharge.toFixed(2)),
      totalVat: parseFloat(totalVat.toFixed(2)),
      totalDue: parseFloat(totalDueWithWithholding.toFixed(2)),
      totalDueWithoutWithholding: parseFloat(totalDueWithoutWithholding.toFixed(2)),
      withholdingTaxRate: withholdingTaxRate,
      withholdingVatRate: withholdingVatRate,
      isExempt: isExempt
    }
  };
}

function formatMonthYear(date) {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric'
  });
}

function formatPaymentPeriodLabel(periodStart, periodEnd, paymentPolicy) {
  if (paymentPolicy === 'MONTHLY') {
    return formatMonthYear(periodStart);
  }

  return `${formatMonthYear(periodStart)} - ${formatMonthYear(periodEnd)}`;
}

// Helper: Compute expected charges for the tenant's billing policy
export async function computeExpectedChargesForPolicy(tenantId, periodStart = null, paymentPolicy = 'MONTHLY') {
  const start = periodStart ? new Date(periodStart) : new Date();
  const normalizedStart = new Date(start.getFullYear(), start.getMonth(), 1);
  const periodMonths = getPolicyMonths(paymentPolicy);

  let rentAmount = 0;
  let rentVat = 0;
  let serviceChargeAmount = 0;
  let serviceChargeExclusive = 0;
  let serviceChargeInclusive = 0;
  let serviceChargeVat = 0;
  let totalVat = 0;
  let totalDue = 0;
  let totalDueWithoutWithholding = 0;
  let totalWithholdingTax = 0;
  let totalWithholdingVat = 0;
  let totalWithheld = 0;
  const monthlyBreakdown = [];

  let rentVatType = 'NOT_APPLICABLE';
  let rentVatRate = 0;
  let scVatType = 'NOT_APPLICABLE';
  let scVatRate = 0;
  let scType = null;
  let scPercentage = null;
  let isExempt = false;
  let whtRate = 0;
  let whVatRate = 0;

  for (let i = 0; i < periodMonths; i++) {
    const monthDate = new Date(normalizedStart.getFullYear(), normalizedStart.getMonth() + i, 1);
    const monthly = await computeExpectedCharges(tenantId, monthDate);

    rentAmount += monthly.rent.amount;
    rentVat += monthly.rent.vatAmount;
    serviceChargeAmount += monthly.serviceCharge.amount;
    serviceChargeExclusive += monthly.serviceCharge.exclusiveAmount;
    serviceChargeInclusive += monthly.serviceCharge.inclusiveAmount;
    serviceChargeVat += monthly.serviceCharge.vatAmount;
    totalVat += monthly.vat.total;
    totalDue += monthly.totalDue;
    totalDueWithoutWithholding += monthly.totalDueWithoutWithholding || monthly.totalDue;
    totalWithholdingTax += monthly.withholdingTax?.rent?.amount || 0;
    totalWithholdingVat += monthly.withholdingTax?.vat?.amount || 0;
    totalWithheld += monthly.withholdingTax?.totalWithheld || 0;

    // Capture metadata from first month
    if (i === 0) {
      rentVatType = monthly.rent.vatType;
      rentVatRate = monthly.rent.vatRate;
      scVatType = monthly.serviceCharge.vatType;
      scVatRate = monthly.serviceCharge.vatRate;
      scType = monthly.serviceCharge.type;
      scPercentage = monthly.serviceCharge.percentage;
      isExempt = monthly.withholdingTax?.isExempt || false;
      whtRate = monthly.withholdingTax?.rent?.rate || 0;
      whVatRate = monthly.withholdingTax?.vat?.rate || 0;
    }

    monthlyBreakdown.push({
      month: formatMonthYear(monthDate),
      rent: {
        amount: monthly.rent.amount,
        vatAmount: monthly.rent.vatAmount,
        totalWithVat: monthly.rent.totalWithVat
      },
      serviceCharge: {
        amount: monthly.serviceCharge.amount,
        exclusiveAmount: monthly.serviceCharge.exclusiveAmount,
        inclusiveAmount: monthly.serviceCharge.inclusiveAmount,
        vatAmount: monthly.serviceCharge.vatAmount,
        vatType: monthly.serviceCharge.vatType,
        hasVat: monthly.serviceCharge.hasVat
      },
      vat: {
        total: monthly.vat.total,
        rent: monthly.vat.rent,
        serviceCharge: monthly.vat.serviceCharge,
        hasRentVat: monthly.vat.hasRentVat,
        hasServiceChargeVat: monthly.vat.hasServiceChargeVat
      },
      withholdingTax: monthly.withholdingTax,
      totalDue: monthly.totalDue,
      totalDueWithoutWithholding: monthly.totalDueWithoutWithholding || monthly.totalDue
    });
  }

  const periodEnd = new Date(normalizedStart.getFullYear(), normalizedStart.getMonth() + periodMonths, 0);
  const periodMonthsNum = periodMonths;

  return {
    paymentPolicy,
    periodMonths: periodMonthsNum,
    periodStart: normalizedStart,
    periodEnd,
    paymentPeriodLabel: formatPaymentPeriodLabel(normalizedStart, periodEnd, paymentPolicy),
    monthlyEquivalent: parseFloat((totalDue / periodMonthsNum).toFixed(2)),
    rent: {
      amount: parseFloat(rentAmount.toFixed(2)),
      monthly: parseFloat((rentAmount / periodMonthsNum).toFixed(2)),
      vatType: rentVatType,
      vatRate: rentVatRate,
      vatAmount: parseFloat(rentVat.toFixed(2)),
      monthlyVat: parseFloat((rentVat / periodMonthsNum).toFixed(2)),
      totalWithVat: parseFloat((rentAmount + rentVat).toFixed(2))
    },
    serviceCharge: {
      amount: parseFloat(serviceChargeAmount.toFixed(2)),
      monthly: parseFloat((serviceChargeAmount / periodMonthsNum).toFixed(2)),
      exclusiveAmount: parseFloat(serviceChargeExclusive.toFixed(2)),
      monthlyExclusive: parseFloat((serviceChargeExclusive / periodMonthsNum).toFixed(2)),
      inclusiveAmount: parseFloat(serviceChargeInclusive.toFixed(2)),
      monthlyInclusive: parseFloat((serviceChargeInclusive / periodMonthsNum).toFixed(2)),
      vatType: scVatType,
      vatRate: scVatRate,
      vatAmount: parseFloat(serviceChargeVat.toFixed(2)),
      monthlyVat: parseFloat((serviceChargeVat / periodMonthsNum).toFixed(2)),
      hasVat: scVatType !== 'NOT_APPLICABLE' && scVatRate > 0,
      type: scType,
      percentage: scPercentage
    },
    vat: {
      total: parseFloat(totalVat.toFixed(2)),
      monthlyTotal: parseFloat((totalVat / periodMonthsNum).toFixed(2)),
      rent: {
        amount: parseFloat(rentVat.toFixed(2)),
        monthly: parseFloat((rentVat / periodMonthsNum).toFixed(2)),
        type: rentVatType,
        rate: rentVatRate,
        hasVat: rentVatType !== 'NOT_APPLICABLE' && rentVatRate > 0
      },
      serviceCharge: {
        amount: parseFloat(serviceChargeVat.toFixed(2)),
        monthly: parseFloat((serviceChargeVat / periodMonthsNum).toFixed(2)),
        type: scVatType,
        rate: scVatRate,
        hasVat: scVatType !== 'NOT_APPLICABLE' && scVatRate > 0
      }
    },
    withholdingTax: {
      rent: {
        amount: parseFloat(totalWithholdingTax.toFixed(2)),
        monthly: parseFloat((totalWithholdingTax / periodMonthsNum).toFixed(2)),
        rate: whtRate,
        applicable: whtRate > 0 && !isExempt
      },
      vat: {
        amount: parseFloat(totalWithholdingVat.toFixed(2)),
        monthly: parseFloat((totalWithholdingVat / periodMonthsNum).toFixed(2)),
        rate: whVatRate,
        applicable: whVatRate > 0 && !isExempt
      },
      totalWithheld: parseFloat(totalWithheld.toFixed(2)),
      monthlyWithheld: parseFloat((totalWithheld / periodMonthsNum).toFixed(2)),
      isExempt: isExempt
    },
    totalDue: parseFloat(totalDue.toFixed(2)),
    totalDueWithoutWithholding: parseFloat(totalDueWithoutWithholding.toFixed(2)),
    monthlyBreakdown
  };
}

// Helper: Calculate withholding tax on a given amount
function calculateWithholdingTaxOnAmount(baseAmount, withholdingRate, isExempt = false) {
  if (isExempt || !withholdingRate || withholdingRate === 0 || !baseAmount || baseAmount === 0) {
    return {
      amount: 0,
      rate: withholdingRate || 0,
      applicable: false,
      isExempt
    };
  }

  const whtAmount = (baseAmount * withholdingRate) / 100;
  
  return {
    amount: parseFloat(whtAmount.toFixed(2)),
    rate: withholdingRate,
    applicable: true,
    isExempt
  };
}

// Helper: Calculate withholding VAT on VAT amount
function calculateWithholdingVatOnVat(vatAmount, withholdingVatRate, isExempt = false) {
  if (isExempt || !withholdingVatRate || withholdingVatRate === 0 || !vatAmount || vatAmount === 0) {
    return {
      amount: 0,
      rate: withholdingVatRate || 0,
      applicable: false,
      isExempt
    };
  }

  const whVatAmount = (vatAmount * withholdingVatRate) / 100;
  
  return {
    amount: parseFloat(whVatAmount.toFixed(2)),
    rate: withholdingVatRate,
    applicable: true,
    isExempt
  };
}

// Helper: Infer period month span from invoice/payment policy data
function getInvoicePeriodMonths(invoice, tenantPaymentPolicy = 'MONTHLY') {
  if (invoice?.paymentPolicy) {
    return getPolicyMonths(invoice.paymentPolicy);
  }

  return getPolicyMonths(tenantPaymentPolicy);
}

// Utility: Parse & validate pagination params
function getPaginationParams(query) {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.max(1, Math.min(100, parseInt(query.limit) || 10));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

// Helper: Get or create tenant credit balance for overpayments
async function getTenantCreditBalance(tx, tenantId) {
  const creditBalance = await tx.paymentReport.findFirst({
    where: {
      tenantId,
      status: 'CREDIT'
    },
    orderBy: { createdAt: 'desc' }
  });

  if (creditBalance) {
    return parseFloat(creditBalance.amountPaid);
  }
  return 0;
}

// Helper: Update or create tenant credit balance
async function updateTenantCreditBalance(tx, tenantId, amount) {
  const existingCredit = await tx.paymentReport.findFirst({
    where: {
      tenantId,
      status: 'CREDIT'
    }
  });

  if (existingCredit) {
    return await tx.paymentReport.update({
      where: { id: existingCredit.id },
      data: {
        amountPaid: amount,
        updatedAt: new Date()
      }
    });
  } else {
    return await tx.paymentReport.create({
      data: {
        tenantId,
        amountPaid: amount,
        status: 'CREDIT',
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
}

// Helper: Calculate how many billing periods are covered by overpayment
function calculateCoveredBillingPeriods(overpaymentAmount, billingPeriodTotal) {
  if (billingPeriodTotal <= 0) {
    return { periods: 0, remainder: 0 };
  }

  const periods = Math.floor(overpaymentAmount / billingPeriodTotal);
  const remainder = overpaymentAmount % billingPeriodTotal;

  return {
    periods,
    remainder: parseFloat(remainder.toFixed(2))
  };
}

function prepareReceiptSnapshot(receiptData, paymentReport, tenant, issuedAt) {
  return {
    schemaVersion: 1,
    documentType: 'payment-receipt',
    currency: 'KES',
    paymentReportId: receiptData.paymentReportId,
    tenantId: tenant.id,
    propertyId: tenant.unit?.propertyId ?? tenant.unit?.property?.id ?? null,
    issuedAt,
    receiptNumber: receiptData.receiptNumber,
    paymentDate: receiptData.paymentDate,
    paymentPeriod: receiptData.paymentPeriod ?? null,
    filenamePeriod: paymentReport.paymentPeriod ?? receiptData.paymentDate,
    status: paymentReport.status,
    tenantName: receiptData.tenantName,
    tenantContact: receiptData.tenantContact ?? null,
    propertyName: receiptData.propertyName,
    unitType: receiptData.unitType,
    unitNo: receiptData.unitNo,
    paymentPolicy: receiptData.paymentPolicy,
    paymentMethod: receiptData.paymentMethod,
    monthlyEquivalent: receiptData.monthlyEquivalent,
    billedRent: receiptData.billedRent,
    billedServiceCharge: receiptData.billedServiceCharge,
    billedVat: receiptData.billedVat,
    billedTotalDue: receiptData.billedTotalDue,
    // These are issuance-time report fields, distinct from the receipt's
    // monthly equivalent and per-invoice remaining balance.
    totalDue: paymentReport.totalDue,
    outstandingBalance: paymentReport.arrears,
    amountReceived: receiptData.amountPaid,
    creditUsed: receiptData.creditUsed,
    overpaymentAmount: receiptData.overpaymentAmount,
    totalAllocated: receiptData.totalAllocated,
    invoices: receiptData.invoicesPaid.map(invoice => ({
      reference: invoice.invoiceNumber,
      paymentPeriod: invoice.paymentPeriod ?? null,
      monthlyAmount: invoice.monthlyAmount || invoice.previousBalance,
      amountPaid: invoice.paymentApplied || invoice.amountPaid || 0,
      remainingBalance: invoice.newBalance,
      status: invoice.newStatus,
      fullInvoiceAmount: invoice.fullInvoiceAmount,
    })),
    notes: cleanReceiptNotes(receiptData.notes),
  };
}

// Helper: Generate and upload receipt PDF
export async function generateAndUploadReceipt(paymentReport, tenant, invoices, overpaymentAmount = 0, creditUsed = 0) {
  try {
    // Get fresh invoices with their current state to ensure accuracy
    const freshInvoices = await prisma.invoice.findMany({
      where: { 
        id: { in: invoices.map(i => i.id) }
      }
    });

    // SOURCE OF TRUTH: Use paymentReport values
    const totalRent = paymentReport.rent;
    const totalServiceCharge = paymentReport.serviceCharge;
    const totalVat = paymentReport.vat;
    const totalDue = paymentReport.totalDue;
    const actualAmountReceived = paymentReport.amountPaid;
    
    // Get payment policy
    const paymentPolicy = freshInvoices[0]?.paymentPolicy || tenant.paymentPolicy || 'MONTHLY';
    const policyMonths = getPolicyMonths(paymentPolicy);
    
    // Calculate monthly equivalent based on total due
    const monthlyEquivalent = policyMonths > 0 && totalDue > 0 
      ? parseFloat((totalDue / policyMonths).toFixed(2)) 
      : totalDue;

    // Calculate monthly rent (base amount before multiplication)
    const monthlyRentAmount = tenant.rent;
    
    // Calculate monthly service charge and VAT
    let monthlyServiceCharge = 0;
    let monthlyVat = 0;
    
    if (totalServiceCharge > 0 && policyMonths > 0) {
      monthlyServiceCharge = parseFloat((totalServiceCharge / policyMonths).toFixed(2));
    }
    if (totalVat > 0 && policyMonths > 0) {
      monthlyVat = parseFloat((totalVat / policyMonths).toFixed(2));
    }

    // Build corrected invoice data for receipt display
    const invoicesForReceipt = freshInvoices.map(inv => {
      // CRITICAL FIX: Calculate the monthly amount for this invoice
      // For a QUARTERLY invoice: totalDue = monthlyRent × 3
      // Monthly amount = totalDue ÷ policyMonths
      const monthlyAmount = policyMonths > 0 
        ? parseFloat((inv.totalDue / policyMonths).toFixed(2))
        : inv.totalDue;
      
      //  CRITICAL FIX: Use the invoice's total amount paid, not just this payment
      // This gives us the COMPLETE picture of what's been paid for this invoice
      const totalAmountPaidForInvoice = inv.amountPaid;
      const totalInvoiceBalance = inv.balance;
      const invoiceTotalDue = inv.totalDue;
      
      // Calculate the remaining balance on a monthly basis
      const monthlyBalance = Math.max(0, invoiceTotalDue - totalAmountPaidForInvoice);
      
      //  CRITICAL FIX: Determine status based on TOTAL amount paid vs TOTAL invoice amount
      // This correctly shows PAID if the invoice is fully paid (including previous payments)
      let displayStatus = 'UNPAID';
      if (totalAmountPaidForInvoice >= invoiceTotalDue) {
        displayStatus = 'PAID';
      } else if (totalAmountPaidForInvoice > 0) {
        displayStatus = 'PARTIAL';
      }
      
      //  CRITICAL FIX: Calculate the amount paid in this specific transaction for display
      // This is the incremental amount added to the invoice in this payment
      const paymentAppliedInThisTransaction = Math.min(
        paymentReport.amountPaid,
        invoiceTotalDue - (inv.amountPaid - paymentReport.amountPaid) // This is tricky, let's use a simpler approach
      );
      
      // Simpler: Calculate how much of THIS payment went to this invoice
      // Since we're allocating payments proportionally or FIFO, we need to track it
      // For now, use a reasonable approach: if invoice is now paid and was previously unpaid,
      // the full payment applied is the invoice total
      const wasPreviouslyUnpaid = inv.amountPaid === 0;
      const paymentApplied = wasPreviouslyUnpaid 
        ? Math.min(inv.totalDue, actualAmountReceived)
        : actualAmountReceived;
      
      return {
        invoiceNumber: inv.invoiceNumber,
        paymentPeriod: inv.paymentPeriod,
        // For display: Show the MONTHLY amount
        previousBalance: monthlyAmount,
        paymentApplied: totalAmountPaidForInvoice > 0 ? totalAmountPaidForInvoice : actualAmountReceived,
        newAmountPaid: totalAmountPaidForInvoice,
        newBalance: monthlyBalance,
        newStatus: displayStatus,
        previousStatus: inv.status,
        paymentPolicy: inv.paymentPolicy || paymentPolicy,
        monthlyAmount: monthlyAmount,
        fullInvoiceAmount: invoiceTotalDue,
        policyMonths: policyMonths,
        totalPaidForInvoice: totalAmountPaidForInvoice, // New field for total paid
        // Individual invoice breakdown (monthly basis)
        rent: monthlyRentAmount,
        serviceCharge: monthlyServiceCharge,
        vat: monthlyVat
      };
    });

    // Determine payment period label (should be a single month)
    let paymentPeriodLabel = freshInvoices[0]?.paymentPeriod;
    if (!paymentPeriodLabel && paymentReport.paymentPeriod) {
      paymentPeriodLabel = new Date(paymentReport.paymentPeriod).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric'
      });
    }

    // Generate receipt number
    const issuedAt = new Date();
    const receiptNumber = `RCP-${issuedAt.getTime()}-${paymentReport.id.slice(-6).toUpperCase()}`;

    // Prepare complete receipt data with corrected monthly amounts
    const receiptData = {
      receiptNumber,
      paymentDate: paymentReport.datePaid,
      tenantName: tenant.fullName,
      tenantContact: tenant.contact,
      propertyName: tenant.unit?.property?.name || 'N/A',
      unitType: tenant.unit?.type || 'Unit',
      unitNo: tenant.unit?.unitNo || '',
      paymentPeriod: paymentPeriodLabel,
      paymentPolicy: paymentPolicy,
      monthlyEquivalent: monthlyEquivalent,
      billedRent: parseFloat(monthlyRentAmount.toFixed(2)),
      billedServiceCharge: parseFloat(monthlyServiceCharge.toFixed(2)),
      billedVat: parseFloat(monthlyVat.toFixed(2)),
      billedTotalDue: parseFloat(monthlyEquivalent.toFixed(2)),
      amountPaid: parseFloat(actualAmountReceived.toFixed(2)),
      invoicesPaid: invoicesForReceipt,
      overpaymentAmount: parseFloat((overpaymentAmount || 0).toFixed(2)),
      creditUsed: parseFloat((creditUsed || 0).toFixed(2)),
      totalAllocated: parseFloat(actualAmountReceived.toFixed(2)),
      paymentReportId: paymentReport.id,
      notes: paymentReport.notes,
      paymentMethod: 'Bank Transfer'
    };

    // Debug log to verify the calculation
    console.log('Receipt generation - Invoice status calculation:', {
      invoiceStatuses: invoicesForReceipt.map(inv => ({
        invoiceNumber: inv.invoiceNumber,
        totalDue: inv.fullInvoiceAmount,
        totalPaidForInvoice: inv.totalPaidForInvoice,
        displayStatus: inv.newStatus,
        monthlyBalance: inv.newBalance
      }))
    });

    // Generate receipt
    const receiptHTML = generateReceiptHTML(receiptData);
    const pdfBuffer = await generatePDF(receiptHTML);

    // Upload to storage
    const receiptFileName = createReceiptRevisionFilename(receiptNumber);
    const receiptUrl = await uploadToStorage(pdfBuffer, receiptFileName, 'receipts');
    try {
      const snapshot = prepareReceiptSnapshot(receiptData, paymentReport, tenant, issuedAt);
      await writeReceiptSnapshot(receiptUrl, snapshot);
    } catch (error) {
      // A private snapshot failure must not invalidate the already issued PDF.
      console.warn('Receipt snapshot could not be saved:', receiptNumber, error.code ?? error.name);
    }
    
    return {
      receiptUrl,
      receiptNumber: receiptData.receiptNumber,
      pdfBuffer
    };
  } catch (error) {
    console.error('Error generating receipt:', error);
    return {
      receiptUrl: null,
      receiptNumber: null,
      pdfBuffer: null,
      error: error.message
    };
  }
}
// Helper function to update existing invoices when payment is made.
// FIFO across ALL open invoices (sorted by due date), independent of period string.
async function updateExistingInvoicesForPayment(
  tx,
  tenantId,
  //anchorDate,          // Date — used only for logging / metadata
  parsedAmountPaid,
  paymentReportId,
 // periodStartDate,
 // paymentStatus
) {
  try {
    const existingInvoices = await tx.invoice.findMany({
      where: {
        tenantId,
        status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] },
        paymentReportId: null
      },
      orderBy: { dueDate: 'asc' }
    });

    if (existingInvoices.length === 0) {
      return {
        updatedInvoices: [],
        remainingPayment: parsedAmountPaid,
        totalApplied: 0
      };
    }

    let remainingPayment = parsedAmountPaid;
    const updatedInvoices = [];

    for (const invoice of existingInvoices) {
      if (remainingPayment <= 0) break;
      if (invoice.balance <= 0) continue;

      const paymentToApply = Math.min(invoice.balance, remainingPayment);
      const newAmountPaid = invoice.amountPaid + paymentToApply;
      const newBalance = invoice.balance - paymentToApply;

      let newStatus = invoice.status;
      if (newBalance <= 0.01) {
        newStatus = 'PAID';
      } else if (paymentToApply > 0 && invoice.status === 'UNPAID') {
        newStatus = 'PARTIAL';
      }

      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          amountPaid: newAmountPaid,
          balance: newBalance,
          status: newStatus,
          paymentReportId,
          updatedAt: new Date()
        }
      });

      remainingPayment -= paymentToApply;
      updatedInvoices.push({
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        previousBalance: invoice.balance,
        previousAmountPaid: invoice.amountPaid,
        paymentApplied: paymentToApply,
        newAmountPaid,
        newBalance,
        newStatus,
        previousStatus: invoice.status,
        paymentPolicy: invoice.paymentPolicy,
        wasAutoPaid: true
      });
    }

    return {
      updatedInvoices,
      remainingPayment,
      totalApplied: parsedAmountPaid - remainingPayment
    };
  } catch (error) {
    console.error('Error in updateExistingInvoicesForPayment:', error);
    throw error;
  }
}

// ======================================================
// PERMISSION MIDDLEWARE HELPERS
// ======================================================

// Helper to check if user can access a payment report based on property
async function canAccessPaymentReport(userId, userRole, paymentReportId) {
  if (userRole === 'ADMIN') return true;
  
  const paymentReport = await prisma.paymentReport.findUnique({
    where: { id: paymentReportId },
    include: {
      tenant: {
        include: {
          unit: {
            include: {
              property: true
            }
          }
        }
      }
    }
  });
  
  if (!paymentReport) return false;
  
  const propertyId = paymentReport.tenant?.unit?.propertyId;
  
  if (!propertyId) return false;
  
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  
  return permissionService.checkPropertyAccess(userId, propertyId, 'canView');
}

// Helper to check if user can manage payments for a property
async function canManagePaymentForProperty(userId, userRole, propertyId) {
  if (userRole === 'ADMIN') return true;
  
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  
  return permissionService.checkPermission(userId, 'paymentReport', 'create', propertyId);
}

// Helper to check if user can view payments for a property
async function canViewPaymentsForProperty(userId, userRole, propertyId) {
  if (userRole === 'ADMIN') return true;
  
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  
  return permissionService.checkPermission(userId, 'paymentReport', 'view', propertyId);
}

// ============================================
// SAFE SCALAR EXTRACTION HELPER
// ============================================
/**
 * Safely convert a possibly object, possibly scalar field into a plain number.
 *
 * computeExpectedChargesForPolicy() returns objects like:
 *   rent: { amount, monthly, vatType, ... }
 *   serviceCharge: { amount, monthly, exclusiveAmount, ... }
 *   vat: { total, monthlyTotal, rent, serviceCharge, ... }
 *
 * But PaymentReport.rent / serviceCharge / vat are Prisma Float? scalars.
 * This helper flattens either shape into a number, preserving 0 correctly.
 *
 * @param {*} value - The value to convert (object | number | string | null | undefined)
 * @param {string} objectKey - The key to read from the object (default 'amount')
 * @returns {number} - A finite number (0 if the value cannot be parsed)
 */
function toScalarNumber(value, objectKey = 'amount') {
  if (value === null || value === undefined) return 0;

  if (typeof value === 'object') {
    const inner = value[objectKey];
    const n = Number(inner);
    return Number.isFinite(n) ? n : 0;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ============================================
// BILLING ANCHOR HELPERS
// ============================================

/**
 * Parse a paymentPeriod string like "September 2026 - November 2026",
 * "May 2026", or an ISO date into a Date (start of that month).
 * Returns null if it can't be parsed.
 *
 * IMPORTANT: the explicit "Month YYYY" regex is tried FIRST because
 * `new Date("February 2027 - April 2027")` behaves differently across
 * JS engines / Node versions (valid Date on some, Invalid Date on
 * others, or a Date shifted into the range's end month on others).
 * That divergence was causing the prepaid-period step-forward loop
 * to start one month too early in production.
 */
function parsePaymentPeriodToDate(paymentPeriod) {
  if (!paymentPeriod) return null;
  if (paymentPeriod instanceof Date) return paymentPeriod;

  const monthNames = [
    'january','february','march','april','may','june',
    'july','august','september','october','november','december'
  ];

  // 1) Explicit "Month YYYY" / "Month YYYY - Month YYYY" form FIRST.
  const match = String(paymentPeriod).match(/^([A-Za-z]+)\s+(\d{4})/);
  if (match) {
    const mIdx = monthNames.indexOf(match[1].toLowerCase());
    if (mIdx >= 0) {
      return new Date(parseInt(match[2], 10), mIdx, 1);
    }
  }

  // 2) Fall back to ISO date parsing.
  const iso = new Date(paymentPeriod);
  if (!isNaN(iso.getTime())) return iso;

  return null;
}

/** Normalize any date to the 1st of its month at 00:00 local time */
function normalizeToMonthStart(date) {
  const d = new Date(date);
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

/**
 * Decide how a billing period should be recorded, given "today".
 *   - 'CURRENT'  → period contains today
 *   - 'PAST'     → period ended before today
 *   - 'FUTURE'   → period starts after today
 */
function classifyPeriod(periodStart, periodEnd, today = new Date()) {
  const start = new Date(periodStart);
  const end = new Date(periodEnd);
  const t = new Date(today);
  t.setHours(0, 0, 0, 0);

  if (end < t) return 'PAST';
  if (start > t) return 'FUTURE';
  return 'CURRENT';
}

/**
 * Determine the first UNPAID/UNCOVERED period anchor for a tenant.
 *
 * Strategy:
 *   1. If there are open invoices (UNPAID/PARTIAL/OVERDUE), use the earliest
 *      one's paymentPeriod as the anchor.
 *   2. Otherwise, look at the latest payment report/invoice period and step
 *      forward by the tenant's policy.
 *   3. If nothing exists at all, fall back to the tenant's rentStart.
 *
 * Returns a Date at the start of the anchor month.
 */
async function resolveNextBillingAnchor(tx, tenant) {
  const paymentPolicy = tenant.paymentPolicy || 'MONTHLY';
  const policyMonths = getPolicyMonths(paymentPolicy);

  // 1. Earliest open invoice
  const earliestOpenInvoice = await tx.invoice.findFirst({
    where: {
      tenantId: tenant.id,
      status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] }
    },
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

  // 2. Latest period that has been paid OR prepaid
  const latestInvoice = await tx.invoice.findFirst({
    where: { tenantId: tenant.id },
    orderBy: { dueDate: 'desc' },
    select: { paymentPeriod: true, dueDate: true }
  });

  const latestPrepaid = await tx.paymentReport.findFirst({
    where: {
      tenantId: tenant.id,
      status: 'PREPAID'
    },
    orderBy: { paymentPeriod: 'desc' },
    select: { paymentPeriod: true }
  });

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
    const next = new Date(
      latest.getFullYear(),
      latest.getMonth() + policyMonths,
      1
    );
    return next;
  }

  // 3. Nothing at all — fall back to rentStart
  const rentStart = tenant.rentStart ? new Date(tenant.rentStart) : new Date();
  return new Date(rentStart.getFullYear(), rentStart.getMonth(), 1);
}

// ======================================================
// TENANT FREEZE HELPERS
// ======================================================

/**
 * Derive freeze status from freezePeriods[] — never trusts tenant.isFrozen alone.
 */
function resolveTenantFreezeStatus(tenant, date = new Date()) {
  if (!tenant) {
    return { frozen: false, period: null, date, isFrozenFlag: false };
  }

  const period = getFreezePeriodFor(tenant, date);
  const frozen = period !== null || isTenantFrozenOn(tenant, date);

  return {
    frozen,
    period,
    date,
    isFrozenFlag: Boolean(tenant.isFrozen),
  };
}

/**
 * Send a 409 and return the response if the tenant is frozen on `date`.
 * Returns null when the caller should continue.
 */
function blockIfFrozen(res, tenant, date, { action = 'record payments' } = {}) {
  const status = resolveTenantFreezeStatus(tenant, date);
  if (!status.frozen) return null;

  const start = status.period?.startDate
    ? new Date(status.period.startDate).toISOString().slice(0, 10)
    : 'unknown';
  const end = status.period?.endDate
    ? new Date(status.period.endDate).toISOString().slice(0, 10)
    : 'ongoing';
  const reason = status.period?.reason || 'No reason specified';

  res.status(409).json({
    success: false,
    code: 'TENANT_FROZEN',
    message: `Cannot ${action} for a frozen tenant. Tenant is frozen from ${start} to ${end}. Reason: ${reason}. Unfreeze the tenant before proceeding.`,
    data: {
      tenantId: tenant.id,
      tenantName: tenant.fullName,
      isFrozen: true,
      freezePeriod: status.period
        ? {
            id: status.period.id,
            startDate: status.period.startDate,
            endDate: status.period.endDate,
            reason: status.period.reason,
          }
        : null,
    },
  });

  return res;
}
// ======================================================
// PAYMENT REPORT CRUD OPERATIONS WITH PERMISSIONS
// ======================================================

// @desc    Get all payment reports (with pagination & filtering)
// @route   GET /api/payments
// @access  Private (ADMIN, MANAGER, USER with VIEW_PAYMENT_REPORTS)
export const getPaymentReports = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const {
      status,
      propertyId,
      dateFrom,
      dateTo,
      page = 1,
      limit = 10
    } = req.query;

    const { skip, limit: take } = getPaginationParams(req.query);

    // Check permission
    if (userRole !== 'ADMIN' && userRole !== 'MANAGER') {
      const hasPermission = await permissionService.hasPermission(
        userId,
        'VIEW_PAYMENT_REPORTS'
      );
      if (!hasPermission) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view payment reports'
        });
      }
    }

    // Build dynamic WHERE clause
    const where = {};

    if (status && ['PAID', 'PARTIAL', 'UNPAID'].includes(status)) {
      where.status = status;
    }

    if (propertyId) {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view payments for this property'
        });
      }

      where.tenant = {
        unit: {
          propertyId
        }
      };
    } else if (userRole === 'MANAGER') {
      const managedProperties = await prisma.property.findMany({
        where: { managerId: userId },
        select: { id: true }
      });
      const managedPropertyIds = managedProperties.map(p => p.id);

      where.tenant = {
        unit: {
          propertyId: { in: managedPropertyIds }
        }
      };
    } else if (userRole !== 'ADMIN') {
      const accessiblePropertyIds = await permissionService.getAccessiblePropertyIds(userId, userRole);
      where.tenant = {
        unit: {
          propertyId: { in: accessiblePropertyIds }
        }
      };
    }

    if (dateFrom || dateTo) {
      where.paymentPeriod = {};
      if (dateFrom) where.paymentPeriod.gte = new Date(dateFrom);
      if (dateTo) where.paymentPeriod.lte = new Date(dateTo);
    }

    const total = await prisma.paymentReport.count({ where });

    const payments = await prisma.paymentReport.findMany({
      where,
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            contact: true,
            vatType: true,
            vatRate: true,
            escalationRate: true,
            escalationFrequency: true,
            unit: {
              include: {
                property: {
                  select: { id: true, name: true, address: true }
                }
              }
            }
          }
        },
        invoices: {
          select: {
            id: true,
            invoiceNumber: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true,
            issueDate: true,
            dueDate: true,
            paymentPeriod: true,
            paymentPolicy: true
          }
        }
      },
      orderBy: { paymentPeriod: 'desc' },
      skip,
      take: parseInt(take)
    });

    // =============================================
    // HYBRID ENRICHMENT
    // ---------------------------------------------------------------
    // For each report:
    //   - amountPaid  = IMMUTABLE (actual money received in this txn)
    //   - arrears     = IMMUTABLE (historical snapshot after this txn)
    //   - status      = LIVE (derived from current invoice balance)
    //
    // This lets the reader follow the story:
    //   "Paid 10,000, leaving 10,500" -> PAID (once invoice settles)
    //   "Paid  5,000, leaving  5,500" -> PAID
    //   "Paid 20,500, leaving      0" -> PAID
    // =============================================
    const paymentsWithLiveArrears = payments.map((report) => {
      const linkedInvoices = report.invoices || [];

      // ---------------------------------------------------------------
      // CREDIT / PREPAID reports (no linked invoices)
      // ---------------------------------------------------------------
      if (linkedInvoices.length === 0) {
        const storedAmountPaid = parseFloat(
          Number(report.amountPaid || 0).toFixed(2)
        );

        let snapshotArrears = parseFloat(Number(report.arrears || 0).toFixed(2));

        if (report.status === 'CREDIT' || report.status === 'PREPAID') {
          snapshotArrears = 0;
        }

        return {
          ...report,
          amountPaid: storedAmountPaid,
          arrears: snapshotArrears,
          balanceAfterPayment: snapshotArrears,
          liveArrears: snapshotArrears,
          snapshotStatus: report.status,
          status: report.status,
          isSettled: snapshotArrears <= 0.01,
          arrearsSource: 'STORED'
        };
      }

      // ---------------------------------------------------------------
      // Invoice-linked reports: hybrid model
      // ---------------------------------------------------------------
      const storedAmountPaid = parseFloat(
        Number(report.amountPaid || 0).toFixed(2)
      );

      const snapshotArrears = parseFloat(
        Number(report.arrears || 0).toFixed(2)
      );

      const liveArrears = linkedInvoices.reduce(
        (sum, inv) => sum + Math.max(0, Number(inv.balance) || 0),
        0
      );

      const liveTotalDue = linkedInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalDue) || 0),
        0
      );

      const livePaid = linkedInvoices.reduce(
        (sum, inv) => sum + Math.min(
          Number(inv.amountPaid) || 0,
          Number(inv.totalDue) || 0
        ),
        0
      );

      // Live status derived from current invoice state
      let liveStatus = report.status;
      if (report.status !== 'PREPAID' && report.status !== 'CREDIT') {
        if (liveArrears <= 0.01) {
          liveStatus = 'PAID';
        } else if (livePaid > 0) {
          liveStatus = 'PARTIAL';
        } else {
          liveStatus = 'UNPAID';
        }
      }

      return {
        ...report,
        amountPaid: storedAmountPaid,
        arrears: snapshotArrears,
        balanceAfterPayment: snapshotArrears,
        liveArrears: parseFloat(liveArrears.toFixed(2)),
        totalDue: parseFloat(liveTotalDue.toFixed(2)),
        status: liveStatus,
        snapshotStatus: report.status,
        isSettled: liveArrears <= 0.01,
        arrearsSource: 'HYBRID'
      };
    });

    res.json({
      success: true,
      data: paymentsWithLiveArrears,
      meta: {
        page: parseInt(page),
        limit: parseInt(take),
        total,
        totalPages: Math.ceil(total / take)
      }
    });
  } catch (error) {
    console.error('Error fetching payment reports:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// @desc    Get payments by tenant
// @route   GET /api/payments/tenant/:tenantId
// @access  Private
export const getPaymentsByTenant = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantId } = req.params;
    const { page = 1, limit = 10 } = req.query;
    const { skip, limit: take } = getPaginationParams(req.query);

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: { property: true }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;

    if (userRole !== 'ADMIN') {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view payments for this tenant'
        });
      }
    }

    const total = await prisma.paymentReport.count({
      where: { tenantId }
    });

    const payments = await prisma.paymentReport.findMany({
      where: { tenantId },
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            vatType: true,
            vatRate: true,
            escalationRate: true,
            escalationFrequency: true,
            unit: {
              include: {
                property: {
                  select: { id: true, name: true }
                }
              }
            }
          }
        },
        invoices: {
          select: {
            id: true,
            invoiceNumber: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true,
            issueDate: true,
            dueDate: true,
            paymentPeriod: true,
            paymentPolicy: true
          }
        }
      },
      orderBy: { paymentPeriod: 'desc' },
      skip,
      take: parseInt(take)
    });

    // =============================================
    // HYBRID ENRICHMENT (same model as getPaymentReports)
    // =============================================
    const paymentsWithLiveArrears = payments.map((report) => {
      const linkedInvoices = report.invoices || [];

      if (linkedInvoices.length === 0) {
        const storedAmountPaid = parseFloat(
          Number(report.amountPaid || 0).toFixed(2)
        );

        let snapshotArrears = parseFloat(Number(report.arrears || 0).toFixed(2));

        if (report.status === 'CREDIT' || report.status === 'PREPAID') {
          snapshotArrears = 0;
        }

        return {
          ...report,
          amountPaid: storedAmountPaid,
          arrears: snapshotArrears,
          balanceAfterPayment: snapshotArrears,
          liveArrears: snapshotArrears,
          snapshotStatus: report.status,
          status: report.status,
          isSettled: snapshotArrears <= 0.01,
          arrearsSource: 'STORED'
        };
      }

      const storedAmountPaid = parseFloat(
        Number(report.amountPaid || 0).toFixed(2)
      );

      const snapshotArrears = parseFloat(
        Number(report.arrears || 0).toFixed(2)
      );

      const liveArrears = linkedInvoices.reduce(
        (sum, inv) => sum + Math.max(0, Number(inv.balance) || 0),
        0
      );

      const liveTotalDue = linkedInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalDue) || 0),
        0
      );

      const livePaid = linkedInvoices.reduce(
        (sum, inv) => sum + Math.min(
          Number(inv.amountPaid) || 0,
          Number(inv.totalDue) || 0
        ),
        0
      );

      let liveStatus = report.status;
      if (report.status !== 'PREPAID' && report.status !== 'CREDIT') {
        if (liveArrears <= 0.01) {
          liveStatus = 'PAID';
        } else if (livePaid > 0) {
          liveStatus = 'PARTIAL';
        } else {
          liveStatus = 'UNPAID';
        }
      }

      return {
        ...report,
        amountPaid: storedAmountPaid,
        arrears: snapshotArrears,
        balanceAfterPayment: snapshotArrears,
        liveArrears: parseFloat(liveArrears.toFixed(2)),
        totalDue: parseFloat(liveTotalDue.toFixed(2)),
        status: liveStatus,
        snapshotStatus: report.status,
        isSettled: liveArrears <= 0.01,
        arrearsSource: 'HYBRID'
      };
    });

    res.json({
      success: true,
      data: paymentsWithLiveArrears,
      meta: {
        page: parseInt(page),
        limit: parseInt(take),
        total,
        totalPages: Math.ceil(total / take)
      }
    });
  } catch (error) {
    console.error('Error fetching tenant payments:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// @desc    Get payment report for a whole property (Rent only)
// @route   GET /api/payments/property/:propertyId/rent-report
// @access  Private
export const getPropertyRentPaymentReport = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId } = req.params;
    const {
      dateFrom,
      dateTo,
      status,
      page = 1,
      limit = 50
    } = req.query;

    const { skip, limit: take } = getPaginationParams({ page, limit });

    const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
    if (!canView) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to view payments for this property'
      });
    }

    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { id: true, name: true, address: true, managerId: true }
    });

    if (!property) {
      return res.status(404).json({
        success: false,
        message: 'Property not found'
      });
    }

    // =============================================
    // Parse date filters
    // =============================================
    let fromDateObj = null;
    let toDateObj = null;

    if (dateFrom) {
      fromDateObj = new Date(dateFrom);
      fromDateObj.setHours(0, 0, 0, 0);
    }
    if (dateTo) {
      toDateObj = new Date(dateTo);
      toDateObj.setHours(23, 59, 59, 999);
    }

    const isDateInRange = (dateStr) => {
      if (!dateStr) return false;
      if (!fromDateObj && !toDateObj) return true;
      try {
        const checkDate = new Date(dateStr);
        if (isNaN(checkDate.getTime())) return false;
        if (fromDateObj && checkDate < fromDateObj) return false;
        if (toDateObj && checkDate > toDateObj) return false;
        return true;
      } catch (e) {
        return false;
      }
    };

    // =============================================
    // Load tenants with invoices + payment reports
    // =============================================
    const tenants = await prisma.tenant.findMany({
      where: {
        unit: {
          propertyId: propertyId
        }
      },
      include: {
        unit: {
          select: {
            id: true,
            type: true,
            unitNo: true,
            floor: true,
            sizeSqFt: true
          }
        },
        invoices: {
          where: {
            status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] }
          },
          select: {
            id: true,
            invoiceNumber: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true,
            paymentPeriod: true,
            issueDate: true,
            dueDate: true
          }
        },
        paymentReports: {
          where: {
            status: { notIn: ['PREPAID'] }
          },
          select: {
            amountPaid: true,
            totalDue: true,
            arrears: true,
            status: true,
            paymentPeriod: true,
            id: true,
            datePaid: true
          }
        }
      }
    });

    // =============================================
    // Paginated payment reports list
    // =============================================
    const where = {
      tenant: {
        unit: {
          propertyId: propertyId
        }
      }
    };

    if (status && ['PAID', 'PARTIAL', 'UNPAID', 'PREPAID', 'CREDIT'].includes(status)) {
      where.status = status;
    }

    if (fromDateObj || toDateObj) {
      where.paymentPeriod = {};
      if (fromDateObj) where.paymentPeriod.gte = fromDateObj.toISOString();
      if (toDateObj) where.paymentPeriod.lte = toDateObj.toISOString();
    }

    const total = await prisma.paymentReport.count({ where });

    const paymentReports = await prisma.paymentReport.findMany({
      where,
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            contact: true,
            email: true,
            vatType: true,
            paymentPolicy: true,
            rent: true,
            unit: {
              select: {
                id: true,
                type: true,
                unitNo: true,
                floor: true,
                sizeSqFt: true
              }
            }
          }
        },
        invoices: {
          select: {
            id: true,
            invoiceNumber: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true,
            issueDate: true,
            dueDate: true
          }
        }
      },
      orderBy: { paymentPeriod: 'desc' },
      skip,
      take: parseInt(take)
    });

    // =============================================
    // SUMMARY AGGREGATION
    // ---------------------------------------------------------------
    //   - Expected   = sum of invoice.totalDue (what was billed)
    //   - Collected  = sum of report.amountPaid (actual money received)
    //   - Arrears    = sum of live invoice.balance (current outstanding)
    //   - Credit     = sum of CREDIT reports (overpayment)
    // =============================================
    let totalRentExpected = 0;
    let totalRentCollected = 0;
    let totalArrears = 0;
    let totalOverdueCount = 0;
    let fullyPaidCount = 0;
    let partialPaidCount = 0;
    let unpaidCount = 0;
    let creditCount = 0;

    for (const tenant of tenants) {
      const tenantInvoices = tenant.invoices || [];
      const tenantReports = tenant.paymentReports || [];

      const invoicesInRange = tenantInvoices.filter(inv =>
        isDateInRange(inv.paymentPeriod)
      );

      let tenantExpected = 0;
      let tenantArrears = 0;
      let hasUnpaid = false;
      let hasPartial = false;
      let hasPaid = false;
      let hasOverdue = false;

      for (const inv of invoicesInRange) {
        const totalDue = Number(inv.totalDue) || 0;
        const balance = Math.max(0, Number(inv.balance) || 0);

        tenantExpected += totalDue;
        tenantArrears += balance;

        if (inv.status === 'PAID') hasPaid = true;
        else if (inv.status === 'PARTIAL') hasPartial = true;
        else if (inv.status === 'UNPAID' || inv.status === 'OVERDUE') {
          hasUnpaid = true;
          if (inv.status === 'OVERDUE' || new Date(inv.dueDate) < new Date()) {
            hasOverdue = true;
          }
        }
      }

      // Actual money received in range = sum of report.amountPaid
      // (excludes CREDIT/PREPAID which are not income for the period)
      const reportsInRange = tenantReports.filter(r =>
        isDateInRange(r.paymentPeriod) &&
        r.status !== 'CREDIT' &&
        r.status !== 'PREPAID'
      );

      let tenantPaid = 0;
      for (const r of reportsInRange) {
        tenantPaid += Number(r.amountPaid) || 0;
      }

      // Credit reports (negative arrears / overpayment)
      const creditInRange = tenantReports.filter(r =>
        isDateInRange(r.paymentPeriod) && r.status === 'CREDIT'
      );
      const tenantCredit = creditInRange.reduce(
        (sum, r) => sum + (Number(r.amountPaid) || 0), 0
      );

      // If no invoices in range, fall back to reports for expected
      if (invoicesInRange.length === 0) {
        const fallbackReports = tenantReports.filter(r =>
          isDateInRange(r.paymentPeriod) &&
          r.status !== 'CREDIT' &&
          r.status !== 'PREPAID'
        );
        for (const r of fallbackReports) {
          tenantExpected += Number(r.totalDue) || 0;
        }
      }

      const hadActivity =
        invoicesInRange.length > 0 ||
        creditInRange.length > 0 ||
        tenantReports.some(r =>
          isDateInRange(r.paymentPeriod) && r.status !== 'CREDIT'
        );

      if (hadActivity) {
        totalRentExpected += tenantExpected;
        totalRentCollected += tenantPaid;
        totalArrears += Math.max(0, tenantArrears - tenantCredit);
      }

      if (invoicesInRange.length > 0) {
        if (hasUnpaid) {
          unpaidCount++;
        } else if (hasPartial && tenantArrears > 0.01) {
          partialPaidCount++;
        } else {
          fullyPaidCount++;
        }
      } else if (creditInRange.length > 0) {
        creditCount++;
      } else if (hadActivity) {
        fullyPaidCount++;
      }

      if (hasOverdue) totalOverdueCount++;
    }

    const collectionRate = totalRentExpected > 0
      ? (totalRentCollected / totalRentExpected) * 100
      : totalRentCollected > 0 ? 100 : 0;

    // =============================================
    // Monthly trends — expected from invoices,
    // collected from reports, arrears from live invoices
    // =============================================
    const monthlyTrends = {};

    for (const report of paymentReports) {
      const monthKey = new Date(report.paymentPeriod).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short'
      });

      if (!monthlyTrends[monthKey]) {
        monthlyTrends[monthKey] = {
          month: monthKey,
          expected: 0,
          collected: 0,
          arrears: 0,
          reportCount: 0
        };
      }

      const linkedInvoices = report.invoices || [];

      let liveExpected = 0;
      let liveCollected = 0;
      let liveArrears = 0;

      if (linkedInvoices.length > 0) {
        for (const inv of linkedInvoices) {
          liveExpected += Number(inv.totalDue) || 0;
          liveArrears += Math.max(0, Number(inv.balance) || 0);
        }
      } else if (report.status === 'CREDIT') {
        liveExpected = 0;
        liveArrears = 0;
      } else {
        liveExpected = Number(report.totalDue) || 0;
        liveArrears = Math.max(0, Number(report.arrears) || 0);
      }

      // Collected = actual money received in this report
      if (report.status !== 'CREDIT' && report.status !== 'PREPAID') {
        liveCollected = Number(report.amountPaid) || 0;
      }

      monthlyTrends[monthKey].expected += liveExpected;
      monthlyTrends[monthKey].collected += liveCollected;
      monthlyTrends[monthKey].arrears += liveArrears;
      monthlyTrends[monthKey].reportCount++;
    }

    // =============================================
    // tenantOutstanding — LIVE from invoice ledger
    // =============================================
    const tenantOutstanding = tenants.map(tenant => {
      const tenantInvoices = tenant.invoices || [];
      const tenantReports = tenant.paymentReports || [];

      const invoicesInRange = tenantInvoices.filter(inv =>
        isDateInRange(inv.paymentPeriod)
      );
      const reportsInRange = tenantReports.filter(r =>
        isDateInRange(r.paymentPeriod)
      );
      const creditInRange = reportsInRange.filter(r => r.status === 'CREDIT');

      if (invoicesInRange.length === 0 && reportsInRange.length === 0) {
        return null;
      }

      let expectedTotal = 0;
      let liveArrears = 0;
      let hasUnpaid = false;
      let hasPartial = false;

      for (const inv of invoicesInRange) {
        const totalDue = Number(inv.totalDue) || 0;
        const balance = Math.max(0, Number(inv.balance) || 0);

        expectedTotal += totalDue;
        liveArrears += balance;

        if (inv.status === 'UNPAID' || inv.status === 'OVERDUE') hasUnpaid = true;
        else if (inv.status === 'PARTIAL') hasPartial = true;
      }

      // Actual money received
      let paidTotal = 0;
      for (const r of reportsInRange) {
        if (r.status === 'CREDIT' || r.status === 'PREPAID') continue;
        paidTotal += Number(r.amountPaid) || 0;
      }

      // Fall back to reports only if there are NO invoices at all
      if (invoicesInRange.length === 0) {
        for (const r of reportsInRange) {
          if (r.status === 'CREDIT' || r.status === 'PREPAID') continue;
          expectedTotal += Number(r.totalDue) || 0;
          liveArrears += Math.max(0, Number(r.arrears) || 0);
        }
      }

      const creditAmount = creditInRange.reduce(
        (sum, r) => sum + (Number(r.amountPaid) || 0), 0
      );

      const netArrears = Math.max(0, liveArrears - creditAmount);

      let status = 'PAID';
      if (netArrears <= 0.01 && creditAmount > 0 && invoicesInRange.length === 0) {
        status = 'CREDIT';
      } else if (hasUnpaid || netArrears > 0.01) {
        if (hasUnpaid && paidTotal === 0) status = 'UNPAID';
        else if (liveArrears > 0 && paidTotal > 0) status = 'PARTIAL';
        else status = 'UNPAID';
      } else {
        status = 'PAID';
      }

      if (status !== 'PARTIAL' && status !== 'UNPAID' && status !== 'CREDIT') {
        return null;
      }

      const lastPayment = reportsInRange
        .filter(r => r.datePaid)
        .sort((a, b) => new Date(b.datePaid) - new Date(a.datePaid))[0];

      return {
        tenantId: tenant.id,
        tenantName: tenant.fullName,
        unitNo: tenant.unit?.unitNo || 'N/A',
        unitType: tenant.unit?.type || 'N/A',
        expectedTotal: parseFloat(expectedTotal.toFixed(2)),
        paidTotal: parseFloat(paidTotal.toFixed(2)),
        outstandingBalance: parseFloat(netArrears.toFixed(2)),
        arrears: parseFloat(netArrears.toFixed(2)),
        lastPaymentDate: lastPayment?.datePaid || 'No payments',
        paymentStatus: status,
        invoiceCount: invoicesInRange.length,
        invoiceStatuses: invoicesInRange.map(inv => inv.status),
        creditAmount: parseFloat(creditAmount.toFixed(2))
      };
    }).filter(Boolean);

    const totalCredit = tenantOutstanding
      .filter(t => t.creditAmount > 0)
      .reduce((sum, t) => sum + t.creditAmount, 0);

    const activeTenants = tenants.filter(tenant => {
      const hasReports = tenant.paymentReports.some(r =>
        isDateInRange(r.paymentPeriod)
      );
      const hasInvoices = tenant.invoices.some(inv =>
        isDateInRange(inv.paymentPeriod)
      );
      return hasReports || hasInvoices;
    });

    res.json({
      success: true,
      data: {
        property: {
          id: property.id,
          name: property.name,
          address: property.address
        },
        summary: {
          totalTenants: activeTenants.length,
          totalRentCollected: parseFloat(totalRentCollected.toFixed(2)),
          totalRentExpected: parseFloat(totalRentExpected.toFixed(2)),
          totalArrears: parseFloat(totalArrears.toFixed(2)),
          totalCredit: parseFloat(totalCredit.toFixed(2)),
          collectionRate: parseFloat(collectionRate.toFixed(2)),
          collectionRateStatus:
            collectionRate >= 90 ? 'EXCELLENT' :
            collectionRate >= 75 ? 'GOOD' :
            collectionRate >= 50 ? 'AVERAGE' : 'POOR',
          paymentBreakdown: {
            fullyPaid: fullyPaidCount,
            partiallyPaid: partialPaidCount,
            unpaid: unpaidCount,
            overdue: totalOverdueCount,
            credit: creditCount
          }
        },
        monthlyTrends: Object.values(monthlyTrends).map(trend => ({
          ...trend,
          expected: parseFloat(trend.expected.toFixed(2)),
          collected: parseFloat(trend.collected.toFixed(2)),
          arrears: parseFloat(trend.arrears.toFixed(2))
        })),
        tenantOutstanding,
        paymentReports: paymentReports.map(report => {
          const linkedInvoices = report.invoices || [];

          const storedAmountPaid = parseFloat(
            Number(report.amountPaid || 0).toFixed(2)
          );

          const snapshotArrears = parseFloat(
            Number(report.arrears || 0).toFixed(2)
          );

          let liveArrears = 0;
          let liveExpected = 0;

          if (linkedInvoices.length > 0) {
            for (const inv of linkedInvoices) {
              liveExpected += Number(inv.totalDue) || 0;
              liveArrears += Math.max(0, Number(inv.balance) || 0);
            }
          } else if (report.status === 'CREDIT') {
            liveExpected = 0;
            liveArrears = 0;
          } else {
            liveExpected = Number(report.totalDue) || 0;
            liveArrears = snapshotArrears;
          }

          // Live status
          let liveStatus = report.status;
          if (report.status !== 'PREPAID' && report.status !== 'CREDIT') {
            if (liveArrears <= 0.01) {
              liveStatus = 'PAID';
            } else if (storedAmountPaid > 0) {
              liveStatus = 'PARTIAL';
            } else {
              liveStatus = 'UNPAID';
            }
          }

          return {
            id: report.id,
            tenantName: report.tenant.fullName,
            unitNo: report.tenant.unit?.unitNo || 'N/A',
            paymentPeriod: report.paymentPeriod,
            expectedAmount: parseFloat(liveExpected.toFixed(2)),
            // Actual money received — immutable
            amountPaid: storedAmountPaid,
            // Historical snapshot right after this payment — immutable
            arrears: snapshotArrears,
            balanceAfterPayment: snapshotArrears,
            // Live remaining balance on the invoice
            liveArrears: parseFloat(liveArrears.toFixed(2)),
            // Live status (PAID once settled)
            status: liveStatus,
            snapshotStatus: report.status,
            isSettled: liveArrears <= 0.01,
            invoiceCount: linkedInvoices.length,
            datePaid: report.datePaid
          };
        }),
        pagination: {
          page: parseInt(page),
          limit: parseInt(take),
          total,
          totalPages: Math.ceil(total / take)
        },
        dateRange: {
          from: dateFrom || null,
          to: dateTo || null
        }
      }
    });

  } catch (error) {
    console.error('Error fetching property rent payment report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate property rent payment report',
      error: error.message
    });
  }
};
// @desc    Get payment report for a whole property (Bills - Water & Electricity)
// @route   GET /api/payments/property/:propertyId/bills-report
// @access  Private
export const getPropertyBillsPaymentReport = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId } = req.params;
    const { 
      dateFrom, 
      dateTo,
      billType,
      status,
      page = 1,
      limit = 50
    } = req.query;

    const { skip, limit: take } = getPaginationParams({ page, limit });

    const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
    if (!canView) {
      return res.status(403).json({ 
        success: false, 
        message: 'You do not have permission to view bills for this property' 
      });
    }

    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { id: true, name: true, address: true }
    });

    if (!property) {
      return res.status(404).json({
        success: false,
        message: 'Property not found'
      });
    }

    // =============================================
    // Parse date filters
    // =============================================
    let fromDateObj = null;
    let toDateObj = null;
    
    if (dateFrom) {
      fromDateObj = new Date(dateFrom);
      fromDateObj.setHours(0, 0, 0, 0);
    }
    
    if (dateTo) {
      toDateObj = new Date(dateTo);
      toDateObj.setHours(23, 59, 59, 999);
    }

    // =============================================
    // Helper function to check if a date is within range
    // =============================================
    const isDateInRange = (dateStr) => {
      if (!dateStr) return false;
      
      // If no date filters, include everything
      if (!fromDateObj && !toDateObj) return true;
      
      try {
        const checkDate = new Date(dateStr);
        if (isNaN(checkDate.getTime())) {
          return false;
        }
        
        if (fromDateObj && checkDate < fromDateObj) return false;
        if (toDateObj && checkDate > toDateObj) return false;
        
        return true;
      } catch (e) {
        return false;
      }
    };

    // =============================================
    // Get all tenants with their bill invoices
    // =============================================
    const tenants = await prisma.tenant.findMany({
      where: {
        unit: {
          propertyId: propertyId
        }
      },
      include: {
        unit: {
          select: {
            id: true,
            type: true,
            unitNo: true,
            floor: true,
            sizeSqFt: true
          }
        },
        billInvoices: {
          where: {
            ...(billType ? { billType: billType.toUpperCase() } : {}),
            ...(status ? { status } : {})
          },
          orderBy: { issueDate: 'desc' }
        }
      }
    });

    // =============================================
    // Build billInvoices query with date filter
    // =============================================
    const where = {
      tenant: {
        unit: {
          propertyId: propertyId
        }
      }
    };

    if (billType && ['WATER', 'ELECTRICITY'].includes(billType.toUpperCase())) {
      where.billType = billType.toUpperCase();
    }

    if (status && ['PAID', 'PARTIAL', 'UNPAID', 'OVERDUE', 'CANCELLED'].includes(status)) {
      where.status = status;
    }

    // =============================================
    // FIX: Filter billInvoices by payment period (not issueDate)
    // =============================================
    if (fromDateObj || toDateObj) {
      where.issueDate = {};
      if (fromDateObj) where.issueDate.gte = fromDateObj;
      if (toDateObj) where.issueDate.lte = toDateObj;
    }

    const total = await prisma.billInvoice.count({ where });

    const billInvoices = await prisma.billInvoice.findMany({
      where,
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            contact: true,
            email: true,
            unit: {
              select: {
                id: true,
                type: true,
                unitNo: true,
                floor: true
              }
            }
          }
        }
      },
      orderBy: { issueDate: 'desc' },
      skip,
      take: parseInt(take)
    });

    // =============================================
    // Initialize summary variables
    // =============================================
    let totalWaterBills = 0;
    let totalWaterCollected = 0;
    let totalWaterArrears = 0;
    let totalElectricityBills = 0;
    let totalElectricityCollected = 0;
    let totalElectricityArrears = 0;
    let totalBillsExpected = 0;
    let totalBillsCollected = 0;
    let totalBillsArrears = 0;
    let paidBillsCount = 0;
    let partialBillsCount = 0;
    let unpaidBillsCount = 0;
    let overdueBillsCount = 0;

    // =============================================
    // Process each tenant with date filtering
    // =============================================
    for (const tenant of tenants) {
      // Filter bill invoices by date range
      const filteredBillInvoices = tenant.billInvoices.filter(invoice => {
        return isDateInRange(invoice.issueDate);
      });

      for (const invoice of filteredBillInvoices) {
        const grandTotal = invoice.grandTotal || invoice.totalAmount || 0;
        const amountPaid = invoice.amountPaid || 0;
        const balance = invoice.balance || (grandTotal - amountPaid);
        
        if (invoice.billType === 'WATER') {
          totalWaterBills += grandTotal;
          totalWaterCollected += amountPaid;
          totalWaterArrears += balance;
        } else if (invoice.billType === 'ELECTRICITY') {
          totalElectricityBills += grandTotal;
          totalElectricityCollected += amountPaid;
          totalElectricityArrears += balance;
        }
        
        totalBillsExpected += grandTotal;
        totalBillsCollected += amountPaid;
        totalBillsArrears += balance;
        
        if (invoice.status === 'PAID') paidBillsCount++;
        else if (invoice.status === 'PARTIAL') partialBillsCount++;
        else if (invoice.status === 'UNPAID') unpaidBillsCount++;
        else if (invoice.status === 'OVERDUE') overdueBillsCount++;
      }
    }

    const waterCollectionRate = totalWaterBills > 0 ? (totalWaterCollected / totalWaterBills) * 100 : 0;
    const electricityCollectionRate = totalElectricityBills > 0 ? (totalElectricityCollected / totalElectricityBills) * 100 : 0;
    const overallCollectionRate = totalBillsExpected > 0 ? (totalBillsCollected / totalBillsExpected) * 100 : 0;

    // =============================================
    // Monthly trends - only include bills in date range
    // =============================================
    const monthlyTrends = {};
    billInvoices.forEach(invoice => {
      // Only include if in date range
      if (!isDateInRange(invoice.issueDate)) return;
      
      const monthKey = new Date(invoice.issueDate).toLocaleDateString('en-US', { 
        year: 'numeric', 
        month: 'short' 
      });
      const billType = invoice.billType;
      
      if (!monthlyTrends[monthKey]) {
        monthlyTrends[monthKey] = {
          month: monthKey,
          water: { expected: 0, collected: 0, arrears: 0 },
          electricity: { expected: 0, collected: 0, arrears: 0 },
          total: { expected: 0, collected: 0, arrears: 0 }
        };
      }
      
      const grandTotal = invoice.grandTotal || invoice.totalAmount || 0;
      const amountPaid = invoice.amountPaid || 0;
      const balance = invoice.balance || (grandTotal - amountPaid);
      
      if (billType === 'WATER') {
        monthlyTrends[monthKey].water.expected += grandTotal;
        monthlyTrends[monthKey].water.collected += amountPaid;
        monthlyTrends[monthKey].water.arrears += balance;
      } else if (billType === 'ELECTRICITY') {
        monthlyTrends[monthKey].electricity.expected += grandTotal;
        monthlyTrends[monthKey].electricity.collected += amountPaid;
        monthlyTrends[monthKey].electricity.arrears += balance;
      }
      
      monthlyTrends[monthKey].total.expected += grandTotal;
      monthlyTrends[monthKey].total.collected += amountPaid;
      monthlyTrends[monthKey].total.arrears += balance;
    });

    // =============================================
    // FIX: Tenant Bill Summary - ONLY include tenants with outstanding balances
    // =============================================
    const tenantBillSummary = tenants.map(tenant => {
      // Filter bill invoices by date range
      const filteredBillInvoices = tenant.billInvoices.filter(invoice => {
        return isDateInRange(invoice.issueDate);
      });

      // If no bills in date range, skip this tenant
      if (filteredBillInvoices.length === 0) {
        return null;
      }

      let waterTotal = 0, waterPaid = 0, waterBalance = 0;
      let electricityTotal = 0, electricityPaid = 0, electricityBalance = 0;
      
      filteredBillInvoices.forEach(invoice => {
        const grandTotal = invoice.grandTotal || invoice.totalAmount || 0;
        const amountPaid = invoice.amountPaid || 0;
        const balance = invoice.balance || (grandTotal - amountPaid);
        
        if (invoice.billType === 'WATER') {
          waterTotal += grandTotal;
          waterPaid += amountPaid;
          waterBalance += balance;
        } else if (invoice.billType === 'ELECTRICITY') {
          electricityTotal += grandTotal;
          electricityPaid += amountPaid;
          electricityBalance += balance;
        }
      });
      
      const totalOutstanding = waterBalance + electricityBalance;
      
      // Only include tenants with outstanding balances
      if (totalOutstanding === 0) {
        return null;
      }
      
      return {
        tenantId: tenant.id,
        tenantName: tenant.fullName,
        unitNo: tenant.unit?.unitNo || 'N/A',
        unitType: tenant.unit?.type || 'N/A',
        water: {
          total: waterTotal,
          paid: waterPaid,
          outstanding: waterBalance,
          status: waterBalance === 0 ? 'PAID' : waterPaid > 0 ? 'PARTIAL' : 'UNPAID'
        },
        electricity: {
          total: electricityTotal,
          paid: electricityPaid,
          outstanding: electricityBalance,
          status: electricityBalance === 0 ? 'PAID' : electricityPaid > 0 ? 'PARTIAL' : 'UNPAID'
        },
        totalOutstanding: totalOutstanding
      };
    }).filter(Boolean); // Remove null entries

    // =============================================
    // FIX: Delinquent bills - only include bills in date range
    // =============================================
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const delinquentBills = billInvoices.filter(invoice => {
      // Must be in date range
      if (!isDateInRange(invoice.issueDate)) return false;
      
      return invoice.status === 'OVERDUE' || 
        (invoice.status === 'UNPAID' && new Date(invoice.dueDate) < thirtyDaysAgo);
    });

    // =============================================
    // Count total tenants with activity in date range
    // =============================================
    const activeTenants = tenants.filter(tenant => {
      return tenant.billInvoices.some(invoice => isDateInRange(invoice.issueDate));
    });

    // =============================================
    // Calculate total credit amount
    // =============================================
    let totalCredit = 0;
    for (const tenant of tenants) {
      const filteredBillInvoices = tenant.billInvoices.filter(invoice => {
        return isDateInRange(invoice.issueDate);
      });
      
      for (const invoice of filteredBillInvoices) {
        const balance = invoice.balance || ((invoice.grandTotal || invoice.totalAmount) - (invoice.amountPaid || 0));
        if (balance < 0) {
          totalCredit += Math.abs(balance);
        }
      }
    }

    res.json({
      success: true,
      data: {
        property: {
          id: property.id,
          name: property.name,
          address: property.address
        },
        summary: {
          totalTenants: activeTenants.length, // Only tenants with activity in date range
          totalBillInvoices: billInvoices.filter(inv => isDateInRange(inv.issueDate)).length,
          totalCredit: parseFloat(totalCredit.toFixed(2)),
          water: {
            totalBilled: totalWaterBills,
            totalCollected: totalWaterCollected,
            totalArrears: totalWaterArrears,
            collectionRate: parseFloat(waterCollectionRate.toFixed(2)),
            status: waterCollectionRate >= 90 ? 'EXCELLENT' : waterCollectionRate >= 75 ? 'GOOD' : waterCollectionRate >= 50 ? 'AVERAGE' : 'POOR'
          },
          electricity: {
            totalBilled: totalElectricityBills,
            totalCollected: totalElectricityCollected,
            totalArrears: totalElectricityArrears,
            collectionRate: parseFloat(electricityCollectionRate.toFixed(2)),
            status: electricityCollectionRate >= 90 ? 'EXCELLENT' : electricityCollectionRate >= 75 ? 'GOOD' : electricityCollectionRate >= 50 ? 'AVERAGE' : 'POOR'
          },
          overall: {
            totalBilled: totalBillsExpected,
            totalCollected: totalBillsCollected,
            totalArrears: totalBillsArrears,
            collectionRate: parseFloat(overallCollectionRate.toFixed(2)),
            delinquentBillsCount: delinquentBills.length,
            paymentBreakdown: {
              paid: paidBillsCount,
              partial: partialBillsCount,
              unpaid: unpaidBillsCount,
              overdue: overdueBillsCount
            }
          }
        },
        monthlyTrends: Object.values(monthlyTrends),
        tenantOutstanding: tenantBillSummary,
        delinquentBills: delinquentBills.map(invoice => ({
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          tenantName: invoice.tenant.fullName,
          unitNo: invoice.tenant.unit?.unitNo || 'N/A',
          billType: invoice.billType,
          amount: invoice.grandTotal || invoice.totalAmount,
          amountPaid: invoice.amountPaid || 0,
          balance: invoice.balance || ((invoice.grandTotal || invoice.totalAmount) - (invoice.amountPaid || 0)),
          issueDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          daysOverdue: Math.floor((new Date() - new Date(invoice.dueDate)) / (1000 * 60 * 60 * 24)),
          status: invoice.status
        })),
        billInvoices: billInvoices.map(invoice => ({
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          tenantName: invoice.tenant.fullName,
          unitNo: invoice.tenant.unit?.unitNo || 'N/A',
          billType: invoice.billType,
          billReferenceNumber: invoice.billReferenceNumber,
          billReferenceDate: invoice.billReferenceDate,
          issueDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          totalAmount: invoice.grandTotal || invoice.totalAmount,
          amountPaid: invoice.amountPaid || 0,
          balance: invoice.balance || ((invoice.grandTotal || invoice.totalAmount) - (invoice.amountPaid || 0)),
          status: invoice.status,
          unitsConsumed: invoice.units,
          chargePerUnit: invoice.chargePerUnit,
          previousReading: invoice.previousReading,
          currentReading: invoice.currentReading,
          vatRate: invoice.vatRate,
          vatAmount: invoice.vatAmount
        })),
        pagination: {
          page: parseInt(page),
          limit: parseInt(take),
          total,
          totalPages: Math.ceil(total / take)
        },
        dateRange: {
          from: dateFrom || null,
          to: dateTo || null
        }
      }
    });

  } catch (error) {
    console.error('Error fetching property bills payment report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate property bills payment report',
      error: error.message
    });
  }
};

// @desc    Get outstanding invoices for a tenant
// @route   GET /api/payments/outstanding/:tenantId
// @access  Private
export const getOutstandingInvoices = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantId } = req.params;

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: { property: true }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;
    
    if (userRole !== 'ADMIN') {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to view outstanding invoices for this tenant' 
        });
      }
    }

    const hasPreviewPermission = userRole === 'ADMIN' || 
      await permissionService.hasPermission(userId, 'PREVIEW_PAYMENTS');

    const rentInvoices = await prisma.invoice.findMany({
      where: {
        tenantId,
        status: {
          in: ['UNPAID', 'PARTIAL', 'OVERDUE']
        }
      },
      orderBy: { dueDate: 'asc' },
      select: {
        id: true,
        invoiceNumber: true,
        issueDate: true,
        dueDate: true,
        paymentPeriod: true,
        paymentPolicy: true,
        rent: hasPreviewPermission,
        serviceCharge: hasPreviewPermission,
        vat: hasPreviewPermission,
        totalDue: true,
        amountPaid: true,
        balance: true,
        status: true,
        pdfUrl: true
      }
    });

    const totalRentBalance = rentInvoices.reduce((sum, inv) => sum + inv.balance, 0);

    res.json({
      success: true,
      data: {
        rentInvoices,
        totals: {
          totalRentBalance,
          totalOutstanding: totalRentBalance,
          invoiceCount: rentInvoices.length
        }
      }
    });

  } catch (error) {
    console.error('Error fetching outstanding invoices:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch outstanding invoices' 
    });
  }
};

// @desc    Create payment report (Invoice-based, RENT ONLY)
// @route   POST /api/payments
// @access  Private (ADMIN, MANAGER, or USER with RECORD_PAYMENTS permission)
export const createPaymentReport = async (req, res) => {
  let transactionResult = null;

  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const {
      tenantId,
      amountPaid,
      invoiceIds = [],
      notes,
      paymentPeriod,
      createMissingInvoices = false,
      updateExistingInvoices = true,
      handleOverpayment = true
    } = req.body;

    if (!tenantId) {
      return res.status(400).json({ success: false, message: 'tenantId is required' });
    }

    if (amountPaid == null || isNaN(amountPaid) || parseFloat(amountPaid) < 0) {
      return res.status(400).json({ success: false, message: 'Valid non-negative amountPaid is required' });
    }

    const parsedAmountPaid = parseFloat(amountPaid);

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: {
            property: {
              select: { id: true, name: true, managerId: true, commissionFee: true }
            }
          }
        },
        serviceCharge: true,
        freezePeriods: true            // <-- REQUIRED for freeze check
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;

    if (userRole !== 'ADMIN') {
      const canRecordPayment = await canManagePaymentForProperty(userId, userRole, propertyId);
      if (!canRecordPayment) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to record payments for this property'
        });
      }

      const hasRecordPermission = await permissionService.hasPermission(
        userId,
        'RECORD_PAYMENTS',
        propertyId
      );

      if (!hasRecordPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to record payments'
        });
      }
    }

    let paymentPeriodDate = null;
    if (paymentPeriod) {
      paymentPeriodDate = new Date(paymentPeriod);
      if (isNaN(paymentPeriodDate.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid paymentPeriod date format' });
      }
    }

    //  FREEZE GUARD
    const freezeCheckDate = paymentPeriodDate ? paymentPeriodDate : new Date();
    const frozenResponse = blockIfFrozen(res, tenant, freezeCheckDate, {
      action: 'record payments'
    });
    if (frozenResponse) return frozenResponse;

    let existingCredit = 0;
    if (handleOverpayment) {
      existingCredit = await getTenantCreditBalance(prisma, tenantId);
      if (existingCredit > 0) {
        console.log(`Found existing credit balance for tenant: ${existingCredit}`);
      }
    }

    let invoicesToProcess = [];
    let totalInvoiceBalance = 0;
    let paymentPolicy = tenant.paymentPolicy;
    let paymentPeriodStr = paymentPeriodDate
      ? paymentPeriodDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
      : new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

    // =============================================
    // Get invoices to process
    // =============================================
    if (invoiceIds && invoiceIds.length > 0) {
      invoicesToProcess = await prisma.invoice.findMany({
        where: {
          id: { in: invoiceIds },
          tenantId,
          status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] }
        },
        orderBy: { dueDate: 'asc' }
      });

      if (invoicesToProcess.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'No unpaid/partial invoices found for the provided IDs'
        });
      }

      totalInvoiceBalance = invoicesToProcess.reduce((sum, inv) => sum + inv.balance, 0);
      paymentPolicy = invoicesToProcess[0].paymentPolicy || tenant.paymentPolicy;
      paymentPeriodStr = invoicesToProcess[0].paymentPeriod || paymentPeriodStr;

      console.log(`Processing ${invoicesToProcess.length} selected invoices with total balance: ${totalInvoiceBalance}`);
    } else {
      invoicesToProcess = await prisma.invoice.findMany({
        where: {
          tenantId,
          status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] }
        },
        orderBy: { dueDate: 'asc' }
      });

      totalInvoiceBalance = invoicesToProcess.reduce((sum, inv) => sum + inv.balance, 0);

      if (invoicesToProcess.length === 0) {
        if (createMissingInvoices) {
          const resolvedAnchor = await resolveNextBillingAnchor(prisma, tenant);
          const anchorDate = paymentPeriodDate
            ? normalizeToMonthStart(paymentPeriodDate)
            : resolvedAnchor;

          console.log(
            `No open invoices. Resolved billing anchor: ${anchorDate.toISOString()} ` +
            `(policy=${tenant.paymentPolicy}, rentStart=${tenant.rentStart})`
          );

          const expected = await computeExpectedChargesForPolicy(
            tenantId,
            anchorDate,
            tenant.paymentPolicy || 'MONTHLY'
          );

          const invoiceNumber = await generateInvoiceNumber();

          const rentAmount = toScalarNumber(expected.rent, 'amount');
          const serviceChargeAmount = toScalarNumber(expected.serviceCharge, 'amount');
          const vatAmount = toScalarNumber(expected.vat, 'total');
          const totalDueAmount = toScalarNumber(expected.totalDue);

          const totalDueWithoutWithholding =
            toScalarNumber(expected.totalDueWithoutWithholding) || totalDueAmount;
          const totalWithheld = toScalarNumber(expected.withholdingTax?.totalWithheld);

          const newInvoice = await prisma.invoice.create({
            data: {
              invoiceNumber,
              tenantId,
              issueDate: new Date(),
              dueDate: expected.periodEnd,
              paymentPeriod: expected.paymentPeriodLabel,
              rent: rentAmount,
              serviceCharge: serviceChargeAmount,
              vat: vatAmount,
              totalDue: totalDueAmount,
              amountPaid: 0,
              balance: totalDueAmount,
              status: 'UNPAID',
              paymentPolicy: tenant.paymentPolicy || 'MONTHLY',
              notes:
                `Auto-generated ${(tenant.paymentPolicy || 'MONTHLY')} invoice. ` +
                `Anchor: ${anchorDate.toISOString().slice(0, 7)}. ` +
                `Original amount without withholding: ${totalDueWithoutWithholding.toFixed(2)}, ` +
                `Withholding tax: ${totalWithheld.toFixed(2)}. ` +
                `Monthly equivalent: ${Number(expected.monthlyEquivalent ?? totalDueAmount).toFixed(2)}` +
                (expected.withholdingTax?.isExempt ? ' (Tenant exempt from withholding tax)' : '')
            }
          });

          invoicesToProcess = [newInvoice];
          totalInvoiceBalance = totalDueAmount;
          paymentPeriodStr = newInvoice.paymentPeriod;
          console.log(`Created new ${tenant.paymentPolicy || 'MONTHLY'} invoice for payment: ${newInvoice.invoiceNumber} (period: ${newInvoice.paymentPeriod})`);
        } else {
          return res.status(400).json({
            success: false,
            message: 'No invoices found for this tenant. Either create an invoice first, set createMissingInvoices to true, or provide specific invoiceIds.',
            data: { tenantId, createMissingInvoices, invoiceIdsProvided: invoiceIds.length }
          });
        }
      } else {
        paymentPolicy = invoicesToProcess[0].paymentPolicy || tenant.paymentPolicy;
        paymentPeriodStr = invoicesToProcess[0].paymentPeriod || paymentPeriodStr;
        console.log(`Using FIFO: Processing ${invoicesToProcess.length} oldest invoices with total balance: ${totalInvoiceBalance}`);
      }
    }

    // Determine the anchor period the MAIN payment report represents.
    const anchorInvoice = invoicesToProcess[0];
    const parsedAnchorFromInvoice =
      anchorInvoice && anchorInvoice.paymentPeriod
        ? parsePaymentPeriodToDate(anchorInvoice.paymentPeriod)
        : null;

    const mainReportAnchor =
      paymentPeriodDate
        ? normalizeToMonthStart(paymentPeriodDate)
        : parsedAnchorFromInvoice
            ? normalizeToMonthStart(parsedAnchorFromInvoice)
            : normalizeToMonthStart(new Date());

    console.log(
      `Main payment report anchor: ${mainReportAnchor.toISOString()} ` +
      `(source=${paymentPeriodDate ? 'request' : parsedAnchorFromInvoice ? 'invoice' : 'fallback'})`
    );

    const totalAvailable = parsedAmountPaid + existingCredit;

    let overpaymentAmount = 0;
    let commissionBaseAmount = 0;
    let actualPaymentForCurrentPeriod = parsedAmountPaid;

    if (totalAvailable > totalInvoiceBalance) {
      overpaymentAmount = totalAvailable - totalInvoiceBalance;
      commissionBaseAmount = Math.min(totalInvoiceBalance, parsedAmountPaid);
      actualPaymentForCurrentPeriod = Math.max(0, totalInvoiceBalance - existingCredit);

      console.log(`Overpayment detected: ${overpaymentAmount}`);
      console.log(`Commission base amount: ${commissionBaseAmount}`);
    } else {
      commissionBaseAmount = parsedAmountPaid;
    }

    if (!handleOverpayment && totalAvailable > totalInvoiceBalance) {
      return res.status(400).json({
        success: false,
        message: `Payment amount (${parsedAmountPaid}) plus existing credit (${existingCredit}) exceeds total invoice balance (${totalInvoiceBalance}). Enable handleOverpayment to accept overpayments.`,
        data: {
          totalInvoiceBalance,
          paymentAmount: parsedAmountPaid,
          existingCredit,
          totalAvailable,
          difference: totalAvailable - totalInvoiceBalance
        }
      });
    }

    let frequency = 'MONTHLY';
    switch (paymentPolicy) {
      case 'QUARTERLY': frequency = 'QUARTERLY'; break;
      case 'ANNUAL': frequency = 'ANNUAL'; break;
      case 'MONTHLY':
      default: frequency = 'MONTHLY';
    }

    transactionResult = await prisma.$transaction(async (tx) => {
      let creditUsed = 0;
      if (existingCredit > 0) {
        creditUsed = Math.min(existingCredit, totalInvoiceBalance);
        const remainingCredit = existingCredit - creditUsed;
        await updateTenantCreditBalance(tx, tenantId, Math.max(0, remainingCredit));
        console.log(`Applied ${creditUsed} from existing credit, remaining: ${Math.max(0, remainingCredit)}`);
      }

      const paymentNotes = [];
      if (notes) paymentNotes.push(notes);
      if (creditUsed > 0) paymentNotes.push(`Applied Ksh ${creditUsed.toFixed(2)} from credit balance`);
      if (overpaymentAmount > 0) paymentNotes.push(`Overpayment: Ksh ${overpaymentAmount.toFixed(2)}`);

      const totalRent = invoicesToProcess.reduce((sum, inv) => sum + (typeof inv.rent === 'number' ? inv.rent : 0), 0);
      const totalServiceCharge = invoicesToProcess.reduce((sum, inv) => sum + (typeof inv.serviceCharge === 'number' ? inv.serviceCharge : 0), 0);
      const totalVat = invoicesToProcess.reduce((sum, inv) => sum + (typeof inv.vat === 'number' ? inv.vat : 0), 0);
      const totalDue = invoicesToProcess.reduce((sum, inv) => sum + (typeof inv.totalDue === 'number' ? inv.totalDue : 0), 0);

      const anchorPeriodEnd = new Date(
        mainReportAnchor.getFullYear(),
        mainReportAnchor.getMonth() + getPolicyMonths(paymentPolicy),
        0
      );
      const anchorPeriodLabel = formatPaymentPeriodLabel(
        mainReportAnchor,
        anchorPeriodEnd,
        paymentPolicy
      );

      // ---------------------------------------------------------------
      // Compute the LIVE arrears snapshot AFTER this transaction.
      // This uses the invoice balances we know about, minus the payment
      // we're about to apply. This is stored immutably on the report.
      // ---------------------------------------------------------------
      const liveArrearsAfterPayment = Math.max(
        0,
        parseFloat((totalInvoiceBalance - totalAvailable).toFixed(2))
      );

      // ---------------------------------------------------------------
      // LONG-TERM FIX: `amountPaid` semantics.
      //
      // `PaymentReport.amountPaid` ALWAYS means "cash received in this
      // transaction" — never "full amount applied to the anchor invoice".
      //
      // When a single payment covers multiple invoices (e.g. an overdue
      // quarter plus the current quarter plus prepaid future quarters),
      // we still store the ENTIRE transaction amount here so the report
      // is an accurate record of what the tenant handed over. The
      // per-invoice allocation is tracked on each Invoice's amountPaid
      // and paymentReportId, not on the report.
      //
      // This keeps the PDF's "Paid" column correct and prevents the
      // 396,000 double-count when one payment is split across invoices.
      // ---------------------------------------------------------------
      const reportAmountPaid = parseFloat(totalAvailable.toFixed(2));

      const report = await tx.paymentReport.create({
        data: {
          tenantId,
          rent: totalRent,
          serviceCharge: totalServiceCharge,
          vat: totalVat,
          totalDue,
          amountPaid: reportAmountPaid,
          arrears: liveArrearsAfterPayment,
          status: totalAvailable >= totalInvoiceBalance ? 'PAID' : totalAvailable > 0 ? 'PARTIAL' : 'UNPAID',
          paymentPeriod: mainReportAnchor,
          datePaid: new Date(),
          notes: [
            `Anchor period: ${anchorPeriodLabel}`,
            ...paymentNotes
          ].filter(Boolean).join('. ') || null,
          receiptUrl: null
        }
      });

      let invoiceUpdateResult = null;
      let remainingPayment = totalAvailable;
      const updatedInvoices = [];

      if (updateExistingInvoices && invoiceIds.length === 0 && totalAvailable > 0) {
        invoiceUpdateResult = await updateExistingInvoicesForPayment(
          tx,
          tenantId,
          totalAvailable,
          report.id
        );

        if (invoiceUpdateResult.updatedInvoices.length > 0) {
          updatedInvoices.push(...invoiceUpdateResult.updatedInvoices.map(inv => ({
            ...inv,
            wasAutoPaid: true,
            selectionType: 'AUTO_PERIOD_MATCH'
          })));
        }

        remainingPayment = invoiceUpdateResult.remainingPayment;
        console.log(`Auto-updated ${invoiceUpdateResult.updatedInvoices.length} invoices for period ${paymentPeriodStr}, applied ${invoiceUpdateResult.totalApplied}`);
      } else {
        remainingPayment = totalAvailable;
      }

      let overpaymentRecords = [];
      let remainingOverpayment = overpaymentAmount;

      if (overpaymentAmount > 0 && handleOverpayment) {
        console.log(`Handling overpayment of ${overpaymentAmount} with FIFO allocation`);

        const otherUnpaidInvoices = await tx.invoice.findMany({
          where: {
            tenantId,
            status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] },
            id: { notIn: invoicesToProcess.map(inv => inv.id) }
          },
          orderBy: { dueDate: 'asc' }
        });

        for (const invoice of otherUnpaidInvoices) {
          if (remainingOverpayment <= 0) break;

          const paymentToApply = Math.min(invoice.balance, remainingOverpayment);
          if (paymentToApply > 0) {
            const newAmountPaid = invoice.amountPaid + paymentToApply;
            const newBalance = invoice.balance - paymentToApply;
            let newStatus = invoice.status;

            if (newBalance <= 0.01) newStatus = 'PAID';
            else if (paymentToApply > 0) newStatus = 'PARTIAL';

            await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                amountPaid: newAmountPaid,
                balance: newBalance,
                status: newStatus,
                paymentReportId: report.id,
                updatedAt: new Date(),
                notes: `Paid from overpayment of transaction #${report.id}`
              }
            });

            overpaymentRecords.push({
              type: 'FUTURE_INVOICE',
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              period: invoice.paymentPeriod,
              amountApplied: paymentToApply,
              commissionApplicable: false
            });

            updatedInvoices.push({
              id: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              previousBalance: invoice.balance,
              previousAmountPaid: invoice.amountPaid,
              paymentApplied: paymentToApply,
              newAmountPaid,
              newBalance,
              newStatus,
              previousStatus: invoice.status,
              wasAutoPaid: true,
              paymentPolicy: invoice.paymentPolicy,
              selectionType: 'AUTO_FIFO_OVERPAYMENT'
            });

            remainingOverpayment -= paymentToApply;
            console.log(`Allocated ${paymentToApply} to future invoice ${invoice.invoiceNumber}`);
          }
        }

        if (remainingOverpayment > 0) {
          const lastProcessedInvoice = invoicesToProcess[invoicesToProcess.length - 1];
          const anchorForPrepaid = paymentPeriodDate
            ? normalizeToMonthStart(paymentPeriodDate)
            : (parsePaymentPeriodToDate(lastProcessedInvoice?.paymentPeriod)
                || normalizeToMonthStart(new Date(lastProcessedInvoice?.dueDate || new Date())));

          const currentPolicyCharges = await computeExpectedChargesForPolicy(
            tenantId,
            anchorForPrepaid,
            paymentPolicy
          );

          const { periods, remainder } = calculateCoveredBillingPeriods(
            remainingOverpayment,
            currentPolicyCharges.totalDue
          );

          let stepDate = new Date(
            currentPolicyCharges.periodStart.getFullYear(),
            currentPolicyCharges.periodStart.getMonth(),
            1
          );

          const today = new Date();

          for (let i = 1; i <= periods; i++) {
            stepDate = addBillingPeriod(stepDate, paymentPolicy);
            const expected = await computeExpectedChargesForPolicy(tenantId, stepDate, paymentPolicy);

            const safeRent = toScalarNumber(expected.rent, 'amount');
            const safeServiceCharge = toScalarNumber(expected.serviceCharge, 'amount');
            const safeVat = toScalarNumber(expected.vat, 'total');
            const safeTotalDue = toScalarNumber(expected.totalDue);
            const safeWithheld = toScalarNumber(expected.withholdingTax?.totalWithheld);

            const periodKind = classifyPeriod(expected.periodStart, expected.periodEnd, today);

            if (periodKind === 'FUTURE') {
              // LONG-TERM FIX: The PREPAID report's `amountPaid` should
              // represent cash actually received in THIS transaction for
              // this period — which is 0, because the future period is
              // being covered by overpayment (not by a new cash receipt).
              // Its `totalDue` records the period charge and its status
              // communicates that it has been covered in advance.
              const futureReport = await tx.paymentReport.create({
                data: {
                  tenantId,
                  rent: safeRent,
                  serviceCharge: safeServiceCharge,
                  vat: safeVat,
                  totalDue: safeTotalDue,
                  amountPaid: 0,
                  arrears: 0,
                  status: 'PREPAID',
                  paymentPeriod: expected.periodStart,
                  datePaid: new Date(),
                  notes:
                    `Covered by overpayment from ${paymentPeriodStr}. Prepaid ${paymentPolicy} period: ${expected.paymentPeriodLabel}. ` +
                    `Original payment: ${parsedAmountPaid}. ` +
                    `Withholding tax applied: ${safeWithheld.toFixed(2)}`
                }
              });

              overpaymentRecords.push({
                type: 'PREPAID_PERIOD',
                period: expected.paymentPeriodLabel,
                reportId: futureReport.id,
                amountCovered: safeTotalDue,
                commissionApplicable: false
              });

              console.log(`Created PREPAID report for future period ${expected.paymentPeriodLabel}`);
            } else {
              const invoiceNumber = await generateInvoiceNumber();

              // LONG-TERM FIX: Same principle for a PAID future/current
              // period invoice generated to absorb overpayment: the
              // report records the period charge as `totalDue`, but
              // `amountPaid` is 0 for the report because no NEW cash was
              // received in this transaction for this specific period.
              // The invoice however carries `amountPaid = safeTotalDue`
              // so the ledger reflects that the invoice is settled.
              const periodReport = await tx.paymentReport.create({
                data: {
                  tenantId,
                  rent: safeRent,
                  serviceCharge: safeServiceCharge,
                  vat: safeVat,
                  totalDue: safeTotalDue,
                  amountPaid: 0,
                  arrears: 0,
                  status: 'PAID',
                  paymentPeriod: expected.periodStart,
                  datePaid: new Date(),
                  notes:
                    `Covered by overpayment from ${paymentPeriodStr}. ` +
                    `Settled ${paymentPolicy} period: ${expected.paymentPeriodLabel}. ` +
                    `Period kind: ${periodKind}. ` +
                    `Original payment: ${parsedAmountPaid}. ` +
                    `Withholding tax applied: ${safeWithheld.toFixed(2)}`
                }
              });

              const coveredInvoice = await tx.invoice.create({
                data: {
                  invoiceNumber,
                  tenantId,
                  issueDate: new Date(),
                  dueDate: expected.periodEnd,
                  paymentPeriod: expected.paymentPeriodLabel,
                  rent: safeRent,
                  serviceCharge: safeServiceCharge,
                  vat: safeVat,
                  totalDue: safeTotalDue,
                  amountPaid: safeTotalDue,
                  balance: 0,
                  status: 'PAID',
                  paymentPolicy,
                  paymentReportId: periodReport.id,
                  notes:
                    `Auto-generated ${paymentPolicy} invoice covered by overpayment from ${paymentPeriodStr}. ` +
                    `Period kind: ${periodKind}. Withholding tax applied: ${safeWithheld.toFixed(2)}`
                }
              });

              overpaymentRecords.push({
                type: 'COVERED_PERIOD_WITH_REPORT',
                period: expected.paymentPeriodLabel,
                reportId: periodReport.id,
                invoiceId: coveredInvoice.id,
                invoiceNumber: coveredInvoice.invoiceNumber,
                amountCovered: safeTotalDue,
                commissionApplicable: false
              });

              updatedInvoices.push({
                id: coveredInvoice.id,
                invoiceNumber: coveredInvoice.invoiceNumber,
                previousBalance: safeTotalDue,
                previousAmountPaid: 0,
                paymentApplied: safeTotalDue,
                newAmountPaid: safeTotalDue,
                newBalance: 0,
                newStatus: 'PAID',
                previousStatus: 'UNPAID',
                wasAutoPaid: true,
                paymentPolicy,
                selectionType: 'AUTO_OVERPAYMENT_INVOICE',
                isFullyPaidNow: true
              });

              console.log(
                `Created PAID PaymentReport ${periodReport.id} + invoice ${coveredInvoice.invoiceNumber} ` +
                `for ${periodKind.toLowerCase()} period ${expected.paymentPeriodLabel}`
              );
            }
          }

          if (remainder > 0) {
            await updateTenantCreditBalance(tx, tenantId, remainder);
            overpaymentRecords.push({
              type: 'CREDIT_BALANCE',
              amount: remainder,
              commissionApplicable: false
            });
          }

          console.log(`Allocated overpayment across ${periods} period(s). Credit balance: ${remainder}`);
        }
      }

      // =============================================
      // Process remaining invoices with proper status updates
      // =============================================
      const newlyPaidInvoiceIds = [];

      for (const invoice of invoicesToProcess) {
        if (remainingPayment <= 0) break;

        const alreadyUpdated = invoiceUpdateResult?.updatedInvoices?.find(ui => ui.id === invoice.id);
        if (alreadyUpdated) continue;

        const paymentToApply = Math.min(invoice.balance, remainingPayment);
        const newAmountPaid = invoice.amountPaid + paymentToApply;
        const newBalance = invoice.balance - paymentToApply;

        let newStatus = invoice.status;
        const wasFullyPaid = newBalance <= 0.01;

        if (wasFullyPaid) newStatus = 'PAID';
        else if (paymentToApply > 0 && invoice.status === 'UNPAID') newStatus = 'PARTIAL';
        else if (paymentToApply > 0 && invoice.status === 'PARTIAL' && newBalance > 0.01) newStatus = 'PARTIAL';
        else if (paymentToApply > 0 && invoice.status === 'OVERDUE' && newBalance > 0.01) newStatus = 'PARTIAL';

        const updatedInvoice = await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountPaid: newAmountPaid,
            balance: newBalance,
            status: newStatus,
            paymentReportId: report.id,
            updatedAt: new Date()
          }
        });

        if (wasFullyPaid && invoice.status !== 'PAID') {
          newlyPaidInvoiceIds.push(invoice.id);
        }

        updatedInvoices.push({
          id: updatedInvoice.id,
          invoiceNumber: updatedInvoice.invoiceNumber,
          previousBalance: invoice.balance,
          previousAmountPaid: invoice.amountPaid,
          paymentApplied: paymentToApply,
          newAmountPaid: updatedInvoice.amountPaid,
          newBalance: updatedInvoice.balance,
          newStatus: updatedInvoice.status,
          previousStatus: invoice.status,
          wasAutoPaid: false,
          paymentPolicy: updatedInvoice.paymentPolicy,
          selectionType: invoiceIds.length > 0 ? 'USER_SELECTED' : 'FIFO_ALLOCATION',
          isFullyPaidNow: wasFullyPaid
        });

        remainingPayment -= paymentToApply;
      }

      // =============================================
      // SIBLING RECONCILIATION (HYBRID MODEL)
      // ---------------------------------------------------------------
      // CRITICAL RULES:
      //   - amountPaid is IMMUTABLE (actual money received in this txn).
      //   - arrears is IMMUTABLE (historical snapshot after this txn).
      //   - Only STATUS is updated to reflect the live invoice state.
      //
      // IMPORTANT: We reconcile by TENANT + PAYMENT PERIOD, not just by
      // linked invoices, because an invoice can only point to ONE report
      // via paymentReportId. Earlier partial reports for the same period
      // would otherwise be orphaned and stuck at PARTIAL forever.
      // =============================================
      const invoicesToReconcileFrom = new Set(newlyPaidInvoiceIds);

      for (const inv of invoicesToProcess) {
        invoicesToReconcileFrom.add(inv.id);
      }
      if (invoiceUpdateResult?.updatedInvoices) {
        for (const inv of invoiceUpdateResult.updatedInvoices) {
          invoicesToReconcileFrom.add(inv.id);
        }
      }
      for (const inv of updatedInvoices) {
        if (inv.id) invoicesToReconcileFrom.add(inv.id);
      }

      const reconcileInvoiceIds = Array.from(invoicesToReconcileFrom);

      if (reconcileInvoiceIds.length > 0) {
        const anchorInvoices = await tx.invoice.findMany({
          where: { id: { in: reconcileInvoiceIds } },
          select: { id: true, paymentPeriod: true, tenantId: true }
        });

        const periodsToReconcile = new Set();
        const tenantsToReconcile = new Set();
        for (const inv of anchorInvoices) {
          if (inv.paymentPeriod) periodsToReconcile.add(inv.paymentPeriod);
          tenantsToReconcile.add(inv.tenantId);
        }

        const linkedReports = await tx.paymentReport.findMany({
          where: {
            tenantId: { in: Array.from(tenantsToReconcile) },
            status: { notIn: ['PREPAID', 'CREDIT'] },
            OR: [
              { invoices: { some: { id: { in: reconcileInvoiceIds } } } },
              ...(periodsToReconcile.size > 0
                ? [{
                    paymentPeriod: {
                      gte: (() => {
                        const dates = Array.from(periodsToReconcile)
                          .map(p => parsePaymentPeriodToDate(p))
                          .filter(Boolean);
                        return dates.length ? new Date(Math.min(...dates.map(d => d.getTime()))) : undefined;
                      })(),
                      lte: (() => {
                        const dates = Array.from(periodsToReconcile)
                          .map(p => parsePaymentPeriodToDate(p))
                          .filter(Boolean);
                        return dates.length ? new Date(Math.max(...dates.map(d => d.getTime()))) : undefined;
                      })()
                    }
                  }]
                : [])
            ]
          },
          include: {
            invoices: {
              select: {
                id: true,
                totalDue: true,
                amountPaid: true,
                balance: true,
                status: true
              }
            }
          }
        });

        const liveInvoiceStateByPeriod = new Map();
        const allTenantInvoices = await tx.invoice.findMany({
          where: {
            tenantId: { in: Array.from(tenantsToReconcile) },
            paymentPeriod: {
              in: Array.from(periodsToReconcile).filter(Boolean)
            }
          },
          select: {
            id: true,
            tenantId: true,
            paymentPeriod: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true
          }
        });

        for (const inv of allTenantInvoices) {
          const key = `${inv.tenantId}::${inv.paymentPeriod}`;
          if (!liveInvoiceStateByPeriod.has(key)) {
            liveInvoiceStateByPeriod.set(key, []);
          }
          liveInvoiceStateByPeriod.get(key).push(inv);
        }

        for (const linkedReport of linkedReports) {
          if (linkedReport.status === 'PREPAID' || linkedReport.status === 'CREDIT') {
            continue;
          }

          let liveArrears = 0;
          let totalPaid = 0;

          if (linkedReport.invoices.length > 0) {
            liveArrears = linkedReport.invoices.reduce(
              (sum, inv) => sum + Math.max(0, Number(inv.balance) || 0), 0
            );
            totalPaid = linkedReport.invoices.reduce(
              (sum, inv) => sum + Math.min(
                Number(inv.amountPaid) || 0,
                Number(inv.totalDue) || 0
              ), 0
            );
          } else {
            const candidatePeriods = new Set();
            if (linkedReport.paymentPeriod) {
              candidatePeriods.add(linkedReport.paymentPeriod);
              const parsed = parsePaymentPeriodToDate(linkedReport.paymentPeriod);
              if (parsed) {
                const monthLabel = parsed.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
                candidatePeriods.add(monthLabel);
              }
            }

            for (const periodKey of candidatePeriods) {
              const mapKey = `${linkedReport.tenantId}::${periodKey}`;
              const invs = liveInvoiceStateByPeriod.get(mapKey) || [];
              for (const inv of invs) {
                liveArrears += Math.max(0, Number(inv.balance) || 0);
                totalPaid += Math.min(
                  Number(inv.amountPaid) || 0,
                  Number(inv.totalDue) || 0
                );
              }
            }

            if (liveArrears === 0 && totalPaid === 0) {
              const siblingReports = await tx.paymentReport.findMany({
                where: {
                  tenantId: linkedReport.tenantId,
                  paymentPeriod: linkedReport.paymentPeriod,
                  id: { not: linkedReport.id },
                  status: { notIn: ['PREPAID', 'CREDIT'] }
                },
                select: { id: true }
              });
              const siblingIds = siblingReports.map(r => r.id);
              if (siblingIds.length > 0) {
                const sibInvoices = await tx.invoice.findMany({
                  where: { paymentReportId: { in: siblingIds } },
                  select: { balance: true, amountPaid: true, totalDue: true }
                });
                for (const inv of sibInvoices) {
                  liveArrears += Math.max(0, Number(inv.balance) || 0);
                  totalPaid += Math.min(
                    Number(inv.amountPaid) || 0,
                    Number(inv.totalDue) || 0
                  );
                }
              }
            }
          }

          let correctStatus = linkedReport.status;
          if (liveArrears <= 0.01) {
            correctStatus = 'PAID';
          } else if (totalPaid > 0) {
            correctStatus = 'PARTIAL';
          } else {
            correctStatus = 'UNPAID';
          }

          if (correctStatus !== linkedReport.status) {
            await tx.paymentReport.update({
              where: { id: linkedReport.id },
              data: {
                status: correctStatus,
                updatedAt: new Date()
              }
            });

            console.log(
              `Reconciled sibling report ${linkedReport.id}: ` +
              `status ${linkedReport.status} -> ${correctStatus} ` +
              `(amountPaid preserved: ${linkedReport.amountPaid}, ` +
              `arrears snapshot preserved: ${linkedReport.arrears})`
            );
          }
        }
      }

      // Create income record
      const income = await tx.income.create({
        data: {
          property: { connect: { id: tenant.unit.propertyId } },
          tenant: { connect: { id: tenantId } },
          amount: parsedAmountPaid,
          frequency
        }
      });

      // Create commission if applicable
      let commission = null;
      if (tenant.unit?.property?.commissionFee &&
          tenant.unit?.property?.commissionFee > 0 &&
          commissionBaseAmount > 0) {
        const propertyManagerId = tenant.unit?.property?.managerId;

        if (propertyManagerId) {
          const manager = await tx.user.findUnique({
            where: { id: propertyManagerId },
            select: { id: true, role: true, name: true, email: true }
          });

          if (manager && ['ADMIN', 'MANAGER'].includes(manager.role)) {
            let vatExclusiveCommissionBase = commissionBaseAmount;
            const tenantVatType = tenant.vatType || 'NOT_APPLICABLE';
            const tenantVatRate = tenant.vatRate || 0;

            if (tenantVatType === 'INCLUSIVE' && tenantVatRate > 0) {
              vatExclusiveCommissionBase = commissionBaseAmount / (1 + (tenantVatRate / 100));
            } else if (tenantVatType === 'EXCLUSIVE') {
              vatExclusiveCommissionBase = commissionBaseAmount / (1 + (tenantVatRate / 100));
            }

            const commissionAmount = (vatExclusiveCommissionBase * tenant.unit.property.commissionFee) / 100;

            const periodStart = new Date();
            let periodEnd = new Date();
            switch (frequency) {
              case 'QUARTERLY': periodEnd.setMonth(periodEnd.getMonth() + 3); break;
              case 'ANNUAL': periodEnd.setFullYear(periodEnd.getFullYear() + 1); break;
              default: periodEnd.setMonth(periodEnd.getMonth() + 1);
            }

            commission = await tx.managerCommission.create({
              data: {
                propertyId: tenant.unit.propertyId,
                managerId: propertyManagerId,
                commissionFee: tenant.unit.property.commissionFee,
                incomeAmount: vatExclusiveCommissionBase,
                originalIncomeAmount: parsedAmountPaid,
                commissionAmount,
                periodStart,
                periodEnd,
                status: 'PENDING',
                notes: `Commission for ${manager.role}: ${manager.name} (${manager.email}). VAT Type: ${tenantVatType}, VAT Rate: ${tenantVatRate}%, Credit used: ${creditUsed}. Payment recorded by: ${req.user.id}`
              }
            });

            console.log(`Commission created for ${manager.role}: ${manager.name} - Amount: ${commissionAmount}`);
          }
        }
      }

      return {
        report, income, commission, updatedInvoices, invoiceUpdateResult, tenant,
        overpaymentRecords, overpaymentAmount, commissionBaseAmount,
        actualPaymentForCurrentPeriod, creditUsed, parsedAmountPaid,
        totalInvoiceBalance, totalAvailable, paymentPeriodStr, newlyPaidInvoiceIds
      };
    }, { maxWait: 20000, timeout: 60000 });

    // Generate receipt
    let receiptResult = null;
    try {
      const freshInvoices = await prisma.invoice.findMany({
        where: { paymentReportId: transactionResult.report.id }
      });

      receiptResult = await generateAndUploadReceipt(
        transactionResult.report,
        transactionResult.tenant,
        freshInvoices,
        transactionResult.overpaymentAmount,
        transactionResult.creditUsed
      );

      await prisma.paymentReport.update({
        where: { id: transactionResult.report.id },
        data: { receiptUrl: receiptResult.receiptUrl }
      });

      console.log(`Receipt generated successfully: ${receiptResult.receiptNumber}`);
    } catch (receiptError) {
      console.error('Failed to generate receipt (non-critical):', receiptError);
    }

    res.status(201).json({
      success: true,
      data: {
        paymentReport: {
          id: transactionResult.report.id,
          tenantId: transactionResult.report.tenantId,
          amountPaid: transactionResult.report.amountPaid,
          arrears: transactionResult.report.arrears,
          status: transactionResult.report.status,
          paymentPeriod: transactionResult.report.paymentPeriod,
          datePaid: transactionResult.report.datePaid,
          notes: transactionResult.report.notes,
          receiptUrl: receiptResult?.receiptUrl || null,
          receiptNumber: receiptResult?.receiptNumber || null
        },
        income: {
          id: transactionResult.income.id,
          propertyId: tenant.unit.propertyId,
          amount: transactionResult.income.amount,
          frequency: transactionResult.income.frequency
        },
        invoices: transactionResult.updatedInvoices.map(inv => ({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          previousBalance: inv.previousBalance,
          paymentApplied: inv.paymentApplied,
          newAmountPaid: inv.newAmountPaid,
          newBalance: inv.newBalance,
          newStatus: inv.newStatus,
          previousStatus: inv.previousStatus,
          wasAutoPaid: inv.wasAutoPaid || false,
          selectionType: inv.selectionType || 'UNKNOWN',
          paymentPolicy: inv.paymentPolicy,
          isFullyPaidNow: inv.isFullyPaidNow || inv.newStatus === 'PAID'
        })),
        reconciliation: {
          newlyPaidInvoiceCount: transactionResult.newlyPaidInvoiceIds?.length || 0,
          newlyPaidInvoiceIds: transactionResult.newlyPaidInvoiceIds || [],
          paymentReportsReconciled: transactionResult.report.id ? 1 : 0
        },
        existingInvoicesUpdated: transactionResult.invoiceUpdateResult ? {
          count: transactionResult.invoiceUpdateResult.updatedInvoices.length,
          totalApplied: transactionResult.invoiceUpdateResult.totalApplied,
          remainingPayment: transactionResult.invoiceUpdateResult.remainingPayment,
          period: transactionResult.paymentPeriodStr
        } : null,
        overpayment: transactionResult.overpaymentAmount > 0 ? {
          totalOverpayment: transactionResult.overpaymentAmount,
          currentPeriodPayment: transactionResult.actualPaymentForCurrentPeriod,
          invoiceBalanceCleared: transactionResult.totalInvoiceBalance,
          allocations: transactionResult.overpaymentRecords,
          creditUsed: transactionResult.creditUsed
        } : null,
        commission: transactionResult.commission ? {
          id: transactionResult.commission.id,
          commissionAmount: transactionResult.commission.commissionAmount,
          commissionBase: transactionResult.commission.incomeAmount,
          originalAmount: transactionResult.commission.originalIncomeAmount,
          status: transactionResult.commission.status,
          note: 'Commission calculated only on current period amount'
        } : null,
        receipt: receiptResult ? {
          receiptNumber: receiptResult.receiptNumber,
          receiptUrl: receiptResult.receiptUrl,
          generatedAt: new Date()
        } : null
      },
      message: 'Payment recorded successfully' +
        (transactionResult.invoiceUpdateResult ?
          ` (${transactionResult.invoiceUpdateResult.totalApplied} applied to existing invoices for period ${transactionResult.paymentPeriodStr})` : '') +
        (transactionResult.overpaymentAmount > 0 ?
          ` (Overpayment of ${transactionResult.overpaymentAmount} allocated using FIFO)` : '') +
        (transactionResult.creditUsed > 0 ?
          ` (${transactionResult.creditUsed} credit applied)` : '') +
        (receiptResult ? ' (Receipt generated)' : '') +
        (transactionResult.commission ? ` (Commission: ${transactionResult.commission.commissionAmount})` : '') +
        (transactionResult.newlyPaidInvoiceIds?.length > 0 ?
          ` (${transactionResult.newlyPaidInvoiceIds.length} invoices completed and payment reports reconciled)` : '')
    });

  } catch (error) {
    console.error('Error creating payment report:', error);

    if (error.code === 'P2028') {
      return res.status(408).json({ success: false, message: 'Transaction timeout. Please try again.' });
    }
    if (error.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Related record not found. Please check the provided IDs.' });
    }
    if (error.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'Duplicate entry. This payment may already exist.' });
    }

    res.status(400).json({
      success: false,
      message: error.message || 'Failed to create payment report',
      details: error.code ? `Error code: ${error.code}` : undefined
    });
  }
};
// @desc    Get income reports (with basic filtering)
// @route   GET /api/payments/income
// @access  Private
export const getIncomeReports = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId, tenantId, dateFrom, dateTo, page = 1, limit = 10 } = req.query;
    const { skip, limit: take } = getPaginationParams(req.query);

    if (userRole !== 'ADMIN') {
      const hasPermission = await permissionService.hasPermission(
        userId, 
        'VIEW_PAYMENT_REPORTS'
      );
      if (!hasPermission) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to view income reports' 
        });
      }
    }

    const where = {};

    if (propertyId) {
      if (userRole !== 'ADMIN') {
        const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
        if (!canView) {
          return res.status(403).json({ 
            success: false, 
            message: 'You do not have permission to view income for this property' 
          });
        }
      }
      where.propertyId = propertyId;
    }
    if (tenantId) where.tenantId = tenantId;

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    const total = await prisma.income.count({ where });

    const incomes = await prisma.income.findMany({
      where,
      include: {
        property: { select: { id: true, name: true } },
        tenant: {
          select: {
            id: true,
            fullName: true,
            vatType: true,
            vatRate: true,
            escalationRate: true,
            escalationFrequency: true,
            unit: { select: { id: true, type: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(take)
    });

    res.json({
      success: true,
      data: incomes,
      meta: {
        page: parseInt(page),
        limit: parseInt(take),
        total,
        totalPages: Math.ceil(total / take)
      }
    });
  } catch (error) {
    console.error('Error fetching income reports:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// @desc    Create income record
// @route   POST /api/payments/income
// @access  Private (ADMIN, MANAGER)
export const createIncome = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId, tenantId, amount, frequency } = req.body;

    if (userRole !== 'ADMIN' && userRole !== 'MANAGER') {
      const hasPermission = await permissionService.hasPermission(
        userId, 
        'RECORD_PAYMENTS'
      );
      if (!hasPermission) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to create income records' 
        });
      }
    }

    if (!propertyId && !tenantId) {
      return res.status(400).json({ success: false, message: 'Either propertyId or tenantId is required' });
    }
    if (amount == null || isNaN(amount) || amount < 0) {
      return res.status(400).json({ success: false, message: 'Valid non-negative amount is required' });
    }

    if (propertyId && userRole !== 'ADMIN') {
      const canManage = await canManagePaymentForProperty(userId, userRole, propertyId);
      if (!canManage) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to create income for this property' 
        });
      }
    }

    const income = await prisma.income.create({
      data: {
        propertyId: propertyId || null,
        tenantId: tenantId || null,
        amount: parseFloat(amount),
        frequency: frequency || 'MONTHLY'
      },
      include: {
        property: { select: { id: true, name: true } },
        tenant: {
          select: {
            id: true,
            fullName: true,
            vatType: true,
            vatRate: true,
            escalationRate: true,
            escalationFrequency: true,
            unit: { select: { id: true, type: true } }
          }
        }
      }
    });

    res.status(201).json({ success: true, data: income });
  } catch (error) {
    console.error('Error creating income record:', error);
    res.status(400).json({ success: false, message: error.message });
  }
};

// @desc    Preview expected payment for tenant
// @route   GET /api/payments/preview/:tenantId
// @access  Private (requires PREVIEW_PAYMENTS permission)
export const previewPayment = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantId } = req.params;
    const { includeCredit = true, paymentPeriod } = req.query;

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        fullName: true,
        paymentPolicy: true,
        isFrozen: true,
        freezePeriods: true,           // <-- ADDED
        unit: {
          select: {
            propertyId: true
          }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;

    if (userRole !== 'ADMIN') {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to preview payments for this tenant'
        });
      }

      const hasPreviewPermission = await permissionService.hasPermission(
        userId,
        'PREVIEW_PAYMENTS',
        propertyId
      );

      if (!hasPreviewPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to preview payments'
        });
      }
    }

    const previewDate = paymentPeriod ? new Date(paymentPeriod) : new Date();

    const preview = await computeExpectedChargesForPolicy(
      tenantId,
      previewDate,
      tenant.paymentPolicy || 'MONTHLY'
    );

    let creditBalance = 0;
    if (includeCredit) {
      creditBalance = await getTenantCreditBalance(prisma, tenantId);
    }

    //  FREEZE CONTEXT (non-blocking — preview is read-only)
    const freezeStatus = resolveTenantFreezeStatus(tenant, previewDate);

    res.json({
      success: true,
      data: {
        ...preview,
        existingCredit: creditBalance,
        netDueAfterCredit: Math.max(0, parseFloat((preview.totalDue - creditBalance).toFixed(2))),
        totalAvailable: parseFloat((preview.totalDue + creditBalance).toFixed(2)),
        withholdingTaxSummary: {
          totalWithheld: preview.withholdingTax?.totalWithheld || 0,
          monthlyWithheld: preview.withholdingTax?.monthlyWithheld || 0,
          isExempt: preview.withholdingTax?.isExempt || false,
          rentRate: preview.withholdingTax?.rent?.rate || 0,
          vatRate: preview.withholdingTax?.vat?.rate || 0,
          rentWithheld: preview.withholdingTax?.rent?.amount || 0,
          vatWithheld: preview.withholdingTax?.vat?.amount || 0,
          note: preview.withholdingTax?.isExempt
            ? 'Tenant is exempt from withholding tax'
            : preview.withholdingTax?.rent?.rate > 0 || preview.withholdingTax?.vat?.rate > 0
              ? 'Withholding tax applied to this payment'
              : 'No withholding tax configured'
        },
        //  FREEZE CONTEXT (non-blocking — preview is read-only)
        freeze: {
          isFrozen: freezeStatus.frozen,
          isFrozenFlag: freezeStatus.isFrozenFlag,
          canRecordPayment: !freezeStatus.frozen,
          freezePeriod: freezeStatus.period
            ? {
                id: freezeStatus.period.id,
                startDate: freezeStatus.period.startDate,
                endDate: freezeStatus.period.endDate,
                reason: freezeStatus.period.reason
              }
            : null,
          warning: freezeStatus.frozen
            ? `Tenant is frozen${freezeStatus.period?.reason ? ` (${freezeStatus.period.reason})` : ''}. Payments cannot be recorded until unfrozen.`
            : null
        }
      }
    });
  } catch (error) {
    console.error('Preview payment error:', error);
    res.status(400).json({ success: false, message: error.message });
  }
};

// @desc    Update payment report with receipt regeneration
// @route   PUT /api/payments/:id
// @access  Private (ADMIN, MANAGER, or users with EDIT_PAYMENT_RECORDS permission)
export const updatePaymentReportWithIncome = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const {
      amountPaid,
      paymentPeriod,
      notes,
      regenerateReceipt = false,
      force = false
    } = req.body;

    const existingReport = await prisma.paymentReport.findUnique({
      where: { id },
      include: {
        tenant: {
          include: {
            unit: {
              include: {
                property: true
              }
            },
            serviceCharge: true,
            freezePeriods: true            // <-- REQUIRED for freeze check
          }
        },
        invoices: true,
        billInvoices: true
      }
    });

    if (!existingReport) {
      return res.status(404).json({
        success: false,
        message: 'Payment report not found'
      });
    }

    const propertyId = existingReport.tenant?.unit?.propertyId;

    // ─────────────────────────────────────────────
    // Permission checks
    // ─────────────────────────────────────────────
    if (userRole !== 'ADMIN') {
      const canManage = await canManagePaymentForProperty(userId, userRole, propertyId);
      if (!canManage) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to update payment records for this property'
        });
      }

      const hasEditPermission = await permissionService.hasPermission(
        userId,
        'EDIT_PAYMENT_RECORDS',
        propertyId
      );

      if (!hasEditPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to update payment records'
        });
      }
    }

    // ─────────────────────────────────────────────
    // Validate amountPaid.
    //
    // LONG-TERM FIX: If the caller supplies an amountPaid, it represents
    // the NEW transactional cash amount for this report. We clamp it to
    // what the report's own ledger can actually absorb (never more than
    // the anchor invoice's balance plus any prepaid allocations).
    // ─────────────────────────────────────────────
    let parsedAmountPaid = Number(existingReport.amountPaid) || 0;
    if (amountPaid !== undefined && amountPaid !== null) {
      if (isNaN(amountPaid)) {
        throw new Error('Valid amountPaid is required');
      }
      parsedAmountPaid = parseFloat(amountPaid);
      if (parsedAmountPaid < 0) {
        throw new Error('amountPaid cannot be negative');
      }
    }

    // ─────────────────────────────────────────────
    // Resolve the billing anchor for the update
    // ─────────────────────────────────────────────
    let anchorDate = null;
    let anchorSource = 'fallback';

    if (paymentPeriod !== undefined && paymentPeriod !== null && paymentPeriod !== '') {
      const parsed = parsePaymentPeriodToDate(paymentPeriod);
      if (!parsed || isNaN(parsed.getTime())) {
        return res.status(400).json({
          success: false,
          message: 'Invalid paymentPeriod format. Use ISO date or "Month YYYY" / "Month YYYY - Month YYYY".'
        });
      }
      anchorDate = normalizeToMonthStart(parsed);
      anchorSource = 'request';
    } else if (existingReport.paymentPeriod) {
      const parsed = parsePaymentPeriodToDate(existingReport.paymentPeriod);
      if (parsed && !isNaN(parsed.getTime())) {
        anchorDate = normalizeToMonthStart(parsed);
        anchorSource = 'existingReport';
      }
    }

    if (!anchorDate && existingReport.invoices?.length > 0) {
      const firstInvoice = existingReport.invoices
        .slice()
        .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))[0];
      const parsed = parsePaymentPeriodToDate(firstInvoice.paymentPeriod);
      if (parsed && !isNaN(parsed.getTime())) {
        anchorDate = normalizeToMonthStart(parsed);
        anchorSource = 'linkedInvoice';
      }
    }

    if (!anchorDate) {
      anchorDate = normalizeToMonthStart(new Date());
      anchorSource = 'fallback';
    }

    console.log(
      `[updatePaymentReportWithIncome] Resolved anchor: ${anchorDate.toISOString()} ` +
      `(source=${anchorSource})`
    );

    // ⛔ FREEZE GUARD
    const freezeCheckDate = paymentPeriod 
      ? new Date(paymentPeriod) 
      : (existingReport.paymentPeriod ? new Date(existingReport.paymentPeriod) : new Date());
    
    const frozenResponse = blockIfFrozen(res, existingReport.tenant, freezeCheckDate, {
      action: 'update payment records'
    });
    if (frozenResponse) return frozenResponse;

    const paymentPolicy = existingReport.tenant.paymentPolicy || 'MONTHLY';

    // ─────────────────────────────────────────────
    // Recompute expected charges from the resolved anchor.
    // ─────────────────────────────────────────────
    const expected = await computeExpectedChargesForPolicy(
      existingReport.tenantId,
      anchorDate,
      paymentPolicy
    );

    const safeRent           = toScalarNumber(expected.rent, 'amount');
    const safeServiceCharge  = toScalarNumber(expected.serviceCharge, 'amount');
    const safeVat            = toScalarNumber(expected.vat, 'total');
    const safeTotalDue       = toScalarNumber(expected.totalDue);

    const periodStart = expected.periodStart
      ? normalizeToMonthStart(expected.periodStart)
      : anchorDate;
    const periodEnd = expected.periodEnd
      ? new Date(expected.periodEnd)
      : new Date(
          periodStart.getFullYear(),
          periodStart.getMonth() + getPolicyMonths(paymentPolicy),
          0
        );

    // ─────────────────────────────────────────────
    // Recompute arrears / status against the recomputed total.
    //
    // LONG-TERM FIX: `parsedAmountPaid` is the TRANSACTIONAL amount for
    // this report. We clamp it to the total due for this anchor period
    // so the report can never show more paid than was billed for the
    // period it represents.
    // ─────────────────────────────────────────────
    const appliedToThisReport = Math.min(parsedAmountPaid, safeTotalDue);
    const arrears = parseFloat((safeTotalDue - appliedToThisReport).toFixed(2));
    const status =
      appliedToThisReport >= safeTotalDue
        ? 'PAID'
        : appliedToThisReport > 0
          ? 'PARTIAL'
          : 'UNPAID';

    // ─────────────────────────────────────────────
    // Transaction
    // ─────────────────────────────────────────────
    const result = await prisma.$transaction(async (tx) => {
      // 1. Update the payment report
      const updatedReport = await tx.paymentReport.update({
        where: { id },
        data: {
          rent: safeRent,
          serviceCharge: safeServiceCharge,
          vat: safeVat,
          totalDue: safeTotalDue,
          amountPaid: appliedToThisReport,
          arrears,
          status,
          paymentPeriod: periodStart,
          notes: notes !== undefined ? notes : existingReport.notes,
          updatedAt: new Date()
        },
        include: {
          tenant: {
            select: {
              id: true,
              fullName: true,
              contact: true,
              email: true,
              vatType: true,
              vatRate: true,
              escalationRate: true,
              escalationFrequency: true,
              KRAPin: true,
              rent: true,
              paymentPolicy: true,
              unit: {
                include: {
                  property: {
                    select: { id: true, name: true, managerId: true, commissionFee: true }
                  }
                }
              }
            }
          },
          invoices: {
            select: {
              id: true,
              invoiceNumber: true,
              totalDue: true,
              amountPaid: true,
              balance: true,
              status: true,
              issueDate: true,
              dueDate: true,
              paymentPeriod: true,
              paymentPolicy: true,
              rent: true,
              serviceCharge: true,
              vat: true
            }
          },
          billInvoices: {
            select: {
              id: true,
              invoiceNumber: true,
              billType: true,
              totalAmount: true,
              amountPaid: true,
              status: true,
              issueDate: true,
              dueDate: true,
              grandTotal: true,
              balance: true
            }
          }
        }
      });

      // 2. Re-anchor linked rent invoices to the recomputed period & amounts
      if (existingReport.invoices && existingReport.invoices.length > 0) {
        const balanceForInvoice = arrears > 0 ? arrears : 0;
        for (const invoice of existingReport.invoices) {
          await tx.invoice.update({
            where: { id: invoice.id },
            data: {
              rent: safeRent,
              serviceCharge: safeServiceCharge,
              vat: safeVat,
              totalDue: safeTotalDue,
              amountPaid: appliedToThisReport,
              balance: balanceForInvoice,
              status:
                status === 'PAID'
                  ? 'PAID'
                  : status === 'PARTIAL'
                    ? 'PARTIAL'
                    : 'UNPAID',
              paymentPeriod: expected.paymentPeriodLabel || invoice.paymentPeriod,
              paymentPolicy,
              dueDate: periodEnd,
              notes: notes !== undefined ? notes : invoice.notes,
              updatedAt: new Date()
            }
          });
        }
      }

      // 3. Re-anchor linked bill invoices
      if (
        existingReport.billInvoices &&
        existingReport.billInvoices.length > 0 &&
        paymentPeriod !== undefined
      ) {
        for (const billInvoice of existingReport.billInvoices) {
          await tx.billInvoice.update({
            where: { id: billInvoice.id },
            data: {
              issueDate: periodStart,
              updatedAt: new Date()
            }
          });
        }
      }

      // 4. Update the linked income record (best-effort, time-window match)
      const income = await tx.income.findFirst({
        where: {
          tenantId: existingReport.tenantId,
          propertyId: existingReport.tenant.unit.propertyId,
          createdAt: {
            gte: new Date(existingReport.datePaid.getTime() - 60000),
            lt: new Date(existingReport.datePaid.getTime() + 60000)
          }
        }
      });

      let updatedIncome = null;
      if (income) {
        updatedIncome = await tx.income.update({
          where: { id: income.id },
          data: {
            amount: parsedAmountPaid,
            //updatedAt: new Date()
          }
        });
      }

        // ─────────────────────────────────────────────
      // 5. SIBLING RECONCILIATION (HYBRID MODEL)
      // ─────────────────────────────────────────────
      const periodStringCandidates = new Set(); // For Invoice.paymentPeriod (String)
      const periodDateCandidates = new Set();   // For PaymentReport.paymentPeriod (DateTime)

      if (expected.paymentPeriodLabel) {
        periodStringCandidates.add(expected.paymentPeriodLabel);
        const parsedDate = parsePaymentPeriodToDate(expected.paymentPeriodLabel);
        if (parsedDate) {
          periodDateCandidates.add(parsedDate.toISOString());
        }
      }

      if (updatedReport.paymentPeriod) {
        const p = new Date(updatedReport.paymentPeriod);
        if (!isNaN(p.getTime())) {
          periodDateCandidates.add(p.toISOString());
          periodStringCandidates.add(
            p.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
          );
        }
      }

      const siblingReports = await tx.paymentReport.findMany({
        where: {
          tenantId: existingReport.tenantId,
          status: { notIn: ['PREPAID', 'CREDIT'] },
          OR: [
            { id: updatedReport.id },
            ...(periodDateCandidates.size > 0
              ? [{ paymentPeriod: { in: Array.from(periodDateCandidates) } }]
              : [])
          ]
        },
        include: {
          invoices: {
            select: {
              id: true,
              totalDue: true,
              amountPaid: true,
              balance: true,
              status: true
            }
          }
        }
      });

      const liveInvoiceState = new Map();
      const allInvoicesForPeriod = await tx.invoice.findMany({
        where: {
          tenantId: existingReport.tenantId,
          OR: [
            ...(periodStringCandidates.size > 0
              ? [{ paymentPeriod: { in: Array.from(periodStringCandidates) } }]
              : []),
            { paymentReportId: updatedReport.id }
          ]
        },
        select: {
          id: true,
          totalDue: true,
          amountPaid: true,
          balance: true,
          status: true,
          paymentPeriod: true
        }
      });

      for (const inv of allInvoicesForPeriod) {
        if (!liveInvoiceState.has(inv.paymentPeriod)) {
          liveInvoiceState.set(inv.paymentPeriod, []);
        }
        liveInvoiceState.get(inv.paymentPeriod).push(inv);
      }

      for (const sibling of siblingReports) {
        let liveArrears = 0;
        let totalPaid = 0;

        if (sibling.invoices.length > 0) {
          liveArrears = sibling.invoices.reduce(
            (sum, inv) => sum + Math.max(0, Number(inv.balance) || 0), 0
          );
          totalPaid = sibling.invoices.reduce(
            (sum, inv) => sum + Math.min(
              Number(inv.amountPaid) || 0,
              Number(inv.totalDue) || 0
            ), 0
          );
        } else {
          const candidates = new Set();
          if (sibling.paymentPeriod) {
            const p = new Date(sibling.paymentPeriod);
            if (!isNaN(p.getTime())) {
              candidates.add(
                p.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
              );
            }
          }

          for (const periodKey of candidates) {
            const invs = liveInvoiceState.get(periodKey) || [];
            for (const inv of invs) {
              liveArrears += Math.max(0, Number(inv.balance) || 0);
              totalPaid += Math.min(
                Number(inv.amountPaid) || 0,
                Number(inv.totalDue) || 0
              );
            }
          }

          if (liveArrears === 0 && totalPaid === 0) {
            for (const inv of allInvoicesForPeriod) {
              liveArrears += Math.max(0, Number(inv.balance) || 0);
              totalPaid += Math.min(
                Number(inv.amountPaid) || 0,
                Number(inv.totalDue) || 0
              );
            }
          }
        }

        let correctStatus = sibling.status;
        if (liveArrears <= 0.01) {
          correctStatus = 'PAID';
        } else if (totalPaid > 0) {
          correctStatus = 'PARTIAL';
        } else {
          correctStatus = 'UNPAID';
        }

        if (correctStatus !== sibling.status) {
          await tx.paymentReport.update({
            where: { id: sibling.id },
            data: {
              status: correctStatus,
              updatedAt: new Date()
            }
          });

          console.log(
            `Reconciled sibling report ${sibling.id}: ` +
            `status ${sibling.status} -> ${correctStatus} ` +
            `(amountPaid preserved: ${sibling.amountPaid}, ` +
            `arrears snapshot preserved: ${sibling.arrears})`
          );
        }
      }

      return { updatedReport, updatedIncome };
    }, {
      maxWait: 20000, // Wait up to 20 seconds to acquire the transaction lock
      timeout: 60000  // Allow the transaction to run for up to 60 seconds
    });

    // ─────────────────────────────────────────────
    // Receipt regeneration
    // ─────────────────────────────────────────────
    let receiptResult = null;
    const periodChanged =
      paymentPeriod !== undefined &&
      periodStart.getTime() !==
        normalizeToMonthStart(existingReport.paymentPeriod).getTime();

    if (regenerateReceipt || periodChanged) {
      try {
        const freshInvoices = await prisma.invoice.findMany({
          where: { paymentReportId: result.updatedReport.id }
        });
        const freshBillInvoices = await prisma.billInvoice.findMany({
          where: { paymentReportId: result.updatedReport.id }
        });
        const allInvoices = [...freshInvoices, ...freshBillInvoices];

        let overpaymentAmount = 0;
        let creditUsed = 0;

        if (result.updatedReport.notes) {
          const overpaymentMatch = result.updatedReport.notes.match(/Overpayment: Ksh ([\d.]+)/);
          if (overpaymentMatch) overpaymentAmount = parseFloat(overpaymentMatch[1]);
          
          const creditMatch = result.updatedReport.notes.match(/Applied Ksh ([\d.]+) from credit balance/);
          if (creditMatch) creditUsed = parseFloat(creditMatch[1]);
        }

        receiptResult = await generateAndUploadReceipt(
          result.updatedReport,
          result.updatedReport.tenant,
          allInvoices,
          overpaymentAmount,
          creditUsed
        );

        if (receiptResult && !receiptResult.error && receiptResult.receiptUrl) {
          await prisma.paymentReport.update({
            where: { id: result.updatedReport.id },
            data: {
              receiptUrl: receiptResult.receiptUrl,
              updatedAt: new Date()
            }
          });
          console.log(`Receipt regenerated: ${receiptResult.receiptNumber}`);
        } else if (receiptResult?.error) {
          console.error('Receipt generation error:', receiptResult.error);
        }
      } catch (receiptError) {
        console.error('Failed to regenerate receipt:', receiptError);
      }
    }

    // ─────────────────────────────────────────────
    // Response
    // ─────────────────────────────────────────────
    const responseData = {
      paymentReport: {
        ...result.updatedReport,
        receiptUrl: receiptResult?.receiptUrl || result.updatedReport.receiptUrl,
        receiptNumber: receiptResult?.receiptNumber || null
      },
      income: result.updatedIncome
    };

    if (receiptResult && !receiptResult.error && receiptResult.receiptUrl) {
      responseData.receipt = {
        receiptNumber: receiptResult.receiptNumber,
        receiptUrl: receiptResult.receiptUrl,
        regenerated: true,
        generatedAt: new Date()
      };
    }

    let message = 'Payment report updated successfully';
    if (periodChanged) {
      message = 'Payment report updated with new payment period';
    }
    if (receiptResult && !receiptResult.error && receiptResult.receiptUrl) {
      message += ' and receipt regenerated';
    }

    res.json({
      success: true,
      data: responseData,
      message
    });

  } catch (error) {
    console.error('Error updating payment report:', error);
    res.status(400).json({
      success: false,
      message: error.message || 'Failed to update payment report'
    });
  }
};
// @desc    Regenerate receipt for a payment report
// @route   POST /api/payments/:id/regenerate-receipt
// @access  Private (ADMIN, MANAGER, or users with EDIT_PAYMENT_RECORDS permission)
export const regeneratePaymentReceipt = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const { force = false } = req.query;

    // Get the payment report with all related data
    const paymentReport = await prisma.paymentReport.findUnique({
      where: { id },
      include: {
        tenant: {
          include: {
            unit: {
              include: {
                property: true
              }
            },
            serviceCharge: true
          }
        },
        invoices: {
          select: {
            id: true,
            invoiceNumber: true,
            totalDue: true,
            amountPaid: true,
            balance: true,
            status: true,
            paymentPeriod: true,
            paymentPolicy: true,
            rent: true,
            serviceCharge: true,
            vat: true,
            issueDate: true,
            dueDate: true
          }
        },
        billInvoices: {
          select: {
            id: true,
            invoiceNumber: true,
            billType: true,
            totalAmount: true,
            amountPaid: true,
            status: true,
            issueDate: true,
            dueDate: true,
            grandTotal: true,
            balance: true
          }
        }
      }
    });

    if (!paymentReport) {
      return res.status(404).json({
        success: false,
        message: 'Payment report not found'
      });
    }

    // Check if receipt already exists and force flag is not set
    if (paymentReport.receiptUrl && !force) {
      return res.status(400).json({
        success: false,
        message: 'Receipt already exists for this payment report. Use force=true to regenerate.',
        receiptUrl: paymentReport.receiptUrl
      });
    }

    const propertyId = paymentReport.tenant?.unit?.propertyId;

    // Permission checks
    if (userRole !== 'ADMIN') {
      const canManage = await canManagePaymentForProperty(userId, userRole, propertyId);
      if (!canManage) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to regenerate receipts for this property'
        });
      }
      
      const hasEditPermission = await permissionService.hasPermission(
        userId,
        'EDIT_PAYMENT_RECORDS',
        propertyId
      );
      
      if (!hasEditPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to regenerate receipts'
        });
      }
    }

    // Extract overpayment and credit info from notes
    let overpaymentAmount = 0;
    let creditUsed = 0;
    
    if (paymentReport.notes) {
      const overpaymentMatch = paymentReport.notes.match(/Overpayment: Ksh ([\d.]+)/);
      if (overpaymentMatch) {
        overpaymentAmount = parseFloat(overpaymentMatch[1]);
      }
      const creditMatch = paymentReport.notes.match(/Applied Ksh ([\d.]+) from credit balance/);
      if (creditMatch) {
        creditUsed = parseFloat(creditMatch[1]);
      }
    }

    // Combine invoices for receipt generation
    const allInvoices = [...paymentReport.invoices, ...paymentReport.billInvoices];

    // Generate the receipt
    const receiptResult = await generateAndUploadReceipt(
      paymentReport,
      paymentReport.tenant,
      allInvoices,
      overpaymentAmount,
      creditUsed
    );

    if (receiptResult.error) {
      // Log the error but don't add it to notes
      console.error('Receipt generation error:', receiptResult.error);
      
      // Only update the updatedAt timestamp, preserve existing notes without adding error
      await prisma.paymentReport.update({
        where: { id: paymentReport.id },
        data: {
          updatedAt: new Date()
        }
      });

      return res.status(500).json({
        success: false,
        message: 'Failed to generate receipt',
        error: receiptResult.error
      });
    }

    // Update the payment report with the new receipt URL
    const updatedReport = await prisma.paymentReport.update({
      where: { id: paymentReport.id },
      data: {
        receiptUrl: receiptResult.receiptUrl,
        updatedAt: new Date()
      },
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            contact: true,
            email: true
          }
        }
      }
    });

    res.json({
      success: true,
      data: {
        paymentReport: {
          id: updatedReport.id,
          receiptUrl: updatedReport.receiptUrl,
          receiptNumber: receiptResult.receiptNumber,
          regeneratedAt: new Date()
        },
        receipt: {
          receiptNumber: receiptResult.receiptNumber,
          receiptUrl: receiptResult.receiptUrl,
          generatedAt: new Date()
        },
        message: paymentReport.receiptUrl 
          ? 'Receipt regenerated successfully' 
          : 'Receipt generated successfully'
      }
    });

  } catch (error) {
    console.error('Error regenerating receipt:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to regenerate receipt'
    });
  }
};

// @desc    Bulk regenerate receipts for payment reports
// @route   POST /api/payments/bulk/regenerate-receipts
// @access  Private (ADMIN only)
export const bulkRegenerateReceipts = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { 
      paymentReportIds = [], 
      propertyId, 
      dateFrom, 
      dateTo, 
      limit = 50,
      force = false
    } = req.body;

    // Only admins can perform bulk operations
    if (userRole !== 'ADMIN') {
      return res.status(403).json({
        success: false,
        message: 'Only admins can perform bulk receipt regeneration'
      });
    }

    // Build query to find payment reports
    const where = {};
    
    if (!force) {
      where.receiptUrl = null;
    }

    if (paymentReportIds.length > 0) {
      where.id = { in: paymentReportIds };
    }

    if (propertyId) {
      where.tenant = {
        unit: {
          propertyId
        }
      };
    }

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    // Find all payment reports
    const paymentReports = await prisma.paymentReport.findMany({
      where,
      include: {
        tenant: {
          include: {
            unit: {
              include: {
                property: true
              }
            },
            serviceCharge: true
          }
        },
        invoices: true,
        billInvoices: true
      },
      take: Math.min(limit, 100),
      orderBy: { createdAt: 'asc' }
    });

    if (paymentReports.length === 0) {
      return res.json({
        success: true,
        message: force 
          ? 'No payment reports found matching the criteria' 
          : 'No payment reports found that need receipt generation',
        data: {
          processed: 0,
          successful: 0,
          failed: 0,
          results: []
        }
      });
    }

    const results = [];
    let successful = 0;
    let failed = 0;

    for (const paymentReport of paymentReports) {
      try {
        // Extract overpayment and credit info from notes
        let overpaymentAmount = 0;
        let creditUsed = 0;
        
        if (paymentReport.notes) {
          const overpaymentMatch = paymentReport.notes.match(/Overpayment: Ksh ([\d.]+)/);
          if (overpaymentMatch) {
            overpaymentAmount = parseFloat(overpaymentMatch[1]);
          }
          const creditMatch = paymentReport.notes.match(/Applied Ksh ([\d.]+) from credit balance/);
          if (creditMatch) {
            creditUsed = parseFloat(creditMatch[1]);
          }
        }

        const allInvoices = [...paymentReport.invoices, ...paymentReport.billInvoices];

        const receiptResult = await generateAndUploadReceipt(
          paymentReport,
          paymentReport.tenant,
          allInvoices,
          overpaymentAmount,
          creditUsed
        );

        if (receiptResult.error) {
          // Log the error but DON'T add it to notes
          console.error(`Receipt generation error for ${paymentReport.id}:`, receiptResult.error);
          
          // Don't update notes with error, just increment failed count
          failed++;
          results.push({
            paymentReportId: paymentReport.id,
            success: false,
            error: receiptResult.error,
            hadExistingReceipt: !!paymentReport.receiptUrl
          });
          continue;
        }

        // Update the payment report with the new receipt URL
        await prisma.paymentReport.update({
          where: { id: paymentReport.id },
          data: {
            receiptUrl: receiptResult.receiptUrl,
            updatedAt: new Date()
            // IMPORTANT: Do NOT update notes here
          }
        });

        successful++;
        results.push({
          paymentReportId: paymentReport.id,
          success: true,
          receiptNumber: receiptResult.receiptNumber,
          receiptUrl: receiptResult.receiptUrl,
          wasRegenerated: !!paymentReport.receiptUrl
        });

      } catch (error) {
        // Log the error but DON'T add it to notes
        console.error(`Error processing ${paymentReport.id}:`, error);
        
        failed++;
        results.push({
          paymentReportId: paymentReport.id,
          success: false,
          error: error.message,
          hadExistingReceipt: !!paymentReport.receiptUrl
        });
      }
    }

    res.json({
      success: true,
      data: {
        processed: paymentReports.length,
        successful,
        failed,
        force: force,
        results,
        totalRemaining: paymentReports.length - successful - failed
      },
      message: force
        ? `Processed ${paymentReports.length} payment reports. ${successful} regenerated, ${failed} failed.`
        : `Processed ${paymentReports.length} payment reports. ${successful} successful, ${failed} failed.`
    });

  } catch (error) {
    console.error('Error in bulk receipt regeneration:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to bulk regenerate receipts'
    });
  }
};

// @desc    Download payment receipt PDF
// @route   GET /api/payments/:id/receipt
// @access  Private (requires DOWNLOAD_PAYMENT_RECEIPT permission)
export const downloadPaymentReceipt = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const wantsSnapshot = req.query?.format === 'json';
    if (wantsSnapshot) res.setHeader('Cache-Control', 'private, no-store');

    const paymentReport = await prisma.paymentReport.findUnique({
      where: { id },
      include: {
        tenant: {
          include: {
            unit: {
              include: {
                property: true
              }
            }
          }
        }
      }
    });

    if (!paymentReport) {
      return res.status(404).json({
        success: false,
        message: 'Payment report not found'
      });
    }

    if (wantsSnapshot && req.query.tenantId !== undefined && req.query.tenantId !== paymentReport.tenantId) {
      return res.status(404).json({ success: false, message: 'Receipt not found for the selected tenant' });
    }

    const propertyId = paymentReport.tenant?.unit?.propertyId;

    if (userRole !== 'ADMIN') {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to download receipts for this property' 
        });
      }
      
      const hasDownloadPermission = await permissionService.hasPermission(
        userId, 
        'DOWNLOAD_PAYMENT_RECEIPT', 
        propertyId
      );
      
      if (!hasDownloadPermission && userRole !== 'MANAGER') {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to download payment receipts' 
        });
      }
    }

    if (wantsSnapshot && (!propertyId || (userRole === 'USER' &&
      !await hasPreparedDocumentPermissions(userId, propertyId, ['VIEW_PAYMENT_REPORTS', 'DOWNLOAD_PAYMENT_RECEIPT'])))) {
      return res.status(403).json({ success: false, message: 'You do not have permission to download receipt data for this property' });
    }

    if (!paymentReport.receiptUrl) {
      return res.status(404).json({
        success: false,
        message: 'Receipt not found for this payment. It may still be generating or failed to generate.'
      });
    }

    const fileName = path.basename(paymentReport.receiptUrl);
    const filePath = path.join(process.cwd(), 'uploads', 'receipts', fileName);

    try {
      await fs.access(filePath);
    } catch (error) {
      return res.status(404).json({
        success: false,
        message: 'Receipt file not found on server. It may have been deleted or moved.'
      });
    }

    if (wantsSnapshot) {
      const snapshot = await readReceiptSnapshot(paymentReport.receiptUrl);
      if (!snapshot) {
        return res.status(404).json({
          success: false,
          code: 'RECEIPT_SNAPSHOT_UNAVAILABLE',
          message: 'This issued receipt does not have prepared data.',
        });
      }
      if (snapshot.schemaVersion !== 1 || snapshot.documentType !== 'payment-receipt' ||
          snapshot.paymentReportId !== id || `${snapshot.receiptNumber}.pdf` !== receiptDownloadFilename(fileName)) {
        throw new Error('Invalid receipt issuance snapshot');
      }
      if (snapshot.propertyId !== propertyId || snapshot.tenantId !== paymentReport.tenant.id) {
        return res.status(403).json({ success: false, message: 'The receipt was issued for a different tenant or property' });
      }
      return res.json({ success: true, data: snapshot });
    }

    const fileBuffer = await fs.readFile(filePath);
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="receipt-${receiptDownloadFilename(fileName)}"`);
    res.send(fileBuffer);

  } catch (error) {
    console.error('Error downloading receipt:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to download receipt'
    });
  }
};

// @desc    Get arrears for a property
// @route   GET /api/payments/arrears/:propertyId?tenantStatus=ACTIVE|LEFT|ALL
// @access  Private (requires VIEW_ARREARS permission)
export async function getPropertyArrears(req, res) {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId } = req.params;

    const tenantStatusParam = (req.query.tenantStatus || 'ACTIVE').toUpperCase();
    const allowedStatuses = ['ACTIVE', 'LEFT', 'ALL'];

    if (!allowedStatuses.includes(tenantStatusParam)) {
      return res.status(400).json({
        success: false,
        message: `Invalid tenantStatus. Allowed values: ${allowedStatuses.join(', ')}`
      });
    }

    if (!propertyId) {
      return res.status(400).json({ error: 'Property ID is required' });
    }

    if (userRole !== 'ADMIN') {
      const canView = await canViewPaymentsForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view arrears for this property'
        });
      }

      const hasArrearsPermission = await permissionService.hasPermission(
        userId,
        'VIEW_ARREARS',
        propertyId
      );

      if (!hasArrearsPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view arrears'
        });
      }

      if (tenantStatusParam !== 'ACTIVE') {
        const canQueryFormerTenants =
          userRole === 'MANAGER'
            ? await permissionService.hasPermission(userId, 'VIEW_FORMER_TENANT_ARREARS', propertyId)
            : await permissionService.hasPermission(userId, 'VIEW_FORMER_TENANT_ARREARS', propertyId);

        const isManagerFallback = userRole === 'MANAGER';

        if (!canQueryFormerTenants && !isManagerFallback) {
          return res.status(403).json({
            success: false,
            message: 'You do not have permission to view former tenant arrears'
          });
        }
      }
    }

    const tenantFilter =
      tenantStatusParam === 'ALL'
        ? {}
        : { status: tenantStatusParam };

    const units = await prisma.unit.findMany({
      where: {
        propertyId: propertyId,
        ...(tenantStatusParam === 'ACTIVE' ? { status: 'OCCUPIED' } : {}),
        tenants: {
          some: tenantFilter
        }
      },
      include: {
        tenants: {
          where: tenantFilter,
          include: {
            freezePeriods: true,       // <-- ADDED
            invoices: {
              where: {
                status: {
                  in: ['UNPAID', 'PARTIAL', 'OVERDUE']
                }
              },
              orderBy: {
                dueDate: 'asc'
              }
            },
            billInvoices: {
              where: {
                status: {
                  in: ['UNPAID', 'PARTIAL', 'OVERDUE']
                }
              },
              orderBy: {
                dueDate: 'asc'
              }
            },
            paymentReports: {
              orderBy: {
                paymentPeriod: 'desc'
              }
            }
          }
        },
        property: {
          select: {
            name: true
          }
        }
      }
    });

    const arrearsData = [];

    for (const unit of units) {
      for (const tenant of unit.tenants) {
        const creditBalance = await getTenantCreditBalance(prisma, tenant.id);

        const tenantStatus = tenant.status;

        // FREEZE STATUS (derived from periods, not just the boolean)
        const freezeStatus = resolveTenantFreezeStatus(tenant, new Date());
        const freezeMeta = {
          tenantIsFrozen: freezeStatus.frozen,
          freezePeriodId: freezeStatus.period?.id || null,
          freezeReason: freezeStatus.period?.reason || null,
          freezeStartDate: freezeStatus.period?.startDate || null,
          freezeEndDate: freezeStatus.period?.endDate || null,
        };

        // Rent invoices
        for (const invoice of tenant.invoices) {
          const balance = invoice.balance || (invoice.totalDue - invoice.amountPaid);

          if (balance > 0.01) {
            arrearsData.push({
              id: `invoice-${invoice.id}`,
              tenantId: tenant.id,
              tenantName: tenant.fullName,
              tenantContact: tenant.contact,
              tenantStatus,
              ...freezeMeta,                       // <-- ADDED
              unitType: unit.type || 'Unit',
              unitNo: unit.unitNo || 'N/A',
              floor: unit.floor || 'N/A',
              invoiceNumber: invoice.invoiceNumber,
              invoiceType: 'RENT',
              expectedAmount: invoice.totalDue,
              paidAmount: invoice.amountPaid,
              balance: balance,
              dueDate: invoice.dueDate,
              status: invoice.status,
              description: `Rent for ${unit.property.name} - ${unit.type || 'Unit'} ${unit.unitNo || ''}`,
              invoiceId: invoice.id,
              paymentPeriod: invoice.paymentPeriod,
              hasCreditBalance: creditBalance > 0,
              creditBalance: creditBalance,
              isFullyPaid: false,
              daysOverdue: Math.max(
                0,
                Math.ceil((new Date() - new Date(invoice.dueDate)) / (1000 * 60 * 60 * 24))
              )
            });
          }
        }

        // Bill invoices
        for (const billInvoice of tenant.billInvoices) {
          const balance =
            billInvoice.balance || (billInvoice.grandTotal - billInvoice.amountPaid);

          if (balance > 0.01) {
            arrearsData.push({
              id: `bill-invoice-${billInvoice.id}`,
              tenantId: tenant.id,
              tenantName: tenant.fullName,
              tenantContact: tenant.contact,
              tenantStatus,
              ...freezeMeta,                       // <-- ADDED
              unitType: unit.type || 'Unit',
              unitNo: unit.unitNo || 'N/A',
              floor: unit.floor || 'N/A',
              invoiceNumber: billInvoice.invoiceNumber,
              invoiceType: 'BILL',
              billType: billInvoice.billType,
              expectedAmount: billInvoice.grandTotal,
              paidAmount: billInvoice.amountPaid,
              balance: balance,
              dueDate: billInvoice.dueDate,
              status: billInvoice.status,
              description: `${billInvoice.billType} charge - ${billInvoice.billReferenceNumber || ''}`,
              billInvoiceId: billInvoice.id,
              billReferenceNumber: billInvoice.billReferenceNumber,
              isFullyPaid: false,
              daysOverdue: Math.max(
                0,
                Math.ceil((new Date() - new Date(billInvoice.dueDate)) / (1000 * 60 * 60 * 24))
              )
            });
          }
        }
      }
    }

    arrearsData.sort((a, b) => {
      const dateDiff = new Date(a.dueDate) - new Date(b.dueDate);
      if (dateDiff !== 0) return dateDiff;
      return b.balance - a.balance;
    });

    const totalArrears = arrearsData.reduce((sum, item) => sum + item.balance, 0);
    const totalExpected = arrearsData.reduce((sum, item) => sum + item.expectedAmount, 0);
    const totalPaid = arrearsData.reduce((sum, item) => sum + item.paidAmount, 0);
    const totalCreditAvailable = arrearsData.reduce(
      (sum, item) => sum + (item.creditBalance || 0),
      0
    );

    const totalInvoices = arrearsData.length;
    const rentInvoices = arrearsData.filter((item) => item.invoiceType === 'RENT').length;
    const billInvoices = arrearsData.filter((item) => item.invoiceType === 'BILL').length;

    const activeArrears = arrearsData.filter((item) => item.tenantStatus === 'ACTIVE');
    const leftArrears = arrearsData.filter((item) => item.tenantStatus === 'LEFT');

    const activeArrearsTotal = activeArrears.reduce((sum, item) => sum + item.balance, 0);
    const leftArrearsTotal = leftArrears.reduce((sum, item) => sum + item.balance, 0);

    // FREEZE BREAKDOWN
    const frozenArrears = arrearsData.filter((item) => item.tenantIsFrozen);
    const unfrozenArrears = arrearsData.filter((item) => !item.tenantIsFrozen);

    const frozenArrearsTotal = frozenArrears.reduce((sum, item) => sum + item.balance, 0);
    const unfrozenArrearsTotal = unfrozenArrears.reduce((sum, item) => sum + item.balance, 0);

    const frozenTenantIds = new Set(frozenArrears.map((item) => item.tenantId));

    const overdueCategories = {
      '0-30': arrearsData.filter((item) => item.daysOverdue <= 30).length,
      '31-60': arrearsData.filter((item) => item.daysOverdue > 30 && item.daysOverdue <= 60).length,
      '61-90': arrearsData.filter((item) => item.daysOverdue > 60 && item.daysOverdue <= 90).length,
      '91+': arrearsData.filter((item) => item.daysOverdue > 90).length
    };

    return res.status(200).json({
      success: true,
      data: {
        tenantStatusFilter: tenantStatusParam,
        arrears: arrearsData,
        summary: {
          totalArrears: parseFloat(totalArrears.toFixed(2)),
          totalExpected: parseFloat(totalExpected.toFixed(2)),
          totalPaid: parseFloat(totalPaid.toFixed(2)),
          totalCreditAvailable: parseFloat(totalCreditAvailable.toFixed(2)),
          itemCount: totalInvoices,
          rentInvoices: rentInvoices,
          billInvoices: billInvoices,
          tenantsWithCredit: arrearsData.filter((item) => item.hasCreditBalance).length,
          overdueCategories: overdueCategories,
          averageOverdueDays:
            totalInvoices > 0
              ? parseFloat(
                  (
                    arrearsData.reduce((sum, item) => sum + item.daysOverdue, 0) /
                    totalInvoices
                  ).toFixed(0)
                )
              : 0,

          byTenantStatus: {
            active: {
              itemCount: activeArrears.length,
              totalArrears: parseFloat(activeArrearsTotal.toFixed(2))
            },
            left: {
              itemCount: leftArrears.length,
              totalArrears: parseFloat(leftArrearsTotal.toFixed(2))
            }
          },

          // NEW
          byFreezeStatus: {
            frozen: {
              itemCount: frozenArrears.length,
              tenantCount: frozenTenantIds.size,
              totalArrears: parseFloat(frozenArrearsTotal.toFixed(2))
            },
            unfrozen: {
              itemCount: unfrozenArrears.length,
              totalArrears: parseFloat(unfrozenArrearsTotal.toFixed(2))
            }
          }
        }
      }
    });
  } catch (error) {
    console.error('Error fetching property arrears:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch arrears data',
      details: error.message
    });
  }
}

// @desc    Delete payment report with comprehensive cleanup
// @route   DELETE /api/payments/:id
// @access  Private (Admin only or users with DELETE_PAYMENT_RECORDS permission)
export const deletePaymentReport = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const { 
      deleteLinkedInvoices = false,
      deleteBillInvoices = false,
      deleteIncome = false,
      force = false 
    } = req.body;
    
    const paymentReport = await prisma.paymentReport.findUnique({
      where: { id },
      include: {
        tenant: {
          select: {
            id: true,
            fullName: true,
            unit: {
              select: {
                property: {
                  select: { id: true, name: true }
                }
              }
            }
          }
        },
        invoices: true,
        billInvoices: true
      }
    });
    
    if (!paymentReport) {
      return res.status(404).json({ 
        success: false, 
        message: 'Payment report not found' 
      });
    }

    const propertyId = paymentReport.tenant?.unit?.property?.id;

    if (userRole !== 'ADMIN') {
      const canManage = await canManagePaymentForProperty(userId, userRole, propertyId);
      if (!canManage) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to delete payment records for this property' 
        });
      }
      
      const hasDeletePermission = await permissionService.hasPermission(
        userId, 
        'DELETE_PAYMENT_RECORDS', 
        propertyId
      );
      
      if (!hasDeletePermission) {
        return res.status(403).json({ 
          success: false, 
          message: 'You do not have permission to delete payment records' 
        });
      }
    }
    
    const reportAge = Date.now() - new Date(paymentReport.createdAt).getTime();
    const maxAge = 90 * 24 * 60 * 60 * 1000;
    
    if (!force && reportAge > maxAge && userRole !== 'ADMIN') {
      return res.status(400).json({
        success: false,
        message: `Payment report is older than 90 days. Use force=true to delete.`,
        ageInDays: Math.floor(reportAge / (24 * 60 * 60 * 1000))
      });
    }
    
    const result = {
      deletedPaymentReport: {
        id: paymentReport.id,
        amountPaid: paymentReport.amountPaid,
        status: paymentReport.status,
        paymentPeriod: paymentReport.paymentPeriod
      },
      deletedReceipt: false,
      deletedInvoices: [],
      deletedBillInvoices: [],
      deletedIncome: null,
      unlinkCount: 0
    };
    
    await prisma.$transaction(async (tx) => {
      if (paymentReport.receiptUrl) {
        try {
          await deleteFromStorage(paymentReport.receiptUrl);
          result.deletedReceipt = true;
          console.log(`Deleted receipt PDF: ${paymentReport.receiptUrl}`);
        } catch (error) {
          console.warn('Failed to delete receipt PDF:', error);
        }
      }
      
      if (paymentReport.invoices.length > 0) {
        if (deleteLinkedInvoices) {
          for (const invoice of paymentReport.invoices) {
            if (invoice.pdfUrl) {
              try {
                await deleteFromStorage(invoice.pdfUrl);
              } catch (error) {
                console.warn(`Failed to delete invoice PDF ${invoice.invoiceNumber}:`, error);
              }
            }
            
            await tx.invoice.delete({
              where: { id: invoice.id }
            });
            
            result.deletedInvoices.push({
              id: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              totalDue: invoice.totalDue
            });
          }
        } else {
          await tx.invoice.updateMany({
            where: { paymentReportId: paymentReport.id },
            data: { paymentReportId: null }
          });
          result.unlinkCount = paymentReport.invoices.length;
        }
      }
      
      if (paymentReport.billInvoices.length > 0) {
        if (deleteBillInvoices) {
          for (const billInvoice of paymentReport.billInvoices) {
            if (billInvoice.pdfUrl) {
              try {
                await deleteFromStorage(billInvoice.pdfUrl);
              } catch (error) {
                console.warn(`Failed to delete bill invoice PDF ${billInvoice.invoiceNumber}:`, error);
              }
            }
            
            await tx.billInvoice.delete({
              where: { id: billInvoice.id }
            });
            
            result.deletedBillInvoices.push({
              id: billInvoice.id,
              invoiceNumber: billInvoice.invoiceNumber,
              totalAmount: billInvoice.totalAmount
            });
          }
        } else {
          await tx.billInvoice.updateMany({
            where: { paymentReportId: paymentReport.id },
            data: { paymentReportId: null }
          });
          result.unlinkCount += paymentReport.billInvoices.length;
        }
      }
      
      if (deleteIncome) {
        const relatedIncome = await tx.income.findFirst({
          where: {
            tenantId: paymentReport.tenantId,
            createdAt: {
              gte: new Date(paymentReport.datePaid.getTime() - 60000),
              lte: new Date(paymentReport.datePaid.getTime() + 60000)
            },
            amount: paymentReport.amountPaid
          }
        });
        
        if (relatedIncome) {
          await tx.income.delete({
            where: { id: relatedIncome.id }
          });
          
          result.deletedIncome = {
            id: relatedIncome.id,
            amount: relatedIncome.amount,
            frequency: relatedIncome.frequency
          };
        }
      }
      
      await tx.paymentReport.delete({
        where: { id: paymentReport.id }
      });
    });

    try {
      await deleteReceiptSnapshot(paymentReport.receiptUrl);
    } catch (error) {
      console.warn('Receipt snapshot could not be removed after payment deletion:', error.code ?? error.name);
    }
    
    res.json({
      success: true,
      data: result,
      message: 'Payment report deleted successfully' + 
        (result.deletedReceipt ? ' (Receipt PDF deleted)' : '') +
        (result.deletedInvoices.length > 0 ? ` (${result.deletedInvoices.length} invoices deleted)` : '') +
        (result.deletedBillInvoices.length > 0 ? ` (${result.deletedBillInvoices.length} bill invoices deleted)` : '') +
        (result.deletedIncome ? ' (Income record deleted)' : '') +
        (result.unlinkCount > 0 ? ` (${result.unlinkCount} records unlinked)` : '')
    });
    
  } catch (error) {
    console.error('Error deleting payment report:', error);
    
    if (error.code === 'P2003') {
      return res.status(400).json({ 
        success: false, 
        message: 'Cannot delete payment report due to foreign key constraints. Try unlinking related records first.' 
      });
    }
    
    res.status(500).json({ 
      success: false, 
      message: error.message || 'Failed to delete payment report' 
    });
  }
};

// Helper function to delete file from storage
async function deleteFromStorage(fileUrl) {
  if (!fileUrl) return;
  
  try {
    const filename = fileUrl.split('/').pop();
    const filePath = path.join(process.cwd(), 'uploads', filename);
    
    // Use the imported existsSync
    if (existsSync(filePath)) {
      await fs.unlink(filePath);
      console.log(`Deleted file: ${filename}`);
    }
    
  } catch (error) {
    console.error('Error deleting file from storage:', error);
    throw error;
  }
}

