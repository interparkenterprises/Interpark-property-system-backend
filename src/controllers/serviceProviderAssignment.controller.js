import prisma from '../lib/prisma.js';

// ======================================================
// CONSTANTS (from the upgraded schema enums)
// ======================================================

const JURISDICTION_TYPES = ['PROPERTY', 'BUILDING', 'FLOOR', 'UNIT', 'COMMON_AREA', 'OPERATIONAL_ZONE'];
const ASSIGNMENT_STATUSES = ['ACTIVE', 'SUSPENDED', 'ENDED', 'CANCELLED'];
const CHARGE_FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUAL'];

// ======================================================
// HELPERS
// ======================================================

/**
 * Verify the actor has permission to manage service-provider
 * assignments for the given property.
 *
 * ADMIN: any property.
 * MANAGER: only properties where managerId === userId.
 * Everyone else: denied.
 *
 * Returns the property (so callers can reuse `property.id`), or
 * null on deny. Callers must turn a null return into a 403 (or
 * 404 when the property itself doesn't exist — see handlers).
 */
const resolvePropertyForActor = async (actorId, actorRole, propertyId) => {
  if (actorRole === 'ADMIN') {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { id: true, name: true, managerId: true }
    });
    return property; // null if property doesn't exist
  }

  if (actorRole === 'MANAGER') {
    const property = await prisma.property.findFirst({
      where: { id: propertyId, managerId: actorId },
      select: { id: true, name: true, managerId: true }
    });
    return property; // null if not found OR not owned by this manager
  }

  return null; // roles other than ADMIN/MANAGER are not allowed
};

/**
 * Load a provider row for the purposes of the assignment endpoints.
 * categoryId is needed to validate ServiceProviderRole compatibility.
 */
const loadProvider = async (providerId) => {
  return prisma.serviceProvider.findUnique({
    where: { id: providerId },
    select: { id: true, name: true, email: true, propertyId: true, categoryId: true }
  });
};

// Best-effort cache invalidation for the provider's portal user.
// ServiceProviderProperty / assignment changes are not tracked by the
// RBAC invalidation hooks, so we flush the specific user's cache.
const invalidateProviderScopeCache = async (providerId) => {
  try {
    const providerUser = await prisma.user.findFirst({
      where: { serviceProviderProfileId: providerId },
      select: { id: true }
    });
    if (providerUser) {
      const permissionService = (await import('../services/permissionService.js')).default;
      await permissionService.invalidateUserCache(providerUser.id);
    }
  } catch (cacheErr) {
    console.warn('invalidateProviderScopeCache failed:', cacheErr.message);
  }
};

// Shape returned by the legacy property-link endpoints. Keep it stable
// so the frontend can rely on the same keys whether the caller just did
// a GET, a POST, or a DELETE.
const serializeAssignment = (link, provider) => ({
  assignmentId: link.id,
  isActive: link.isActive,
  assignedAt: link.assignedAt,
  assignedById: link.assignedById,
  propertyId: link.propertyId,
  provider: provider
    ? {
        id: provider.id,
        name: provider.name,
        primaryPropertyId: provider.propertyId,
      }
    : null,
});

// Shape returned by the new rich-assignment endpoints.
const serializeRichAssignment = (a) => ({
  id: a.id,
  providerId: a.providerId,
  propertyId: a.propertyId,
  unitId: a.unitId,
  jurisdictionType: a.jurisdictionType,
  zoneLabel: a.zoneLabel,
  roleId: a.roleId,
  role: a.role ? { id: a.role.id, name: a.role.name } : null,
  status: a.status,
  startDate: a.startDate,
  endDate: a.endDate,
  notes: a.notes,
  chargeAmountOverride: a.chargeAmountOverride,
  chargeFrequencyOverride: a.chargeFrequencyOverride,
  assignedById: a.assignedById,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
  provider: a.provider
    ? { id: a.provider.id, name: a.provider.name, email: a.provider.email, contact: a.provider.contact }
    : undefined,
  property: a.property
    ? { id: a.property.id, name: a.property.name, address: a.property.address }
    : undefined,
  unit: a.unit
    ? { id: a.unit.id, unitNo: a.unit.unitNo, type: a.unit.type, floor: a.unit.floor }
    : undefined,
});

