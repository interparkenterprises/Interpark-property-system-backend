import prisma from '../lib/prisma.js';
import { generateDemandLetterPDF } from '../utils/demandLetterTemplate.js';
import { uploadDocument } from '../utils/uploadHelper.js';
import { generateFileName } from '../utils/storage.js';
import permissionService from "../services/permissionService.js";
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ======================================================
// PERMISSION HELPER FUNCTIONS
// ======================================================
async function canAccessDemandLetter(userId, userRole, demandLetterId) {
  if (userRole === 'ADMIN') return true;
  const demandLetter = await prisma.demandLetter.findUnique({
    where: { id: demandLetterId },
    select: { propertyId: true }
  });
  if (!demandLetter) return false;
  const propertyId = demandLetter.propertyId;
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  return permissionService.checkPropertyAccess(userId, propertyId, 'canView');
}

async function canCreateDemandLetterForProperty(userId, userRole, propertyId) {
  if (userRole === 'ADMIN') return true;
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  return permissionService.hasPermission(userId, 'CREATE_DEMAND_LETTER', propertyId);
}

async function canViewDemandLettersForProperty(userId, userRole, propertyId) {
  if (userRole === 'ADMIN') return true;
  if (userRole === 'MANAGER') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { managerId: true }
    });
    return property?.managerId === userId;
  }
  return permissionService.hasPermission(userId, 'VIEW_DEMAND_LETTERS', propertyId);
}

// ======================================================
// HELPER FUNCTIONS
// ======================================================
function deduplicateInvoices(invoices) {
  const paymentReportMap = new Map();
  const result = [];
  const invoicesWithReport = [];
  const invoicesWithoutReport = [];

  for (const invoice of invoices) {
    if (invoice.paymentReportId) {
      invoicesWithReport.push(invoice);
    } else {
      invoicesWithoutReport.push(invoice);
    }
  }

  result.push(...invoicesWithoutReport);

  for (const invoice of invoicesWithReport) {
    if (!paymentReportMap.has(invoice.paymentReportId)) {
      paymentReportMap.set(invoice.paymentReportId, []);
    }
    paymentReportMap.get(invoice.paymentReportId).push(invoice);
  }

  for (const [paymentReportId, reportInvoices] of paymentReportMap) {
    reportInvoices.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const paidInvoices = reportInvoices.filter(i => i.status === 'PAID');
    const partialInvoices = reportInvoices.filter(i => i.status === 'PARTIAL');
    const unpaidInvoices = reportInvoices.filter(i => i.status === 'UNPAID' || i.status === 'OVERDUE');

    if (paidInvoices.length > 0) {
      const fullyPaidInvoice = paidInvoices.find(i => i.balance <= 0);
      if (fullyPaidInvoice) {
        result.push(fullyPaidInvoice);
        continue;
      }
    }

    if (partialInvoices.length > 0 && unpaidInvoices.length > 0) {
      result.push(...partialInvoices);
    } else {
      result.push(...reportInvoices);
    }
  }
  return result;
}

async function generateLetterNumber() {
  const year = new Date().getFullYear();
  const prefix = `DL-${year}`;
  const latestLetter = await prisma.demandLetter.findFirst({
    where: { letterNumber: { startsWith: prefix } },
    orderBy: { letterNumber: 'desc' }
  });
  if (!latestLetter) {
    return `${prefix}-0001`;
  }
  const lastNumber = parseInt(latestLetter.letterNumber.split('-')[2]);
  const newNumber = (lastNumber + 1).toString().padStart(4, '0');
  return `${prefix}-${newNumber}`;
}

