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
