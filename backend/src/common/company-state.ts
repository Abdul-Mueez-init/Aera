import type { Prisma } from "../generated/prisma/index.js";
import { prisma } from "../db/prisma.js";
import { logger } from "./logger.js";

/**
 * Read from the database at the moment of use, never cached: background work
 * can run long after the request that queued it, and the company may have
 * been cancelled or reopened in between.
 */
export async function isCompanyCancelled(companyId: string): Promise<boolean> {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { cancelledAt: true },
  });
  return (company?.cancelledAt ?? null) !== null;
}

/**
 * For a write that must not land after a cancel. Call inside the writing
 * transaction: the share lock makes a concurrent cancel wait until that
 * transaction ends, and a cancel that committed first is seen here. A company
 * that does not exist counts as cancelled.
 */
export async function isCompanyCancelledForWrite(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ cancelled: boolean }[]>`
    SELECT "cancelledAt" IS NOT NULL AS cancelled
    FROM "companies" WHERE "id" = ${companyId}::uuid FOR SHARE`;
  return rows[0]?.cancelled ?? true;
}

/**
 * Gate for non-durable background sends. Returns true when the message must be
 * dropped because the company is cancelled, and records that it was: an
 * in-memory message is not resumed on reopen. Pass ids only in `context` -
 * never addresses, links or codes.
 */
export async function skipForCancelledCompany(
  companyId: string,
  message: string,
  context: Record<string, string | undefined> = {},
): Promise<boolean> {
  if (!(await isCompanyCancelled(companyId))) return false;
  logger.info(
    { ...context, companyId, message },
    "Message skipped: company is cancelled",
  );
  return true;
}
