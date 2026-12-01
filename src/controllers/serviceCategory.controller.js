import prisma from '../lib/prisma.js';

// ======================================================
// SERVICE CATEGORY CRUD (admin-managed catalog)
// Backs the new ServiceCategory model that ServiceProvider.categoryId
// now references.
// ======================================================

// @desc    List service categories (dropdowns / filters)
// @route   GET /api/service-categories?includeInactive=true
// @access  Private (ADMIN, MANAGER, USER)
export const listCategories = async (req, res) => {
  try {
    const where = {};
    if (req.query.includeInactive !== 'true') where.isActive = true;

    const categories = await prisma.serviceCategory.findMany({
      where,
      select: {
        id: true, name: true, code: true, description: true,
        color: true, icon: true, isSystem: true, isActive: true,
        createdAt: true, updatedAt: true,
        _count: { select: { providers: true, roles: true, defaultCapabilities: true } }
      },
      orderBy: { name: 'asc' }
    });

    res.json({ success: true, count: categories.length, data: categories });
  } catch (error) {
    console.error('listCategories error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Create a service category
// @route   POST /api/service-categories
// @body    { name, code, description?, color?, icon? }
// @access  Private (ADMIN)
export const createCategory = async (req, res) => {
  try {
    const { name, code, description, color, icon } = req.body;

    if (!name || !code) {
      return res.status(400).json({ message: 'name and code are required' });
    }

    const category = await prisma.serviceCategory.create({
      data: {
        name,
        code: String(code).toUpperCase(),
        description: description || null,
        color: color || null,
        icon: icon || null,
      }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A category with this name or code already exists');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.status(201).json({ success: true, message: 'Category created successfully', data: category });
  } catch (error) {
    console.error('createCategory error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Update a service category (display fields + isActive; code is immutable)
// @route   PATCH /api/service-categories/:id
// @access  Private (ADMIN)
export const updateCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, color, icon, isActive } = req.body;

    const existing = await prisma.serviceCategory.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ message: 'Category not found' });
    }

    const data = {};
    if (name !== undefined) data.name = name;
    if (description !== undefined) data.description = description || null;
    if (color !== undefined) data.color = color || null;
    if (icon !== undefined) data.icon = icon || null;
    if (isActive !== undefined) data.isActive = isActive === true;

    const category = await prisma.serviceCategory.update({ where: { id }, data }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('A category with this name already exists');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.json({ success: true, message: 'Category updated successfully', data: category });
  } catch (error) {
    console.error('updateCategory error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Delete a service category (blocked while providers reference it)
// @route   DELETE /api/service-categories/:id
// @access  Private (ADMIN)
export const deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.serviceCategory.findUnique({
      where: { id },
      include: { _count: { select: { providers: true, roles: true } } }
    });
    if (!existing) {
      return res.status(404).json({ message: 'Category not found' });
    }

    if (existing._count.providers > 0 || existing._count.roles > 0) {
      return res.status(409).json({
        message: 'Category is in use by providers or roles. Deactivate it instead (isActive=false).',
        providers: existing._count.providers,
        roles: existing._count.roles
      });
    }

    await prisma.serviceCategory.delete({ where: { id } });

    res.json({ success: true, message: 'Category deleted successfully' });
  } catch (error) {
    console.error('deleteCategory error:', error);
    res.status(400).json({ message: error.message });
  }
};

// ======================================================
// CAPABILITY CATALOG (new ServiceCapability model)
// ======================================================

// @desc    List all capabilities in the catalog
// @route   GET /api/service-categories/capabilities
// @access  Private (ADMIN, MANAGER, USER)
export const listCapabilities = async (req, res) => {
  try {
    const capabilities = await prisma.serviceCapability.findMany({
      orderBy: [{ category: 'asc' }, { name: 'asc' }]
    });

    res.json({ success: true, count: capabilities.length, data: capabilities });
  } catch (error) {
    console.error('listCapabilities error:', error);
    res.status(400).json({ message: error.message });
  }
};

// @desc    Grant a default capability to a category
// @route   POST /api/service-categories/:id/capabilities
// @body    { capabilityId }
// @access  Private (ADMIN)
export const addCategoryCapability = async (req, res) => {
  try {
    const { id } = req.params;
    const { capabilityId } = req.body;

    if (!capabilityId) {
      return res.status(400).json({ message: 'capabilityId is required' });
    }

    const category = await prisma.serviceCategory.findUnique({ where: { id } });
    if (!category) {
      return res.status(404).json({ message: 'Category not found' });
    }

    const capability = await prisma.serviceCapability.findUnique({ where: { id: capabilityId } });
    if (!capability) {
      return res.status(404).json({ message: 'Capability not found' });
    }

    const grant = await prisma.serviceCategoryCapability.create({
      data: { categoryId: id, capabilityId }
    }).catch((err) => {
      if (err.code === 'P2002') {
        const conflict = new Error('Capability is already granted to this category');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    });

    res.status(201).json({ success: true, message: 'Capability granted to category', data: grant });
  } catch (error) {
    console.error('addCategoryCapability error:', error);
    res.status(error.statusCode || 400).json({ message: error.message });
  }
};

// @desc    Revoke a default capability from a category
// @route   DELETE /api/service-categories/:id/capabilities/:capabilityId
// @access  Private (ADMIN)
export const removeCategoryCapability = async (req, res) => {
  try {
    const { id, capabilityId } = req.params;

    const result = await prisma.serviceCategoryCapability.deleteMany({
      where: { categoryId: id, capabilityId }
    });

    if (result.count === 0) {
      return res.status(404).json({ message: 'Grant not found' });
    }

    res.json({ success: true, message: 'Capability revoked from category' });
  } catch (error) {
    console.error('removeCategoryCapability error:', error);
    res.status(400).json({ message: error.message });
  }
};
