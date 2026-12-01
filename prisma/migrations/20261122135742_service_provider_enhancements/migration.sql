-- CreateEnum
CREATE TYPE "ServiceJurisdictionType" AS ENUM ('PROPERTY', 'BUILDING', 'FLOOR', 'UNIT', 'COMMON_AREA', 'OPERATIONAL_ZONE');

-- CreateEnum
CREATE TYPE "ServiceAssignmentStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'ENDED', 'CANCELLED');

-- AlterTable
ALTER TABLE "ServiceProvider" ADD COLUMN     "categoryId" TEXT,
ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "serviceRegion" TEXT;

-- CreateTable
CREATE TABLE "ServiceCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "color" TEXT,
    "icon" TEXT,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceCapability" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT NOT NULL,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceCapability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceCategoryCapability" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "capabilityId" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceCategoryCapability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderRole" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceProviderRole_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderRoleCapability" (
    "id" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "capabilityId" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceProviderRoleCapability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderStaff" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "jobTitle" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "hiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceProviderStaff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderAssignment" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "unitId" TEXT,
    "jurisdictionType" "ServiceJurisdictionType" NOT NULL DEFAULT 'PROPERTY',
    "zoneLabel" TEXT,
    "roleId" TEXT,
    "status" "ServiceAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "startDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endDate" TIMESTAMP(3),
    "assignedById" TEXT,
    "notes" TEXT,
    "chargeAmountOverride" DOUBLE PRECISION,
    "chargeFrequencyOverride" "ChargeFrequency",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceProviderAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderAssignmentCapability" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "capabilityId" TEXT NOT NULL,
    "grant" BOOLEAN NOT NULL DEFAULT true,
    "grantedById" TEXT,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "ServiceProviderAssignmentCapability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceJurisdiction" (
    "id" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ServiceJurisdictionType" NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceJurisdiction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProviderActivityLog" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "staffId" TEXT,
    "assignmentId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "metadata" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceProviderActivityLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCategory_name_key" ON "ServiceCategory"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCategory_code_key" ON "ServiceCategory"("code");

-- CreateIndex
CREATE INDEX "ServiceCategory_isActive_idx" ON "ServiceCategory"("isActive");

-- CreateIndex
CREATE INDEX "ServiceCategory_isSystem_idx" ON "ServiceCategory"("isSystem");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCapability_code_key" ON "ServiceCapability"("code");

-- CreateIndex
CREATE INDEX "ServiceCapability_code_idx" ON "ServiceCapability"("code");

-- CreateIndex
CREATE INDEX "ServiceCapability_category_idx" ON "ServiceCapability"("category");

-- CreateIndex
CREATE INDEX "ServiceCategoryCapability_categoryId_idx" ON "ServiceCategoryCapability"("categoryId");

-- CreateIndex
CREATE INDEX "ServiceCategoryCapability_capabilityId_idx" ON "ServiceCategoryCapability"("capabilityId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCategoryCapability_categoryId_capabilityId_key" ON "ServiceCategoryCapability"("categoryId", "capabilityId");

-- CreateIndex
CREATE INDEX "ServiceProviderRole_categoryId_idx" ON "ServiceProviderRole"("categoryId");

-- CreateIndex
CREATE INDEX "ServiceProviderRole_isActive_idx" ON "ServiceProviderRole"("isActive");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderRole_categoryId_name_key" ON "ServiceProviderRole"("categoryId", "name");

-- CreateIndex
CREATE INDEX "ServiceProviderRoleCapability_roleId_idx" ON "ServiceProviderRoleCapability"("roleId");

-- CreateIndex
CREATE INDEX "ServiceProviderRoleCapability_capabilityId_idx" ON "ServiceProviderRoleCapability"("capabilityId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderRoleCapability_roleId_capabilityId_key" ON "ServiceProviderRoleCapability"("roleId", "capabilityId");

-- CreateIndex
CREATE INDEX "ServiceProviderStaff_providerId_isActive_idx" ON "ServiceProviderStaff"("providerId", "isActive");

-- CreateIndex
CREATE INDEX "ServiceProviderStaff_userId_idx" ON "ServiceProviderStaff"("userId");

-- CreateIndex
CREATE INDEX "ServiceProviderStaff_roleId_idx" ON "ServiceProviderStaff"("roleId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderStaff_providerId_userId_key" ON "ServiceProviderStaff"("providerId", "userId");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignment_providerId_status_idx" ON "ServiceProviderAssignment"("providerId", "status");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignment_propertyId_status_idx" ON "ServiceProviderAssignment"("propertyId", "status");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignment_unitId_idx" ON "ServiceProviderAssignment"("unitId");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignment_jurisdictionType_idx" ON "ServiceProviderAssignment"("jurisdictionType");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignment_startDate_endDate_idx" ON "ServiceProviderAssignment"("startDate", "endDate");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderAssignment_providerId_propertyId_jurisdictio_key" ON "ServiceProviderAssignment"("providerId", "propertyId", "jurisdictionType", "unitId", "zoneLabel", "startDate");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignmentCapability_assignmentId_idx" ON "ServiceProviderAssignmentCapability"("assignmentId");

-- CreateIndex
CREATE INDEX "ServiceProviderAssignmentCapability_capabilityId_idx" ON "ServiceProviderAssignmentCapability"("capabilityId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderAssignmentCapability_assignmentId_capability_key" ON "ServiceProviderAssignmentCapability"("assignmentId", "capabilityId");

-- CreateIndex
CREATE INDEX "ServiceJurisdiction_propertyId_isActive_idx" ON "ServiceJurisdiction"("propertyId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceJurisdiction_propertyId_name_key" ON "ServiceJurisdiction"("propertyId", "name");

-- CreateIndex
CREATE INDEX "ServiceProviderActivityLog_providerId_createdAt_idx" ON "ServiceProviderActivityLog"("providerId", "createdAt");

-- CreateIndex
CREATE INDEX "ServiceProviderActivityLog_action_idx" ON "ServiceProviderActivityLog"("action");

-- CreateIndex
CREATE INDEX "ServiceProviderActivityLog_assignmentId_idx" ON "ServiceProviderActivityLog"("assignmentId");

-- CreateIndex
CREATE INDEX "ServiceProviderActivityLog_targetType_targetId_idx" ON "ServiceProviderActivityLog"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "ServiceProviderActivityLog_createdAt_idx" ON "ServiceProviderActivityLog"("createdAt");

-- CreateIndex
CREATE INDEX "ServiceProvider_categoryId_idx" ON "ServiceProvider"("categoryId");

-- CreateIndex
CREATE INDEX "ServiceProvider_isActive_idx" ON "ServiceProvider"("isActive");

-- CreateIndex
CREATE INDEX "ServiceProvider_serviceRegion_idx" ON "ServiceProvider"("serviceRegion");

-- AddForeignKey
ALTER TABLE "ServiceProvider" ADD CONSTRAINT "ServiceProvider_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ServiceCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceCategoryCapability" ADD CONSTRAINT "ServiceCategoryCapability_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ServiceCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceCategoryCapability" ADD CONSTRAINT "ServiceCategoryCapability_capabilityId_fkey" FOREIGN KEY ("capabilityId") REFERENCES "ServiceCapability"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderRole" ADD CONSTRAINT "ServiceProviderRole_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderRoleCapability" ADD CONSTRAINT "ServiceProviderRoleCapability_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "ServiceProviderRole"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderRoleCapability" ADD CONSTRAINT "ServiceProviderRoleCapability_capabilityId_fkey" FOREIGN KEY ("capabilityId") REFERENCES "ServiceCapability"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderStaff" ADD CONSTRAINT "ServiceProviderStaff_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "ServiceProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderStaff" ADD CONSTRAINT "ServiceProviderStaff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderStaff" ADD CONSTRAINT "ServiceProviderStaff_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "ServiceProviderRole"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignment" ADD CONSTRAINT "ServiceProviderAssignment_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "ServiceProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignment" ADD CONSTRAINT "ServiceProviderAssignment_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignment" ADD CONSTRAINT "ServiceProviderAssignment_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignment" ADD CONSTRAINT "ServiceProviderAssignment_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "ServiceProviderRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignment" ADD CONSTRAINT "ServiceProviderAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignmentCapability" ADD CONSTRAINT "ServiceProviderAssignmentCapability_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "ServiceProviderAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderAssignmentCapability" ADD CONSTRAINT "ServiceProviderAssignmentCapability_capabilityId_fkey" FOREIGN KEY ("capabilityId") REFERENCES "ServiceCapability"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceJurisdiction" ADD CONSTRAINT "ServiceJurisdiction_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderActivityLog" ADD CONSTRAINT "ServiceProviderActivityLog_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "ServiceProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderActivityLog" ADD CONSTRAINT "ServiceProviderActivityLog_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "ServiceProviderAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
