import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { authorize } from '../middleware/roleMiddleware.js';
import {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  listCapabilities,
  addCategoryCapability,
  removeCategoryCapability,
} from '../controllers/serviceCategory.controller.js';

const router = express.Router();

// Mounted at /api/service-categories (see app.js).

router.use(protect);

// Read access for all staff roles (needed for dropdowns and filters).
router.get('/', authorize('ADMIN', 'MANAGER', 'USER'), listCategories);
router.get('/capabilities', authorize('ADMIN', 'MANAGER', 'USER'), listCapabilities);

// Catalog management is ADMIN-only.
router.post('/', authorize('ADMIN'), createCategory);
router.patch('/:id', authorize('ADMIN'), updateCategory);
router.delete('/:id', authorize('ADMIN'), deleteCategory);
router.post('/:id/capabilities', authorize('ADMIN'), addCategoryCapability);
router.delete('/:id/capabilities/:capabilityId', authorize('ADMIN'), removeCategoryCapability);

export default router;
