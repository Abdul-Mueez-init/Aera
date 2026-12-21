-- Phase 3.5: outcomes of outbound unsold-quote follow-up calls.
--
-- Effect on existing data: none. One new enum and one new, empty table.
-- Nothing is changed, backfilled or deleted.

-- CreateEnum
CREATE TYPE "QuoteFollowUpOutcome" AS ENUM ('INTERESTED', 'DECLINED', 'CALLBACK_LATER', 'NO_ANSWER', 'WRONG_NUMBER', 'DO_NOT_CALL');

-- CreateTable
CREATE TABLE "quote_follow_up_attempts" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "quoteId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "credentialId" UUID NOT NULL,
    "callId" TEXT NOT NULL,
    "outcome" "QuoteFollowUpOutcome" NOT NULL,
    "phoneDigits" TEXT,
    "note" TEXT,
    "bodyFingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_follow_up_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "quote_follow_up_attempts_companyId_callId_key" ON "quote_follow_up_attempts"("companyId", "callId");

-- CreateIndex
CREATE INDEX "quote_follow_up_attempts_companyId_quoteId_idx" ON "quote_follow_up_attempts"("companyId", "quoteId");

-- CreateIndex
CREATE INDEX "quote_follow_up_attempts_companyId_customerId_idx" ON "quote_follow_up_attempts"("companyId", "customerId");

-- CreateIndex
CREATE INDEX "quote_follow_up_attempts_companyId_phoneDigits_idx" ON "quote_follow_up_attempts"("companyId", "phoneDigits");

-- AddForeignKey
ALTER TABLE "quote_follow_up_attempts" ADD CONSTRAINT "quote_follow_up_attempts_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_follow_up_attempts" ADD CONSTRAINT "quote_follow_up_attempts_quoteId_companyId_fkey" FOREIGN KEY ("quoteId", "companyId") REFERENCES "quotes"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_follow_up_attempts" ADD CONSTRAINT "quote_follow_up_attempts_customerId_companyId_fkey" FOREIGN KEY ("customerId", "companyId") REFERENCES "customers"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_follow_up_attempts" ADD CONSTRAINT "quote_follow_up_attempts_credentialId_companyId_fkey" FOREIGN KEY ("credentialId", "companyId") REFERENCES "agent_credentials"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Call outcomes are server-side only: no access through the Supabase API.
ALTER TABLE "quote_follow_up_attempts" ENABLE ROW LEVEL SECURITY;
