-- Task 1.5: ServiceAgreement + ServiceAgreementVisit (schema only).
--
-- Effect on existing data: none. Purely additive — two new enums and two new
-- tables, with no changes to any existing table, column, constraint or row.
-- The foreign keys below reference existing (id, companyId) unique indexes on
-- customers, equipment and jobs, which already exist.

-- CreateEnum
CREATE TYPE "ServiceAgreementStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ServiceAgreementBillingCycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL', 'ONE_TIME');

-- CreateTable
CREATE TABLE "service_agreements" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "equipmentId" UUID,
    "planName" TEXT NOT NULL,
    "status" "ServiceAgreementStatus" NOT NULL DEFAULT 'ACTIVE',
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "visitsIncluded" INTEGER NOT NULL,
    "priceMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "billingCycle" "ServiceAgreementBillingCycle" NOT NULL,
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "service_agreements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_agreement_visits" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "agreementId" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "consumedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_agreement_visits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "service_agreements_companyId_customerId_idx" ON "service_agreements"("companyId", "customerId");

-- CreateIndex
CREATE INDEX "service_agreements_companyId_equipmentId_idx" ON "service_agreements"("companyId", "equipmentId");

-- CreateIndex
CREATE INDEX "service_agreements_companyId_status_endDate_idx" ON "service_agreements"("companyId", "status", "endDate");

-- CreateIndex
CREATE UNIQUE INDEX "service_agreements_id_companyId_key" ON "service_agreements"("id", "companyId");

-- CreateIndex
CREATE INDEX "service_agreement_visits_companyId_agreementId_idx" ON "service_agreement_visits"("companyId", "agreementId");

-- CreateIndex
CREATE UNIQUE INDEX "service_agreement_visits_jobId_key" ON "service_agreement_visits"("jobId");

-- CreateIndex
CREATE UNIQUE INDEX "service_agreement_visits_id_companyId_key" ON "service_agreement_visits"("id", "companyId");

-- AddForeignKey
ALTER TABLE "service_agreements" ADD CONSTRAINT "service_agreements_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_agreements" ADD CONSTRAINT "service_agreements_customerId_companyId_fkey" FOREIGN KEY ("customerId", "companyId") REFERENCES "customers"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_agreements" ADD CONSTRAINT "service_agreements_equipmentId_companyId_fkey" FOREIGN KEY ("equipmentId", "companyId") REFERENCES "equipment"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_agreement_visits" ADD CONSTRAINT "service_agreement_visits_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_agreement_visits" ADD CONSTRAINT "service_agreement_visits_agreementId_companyId_fkey" FOREIGN KEY ("agreementId", "companyId") REFERENCES "service_agreements"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_agreement_visits" ADD CONSTRAINT "service_agreement_visits_jobId_companyId_fkey" FOREIGN KEY ("jobId", "companyId") REFERENCES "jobs"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