// ======================================================
// DEMAND LETTER GENERATION FUNCTIONS
// ======================================================
export const generateDemandLetter = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const {
      tenantId,
      invoiceId,
      billInvoiceIds, // Optional: specific bill invoices to include
      outstandingAmount,
      rentalPeriod,
      dueDate,
      demandPeriod = '7 days', // Supports "7 days", "14 days", "21 days", or custom (e.g., "10 days")
      partialPayment,
      partialPaymentDate,
      referenceNumber,
      notes
    } = req.body;

    if (!tenantId) {
      return res.status(400).json({ success: false, message: 'tenantId is required' });
    }

    // 1. Prevent generation if an active demand letter already exists for this tenant
    // UPDATED: Added 'SETTLED' to the exclusion list as requested
    const existingDemandLetter = await prisma.demandLetter.findFirst({
      where: {
        tenantId,
        status: { in: ['DRAFT', 'GENERATED', 'SENT', 'ACKNOWLEDGED', 'SETTLED', 'ESCALATED'] }
      }
    });

    if (existingDemandLetter) {
      return res.status(400).json({
        success: false,
        message: `A demand letter with status '${existingDemandLetter.status}' already exists for this tenant. Please settle or update the existing letter before generating a new one.`
      });
    }

    // Validate demandPeriod format (e.g., "7 days", "14", "21 days", "30 days")
    if (demandPeriod && !/^\d+\s*days?$/i.test(demandPeriod)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid demandPeriod format. Please use a format like "7 days", "14 days", "21 days", or any custom number of days (e.g., "10 days").'
      });
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: {
            property: {
              include: {
                landlord: true
              }
            }
          }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;
    if (userRole !== 'ADMIN') {
      const canCreate = await canCreateDemandLetterForProperty(userId, userRole, propertyId);
      if (!canCreate) {
        return res.status(403).json({ success: false, message: 'You do not have permission to create demand letters for this property' });
      }
    }

    let calculatedOutstanding = 0;
    let rentInvoice = null;
    let billInvoices = [];

    // 2. Fetch Rent Invoice if provided
    if (invoiceId) {
      rentInvoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
      if (rentInvoice) {
        calculatedOutstanding += rentInvoice.balance;
      }
    }

    // 3. Fetch Unpaid/Partial Bill Invoices for this tenant to include in the total
    if (tenantId) {
      const billWhere = {
        tenantId,
        // Includes UNPAID, PARTIAL, and OVERDUE (as overdue is functionally unpaid)
        status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] } 
      };
      
      if (billInvoiceIds && Array.isArray(billInvoiceIds) && billInvoiceIds.length > 0) {
        billWhere.id = { in: billInvoiceIds };
      }
      
      billInvoices = await prisma.billInvoice.findMany({ where: billWhere });
      calculatedOutstanding += billInvoices.reduce((sum, inv) => sum + inv.balance, 0);
    }

    // Use provided outstandingAmount if it's explicitly given and greater, otherwise use calculated
    const finalOutstandingAmount = outstandingAmount 
      ? Math.max(parseFloat(outstandingAmount), calculatedOutstanding) 
      : calculatedOutstanding;

    if (finalOutstandingAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'No outstanding balance found for rent or bills to generate a demand letter.'
      });
    }

    // 4. Format combined references
    const rentRef = rentInvoice ? rentInvoice.invoiceNumber : '';
    const billRefs = billInvoices.map(inv => inv.invoiceNumber).join(', ');
    const combinedRefs = [
      rentRef ? `Rent: ${rentRef}` : '',
      billRefs ? `Bills: ${billRefs}` : ''
    ].filter(Boolean).join(' | ');

    const oldestBill = billInvoices.length > 0 
      ? billInvoices.reduce((prev, curr) => new Date(prev.dueDate) < new Date(curr.dueDate) ? prev : curr) 
      : null;

    const letterNumber = await generateLetterNumber();
    const property = tenant.unit.property;
    const landlord = property.landlord;
    const unit = tenant.unit;

    const demandLetter = await prisma.demandLetter.create({
      data: {
        letterNumber,
        tenantId,
        propertyId: property.id,
        landlordId: landlord.id,
        unitId: unit.id,
        invoiceId: invoiceId || null,
        generatedById: req.user.id,
        issueDate: new Date(),
        outstandingAmount: finalOutstandingAmount,
        rentalPeriod: rentalPeriod || (rentInvoice ? rentInvoice.paymentPeriod : 'Outstanding Balance'),
        dueDate: new Date(dueDate || (rentInvoice ? rentInvoice.dueDate : (oldestBill ? oldestBill.dueDate : new Date()))),
        demandPeriod,
        partialPayment: partialPayment ? parseFloat(partialPayment) : 0,
        partialPaymentDate: partialPaymentDate ? new Date(partialPaymentDate) : null,
        referenceNumber: referenceNumber || letterNumber,
        previousInvoiceRef: combinedRefs || referenceNumber,
        paymentPolicy: tenant.paymentPolicy,
        landlordContact: landlord.phone || landlord.email,
        tenantContact: tenant.contact || tenant.email,
        status: 'DRAFT',
        notes: notes || (billInvoices.length > 0 ? `Includes ${billInvoices.length} unpaid/partial bill invoice(s). References: ${combinedRefs}` : undefined)
      }
    });

    // UPDATED: Pass billInvoices to the PDF builder
    const pdfBuffer = await generateDemandLetterPDF({
      ...demandLetter,
      tenant,
      landlord,
      property,
      unit,
      invoice: rentInvoice,
      billInvoices 
    });

    const fileName = generateFileName(`demand_letter_${letterNumber}`);
    const filePath = `demand-letters/${fileName}`;
    const uploadResult = await uploadDocument(pdfBuffer, filePath);

    const updatedDemandLetter = await prisma.demandLetter.update({
      where: { id: demandLetter.id },
      data: {
        documentUrl: uploadResult.url,
        status: 'GENERATED',
        generatedAt: new Date()
      },
      include: {
        tenant: true,
        property: true,
        landlord: true,
        unit: true,
        invoice: true,
        generatedBy: {
          select: { id: true, name: true, email: true, role: true }
        }
      }
    });

    res.status(201).json({
      success: true,
      message: 'Demand letter generated successfully',
      data: updatedDemandLetter
    });
  } catch (error) {
    console.error('Error generating demand letter:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate demand letter',
      error: error.message
    });
  }
};
// auto-generate demand letter for a tenant based on their overdue invoices
export const autoGenerateDemandLetter = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantId } = req.params;
    const { demandPeriod = '7 days', notes } = req.body;

    // Fetch tenant with overdue rent invoices AND bill invoices
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: {
            property: {
              include: {
                landlord: true
              }
            }
          }
        },
        invoices: {
          where: { status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] } },
          orderBy: { dueDate: 'asc' },
          include: { paymentReport: { select: { id: true } } }
        },
        billInvoices: {
          where: { status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] } },
          orderBy: { dueDate: 'asc' }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const propertyId = tenant.unit?.propertyId;
    if (userRole !== 'ADMIN') {
      const canCreate = await canCreateDemandLetterForProperty(userId, userRole, propertyId);
      if (!canCreate) {
        return res.status(403).json({ success: false, message: 'You do not have permission to auto-generate demand letters for this property' });
      }
    }

    const deduplicatedRentInvoices = deduplicateInvoices(tenant.invoices);
    const validBillInvoices = tenant.billInvoices;

    const rentOutstanding = deduplicatedRentInvoices.reduce((sum, inv) => sum + inv.balance, 0);
    const billOutstanding = validBillInvoices.reduce((sum, inv) => sum + inv.balance, 0);
    const totalOutstanding = rentOutstanding + billOutstanding;

    if (totalOutstanding <= 0) {
      return res.status(400).json({
        success: false,
        message: 'No outstanding balance found for rent or bills.'
      });
    }

    const rentRefs = deduplicatedRentInvoices.map(inv => inv.invoiceNumber).join(', ');
    const billRefs = validBillInvoices.map(inv => inv.invoiceNumber).join(', ');
    const combinedRefs = [
      rentRefs ? `Rent Invoices: ${rentRefs}` : '',
      billRefs ? `Bill Invoices: ${billRefs}` : ''
    ].filter(Boolean).join(' | ');

    const oldestRent = deduplicatedRentInvoices[0];
    const oldestBill = validBillInvoices[0];

    // ============================================================
    // FIX: DemandLetter.invoiceId is a FK to Invoice.id ONLY.
    // Never pass a BillInvoice.id here.
    // ============================================================
    // Primary FK row MUST be a rent Invoice (or null)
    const primaryRentInvoice = oldestRent || null;

    // For date/period/reference, use the oldest of the two (bill or rent),
    // but NEVER use a bill invoice's id as the FK.
    const oldestOverall =
      oldestBill && (!oldestRent || new Date(oldestBill.dueDate) < new Date(oldestRent.dueDate))
        ? oldestBill
        : oldestRent;

    const demandLetterData = {
      tenantId,
      // Only Invoice.id or null — never BillInvoice.id
      invoiceId: primaryRentInvoice?.id || null,
      outstandingAmount: totalOutstanding,
      rentalPeriod:
        oldestOverall?.paymentPeriod ||   // Invoice.paymentPeriod
        oldestOverall?.billType ||        // BillInvoice.billType
        'Outstanding Balance',
      dueDate: oldestOverall?.dueDate,
      demandPeriod,
      referenceNumber:
        oldestOverall?.invoiceNumber ||       // Invoice.invoiceNumber
        oldestOverall?.billReferenceNumber,   // BillInvoice.billReferenceNumber
      previousInvoiceRef: combinedRefs,
      notes:
        notes ||
        `Auto-generated demand letter covering ${deduplicatedRentInvoices.length} rent invoice(s) and ${validBillInvoices.length} bill invoice(s). References: ${combinedRefs}`
    };

    req.body = demandLetterData;
    return generateDemandLetter(req, res);
  } catch (error) {
    console.error('Error auto-generating demand letter:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to auto-generate demand letter',
      error: error.message
    });
  }
};
/**
 * Batch generate demand letters for multiple tenants
 * POST /api/demand-letters/batch-generate
 * Requires: BATCH_GENERATE_DEMAND_LETTERS permission
 */
