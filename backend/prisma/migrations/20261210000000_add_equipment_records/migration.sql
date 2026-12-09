-- CreateTable
CREATE TABLE "equipment" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "serviceAddressId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "make" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "serialNumber" TEXT,
    "installDate" DATE,
    "nameplatePhotoKey" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "equipment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "equipment_companyId_customerId_idx" ON "equipment"("companyId", "customerId");

-- CreateIndex
CREATE INDEX "equipment_companyId_serviceAddressId_idx" ON "equipment"("companyId", "serviceAddressId");

-- CreateIndex
CREATE INDEX "equipment_companyId_serialNumber_idx" ON "equipment"("companyId", "serialNumber");

-- CreateIndex
CREATE UNIQUE INDEX "equipment_id_companyId_key" ON "equipment"("id", "companyId");

-- AddForeignKey
ALTER TABLE "equipment" ADD CONSTRAINT "equipment_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment" ADD CONSTRAINT "equipment_customerId_companyId_fkey" FOREIGN KEY ("customerId", "companyId") REFERENCES "customers"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment" ADD CONSTRAINT "equipment_serviceAddressId_companyId_fkey" FOREIGN KEY ("serviceAddressId", "companyId") REFERENCES "service_addresses"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
