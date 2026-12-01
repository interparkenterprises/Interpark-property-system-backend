import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { authorize } from '../middleware/roleMiddleware.js';
import {
  // Provider roles (new ServiceProviderRole model)
  listRoles,
  createRole,
  updateRole,
  deleteRole,
  getRoleCapabilities,
  setRoleCapabilities,
  // Provider staff (new ServiceProviderStaff model)
  listStaff,
  addStaff,
  updateStaff,
  endStaff,
  // Staff ↔ assignment scoping (new ServiceProviderStaffAssignment)
  assignStaffToAssignment,
  unassignStaffFromAssignment,
} from '../controllers/serviceProviderStaff.controller.js';

const router = express.Router();

// Mounted at /api/service-provider-teams (see app.js).

router.use(protect);

// ---- Roles: a shared, category-scoped catalog ----
router.get('/roles', authorize('ADMIN', 'MANAGER', 'USER'), listRoles);
router.post('/roles', authorize('ADMIN'), createRole);
router.patch('/roles/:roleId', authorize('ADMIN'), updateRole);
router.delete('/roles/:roleId', authorize('ADMIN'), deleteRole);
router.get('/roles/:roleId/capabilities', authorize('ADMIN', 'MANAGER', 'USER'), getRoleCapabilities);
router.put('/roles/:roleId/capabilities', authorize('ADMIN'), setRoleCapabilities);

// ---- Staff management: per provider, ADMIN/MANAGER only.
// ---- MANAGER ownership is re-checked in the controller.
router.get('/:providerId/staff', authorize('ADMIN', 'MANAGER'), listStaff);
router.post('/:providerId/staff', authorize('ADMIN', 'MANAGER'), addStaff);
router.patch('/:providerId/staff/:staffId', authorize('ADMIN', 'MANAGER'), updateStaff);
router.delete('/:providerId/staff/:staffId', authorize('ADMIN', 'MANAGER'), endStaff);
router.post('/:providerId/staff-assignments', authorize('ADMIN', 'MANAGER'), assignStaffToAssignment);
router.delete('/:providerId/staff-assignments', authorize('ADMIN', 'MANAGER'), unassignStaffFromAssignment);

export default router;