export const batchGenerateDemandLetters = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantIds, demandPeriod = '7 days', notes } = req.body;

    if (!tenantIds || !Array.isArray(tenantIds) || tenantIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'tenantIds array is required'
      });
    }

    // CHECK PERMISSION FOR BATCH GENERATE
    if (userRole !== 'ADMIN') {
      const hasBatchPermission = await permissionService.hasPermission(
        userId,
        'BATCH_GENERATE_DEMAND_LETTERS'
      );

      if (!hasBatchPermission) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to batch generate demand letters'
        });
      }
    }

    const results = {
      success: [],
      failed: []
    };

    // Process each tenant
    for (const tenantId of tenantIds) {
      try {
        // Fetch tenant with overdue rent invoices, bill invoices, and landlord
        const tenant = await prisma.tenant.findUnique({
          where: { id: tenantId },
          include: {
            unit: {
              include: {
                property: {
                  include: { landlord: true }   // real landlord for FK
                }
              }
            },
            invoices: {
              where: { status: { in: ['UNPAID', 'OVERDUE', 'PARTIAL'] } },
              orderBy: { dueDate: 'asc' },
              include: { paymentReport: { select: { id: true } } }
            },
            billInvoices: {
              where: { status: { in: ['UNPAID', 'OVERDUE', 'PARTIAL'] } },
              orderBy: { dueDate: 'asc' }
            }
          }
        });

        if (!tenant) {
          results.failed.push({ tenantId, reason: 'Tenant not found' });
          continue;
        }

        if (!tenant.unit?.property?.landlord?.id) {
          results.failed.push({
            tenantId,
            reason: 'Tenant has no property/landlord assigned'
          });
          continue;
        }

        // Deduplicate rent invoices
        const deduplicatedRentInvoices = deduplicateInvoices(tenant.invoices || []);
        const validBillInvoices = tenant.billInvoices || [];

        if (deduplicatedRentInvoices.length === 0 && validBillInvoices.length === 0) {
          results.failed.push({
            tenantId,
            reason: 'No overdue invoices found'
          });
          continue;
        }

        const rentOutstanding = deduplicatedRentInvoices.reduce((sum, inv) => sum + inv.balance, 0);
        const billOutstanding = validBillInvoices.reduce((sum, inv) => sum + inv.balance, 0);
        const outstandingAmount = rentOutstanding + billOutstanding;

        if (outstandingAmount <= 0) {
          results.failed.push({
            tenantId,
            reason: 'No outstanding balance found after deduplication'
          });
          continue;
        }

        // Build combined references
        const rentRefs = deduplicatedRentInvoices.map(inv => inv.invoiceNumber).join(', ');
        const billRefs = validBillInvoices.map(inv => inv.invoiceNumber).join(', ');
        const combinedRefs = [
          rentRefs ? `Rent Invoices: ${rentRefs}` : '',
          billRefs ? `Bill Invoices: ${billRefs}` : ''
        ].filter(Boolean).join(' | ');

        const oldestRent = deduplicatedRentInvoices[0];
        const oldestBill = validBillInvoices[0];

        // FK-safe: only Invoice.id or null
        const primaryRentInvoice = oldestRent || null;

        // Use oldest of the two for date/period/reference (never its id as FK)
        const oldestOverall =
          oldestBill && (!oldestRent || new Date(oldestBill.dueDate) < new Date(oldestRent.dueDate))
            ? oldestBill
            : oldestRent;

        const demandLetterData = {
          tenantId,
          invoiceId: primaryRentInvoice?.id || null,   // FK-safe
          outstandingAmount,
          rentalPeriod:
            oldestOverall?.paymentPeriod ||
            oldestOverall?.billType ||
            'Outstanding Balance',
          dueDate: oldestOverall?.dueDate,
          demandPeriod,
          referenceNumber:
            oldestOverall?.invoiceNumber ||
            oldestOverall?.billReferenceNumber,
          previousInvoiceRef: combinedRefs,
          notes:
            notes ||
            `Batch generated demand letter covering ${deduplicatedRentInvoices.length} rent invoice(s) and ${validBillInvoices.length} bill invoice(s). References: ${combinedRefs}`
        };

        // Delegate to generateDemandLetter so we:
        //  - resolve real propertyId / landlordId / unitId
        //  - generate the PDF and set documentUrl
        //  - reuse the same duplicate-letter guard
        //  - get a consistent response shape
        //
        // We capture the response with a lightweight shim so we can
        // record the result per tenant without hijacking the HTTP response.
        let captured = null;
        const mockRes = {
          status(code) {
            this._status = code;
            return this;
          },
          json(payload) {
            captured = { statusCode: this._status || 200, payload };
            return this;
          }
        };

        const originalBody = req.body;
        req.body = demandLetterData;
        try {
          await generateDemandLetter(req, mockRes);
        } finally {
          req.body = originalBody;
        }

        if (!captured || !captured.payload?.success) {
          results.failed.push({
            tenantId,
            reason:
              captured?.payload?.message ||
              'Demand letter generation failed'
          });
          continue;
        }

        const created = captured.payload.data;

        results.success.push({
          tenantId,
          tenantName: tenant.fullName,
          demandLetterId: created.id,
          letterNumber: created.letterNumber,
          outstandingAmount: created.outstandingAmount ?? outstandingAmount,
          invoiceCount: deduplicatedRentInvoices.length + validBillInvoices.length,
          billInvoiceCount: validBillInvoices.length,
          rentInvoiceCount: deduplicatedRentInvoices.length,
          deduplicationApplied: deduplicatedRentInvoices.length !== (tenant.invoices?.length || 0),
          documentUrl: created.documentUrl || null
        });

      } catch (error) {
        results.failed.push({
          tenantId,
          reason: error.message
        });
      }
    }

    res.json({
      success: true,
      message: `Batch generation completed. ${results.success.length} succeeded, ${results.failed.length} failed`,
      data: results
    });

  } catch (error) {
    console.error('Error in batch generation:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to batch generate demand letters',
      error: error.message
    });
  }
};

