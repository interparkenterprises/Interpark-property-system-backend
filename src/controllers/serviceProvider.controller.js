import prisma from "../lib/prisma.js";
import fs from 'fs/promises';
import permissionService from "../services/permissionService.js";
import { uploadDocument, deleteDocument } from "../utils/uploadHelper.js";
import path from 'path';
import { createReadStream } from 'fs';

// ======================================================
// ACCESS HELPERS (unchanged behavior)
// ======================================================

// Helper function to check if user has access to a property
const checkPropertyAccess = async (userId, userRole, propertyId, requiredPermission = 'canView') => {
  if (userRole === 'ADMIN') {
    return true;
  }

  if (userRole === 'MANAGER') {
    const property = await prisma.property.findFirst({
      where: { id: propertyId, managerId: userId }
    });
    return !!property;
  }

  if (userRole === 'USER') {
    return await permissionService.checkPropertyAccess(userId, propertyId, requiredPermission);
  }

  return false;
};

// Helper function to check if user has write access to a service provider
const checkServiceProviderWriteAccess = async (userId, userRole, providerId = null) => {
  if (userRole === 'ADMIN') {
    return true;
  }

  if (userRole === 'MANAGER') {
    if (providerId) {
      const provider = await prisma.serviceProvider.findUnique({
        where: { id: providerId },
        include: { property: true }
      });
      if (!provider) return false;
      return provider.property.managerId === userId;
    }
    return true;
  }

  if (userRole === 'USER') {
    if (providerId) {
      const provider = await prisma.serviceProvider.findUnique({
        where: { id: providerId },
        include: { property: true }
      });
      if (!provider) return false;
      return await permissionService.checkPropertyAccess(userId, provider.propertyId, 'canEdit');
    }
    return false; // USER needs a specific property to create
  }

  return false;
};

// ======================================================
// NEW-SCHEMA HELPERS
// ======================================================

// Shared include. `category` is the new ServiceCategory relation added
// by the schema upgrade; _count surfaces the new assignments/staff
// relations without extra queries.
const providerInclude = {
  property: true,
  category: { select: { id: true, name: true, code: true, color: true, icon: true } },
  attachments: {
    where: { isActive: true },
    orderBy: { uploadedAt: 'desc' }
  },
  _count: { select: { assignments: true, staff: true } }
};

// Whitelist of writable provider fields. The four marked NEW fields are
// added by the schema upgrade (all nullable/defaulted, so omitting them
// keeps the old request bodies working).
const pickProviderWriteFields = (body = {}) => {
  const data = {};
  if (body.name !== undefined) data.name = body.name;
  if (body.contact !== undefined) data.contact = body.contact;
  if (body.contractPeriod !== undefined) data.contractPeriod = body.contractPeriod;
  if (body.serviceContract !== undefined) data.serviceContract = body.serviceContract;
  if (body.chargeAmount !== undefined) data.chargeAmount = parseFloat(body.chargeAmount);
  if (body.chargeFrequency !== undefined) data.chargeFrequency = body.chargeFrequency;
  if (body.categoryId !== undefined) data.categoryId = body.categoryId || null;      // NEW
  if (body.isActive !== undefined) data.isActive = body.isActive === true || body.isActive === 'true'; // NEW
  if (body.notes !== undefined) data.notes = body.notes;                              // NEW
  if (body.serviceRegion !== undefined) data.serviceRegion = body.serviceRegion;      // NEW
  return data;
};

// Validate an optional categoryId against the new ServiceCategory model.
const validateCategoryId = async (categoryId) => {
  if (!categoryId) return;
  const category = await prisma.serviceCategory.findUnique({
    where: { id: categoryId },
    select: { id: true, isActive: true }
  });
  if (!category || !category.isActive) {
    const err = new Error('Invalid or inactive service category');
    err.statusCode = 400;
    throw err;
  }
};

// NEW: optional list filters from the querystring
// (?categoryId=&isActive=&serviceRegion=&q=)
const buildProviderFilters = (query = {}) => {
  const where = {};
  if (query.categoryId) where.categoryId = query.categoryId;
  if (query.isActive !== undefined && query.isActive !== '') {
    where.isActive = query.isActive === 'true';
  }
  if (query.serviceRegion) {
    where.serviceRegion = { contains: query.serviceRegion, mode: 'insensitive' };
  }
  if (query.q) {
    where.OR = [
      { name: { contains: query.q, mode: 'insensitive' } },
      { email: { contains: query.q, mode: 'insensitive' } },
      { contact: { contains: query.q, mode: 'insensitive' } }
    ];
  }
  return where;
};

