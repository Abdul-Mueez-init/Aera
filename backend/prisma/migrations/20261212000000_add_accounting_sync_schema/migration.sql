-- Task 1.8: accounting sync schema (QuickBooks Online / Xero). Schema only.
--
-- Effect on existing data: none. Purely additive — five new enums and four new
-- tables, with no change to any existing table, column, constraint or row. The
-- only references into existing tables are to companies(id), users(id) and the
-- accounting tables created here.
--
-- Two unique indexes on accounting_external_mappings carry explicit names
-- because their default names would exceed Postgres' 63-byte identifier limit.

-- CreateEnum
CREATE TYPE "AccountingProvider" AS ENUM ('QUICKBOOKS_ONLINE', 'XERO');

-- CreateEnum
CREATE TYPE "AccountingConnectionStatus" AS ENUM ('CONNECTED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "AccountingEntityType" AS ENUM ('CUSTOMER', 'INVOICE', 'PAYMENT');

-- CreateEnum
CREATE TYPE "AccountingSyncTrigger" AS ENUM ('MANUAL', 'SCHEDULED', 'WEBHOOK');

-- CreateEnum
CREATE TYPE "AccountingSyncStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED');

-- CreateTable
CREATE TABLE "accounting_connections" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "provider" "AccountingProvider" NOT NULL,
    "status" "AccountingConnectionStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "externalCompanyId" TEXT,
    "accessTokenEncrypted" TEXT,
    "refreshTokenEncrypted" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scopes" TEXT,
    "connectedById" UUID,
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounting_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounting_external_mappings" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "entityType" "AccountingEntityType" NOT NULL,
    "localId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalVersion" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounting_external_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounting_sync_runs" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "trigger" "AccountingSyncTrigger" NOT NULL,
    "status" "AccountingSyncStatus" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "errorSummary" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounting_sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounting_sync_errors" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "entityType" "AccountingEntityType" NOT NULL,
    "localId" UUID,
    "externalId" TEXT,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_sync_errors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "accounting_connections_companyId_status_idx" ON "accounting_connections"("companyId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_connections_companyId_provider_key" ON "accounting_connections"("companyId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_connections_id_companyId_key" ON "accounting_connections"("id", "companyId");

-- CreateIndex
CREATE INDEX "accounting_external_mappings_companyId_entityType_idx" ON "accounting_external_mappings"("companyId", "entityType");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_external_mappings_conn_type_local_key" ON "accounting_external_mappings"("connectionId", "entityType", "localId");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_external_mappings_conn_type_external_key" ON "accounting_external_mappings"("connectionId", "entityType", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_external_mappings_id_companyId_key" ON "accounting_external_mappings"("id", "companyId");

-- CreateIndex
CREATE INDEX "accounting_sync_runs_companyId_connectionId_startedAt_idx" ON "accounting_sync_runs"("companyId", "connectionId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_sync_runs_id_companyId_key" ON "accounting_sync_runs"("id", "companyId");

-- CreateIndex
CREATE INDEX "accounting_sync_errors_companyId_runId_idx" ON "accounting_sync_errors"("companyId", "runId");

-- CreateIndex
CREATE UNIQUE INDEX "accounting_sync_errors_id_companyId_key" ON "accounting_sync_errors"("id", "companyId");

-- AddForeignKey
ALTER TABLE "accounting_connections" ADD CONSTRAINT "accounting_connections_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_connections" ADD CONSTRAINT "accounting_connections_connectedById_fkey" FOREIGN KEY ("connectedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_external_mappings" ADD CONSTRAINT "accounting_external_mappings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_external_mappings" ADD CONSTRAINT "accounting_external_mappings_connectionId_companyId_fkey" FOREIGN KEY ("connectionId", "companyId") REFERENCES "accounting_connections"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_sync_runs" ADD CONSTRAINT "accounting_sync_runs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_sync_runs" ADD CONSTRAINT "accounting_sync_runs_connectionId_companyId_fkey" FOREIGN KEY ("connectionId", "companyId") REFERENCES "accounting_connections"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_sync_errors" ADD CONSTRAINT "accounting_sync_errors_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_sync_errors" ADD CONSTRAINT "accounting_sync_errors_runId_companyId_fkey" FOREIGN KEY ("runId", "companyId") REFERENCES "accounting_sync_runs"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE;