// ======================================================
// DEMAND LETTER VIEWING FUNCTIONS
// ======================================================

/**
 * Get overdue invoices for a tenant (with deduplication)
 * GET /api/demand-letters/overdue-invoices/:tenantId
 * Requires: VIEW_OVERDUE_INVOICES permission
 */
export const getOverdueInvoices = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { tenantId } = req.params;

    // Fetch tenant to get property info
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        unit: {
          include: {
            property: true
          }
        }
      }
    });

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: 'Tenant not found'
      });
    }

    const propertyId = tenant.unit?.propertyId;

    // CHECK PERMISSION TO VIEW OVERDUE INVOICES
    if (userRole !== 'ADMIN') {
      const canView = await canViewDemandLettersForProperty(userId, userRole, propertyId);
      if (!canView) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view overdue invoices for this property'
        });
      }
      
      const hasOverduePermission = await permissionService.hasPermission(
        userId, 
        'VIEW_OVERDUE_INVOICES', 
        propertyId
      );
      
      if (!hasOverduePermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view overdue invoices'
        });
      }
    }

    // Fetch all invoices with specific statuses
    const allInvoices = await prisma.invoice.findMany({
      where: {
        tenantId,
        status: {
          in: ['UNPAID', 'OVERDUE', 'PARTIAL']
        }
      },
      orderBy: {
        dueDate: 'asc'
      },
      include: {
        tenant: {
          select: {
            fullName: true,
            contact: true,
            email: true
          }
        },
        paymentReport: {
          select: {
            id: true
          }
        }
      }
    });

    if (!allInvoices || allInvoices.length === 0) {
      return res.json({
        success: true,
        data: {
          invoices: [],
          totalOutstanding: 0,
          count: 0,
          deduplicationApplied: false
        }
      });
    }

    // Apply deduplication logic
    const deduplicatedInvoices = deduplicateInvoices(allInvoices);
    
    // Calculate total outstanding from deduplicated invoices
    const totalOutstanding = deduplicatedInvoices.reduce((sum, invoice) => sum + invoice.balance, 0);

    res.json({
      success: true,
      data: {
        invoices: deduplicatedInvoices,
        totalOutstanding,
        count: deduplicatedInvoices.length,
        originalCount: allInvoices.length,
        deduplicationApplied: deduplicatedInvoices.length !== allInvoices.length
      }
    });

  } catch (error) {
    console.error('Error fetching overdue invoices:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch overdue invoices',
      error: error.message
    });
  }
};