// Helper to get service provider with permission check
const getServiceProviderWithAccess = async (id, userId, userRole) => {
  const provider = await prisma.serviceProvider.findUnique({
    where: { id },
    include: providerInclude
  });

  if (!provider) {
    return { error: 'Service provider not found', status: 404 };
  }

  const hasAccess = await checkPropertyAccess(userId, userRole, provider.propertyId, 'canView');
  if (!hasAccess) {
    return { error: 'Access denied to this service provider', status: 403 };
  }

  return { provider };
};

// =============================================
// SERVICE PROVIDER CRUD OPERATIONS
// =============================================

// @desc    Get all service providers (NEW optional filters: categoryId, isActive, serviceRegion, q)
// @route   GET /api/service-providers
// @access  Private
export const getServiceProviders = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const filters = buildProviderFilters(req.query);

    let scopeWhere;
    if (userRole === 'ADMIN') {
      scopeWhere = {};
    } else if (userRole === 'MANAGER') {
      scopeWhere = { property: { managerId: userId } };
    } else if (userRole === 'USER') {
      const accessiblePropertyIds = await permissionService.getAccessiblePropertyIds(userId, userRole);
      if (accessiblePropertyIds.length === 0) {
        return res.json([]);
      }
      scopeWhere = { propertyId: { in: accessiblePropertyIds } };
    } else {
      return res.status(403).json({ message: 'Access denied' });
    }

    const providers = await prisma.serviceProvider.findMany({
      where: { AND: [scopeWhere, filters] },
      include: providerInclude,
      orderBy: { name: 'asc' }
    });

    res.json(providers);
  } catch (error) {
    console.error('Get service providers error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Get service providers by property
// @route   GET /api/service-providers/property/:propertyId
// @access  Private
export const getServiceProvidersByProperty = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId } = req.params;

    const hasAccess = await checkPropertyAccess(userId, userRole, propertyId, 'canView');
    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied to this property' });
    }

    const providers = await prisma.serviceProvider.findMany({
      where: { propertyId },
      include: providerInclude,
      orderBy: { name: 'asc' }
    });

    res.json(providers);
  } catch (error) {
    console.error('Get service providers by property error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get single service provider
// @route   GET /api/service-providers/:id
// @access  Private
export const getServiceProvider = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const result = await getServiceProviderWithAccess(id, userId, userRole);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }

    res.json(result.provider);
  } catch (error) {
    console.error('Get service provider error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Create service provider (NEW fields: categoryId, isActive, notes, serviceRegion)
// @route   POST /api/service-providers
// @access  Private
export const createServiceProvider = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { propertyId, email } = req.body;

    const hasWriteAccess = await checkPropertyAccess(userId, userRole, propertyId, 'canEdit');
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to create service providers for this property.' });
    }

    const data = pickProviderWriteFields(req.body);
    if (!data.name) {
      return res.status(400).json({ message: 'name is required' });
    }
    if (data.chargeAmount === undefined || Number.isNaN(data.chargeAmount)) {
      return res.status(400).json({ message: 'chargeAmount is required and must be a number' });
    }
    await validateCategoryId(data.categoryId);

    const provider = await prisma.serviceProvider.create({
      data: {
        propertyId,
        email: email ?? undefined,
        ...data
      },
      include: providerInclude
    });

    res.status(201).json(provider);
  } catch (error) {
    console.error('Create service provider error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Update service provider (NEW fields: categoryId, isActive, notes, serviceRegion)
// @route   PUT /api/service-providers/:id
// @access  Private
export const updateServiceProvider = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const existingProvider = await prisma.serviceProvider.findUnique({
      where: { id },
      include: { property: true }
    });

    if (!existingProvider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const hasWriteAccess = await checkServiceProviderWriteAccess(userId, userRole, id);
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to update this service provider.' });
    }

    const data = pickProviderWriteFields(req.body);
    await validateCategoryId(data.categoryId);

    const provider = await prisma.serviceProvider.update({
      where: { id },
      data,
      include: providerInclude
    });

    res.json(provider);
  } catch (error) {
    console.error('Update service provider error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Delete service provider
// @route   DELETE /api/service-providers/:id
// @access  Private
export const deleteServiceProvider = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const existingProvider = await prisma.serviceProvider.findUnique({
      where: { id },
      include: {
        property: true,
        attachments: true // Include attachments to delete them
      }
    });

    if (!existingProvider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const hasWriteAccess = await checkServiceProviderWriteAccess(userId, userRole, id);
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to delete this service provider.' });
    }

    // Delete all associated attachments from storage
    for (const attachment of existingProvider.attachments) {
      try {
        await deleteDocument(attachment.fileUrl);
      } catch (error) {
        console.warn(`Failed to delete attachment file: ${attachment.fileUrl}`, error);
      }
    }

    // Cascades to attachments, propertyLinks, assignments, staff and
    // activity logs (onDelete: Cascade in the upgraded schema).
    await prisma.serviceProvider.delete({
      where: { id }
    });

    res.json({
      message: 'Service provider deleted successfully',
      attachmentsDeleted: existingProvider.attachments.length
    });
  } catch (error) {
    console.error('Delete service provider error:', error);
    res.status(400).json({ message: error.message });
  }
};

// =============================================
// SERVICE PROVIDER ATTACHMENT OPERATIONS (unchanged)
// =============================================

// @desc    Get all attachments for a service provider
// @route   GET /api/service-providers/:id/attachments
// @access  Private
export const getAttachments = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;

    const result = await getServiceProviderWithAccess(id, userId, userRole);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }

    res.json({
      success: true,
      data: result.provider.attachments
    });
  } catch (error) {
    console.error('Get attachments error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Upload attachment for a service provider
// @route   POST /api/service-providers/:id/attachments
// @access  Private
export const uploadAttachment = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id } = req.params;
    const { description, category, expiryDate, version } = req.body;

    const provider = await prisma.serviceProvider.findUnique({
      where: { id },
      include: { property: true }
    });

    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const hasWriteAccess = await checkServiceProviderWriteAccess(userId, userRole, id);
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to upload attachments for this service provider.' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const fileBuffer = await fs.readFile(req.file.path);

    const fileExtension = path.extname(req.file.originalname);
    const fileName = `${Date.now()}-${Math.round(Math.random() * 1E9)}${fileExtension}`;
    const filePath = `service-providers/${id}/${fileName}`;

    const { url } = await uploadDocument(fileBuffer, filePath);

    try {
      await fs.unlink(req.file.path);
    } catch (unlinkError) {
      console.warn('Failed to delete temporary file:', unlinkError);
    }

    const attachment = await prisma.serviceProviderAttachment.create({
      data: {
        serviceProviderId: id,
        fileName: req.file.originalname,
        fileUrl: url,
        fileType: path.extname(req.file.originalname).substring(1).toUpperCase() || 'UNKNOWN',
        fileSize: req.file.size,
        description: description || null,
        category: category || null,
        expiryDate: expiryDate ? new Date(expiryDate) : null,
        version: version || null,
        uploadedById: userId,
        isActive: true
      },
      include: {
        uploadedBy: {
          select: { id: true, name: true, email: true }
        }
      }
    });

    res.status(201).json({
      success: true,
      data: attachment,
      message: 'Attachment uploaded successfully'
    });
  } catch (error) {
    console.error('Upload attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// Shared loader for single-attachment endpoints.
const getAttachmentWithContext = async (attachmentId) => {
  return prisma.serviceProviderAttachment.findUnique({
    where: { id: attachmentId },
    include: {
      serviceProvider: {
        include: { property: true }
      },
      uploadedBy: {
        select: { id: true, name: true, email: true }
      }
    }
  });
};

// @desc    Update attachment metadata
// @route   PUT /api/service-providers/attachments/:attachmentId
// @access  Private
export const updateAttachment = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { attachmentId } = req.params;
    const { description, category, expiryDate, version, isActive } = req.body;

    const attachment = await prisma.serviceProviderAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        serviceProvider: {
          include: { property: true }
        }
      }
    });

    if (!attachment) {
      return res.status(404).json({ message: 'Attachment not found' });
    }

    const hasWriteAccess = await checkServiceProviderWriteAccess(userId, userRole, attachment.serviceProviderId);
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to update this attachment.' });
    }

    const updatedAttachment = await prisma.serviceProviderAttachment.update({
      where: { id: attachmentId },
      data: {
        description: description !== undefined ? description : attachment.description,
        category: category !== undefined ? category : attachment.category,
        expiryDate: expiryDate ? new Date(expiryDate) : attachment.expiryDate,
        version: version !== undefined ? version : attachment.version,
        isActive: isActive !== undefined ? isActive : attachment.isActive
      },
      include: {
        uploadedBy: {
          select: { id: true, name: true, email: true }
        },
        serviceProvider: {
          select: { id: true, name: true, propertyId: true }
        }
      }
    });

    res.json({
      success: true,
      data: updatedAttachment,
      message: 'Attachment updated successfully'
    });
  } catch (error) {
    console.error('Update attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete attachment
// @route   DELETE /api/service-providers/attachments/:attachmentId
// @access  Private
export const deleteAttachment = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { attachmentId } = req.params;

    const attachment = await prisma.serviceProviderAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        serviceProvider: {
          include: { property: true }
        }
      }
    });

    if (!attachment) {
      return res.status(404).json({ message: 'Attachment not found' });
    }

    const hasWriteAccess = await checkServiceProviderWriteAccess(userId, userRole, attachment.serviceProviderId);
    if (!hasWriteAccess) {
      return res.status(403).json({ message: 'Access denied. You do not have permission to delete this attachment.' });
    }

    try {
      await deleteDocument(attachment.fileUrl);
    } catch (error) {
      console.warn(`Failed to delete file from storage: ${attachment.fileUrl}`, error);
    }

    await prisma.serviceProviderAttachment.delete({
      where: { id: attachmentId }
    });

    res.json({
      success: true,
      message: 'Attachment deleted successfully'
    });
  } catch (error) {
    console.error('Delete attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get single attachment details
// @route   GET /api/service-providers/attachments/:attachmentId
// @access  Private
export const getAttachment = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { attachmentId } = req.params;

    const attachment = await getAttachmentWithContext(attachmentId);

    if (!attachment) {
      return res.status(404).json({ message: 'Attachment not found' });
    }

    const hasAccess = await checkPropertyAccess(userId, userRole, attachment.serviceProvider.propertyId, 'canView');
    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied to this attachment' });
    }

    res.json({
      success: true,
      data: attachment
    });
  } catch (error) {
    console.error('Get attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get attachments by category
// @route   GET /api/service-providers/:id/attachments/category/:category
// @access  Private
export const getAttachmentsByCategory = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { id, category } = req.params;

    const result = await getServiceProviderWithAccess(id, userId, userRole);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }

    const attachments = result.provider.attachments.filter(
      att => att.category === category
    );

    res.json({
      success: true,
      data: attachments
    });
  } catch (error) {
    console.error('Get attachments by category error:', error);
    res.status(400).json({ message: error.message });
  }
};

