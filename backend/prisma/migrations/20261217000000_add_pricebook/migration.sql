-- Task 1.15a: priced pricebook items.
--
-- Effect on existing data: none. Existing companies get NULL in
-- "pricebookSeededAt" and receive the starter items on their first
-- pricebook read.

-- AlterTable
ALTER TABLE "companies" ADD COLUMN "pricebookSeededAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "pricebook_items" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "unitPriceMinor" BIGINT NOT NULL,
    "category" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "pricebook_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pricebook_items_id_companyId_key" ON "pricebook_items"("id", "companyId");

-- CreateIndex
CREATE INDEX "pricebook_items_companyId_deletedAt_isActive_sortOrder_idx" ON "pricebook_items"("companyId", "deletedAt", "isActive", "sortOrder");

-- AddForeignKey
ALTER TABLE "pricebook_items" ADD CONSTRAINT "pricebook_items_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Not expressible in the Prisma schema.
ALTER TABLE "pricebook_items" ADD CONSTRAINT "pricebook_items_unitPriceMinor_not_negative" CHECK ("unitPriceMinor" >= 0);

-- Pricing is office-only: no access through the Supabase API.
ALTER TABLE "pricebook_items" ENABLE ROW LEVEL SECURITY;