/**
 * Get all demand letters with filters
 * GET /api/demand-letters
 * Requires: VIEW_DEMAND_LETTERS permission
 */
export const getDemandLetters = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const {
      tenantId,
      propertyId,
      landlordId,
      status,
      startDate,
      endDate,
      page = 1,
      limit = 10
    } = req.query;

    // CHECK BASE PERMISSION
    if (userRole !== 'ADMIN' && userRole !== 'MANAGER') {
      const hasViewPermission = await permissionService.hasPermission(
        userId, 
        'VIEW_DEMAND_LETTERS'
      );
      if (!hasViewPermission) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view demand letters'
        });
      }
    }

    // Build where clause
    const where = {};

    if (tenantId) where.tenantId = tenantId;
    if (landlordId) where.landlordId = landlordId;
    if (status) where.status = status;

    if (startDate || endDate) {
      where.issueDate = {};
      if (startDate) where.issueDate.gte = new Date(startDate);
      if (endDate) where.issueDate.lte = new Date(endDate);
    }

    // Handle property filtering with permission checks
    if (propertyId) {
      if (userRole !== 'ADMIN') {
        const canView = await canViewDemandLettersForProperty(userId, userRole, propertyId);
        if (!canView) {
          return res.status(403).json({
            success: false,
            message: 'You do not have permission to view demand letters for this property'
          });
        }
      }
      where.propertyId = propertyId;
    } else if (userRole === 'MANAGER') {
      // MANAGER can only see their own properties
      const managerProperties = await prisma.property.findMany({
        where: { managerId: userId },
        select: { id: true }
      });
      where.propertyId = {
        in: managerProperties.map(p => p.id)
      };
    } else if (userRole !== 'ADMIN') {
      // USER role - only properties they have access to
      const accessiblePropertyIds = await permissionService.getAccessiblePropertyIds(userId, userRole);
      where.propertyId = {
        in: accessiblePropertyIds
      };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [demandLetters, total] = await Promise.all([
      prisma.demandLetter.findMany({
        where,
        skip,
        take: parseInt(limit),
        orderBy: {
          issueDate: 'desc'
        },
        include: {
          tenant: {
            select: {
              fullName: true,
              contact: true,
              email: true
            }
          },
          property: {
            select: {
              name: true,
              address: true,
              managerId: true
            }
          },
          landlord: {
            select: {
              name: true,
              phone: true,
              email: true
            }
          },
          unit: {
            select: {
              unitNo: true,
              type: true
            }
          },
          invoice: {
            select: {
              invoiceNumber: true,
              totalDue: true,
              balance: true,
              status: true
            }
          },
          generatedBy: {
            select: {
              name: true,
              email: true,
              role: true
            }
          }
        }
      }),
      prisma.demandLetter.count({ where })
    ]);

    res.json({
      success: true,
      data: demandLetters,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    console.error('Error fetching demand letters:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch demand letters',
      error: error.message
    });
  }
};