// Validate per-assignment fields shared by create and update.
const validateAssignmentBody = async (body, provider, propertyId) => {
  const data = {};

  if (body.jurisdictionType !== undefined) {
    if (!JURISDICTION_TYPES.includes(body.jurisdictionType)) {
      const err = new Error(`jurisdictionType must be one of: ${JURISDICTION_TYPES.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }
    data.jurisdictionType = body.jurisdictionType;
  }

  if (body.unitId !== undefined) {
    data.unitId = body.unitId || null;
  }

  // A UNIT jurisdiction requires a unit, and the unit must belong to
  // the property being assigned.
  const effectiveUnitId = data.unitId;
  const effectiveJurisdiction = data.jurisdictionType;
  if (
    (effectiveJurisdiction === 'UNIT' || effectiveUnitId) &&
    effectiveUnitId
  ) {
    const unit = await prisma.unit.findFirst({
      where: { id: effectiveUnitId, propertyId },
      select: { id: true }
    });
    if (!unit) {
      const err = new Error('Unit not found on this property');
      err.statusCode = 400;
      throw err;
    }
  }

  if (body.roleId !== undefined) {
    data.roleId = body.roleId || null;
  }
  if (data.roleId) {
    const role = await prisma.serviceProviderRole.findUnique({
      where: { id: data.roleId },
      select: { id: true, name: true, categoryId: true, isActive: true }
    });
    if (!role || !role.isActive) {
      const err = new Error('Provider role not found or inactive');
      err.statusCode = 400;
      throw err;
    }
    // Roles are category-scoped; the role must match the provider's category.
    if (provider.categoryId && role.categoryId !== provider.categoryId) {
      const err = new Error("The selected role does not belong to this provider's service category");
      err.statusCode = 400;
      throw err;
    }
  }

  if (body.zoneLabel !== undefined) data.zoneLabel = body.zoneLabel || null;
  if (body.notes !== undefined) data.notes = body.notes || null;

  if (body.chargeAmountOverride !== undefined) {
    data.chargeAmountOverride = body.chargeAmountOverride === null
      ? null
      : parseFloat(body.chargeAmountOverride);
    if (data.chargeAmountOverride !== null && Number.isNaN(data.chargeAmountOverride)) {
      const err = new Error('chargeAmountOverride must be a number');
      err.statusCode = 400;
      throw err;
    }
  }

  if (body.chargeFrequencyOverride !== undefined) {
    if (body.chargeFrequencyOverride === null) {
      data.chargeFrequencyOverride = null;
    } else if (!CHARGE_FREQUENCIES.includes(body.chargeFrequencyOverride)) {
      const err = new Error(`chargeFrequencyOverride must be one of: ${CHARGE_FREQUENCIES.join(', ')}`);
      err.statusCode = 400;
      throw err;
    } else {
      data.chargeFrequencyOverride = body.chargeFrequencyOverride;
    }
  }

  if (body.startDate !== undefined) {
    data.startDate = body.startDate ? new Date(body.startDate) : undefined;
    if (data.startDate && Number.isNaN(data.startDate.getTime())) {
      const err = new Error('startDate is not a valid date');
      err.statusCode = 400;
      throw err;
    }
  }

  if (body.endDate !== undefined) {
    data.endDate = body.endDate ? new Date(body.endDate) : null;
    if (data.endDate && Number.isNaN(data.endDate.getTime())) {
      const err = new Error('endDate is not a valid date');
      err.statusCode = 400;
      throw err;
    }
  }

  return data;
};

// ======================================================
// LEGACY PROPERTY-LINK ENDPOINTS (ServiceProviderProperty)
// These rows drive the provider portal scope (portalScopeMiddleware)
// and permissionService, so they are kept as the coarse link while the
// rich assignment model below carries the operational detail.
// ======================================================

// @desc    List service providers currently assigned to a property
// @route   GET /api/properties/:propertyId/service-providers
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const listAssignments = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;

    if (actorRole !== 'ADMIN' && actorRole !== 'MANAGER') {
      return res.status(403).json({
        message: 'Only ADMIN or MANAGER can list service-provider assignments'
      });
    }

    const { propertyId } = req.params;

    const property = await resolvePropertyForActor(actorId, actorRole, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const [activeLinks, inactiveLinks] = await Promise.all([
      prisma.serviceProviderProperty.findMany({
        where: { propertyId, isActive: true },
        include: {
          serviceProvider: {
            select: { id: true, name: true, propertyId: true }
          }
        },
        orderBy: { assignedAt: 'desc' }
      }),
      prisma.serviceProviderProperty.findMany({
        where: { propertyId, isActive: false },
        include: {
          serviceProvider: {
            select: { id: true, name: true, propertyId: true }
          }
        },
        orderBy: { assignedAt: 'desc' }
      })
    ]);

    res.json({
      success: true,
      property: { id: property.id, name: property.name },
      active: activeLinks.map(l => serializeAssignment(l, l.serviceProvider)),
      inactive: inactiveLinks.map(l => serializeAssignment(l, l.serviceProvider)),
    });
  } catch (error) {
    console.error('listAssignments error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Assign a service provider to a property (coarse link)
// @route   POST /api/properties/:propertyId/service-providers/:providerId/assign
// @access  Private (ADMIN, MANAGER scoped to owned property)
//
// Idempotent:
//   - If no row exists, creates an active row.
//   - If a row exists and is already active, returns it unchanged (200).
//   - If a row exists but is inactive, re-activates it (200).
export const assignProvider = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;

    if (actorRole !== 'ADMIN' && actorRole !== 'MANAGER') {
      return res.status(403).json({
        message: 'Only ADMIN or MANAGER can assign service providers'
      });
    }

    const { propertyId, providerId } = req.params;

    const property = await resolvePropertyForActor(actorId, actorRole, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const provider = await loadProvider(providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const existing = await prisma.serviceProviderProperty.findUnique({
      where: {
        serviceProviderId_propertyId: {
          serviceProviderId: providerId,
          propertyId,
        }
      }
    });

    let link;
    if (!existing) {
      link = await prisma.serviceProviderProperty.create({
        data: {
          serviceProviderId: providerId,
          propertyId,
          isActive: true,
          assignedById: actorId,
        }
      });
    } else if (!existing.isActive) {
      link = await prisma.serviceProviderProperty.update({
        where: { id: existing.id },
        data: {
          isActive: true,
          assignedAt: new Date(),
          assignedById: actorId,
        }
      });
    } else {
      link = existing;
    }

    await invalidateProviderScopeCache(providerId);

    res.status(200).json({
      success: true,
      message: existing?.isActive
        ? 'Service provider is already assigned to this property'
        : 'Service provider assigned successfully',
      assignment: serializeAssignment(link, provider),
    });
  } catch (error) {
    console.error('assignProvider error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Unassign a service provider from a property (soft delete)
// @route   DELETE /api/properties/:propertyId/service-providers/:providerId/unassign
// @access  Private (ADMIN, MANAGER scoped to owned property)
//
// Idempotent:
//   - If no assignment exists, returns 200 with `assignment: null`.
//   - If an active assignment exists, soft-deletes it (isActive=false).
//   - If an inactive assignment exists, returns it unchanged.
export const unassignProvider = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;

    if (actorRole !== 'ADMIN' && actorRole !== 'MANAGER') {
      return res.status(403).json({
        message: 'Only ADMIN or MANAGER can unassign service providers'
      });
    }

    const { propertyId, providerId } = req.params;

    const property = await resolvePropertyForActor(actorId, actorRole, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const provider = await loadProvider(providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const existing = await prisma.serviceProviderProperty.findUnique({
      where: {
        serviceProviderId_propertyId: {
          serviceProviderId: providerId,
          propertyId,
        }
      }
    });

    if (!existing) {
      return res.status(200).json({
        success: true,
        message: 'Service provider was not assigned to this property',
        assignment: null,
      });
    }

    if (!existing.isActive) {
      return res.status(200).json({
        success: true,
        message: 'Service provider is already unassigned from this property',
        assignment: serializeAssignment(existing, provider),
      });
    }

    const link = await prisma.serviceProviderProperty.update({
      where: { id: existing.id },
      data: { isActive: false }
    });

    await invalidateProviderScopeCache(providerId);

    res.status(200).json({
      success: true,
      message: 'Service provider unassigned successfully',
      assignment: serializeAssignment(link, provider),
    });
  } catch (error) {
    console.error('unassignProvider error:', error);
    res.status(400).json({ message: error.message });
  }
};

// ======================================================
// RICH ASSIGNMENTS (new ServiceProviderAssignment model)
// ======================================================

// @desc    List rich assignments for a property
// @route   GET /api/properties/:propertyId/service-providers/assignments
// @query   ?status=ACTIVE&jurisdictionType=UNIT&providerId=...
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const listPropertyAssignments = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;
    const { propertyId } = req.params;

    const property = await resolvePropertyForActor(actorId, actorRole, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const where = { propertyId };
    const { status, jurisdictionType, providerId } = req.query;

    if (status) {
      if (!ASSIGNMENT_STATUSES.includes(status)) {
        return res.status(400).json({ message: `status must be one of: ${ASSIGNMENT_STATUSES.join(', ')}` });
      }
      where.status = status;
    }
    if (jurisdictionType) {
      if (!JURISDICTION_TYPES.includes(jurisdictionType)) {
        return res.status(400).json({ message: `jurisdictionType must be one of: ${JURISDICTION_TYPES.join(', ')}` });
      }
      where.jurisdictionType = jurisdictionType;
    }
    if (providerId) where.providerId = providerId;

    const assignments = await prisma.serviceProviderAssignment.findMany({
      where,
      include: {
        provider: { select: { id: true, name: true, email: true, contact: true } },
        unit: { select: { id: true, unitNo: true, type: true, floor: true } },
        role: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({
      success: true,
      property: { id: property.id, name: property.name },
      count: assignments.length,
      data: assignments.map(serializeRichAssignment),
    });
  } catch (error) {
    console.error('listPropertyAssignments error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Create a rich assignment (jurisdiction, role, lifecycle, per-area pricing)
// @route   POST /api/properties/:propertyId/service-providers/assignments
// @body    { providerId, jurisdictionType?, unitId?, zoneLabel?, roleId?,
//            startDate?, endDate?, notes?, chargeAmountOverride?, chargeFrequencyOverride? }
// @access  Private (ADMIN, MANAGER scoped to owned property)
//
// Creating an assignment also ensures the coarse ServiceProviderProperty
// link exists and is active, so the provider's portal scope and
// permissionService-derived access stay in sync without touching them.
export const createAssignment = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;
    const { propertyId } = req.params;
    const { providerId } = req.body;

    if (!providerId) {
      return res.status(400).json({ message: 'providerId is required' });
    }

    const property = await resolvePropertyForActor(actorId, actorRole, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const provider = await loadProvider(providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const data = await validateAssignmentBody(req.body, provider, propertyId);

    const assignment = await prisma.serviceProviderAssignment.create({
      data: {
        providerId,
        propertyId,
        jurisdictionType: data.jurisdictionType || 'PROPERTY',
        unitId: data.unitId || null,
        zoneLabel: data.zoneLabel || null,
        roleId: data.roleId || null,
        status: 'ACTIVE',
        startDate: data.startDate || new Date(),
        endDate: data.endDate || null,
        notes: data.notes || null,
        chargeAmountOverride: data.chargeAmountOverride !== undefined ? data.chargeAmountOverride : null,
        chargeFrequencyOverride: data.chargeFrequencyOverride !== undefined ? data.chargeFrequencyOverride : null,
        assignedById: actorId,
      },
      include: {
        provider: { select: { id: true, name: true, email: true, contact: true } },
        unit: { select: { id: true, unitNo: true, type: true, floor: true } },
        role: { select: { id: true, name: true } },
      }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('An identical assignment already exists for this scope and start date');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    // Keep the coarse link (portal scope) in sync — idempotent upsert.
    await prisma.serviceProviderProperty.upsert({
      where: {
        serviceProviderId_propertyId: {
          serviceProviderId: providerId,
          propertyId,
        }
      },
      update: { isActive: true },
      create: {
        serviceProviderId: providerId,
        propertyId,
        isActive: true,
        assignedById: actorId,
      }
    });
    await invalidateProviderScopeCache(providerId);

    res.status(201).json({
      success: true,
      message: 'Assignment created successfully',
      assignment: serializeRichAssignment(assignment),
    });
  } catch (error) {
    console.error('createAssignment error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// Shared loader that also enforces property scope for single-assignment ops.
const loadAssignmentForActor = async (actorId, actorRole, assignmentId) => {
  const assignment = await prisma.serviceProviderAssignment.findUnique({
    where: { id: assignmentId },
    include: {
      provider: { select: { id: true, name: true, email: true, contact: true, categoryId: true } },
      unit: { select: { id: true, unitNo: true, type: true, floor: true } },
      role: { select: { id: true, name: true } },
    }
  });
  if (!assignment) return { error: 'Assignment not found', status: 404 };

  const property = await resolvePropertyForActor(actorId, actorRole, assignment.propertyId);
  if (!property) return { error: 'Property not found', status: 404 };

  return { assignment, property };
};

// @desc    Get a single rich assignment
// @route   GET /api/properties/:propertyId/service-providers/assignments/:assignmentId
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const getAssignment = async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const result = await loadAssignmentForActor(req.user.id, req.user.role, assignmentId);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }
    res.json({
      success: true,
      assignment: serializeRichAssignment(result.assignment),
    });
  } catch (error) {
    console.error('getAssignment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Update a rich assignment (status, lifecycle, pricing, jurisdiction)
// @route   PATCH /api/properties/:propertyId/service-providers/assignments/:assignmentId
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const updateAssignment = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;
    const { assignmentId } = req.params;

    const result = await loadAssignmentForActor(actorId, actorRole, assignmentId);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }
    const { assignment } = result;

    if (req.body.status !== undefined) {
      if (!ASSIGNMENT_STATUSES.includes(req.body.status)) {
        return res.status(400).json({ message: `status must be one of: ${ASSIGNMENT_STATUSES.join(', ')}` });
      }
    }

    const data = await validateAssignmentBody(req.body, assignment.provider, assignment.propertyId);
    if (req.body.status !== undefined) data.status = req.body.status;

    const updated = await prisma.serviceProviderAssignment.update({
      where: { id: assignmentId },
      data,
      include: {
        provider: { select: { id: true, name: true, email: true, contact: true } },
        unit: { select: { id: true, unitNo: true, type: true, floor: true } },
        role: { select: { id: true, name: true } },
      }
    });

    res.json({
      success: true,
      message: 'Assignment updated successfully',
      assignment: serializeRichAssignment(updated),
    });
  } catch (error) {
    console.error('updateAssignment error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    End a rich assignment (status ENDED + endDate now). Idempotent.
// @route   DELETE /api/properties/:propertyId/service-providers/assignments/:assignmentId
// @access  Private (ADMIN, MANAGER scoped to owned property)
//
// The coarse ServiceProviderProperty link is intentionally left active —
// the provider may still serve the property through other assignments or
// a deliberate legacy link. Use the legacy unassign endpoint to remove
// portal scope entirely.
export const endAssignment = async (req, res) => {
  try {
    const actorId = req.user.id;
    const actorRole = req.user.role;
    const { assignmentId } = req.params;

    const result = await loadAssignmentForActor(actorId, actorRole, assignmentId);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }
    const { assignment } = result;

    if (assignment.status === 'ENDED') {
      return res.status(200).json({
        success: true,
        message: 'Assignment is already ended',
        assignment: serializeRichAssignment(assignment),
      });
    }

    const now = new Date();
    const updated = await prisma.serviceProviderAssignment.update({
      where: { id: assignmentId },
      data: {
        status: 'ENDED',
        endDate: assignment.endDate && assignment.endDate < now ? assignment.endDate : now,
      },
      include: {
        provider: { select: { id: true, name: true, email: true, contact: true } },
        unit: { select: { id: true, unitNo: true, type: true, floor: true } },
        role: { select: { id: true, name: true } },
      }
    });

    res.json({
      success: true,
      message: 'Assignment ended successfully',
      assignment: serializeRichAssignment(updated),
    });
  } catch (error) {
    console.error('endAssignment error:', error);
    res.status(400).json({ message: error.message });
  }
};

// ======================================================
// NAMED JURISDICTIONS (new ServiceJurisdiction model)
// ======================================================

// @desc    List reusable named jurisdictions for a property
// @route   GET /api/properties/:propertyId/service-providers/jurisdictions
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const listJurisdictions = async (req, res) => {
  try {
    const { propertyId } = req.params;
    const property = await resolvePropertyForActor(req.user.id, req.user.role, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const where = { propertyId };
    if (req.query.includeInactive !== 'true') where.isActive = true;

    const jurisdictions = await prisma.serviceJurisdiction.findMany({
      where,
      orderBy: { name: 'asc' }
    });

    res.json({
      success: true,
      count: jurisdictions.length,
      data: jurisdictions,
    });
  } catch (error) {
    console.error('listJurisdictions error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Create a named jurisdiction ("Block A", "Main Gate", "Floor 3")
// @route   POST /api/properties/:propertyId/service-providers/jurisdictions
// @body    { name, type, description? }
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const createJurisdiction = async (req, res) => {
  try {
    const { propertyId } = req.params;
    const property = await resolvePropertyForActor(req.user.id, req.user.role, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const { name, type, description } = req.body;
    if (!name) {
      return res.status(400).json({ message: 'name is required' });
    }
    if (type && !JURISDICTION_TYPES.includes(type)) {
      return res.status(400).json({ message: `type must be one of: ${JURISDICTION_TYPES.join(', ')}` });
    }

    const jurisdiction = await prisma.serviceJurisdiction.create({
      data: {
        propertyId,
        name,
        type: type || 'OPERATIONAL_ZONE',
        description: description || null,
      }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A jurisdiction with this name already exists on this property');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.status(201).json({
      success: true,
      message: 'Jurisdiction created successfully',
      data: jurisdiction,
    });
  } catch (error) {
    console.error('createJurisdiction error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Update a named jurisdiction (isActive toggle, description)
// @route   PATCH /api/properties/:propertyId/service-providers/jurisdictions/:jurisdictionId
// @access  Private (ADMIN, MANAGER scoped to owned property)
export const updateJurisdiction = async (req, res) => {
  try {
    const { propertyId, jurisdictionId } = req.params;
    const property = await resolvePropertyForActor(req.user.id, req.user.role, propertyId);
    if (!property) {
      return res.status(404).json({ message: 'Property not found' });
    }

    const existing = await prisma.serviceJurisdiction.findFirst({
      where: { id: jurisdictionId, propertyId }
    });
    if (!existing) {
      return res.status(404).json({ message: 'Jurisdiction not found' });
    }

    const { isActive, description, name } = req.body;
    const data = {};
    if (isActive !== undefined) data.isActive = isActive === true;
    if (description !== undefined) data.description = description || null;
    if (name !== undefined) {
      if (!name) return res.status(400).json({ message: 'name cannot be empty' });
      data.name = name;
    }

    const updated = await prisma.serviceJurisdiction.update({
      where: { id: jurisdictionId },
      data,
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A jurisdiction with this name already exists on this property');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.json({
      success: true,
      message: 'Jurisdiction updated successfully',
      data: updated,
    });
  } catch (error) {
    console.error('updateJurisdiction error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};
