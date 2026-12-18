-- Task 2.2b: in-app cancellation (read-only mode) and its audit trail.
--
-- Effect on existing data: none. Every existing company gets NULL in
-- "cancelledAt", which means active. No rows are changed or deleted.

-- CreateEnum
CREATE TYPE "CompanyLifecycleEventType" AS ENUM ('CANCELLED', 'REACTIVATED');

-- AlterTable
ALTER TABLE "companies" ADD COLUMN "cancelledAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "company_lifecycle_events" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "actorUserId" UUID,
    "type" "CompanyLifecycleEventType" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "company_lifecycle_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "company_lifecycle_events_companyId_createdAt_idx" ON "company_lifecycle_events"("companyId", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "company_lifecycle_events" ADD CONSTRAINT "company_lifecycle_events_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "company_lifecycle_events" ADD CONSTRAINT "company_lifecycle_events_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Audit trail is server-side only: no access through the Supabase API.
ALTER TABLE "company_lifecycle_events" ENABLE ROW LEVEL SECURITY;