/**
 * Get specific demand letter by ID
 * GET /api/demand-letters/:id
 * Requires: VIEW_DEMAND_LETTER_DETAILS permission
 */
export const getDemandLetterById = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const demandLetter = await prisma.demandLetter.findUnique({
      where: { id },
      include: {
        tenant: true,
        property: {
          include: {
            landlord: true
          }
        },
        landlord: true,
        unit: true,
        invoice: true,
        generatedBy: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true
          }
        }
      }
    });

    if (!demandLetter) {
      return res.status(404).json({
        success: false,
        message: 'Demand letter not found'
      });
    }

    // Check authorization
    if (userRole !== 'ADMIN') {
      const canAccess = await canAccessDemandLetter(userId, userRole, id);
      if (!canAccess) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized access to this demand letter'
        });
      }
      
      const hasViewDetailsPermission = await permissionService.hasPermission(
        userId, 
        'VIEW_DEMAND_LETTER_DETAILS'
      );
      
      if (!hasViewDetailsPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to view demand letter details'
        });
      }
    }

    res.json({
      success: true,
      data: demandLetter
    });

  } catch (error) {
    console.error('Error fetching demand letter:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch demand letter',
      error: error.message
    });
  }
};

// ======================================================
// DEMAND LETTER DOWNLOAD FUNCTION
// ======================================================
export const downloadDemandLetter = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const demandLetter = await prisma.demandLetter.findUnique({
      where: { id },
      select: {
        documentUrl: true,
        letterNumber: true,
        propertyId: true
      }
    });

    if (!demandLetter) {
      return res.status(404).json({ success: false, message: 'Demand letter not found' });
    }

    if (!demandLetter.documentUrl) {
      return res.status(404).json({ success: false, message: 'Demand letter PDF not generated yet' });
    }

    // Check authorization
    if (userRole !== 'ADMIN') {
      const canAccess = await canAccessDemandLetter(userId, userRole, id);
      if (!canAccess) {
        return res.status(403).json({ success: false, message: 'Unauthorized access to this demand letter' });
      }
      
      const hasDownloadPermission = await permissionService.hasPermission(userId, 'DOWNLOAD_DEMAND_LETTER');
      if (!hasDownloadPermission && userRole !== 'MANAGER') {
        return res.status(403).json({ success: false, message: 'You do not have permission to download demand letters' });
      }
    }

    // --- ROBUST FILE DOWNLOAD LOGIC ---
    // 1. Clean the URL (remove leading slashes like "/uploads/..." -> "uploads/...")
    const cleanDocumentUrl = demandLetter.documentUrl.replace(/^\/+/, '');
    
    // 2. Construct the absolute path from the project root
    const filePath = path.join(process.cwd(), cleanDocumentUrl);

    // 3. Verify the file actually exists on disk
    if (!fs.existsSync(filePath)) {
      console.error(`File not found at path: ${filePath}`); // Helpful for debugging
      return res.status(404).json({ 
        success: false, 
        message: 'Demand letter PDF file not found on server storage' 
      });
    }

    // 4. Send the file to the client
    res.download(filePath, `${demandLetter.letterNumber}.pdf`, (err) => {
      if (err) {
        console.error('Error sending file:', err);
        // Prevent crash if headers were already partially sent
        if (!res.headersSent) {
          res.status(500).json({ success: false, message: 'Failed to send file' });
        }
      }
    });

  } catch (error) {
    console.error('Error downloading demand letter:', error);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'Failed to download demand letter',
        error: error.message
      });
    }
  }
};

