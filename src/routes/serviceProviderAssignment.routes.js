import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { authorize } from '../middleware/roleMiddleware.js';
import {
  listAssignments,
  assignProvider,
  unassignProvider,
  // Rich assignment endpoints (new ServiceProviderAssignment model)
  listPropertyAssignments,
  createAssignment,
  getAssignment,
  updateAssignment,
  endAssignment,
  // Named jurisdiction endpoints (new ServiceJurisdiction model)
  listJurisdictions,
  createJurisdiction,
  updateJurisdiction,
} from '../controllers/serviceProviderAssignment.controller.js';

const router = express.Router();

// Every route requires an authenticated ADMIN or MANAGER. The
// controller additionally re-checks MANAGER property ownership
// before touching the data (authorize is only the coarse gate).
//
// Mounted at /api/properties/:propertyId/service-providers (see app.js).

router.use(protect, authorize('ADMIN', 'MANAGER'));

// ---- Rich assignments (new) — registered before the :providerId
// ---- routes so the literal segments always win.
router.get('/assignments', listPropertyAssignments);
router.post('/assignments', createAssignment);
router.get('/assignments/:assignmentId', getAssignment);
router.patch('/assignments/:assignmentId', updateAssignment);
router.delete('/assignments/:assignmentId', endAssignment);

// ---- Named jurisdictions (new) ----
router.get('/jurisdictions', listJurisdictions);
router.post('/jurisdictions', createJurisdiction);
router.patch('/jurisdictions/:jurisdictionId', updateJurisdiction);

// ---- Legacy property links (kept; drives the provider portal scope) ----
// GET    /api/properties/:propertyId/service-providers
// POST   /api/properties/:propertyId/service-providers/:providerId/assign
// DELETE /api/properties/:propertyId/service-providers/:providerId/unassign
router.get('/', listAssignments);
router.post('/:providerId/assign', assignProvider);
router.delete('/:providerId/unassign', unassignProvider);

export default router;
