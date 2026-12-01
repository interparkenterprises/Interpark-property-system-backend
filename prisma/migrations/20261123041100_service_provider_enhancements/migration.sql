-- CreateTable
CREATE TABLE "ServiceProviderStaffAssignment" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceProviderStaffAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ServiceProviderStaffAssignment_staffId_idx" ON "ServiceProviderStaffAssignment"("staffId");

-- CreateIndex
CREATE INDEX "ServiceProviderStaffAssignment_assignmentId_idx" ON "ServiceProviderStaffAssignment"("assignmentId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceProviderStaffAssignment_staffId_assignmentId_key" ON "ServiceProviderStaffAssignment"("staffId", "assignmentId");

-- AddForeignKey
ALTER TABLE "ServiceProviderStaffAssignment" ADD CONSTRAINT "ServiceProviderStaffAssignment_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "ServiceProviderStaff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProviderStaffAssignment" ADD CONSTRAINT "ServiceProviderStaffAssignment_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "ServiceProviderAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
