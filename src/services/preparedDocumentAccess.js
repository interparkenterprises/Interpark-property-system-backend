import prisma from '../lib/prisma.js';

// The legacy permission cache may include expired assignments or permissions
// granted for another property. Prepared document routes check grants fresh.
export async function hasPreparedDocumentPermissions(userId, propertyId, permissions) {
  if (!propertyId) return false;
  const active = { isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] };
  const direct = await prisma.propertyAccess.findFirst({
    where: { ...active, userId, propertyId },
    select: { roleId: true, canView: true, customPermissions: true },
  });

  const scopedRoles = [{ role: { propertyAccess: { some: { propertyId, isActive: true } } } }];
  if (direct?.canView && direct.roleId) scopedRoles.push({ roleId: direct.roleId });
  const scope = direct?.canView && !direct.roleId ? {} : { AND: [{ OR: scopedRoles }] };
  for (const code of permissions) {
    if (direct?.customPermissions?.[code] === true) continue;
    const assignment = await prisma.userRoleAssignment.findFirst({
      where: {
        ...active,
        userId,
        ...scope,
        role: { permissions: { some: { permission: { code } } } },
      },
      select: { id: true },
    });
    if (!assignment) return false;
  }
  return true;
}