// ======================================================
// DEMAND LETTER UPDATE FUNCTIONS
// ======================================================

/**
 * Update demand letter status
 * PATCH /api/demand-letters/:id/status
 * Requires: EDIT_DEMAND_LETTER_STATUS permission
 */
export const updateDemandLetterStatus = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const { status, notes } = req.body;

    const validStatuses = ['DRAFT', 'GENERATED', 'SENT', 'ACKNOWLEDGED', 'SETTLED', 'ESCALATED'];

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }

    const demandLetter = await prisma.demandLetter.findUnique({
      where: { id },
      select: { propertyId: true }
    });

    if (!demandLetter) {
      return res.status(404).json({
        success: false,
        message: 'Demand letter not found'
      });
    }

    const propertyId = demandLetter.propertyId;

    // CHECK PERMISSION TO UPDATE STATUS
    if (userRole !== 'ADMIN') {
      const canAccess = await canAccessDemandLetter(userId, userRole, id);
      if (!canAccess) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized access to this demand letter'
        });
      }
      
      const hasEditPermission = await permissionService.hasPermission(
        userId, 
        'EDIT_DEMAND_LETTER_STATUS', 
        propertyId
      );
      
      if (!hasEditPermission && userRole !== 'MANAGER') {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to update demand letter status'
        });
      }
    }

    const updatedDemandLetter = await prisma.demandLetter.update({
      where: { id },
      data: {
        status,
        notes: notes || undefined,
        updatedAt: new Date()
      },
      include: {
        tenant: {
          select: {
            fullName: true,
            contact: true
          }
        },
        property: {
          select: {
            name: true
          }
        }
      }
    });

    res.json({
      success: true,
      message: 'Demand letter status updated successfully',
      data: updatedDemandLetter
    });

  } catch (error) {
    console.error('Error updating demand letter status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update demand letter status',
      error: error.message
    });
  }
};