// Shared streaming logic for preview (inline) and download (attachment).
const streamAttachmentFile = async (req, res, disposition) => {
  const { attachmentId } = req.params;

  const attachment = await prisma.serviceProviderAttachment.findUnique({
    where: { id: attachmentId },
    include: {
      serviceProvider: {
        include: { property: true }
      }
    }
  });

  if (!attachment) {
    return res.status(404).json({ message: 'Attachment not found' });
  }

  const hasAccess = await checkPropertyAccess(req.user.id, req.user.role, attachment.serviceProvider.propertyId, 'canView');
  if (!hasAccess) {
    return res.status(403).json({ message: 'Access denied to this attachment' });
  }

  const filePath = attachment.fileUrl.replace(/^.*\/uploads\//, '');
  const uploadDir = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
  const fullPath = path.join(uploadDir, filePath);

  try {
    await fs.access(fullPath);
  } catch (error) {
    return res.status(404).json({ message: 'File not found on server' });
  }

  const stats = await fs.stat(fullPath);
  const contentType = getContentType(path.extname(fullPath).toLowerCase());

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', stats.size);
  res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(attachment.fileName)}"`);

  if (disposition === 'inline') {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  } else {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }

  createReadStream(fullPath).pipe(res);
};

// @desc    Preview an attachment (serve file inline)
// @route   GET /api/service-providers/attachments/:attachmentId/preview
// @access  Private
export const previewAttachment = async (req, res) => {
  try {
    await streamAttachmentFile(req, res, 'inline');
  } catch (error) {
    console.error('Preview attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Download an attachment
// @route   GET /api/service-providers/attachments/:attachmentId/download
// @access  Private
export const downloadAttachment = async (req, res) => {
  try {
    await streamAttachmentFile(req, res, 'attachment');
  } catch (error) {
    console.error('Download attachment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Get attachment download URL (for frontend use)
// @route   GET /api/service-providers/attachments/:attachmentId/url
// @access  Private
export const getAttachmentUrl = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { attachmentId } = req.params;

    const attachment = await getAttachmentWithContext(attachmentId);

    if (!attachment) {
      return res.status(404).json({ message: 'Attachment not found' });
    }

    const hasAccess = await checkPropertyAccess(userId, userRole, attachment.serviceProvider.propertyId, 'canView');
    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied to this attachment' });
    }

    const baseUrl = process.env.BASE_URL || 'http://localhost:5000';
    const downloadUrl = `${baseUrl}/api/service-providers/attachments/${attachmentId}/download`;
    const previewUrl = `${baseUrl}/api/service-providers/attachments/${attachmentId}/preview`;

    res.json({
      success: true,
      data: {
        id: attachment.id,
        fileName: attachment.fileName,
        fileUrl: attachment.fileUrl,
        downloadUrl: downloadUrl,
        previewUrl: previewUrl,
        fileType: attachment.fileType,
        fileSize: attachment.fileSize,
        isActive: attachment.isActive
      }
    });
  } catch (error) {
    console.error('Get attachment URL error:', error);
    res.status(400).json({ message: error.message });
  }
};

// Helper function to get content type based on file extension
const getContentType = (extension) => {
  const contentTypes = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.tiff': 'image/tiff',
    '.ico': 'image/x-icon',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.xml': 'application/xml',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.rar': 'application/x-rar-compressed',
    '.7z': 'application/x-7z-compressed',
    '.mp4': 'video/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav'
  };
  return contentTypes[extension] || 'application/octet-stream';
};
