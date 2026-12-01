import prisma from '../lib/prisma.js';

// ======================================================
// PROVIDER ROLES (new ServiceProviderRole model, per category)
// ======================================================

// @desc    List provider roles (optionally by category)
// @route   GET /api/service-provider-teams/roles?categoryId=&includeInactive=true
// @access  Private (ADMIN, MANAGER, USER)
export const listRoles = async (req, res) => {
  try {
    const where = {};
    if (req.query.categoryId) where.categoryId = req.query.categoryId;
    if (req.query.includeInactive !== 'true') where.isActive = true;

    const roles = await prisma.serviceProviderRole.findMany({
      where,
      include: {
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { staff: true, assignments: true } }
      },
      orderBy: [{ categoryId: 'asc' }, { name: 'asc' }]
    });

    res.json({ success: true, count: roles.length, data: roles });
  } catch (error) {
    console.error('listRoles error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Create a provider role within a category
// @route   POST /api/service-provider-teams/roles
// @body    { categoryId, name, description?, isDefault? }
// @access  Private (ADMIN)
export const createRole = async (req, res) => {
  try {
    const { categoryId, name, description, isDefault } = req.body;

    if (!categoryId || !name) {
      return res.status(400).json({ message: 'categoryId and name are required' });
    }

    const category = await prisma.serviceCategory.findUnique({ where: { id: categoryId } });
    if (!category) {
      return res.status(404).json({ message: 'Category not found' });
    }

    const role = await prisma.serviceProviderRole.create({
      data: {
        categoryId,
        name,
        description: description || null,
        isDefault: isDefault === true,
      },
      include: { category: { select: { id: true, name: true, code: true } } }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A role with this name already exists in this category');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.status(201).json({ success: true, message: 'Role created successfully', data: role });
  } catch (error) {
    console.error('createRole error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Update a provider role
// @route   PATCH /api/service-provider-teams/roles/:roleId
// @access  Private (ADMIN)
export const updateRole = async (req, res) => {
  try {
    const { roleId } = req.params;
    const { name, description, isDefault, isActive } = req.body;

    const existing = await prisma.serviceProviderRole.findUnique({ where: { id: roleId } });
    if (!existing) {
      return res.status(404).json({ message: 'Role not found' });
    }

    const data = {};
    if (name !== undefined) data.name = name;
    if (description !== undefined) data.description = description || null;
    if (isDefault !== undefined) data.isDefault = isDefault === true;
    if (isActive !== undefined) data.isActive = isActive === true;

    const role = await prisma.serviceProviderRole.update({
      where: { id: roleId },
      data,
      include: { category: { select: { id: true, name: true, code: true } } }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A role with this name already exists in this category');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.json({ success: true, message: 'Role updated successfully', data: role });
  } catch (error) {
    console.error('updateRole error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Deactivate a provider role (soft delete — kept for history)
// @route   DELETE /api/service-provider-teams/roles/:roleId
// @access  Private (ADMIN)
export const deleteRole = async (req, res) => {
  try {
    const { roleId } = req.params;

    const existing = await prisma.serviceProviderRole.findUnique({
      where: { id: roleId },
      include: { _count: { select: { staff: true, assignments: true } } }
    });
    if (!existing) {
      return res.status(404).json({ message: 'Role not found' });
    }

    const role = await prisma.serviceProviderRole.update({
      where: { id: roleId },
      data: { isActive: false }
    });

    res.json({
      success: true,
      message: existing._count.staff > 0 || existing._count.assignments > 0
        ? 'Role deactivated (it is still referenced by staff or assignments)'
        : 'Role deactivated',
      data: role
    });
  } catch (error) {
    console.error('deleteRole error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    List a role's capability grants
// @route   GET /api/service-provider-teams/roles/:roleId/capabilities
// @access  Private (ADMIN, MANAGER, USER)
export const getRoleCapabilities = async (req, res) => {
  try {
    const { roleId } = req.params;

    const role = await prisma.serviceProviderRole.findUnique({ where: { id: roleId } });
    if (!role) {
      return res.status(404).json({ message: 'Role not found' });
    }

    const grants = await prisma.serviceProviderRoleCapability.findMany({
      where: { roleId },
      include: { capability: true }
    });

    res.json({ success: true, count: grants.length, data: grants.map(g => g.capability) });
  } catch (error) {
    console.error('getRoleCapabilities error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Replace a role's capability grants
// @route   PUT /api/service-provider-teams/roles/:roleId/capabilities
// @body    { capabilityIds: [ ... ] }
// @access  Private (ADMIN)
export const setRoleCapabilities = async (req, res) => {
  try {
    const { roleId } = req.params;
    const { capabilityIds } = req.body;

    if (!Array.isArray(capabilityIds)) {
      return res.status(400).json({ message: 'capabilityIds must be an array of capability IDs' });
    }

    const role = await prisma.serviceProviderRole.findUnique({ where: { id: roleId } });
    if (!role) {
      return res.status(404).json({ message: 'Role not found' });
    }

    const uniqueIds = Array.from(new Set(capabilityIds));
    if (uniqueIds.length > 0) {
      const found = await prisma.serviceCapability.count({
        where: { id: { in: uniqueIds } }
      });
      if (found !== uniqueIds.length) {
        return res.status(400).json({ message: 'One or more capabilityIds do not exist' });
      }
    }

    await prisma.$transaction([
      prisma.serviceProviderRoleCapability.deleteMany({ where: { roleId } }),
      prisma.serviceProviderRoleCapability.createMany({
        data: uniqueIds.map(capabilityId => ({ roleId, capabilityId }))
      })
    ]);

    const grants = await prisma.serviceProviderRoleCapability.findMany({
      where: { roleId },
      include: { capability: true }
    });

    res.json({ success: true, message: 'Role capabilities updated', data: grants.map(g => g.capability) });
  } catch (error) {
    console.error('setRoleCapabilities error:', error);
    res.status(400).json({ message: error.message });
  }
};

// ======================================================
// PROVIDER STAFF (new ServiceProviderStaff model)
// ======================================================

/**
 * Resolve a provider the actor may manage.
 * ADMIN: any provider.
 * MANAGER: a provider whose legacy property, an active property link,
 * or an active assignment belongs to a property they manage.
 */
const resolveProviderForActor = async (actorId, actorRole, providerId) => {
  if (actorRole === 'ADMIN') {
    return prisma.serviceProvider.findUnique({
      where: { id: providerId },
      select: { id: true, name: true, categoryId: true }
    });
  }

  if (actorRole === 'MANAGER') {
    return prisma.serviceProvider.findFirst({
      where: {
        id: providerId,
        OR: [
          { property: { managerId: actorId } },
          { propertyLinks: { some: { isActive: true, property: { managerId: actorId } } } },
          { assignments: { some: { property: { managerId: actorId } } } },
        ]
      },
      select: { id: true, name: true, categoryId: true }
    });
  }

  return null;
};

// @desc    List staff of a service provider
// @route   GET /api/service-provider-teams/:providerId/staff?includeInactive=true
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const listStaff = async (req, res) => {
  try {
    const { providerId } = req.params;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const where = { providerId };
    if (req.query.includeInactive !== 'true') where.isActive = true;

    const staff = await prisma.serviceProviderStaff.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true } },
        role: { select: { id: true, name: true, categoryId: true } },
        _count: { select: { assignments: true } }
      },
      orderBy: { hiredAt: 'desc' }
    });

    res.json({ success: true, count: staff.length, data: staff });
  } catch (error) {
    console.error('listStaff error:', error);
    res.status(400).json({ message: error.message });
  }
};

// Validate that a role may be used by this provider (category match).
const validateRoleForProvider = async (roleId, provider) => {
  const role = await prisma.serviceProviderRole.findUnique({
    where: { id: roleId },
    select: { id: true, name: true, categoryId: true, isActive: true }
  });
  if (!role || !role.isActive) {
    const err = new Error('Provider role not found or inactive');
    err.statusCode = 400;
    throw err;
  }
  if (provider.categoryId && role.categoryId !== provider.categoryId) {
    const err = new Error("The selected role does not belong to this provider's service category");
    err.statusCode = 400;
    throw err;
  }
  return role;
};

// @desc    Add (or re-activate) a staff member for a provider
// @route   POST /api/service-provider-teams/:providerId/staff
// @body    { userId, roleId, jobTitle? }
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const addStaff = async (req, res) => {
  try {
    const { providerId } = req.params;
    const { userId, roleId, jobTitle } = req.body;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    if (!userId || !roleId) {
      return res.status(400).json({ message: 'userId and roleId are required' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true }
    });
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    await validateRoleForProvider(roleId, provider);

    // Unique constraint is (providerId, userId) — upsert so re-hiring a
    // previously-ended staff member re-activates the row.
    const staff = await prisma.serviceProviderStaff.upsert({
      where: { providerId_userId: { providerId, userId } },
      update: {
        roleId,
        jobTitle: jobTitle || null,
        isActive: true,
        endedAt: null,
      },
      create: {
        providerId,
        userId,
        roleId,
        jobTitle: jobTitle || null,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        role: { select: { id: true, name: true, categoryId: true } },
      }
    });

    res.status(201).json({ success: true, message: 'Staff member added successfully', data: staff });
  } catch (error) {
    console.error('addStaff error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Update a staff member (job title, role, active state)
// @route   PATCH /api/service-provider-teams/:providerId/staff/:staffId
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const updateStaff = async (req, res) => {
  try {
    const { providerId, staffId } = req.params;
    const { jobTitle, roleId, isActive } = req.body;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const existing = await prisma.serviceProviderStaff.findFirst({
      where: { id: staffId, providerId }
    });
    if (!existing) {
      return res.status(404).json({ message: 'Staff member not found' });
    }

    const data = {};
    if (jobTitle !== undefined) data.jobTitle = jobTitle || null;
    if (isActive !== undefined) {
      data.isActive = isActive === true;
      if (!data.isActive) data.endedAt = new Date();
      if (data.isActive) data.endedAt = null;
    }
    if (roleId !== undefined) {
      if (roleId) {
        await validateRoleForProvider(roleId, provider);
        data.roleId = roleId;
      }
    }

    const staff = await prisma.serviceProviderStaff.update({
      where: { id: staffId },
      data,
      include: {
        user: { select: { id: true, name: true, email: true } },
        role: { select: { id: true, name: true, categoryId: true } },
      }
    });

    res.json({ success: true, message: 'Staff member updated successfully', data: staff });
  } catch (error) {
    console.error('updateStaff error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    End a staff member's engagement (soft delete)
// @route   DELETE /api/service-provider-teams/:providerId/staff/:staffId
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const endStaff = async (req, res) => {
  try {
    const { providerId, staffId } = req.params;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    const existing = await prisma.serviceProviderStaff.findFirst({
      where: { id: staffId, providerId }
    });
    if (!existing) {
      return res.status(404).json({ message: 'Staff member not found' });
    }

    const staff = await prisma.serviceProviderStaff.update({
      where: { id: staffId },
      data: { isActive: false, endedAt: new Date() }
    });

    res.json({ success: true, message: 'Staff member ended successfully', data: staff });
  } catch (error) {
    console.error('endStaff error:', error);
    res.status(400).json({ message: error.message });
  }
};

// ======================================================
// STAFF ↔ ASSIGNMENT SCOPING (new ServiceProviderStaffAssignment)
// ======================================================

// @desc    Assign a staff member to a rich assignment
// @route   POST /api/service-provider-teams/:providerId/staff-assignments
// @body    { staffId, assignmentId }
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const assignStaffToAssignment = async (req, res) => {
  try {
    const { providerId } = req.params;
    const { staffId, assignmentId } = req.body;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    if (!staffId || !assignmentId) {
      return res.status(400).json({ message: 'staffId and assignmentId are required' });
    }

    const staff = await prisma.serviceProviderStaff.findFirst({
      where: { id: staffId, providerId }
    });
    if (!staff) {
      return res.status(404).json({ message: 'Staff member not found for this provider' });
    }

    const assignment = await prisma.serviceProviderAssignment.findFirst({
      where: { id: assignmentId, providerId }
    });
    if (!assignment) {
      return res.status(404).json({ message: 'Assignment not found for this provider' });
    }

    const link = await prisma.serviceProviderStaffAssignment.create({
      data: { staffId, assignmentId }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('Staff member is already assigned to this assignment');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.status(201).json({ success: true, message: 'Staff member assigned to assignment', data: link });
  } catch (error) {
    console.error('assignStaffToAssignment error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Remove a staff member from a rich assignment
// @route   DELETE /api/service-provider-teams/:providerId/staff-assignments
// @body    { staffId, assignmentId }
// @access  Private (ADMIN, MANAGER scoped via resolveProviderForActor)
export const unassignStaffFromAssignment = async (req, res) => {
  try {
    const { providerId } = req.params;
    const { staffId, assignmentId } = req.body;

    const provider = await resolveProviderForActor(req.user.id, req.user.role, providerId);
    if (!provider) {
      return res.status(404).json({ message: 'Service provider not found' });
    }

    if (!staffId || !assignmentId) {
      return res.status(400).json({ message: 'staffId and assignmentId are required' });
    }

    const result = await prisma.serviceProviderStaffAssignment.deleteMany({
      where: {
        staffId,
        assignmentId,
        staff: { providerId },
        assignment: { providerId },
      }
    });

    if (result.count === 0) {
      return res.status(404).json({ message: 'Staff assignment link not found' });
    }

    res.json({ success: true, message: 'Staff member removed from assignment' });
  } catch (error) {
    console.error('unassignStaffFromAssignment error:', error);
    res.status(400).json({ message: error.message });
  }
};