// ======================================================
// DEMAND LETTER DELETE FUNCTIONS
// ======================================================

/**
 * Delete demand letter
 * DELETE /api/demand-letters/:id
 * Requires: DELETE_DEMAND_LETTER permission
 */
export const deleteDemandLetter = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const demandLetter = await prisma.demandLetter.findUnique({
      where: { id },
      select: { propertyId: true }
    });

    if (!demandLetter) {
      return res.status(404).json({
        success: false,
        message: 'Demand letter not found'
      });
    }

    const propertyId = demandLetter.propertyId;

    // CHECK PERMISSION TO DELETE
    if (userRole !== 'ADMIN') {
      const canAccess = await canAccessDemandLetter(userId, userRole, id);
      if (!canAccess) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized access to this demand letter'
        });
      }
      
      const hasDeletePermission = await permissionService.hasPermission(
        userId, 
        'DELETE_DEMAND_LETTER', 
        propertyId
      );
      
      if (!hasDeletePermission) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to delete demand letters'
        });
      }
    }

    await prisma.demandLetter.delete({
      where: { id }
    });

    res.json({
      success: true,
      message: 'Demand letter deleted successfully'
    });

  } catch (error) {
    console.error('Error deleting demand letter:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete demand letter',
      error: error.message
    });
  }
};

// ======================================================
// DEMAND LETTER SEND FUNCTION
// ======================================================

/**
 * Send demand letter to tenant
 * POST /api/demand-letters/:id/send
 * Requires: SEND_DEMAND_LETTERS permission
 */
export const sendDemandLetter = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const { email, phone, notes } = req.body;

    const demandLetter = await prisma.demandLetter.findUnique({
      where: { id },
      include: {
        tenant: true,
        property: true
      }
    });

    if (!demandLetter) {
      return res.status(404).json({
        success: false,
        message: 'Demand letter not found'
      });
    }

    const propertyId = demandLetter.propertyId;

    // CHECK PERMISSION TO SEND
    if (userRole !== 'ADMIN') {
      const canAccess = await canAccessDemandLetter(userId, userRole, id);
      if (!canAccess) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized access to this demand letter'
        });
      }
      
      const hasSendPermission = await permissionService.hasPermission(
        userId, 
        'SEND_DEMAND_LETTERS', 
        propertyId
      );
      
      if (!hasSendPermission) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to send demand letters'
        });
      }
    }

    // Here you would implement actual email/SMS sending logic
    // For now, just update the status to SENT and record delivery method

    const sentTo = [];
    if (email || demandLetter.tenant.email) {
      sentTo.push(email || demandLetter.tenant.email);
    }
    if (phone || demandLetter.tenant.contact) {
      sentTo.push(phone || demandLetter.tenant.contact);
    }

    const updatedDemandLetter = await prisma.demandLetter.update({
      where: { id },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        sentTo: sentTo.join(', '),
        notes: notes || `Demand letter sent to ${sentTo.join(', ')}`,
        updatedAt: new Date()
      },
      include: {
        tenant: {
          select: {
            fullName: true,
            contact: true,
            email: true
          }
        },
        property: {
          select: {
            name: true
          }
        }
      }
    });

    res.json({
      success: true,
      message: 'Demand letter sent successfully',
      data: updatedDemandLetter
    });

  } catch (error) {
    console.error('Error sending demand letter:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send demand letter',
      error: error.message
    });
  }
};

// ======================================================
// DEBUG FUNCTION (Remove in production)
// ======================================================

/**
 * Debug endpoint to check user permissions
 * GET /api/demand-letters/debug/user

export const debugUser = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    
    // Get user permissions
    const permissions = await permissionService.getUserPermissions(userId);
    
    // Get accessible properties
    const accessiblePropertyIds = await permissionService.getAccessiblePropertyIds(userId, userRole);
    
    res.json({
      success: true,
      user: {
        id: userId,
        role: userRole,
        name: req.user.name,
        email: req.user.email
      },
      permissions,
      accessiblePropertyCount: accessiblePropertyIds.length,
      accessiblePropertyIds: accessiblePropertyIds.slice(0, 10) // Limit for response size
    });
  } catch (error) {
    console.error('Debug error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
}; */