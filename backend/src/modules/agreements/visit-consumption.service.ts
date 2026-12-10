import { logger } from "../../common/logger.js";
import { captureBackgroundError } from "../../common/observability.js";
import { prisma } from "../../db/prisma.js";
import {
  getCompanyTimezone,
  todayInTimezone,
} from "../ai/tools/timezone.util.js";

/**
 * Consumes one agreement visit for a completed job.
 *
 * Never throws: the job is already committed as completed, and bookkeeping
 * must not turn that into a failed request. Safe to repeat — a job holds at
 * most one visit (unique `jobId`), so a later completion retry can recover a
 * failed attempt without double counting.
 */
export async function consumeVisitForCompletedJob(
  companyId: string,
  jobId: string,
): Promise<void> {
  try {
    await recordVisit(companyId, jobId);
  } catch (error) {
    logger.error(
      { err: error, companyId, jobId },
      "Agreement visit consumption failed; job completion unaffected",
    );
    captureBackgroundError(error, "agreement-visit", { companyId, jobId });
  }
}

async function recordVisit(companyId: string, jobId: string) {
  const job = await prisma.job.findFirst({
    where: { id: jobId, companyId, status: "COMPLETED" },
    select: { customerId: true, completedAt: true },
  });
  if (!job?.completedAt) return;

  const agreementId = await findCoveringAgreement(
    companyId,
    job.customerId,
    job.completedAt,
  );
  if (!agreementId) return;

  // ON CONFLICT DO NOTHING: a retry, or two racing ones, adds no second row
  // and raises no error.
  await prisma.serviceAgreementVisit.createMany({
    data: [{ companyId, agreementId, jobId }],
    skipDuplicates: true,
  });
}

/**
 * Which agreement covers a visit completed at `completedAt`:
 * a whole-customer one (earliest `endDate` first); otherwise the only
 * unit-specific one. Jobs carry no unit link, so with several unit-specific
 * candidates there is no safe choice and none is consumed. Remaining visits
 * are deliberately ignored: over-consumption must show as a negative count.
 */
async function findCoveringAgreement(
  companyId: string,
  customerId: string,
  completedAt: Date,
): Promise<string | null> {
  // Terms are calendar dates, so compare the company's local completion date.
  const timezone = await getCompanyTimezone(companyId);
  const completionDate = new Date(todayInTimezone(timezone, completedAt));

  const candidates = await prisma.serviceAgreement.findMany({
    where: {
      companyId,
      customerId,
      status: "ACTIVE",
      deletedAt: null,
      startDate: { lte: completionDate },
      endDate: { gte: completionDate },
    },
    select: { id: true, equipmentId: true },
    orderBy: [{ endDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });

  const wholeCustomer = candidates.find((c) => c.equipmentId === null);
  if (wholeCustomer) return wholeCustomer.id;
  if (candidates.length === 1) return candidates[0]!.id;

  if (candidates.length > 1) {
    logger.info(
      { companyId, customerId, candidateCount: candidates.length },
      "No agreement visit consumed: several unit-specific agreements apply",
    );
  }
  return null;
}
