-- Task 1.14b: link a callback (rework) job to the earlier job it is for.
-- Additive: existing jobs get NULL, meaning "not a callback".

-- AlterTable
ALTER TABLE "jobs" ADD COLUMN "callbackOfJobId" UUID;

-- CreateIndex
CREATE INDEX "jobs_companyId_callbackOfJobId_idx" ON "jobs"("companyId", "callbackOfJobId");

-- AddForeignKey
-- Composite, so the original must belong to the same company. NO ACTION (not
-- RESTRICT) is checked at the end of the statement, which lets a company or
-- bulk delete remove both rows while still protecting a lone original.
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_callbackOfJobId_companyId_fkey" FOREIGN KEY ("callbackOfJobId", "companyId") REFERENCES "jobs"("id", "companyId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- A job is never its own callback (not expressible in the Prisma schema).
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_callbackOfJobId_not_self" CHECK ("callbackOfJobId" <> "id");
