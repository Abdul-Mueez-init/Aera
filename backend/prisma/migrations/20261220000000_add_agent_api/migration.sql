-- Phase 3.1: the credentialed API surface for the AI voice agent.
--
-- Effect on existing data: none. Every existing company gets NULL in
-- "agentPhoneE164" (no voice agent). Nothing is changed or deleted.

-- AlterTable
ALTER TABLE "companies" ADD COLUMN "agentPhoneE164" TEXT;

-- The number the agent is dialled on: E.164, or NULL.
ALTER TABLE "companies" ADD CONSTRAINT "companies_agentPhoneE164_check" CHECK ("agentPhoneE164" IS NULL OR "agentPhoneE164" ~ '^\+[1-9][0-9]{6,14}$');

-- CreateTable
CREATE TABLE "agent_credentials" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_actions" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "credentialId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "callId" TEXT,
    "customerId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "equipmentId" UUID,
    "bodyFingerprint" TEXT NOT NULL,
    "result" JSONB,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "companies_agentPhoneE164_key" ON "companies"("agentPhoneE164");

-- CreateIndex
CREATE UNIQUE INDEX "agent_credentials_keyHash_key" ON "agent_credentials"("keyHash");

-- CreateIndex
CREATE INDEX "agent_credentials_companyId_revokedAt_idx" ON "agent_credentials"("companyId", "revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "agent_credentials_id_companyId_key" ON "agent_credentials"("id", "companyId");

-- CreateIndex
CREATE INDEX "agent_actions_companyId_createdAt_idx" ON "agent_actions"("companyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "agent_actions_credentialId_idx" ON "agent_actions"("credentialId");

-- CreateIndex
CREATE INDEX "agent_actions_companyId_customerId_idx" ON "agent_actions"("companyId", "customerId");

-- CreateIndex
CREATE INDEX "agent_actions_companyId_requestId_idx" ON "agent_actions"("companyId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_actions_companyId_callId_action_key" ON "agent_actions"("companyId", "callId", "action");

-- AddForeignKey
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_credentialId_companyId_fkey" FOREIGN KEY ("credentialId", "companyId") REFERENCES "agent_credentials"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_customerId_companyId_fkey" FOREIGN KEY ("customerId", "companyId") REFERENCES "customers"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_requestId_companyId_fkey" FOREIGN KEY ("requestId", "companyId") REFERENCES "service_requests"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_equipmentId_companyId_fkey" FOREIGN KEY ("equipmentId", "companyId") REFERENCES "equipment"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Credential hashes and the audit trail are server-side only: no access
-- through the Supabase API.
ALTER TABLE "agent_credentials" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_actions" ENABLE ROW LEVEL SECURITY;
