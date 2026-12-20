import { divideMinorRounded } from "../../common/money/money.service.js";
import { prisma } from "../../db/prisma.js";
import { listRenewalsDue } from "../agreements/agreement.service.js";
import {
  dayBoundsInTimezone,
  getCompanyTimezone,
  todayInTimezone,
} from "../ai/tools/timezone.util.js";

const RENEWAL_WINDOW_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The invoice fields needed to find the job a sum of money belongs to. */
const invoiceLink = { select: { jobId: true, quoteId: true } } as const;

interface MoneyMovement {
  /** Positive for a payment, negative for a refund. */
  amountMinor: bigint;
  currency: string;
  invoice: { jobId: string | null; quoteId: string | null };
}

interface TechnicianTotals {
  collectedMinor: bigint;
  jobsCompleted: number;
  callbacksAttributed: number;
}

/**
 * `days` company-local calendar days ending today: from local midnight of the
 * first day up to now. `days = 1` is "today so far".
 */
export function reportPeriod(days: number, timezone: string) {
  const to = new Date();
  const today = todayInTimezone(timezone, to);
  // Calendar arithmetic on the date string, so DST cannot shift the day.
  const firstDay = new Date(Date.parse(today) - (days - 1) * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
  return { from: dayBoundsInTimezone(firstDay, timezone).start, to };
}

/**
 * Money that moved in the period: payments received, minus COMPLETED refunds.
 * A refund has no completion timestamp, so it is dated by `createdAt`. It
 * counts even when the refunded payment is older than the period.
 */
async function listMovements(
  companyId: string,
  period: { from: Date; to: Date },
): Promise<MoneyMovement[]> {
  const inPeriod = { gte: period.from, lte: period.to };
  const [payments, refunds] = await Promise.all([
    prisma.payment.findMany({
      where: { companyId, receivedAt: inPeriod },
      select: { amountMinor: true, currency: true, invoice: invoiceLink },
    }),
    prisma.refund.findMany({
      where: { companyId, status: "COMPLETED", createdAt: inPeriod },
      select: {
        amountMinor: true,
        payment: { select: { currency: true, invoice: invoiceLink } },
      },
    }),
  ]);
  return [
    ...payments,
    ...refunds.map((refund) => ({
      amountMinor: -refund.amountMinor,
      currency: refund.payment.currency,
      invoice: refund.payment.invoice,
    })),
  ];
}

/**
 * Resolves each movement to the technician who completed its job. The job is
 * `invoice.jobId`, or for invoices without one (deposits) the job spawned by
 * the invoice's quote. No job, an unfinished job or no technician gives null.
 * `assignedTechnicianId` is safe to use: final jobs cannot be reassigned.
 */
async function technicianForMovements(
  companyId: string,
  movements: MoneyMovement[],
): Promise<(movement: MoneyMovement) => string | null> {
  const jobIds = movements.flatMap(({ invoice }) => invoice.jobId ?? []);
  const quoteIds = movements.flatMap(({ invoice }) =>
    invoice.jobId ? [] : (invoice.quoteId ?? []),
  );
  const jobs = await prisma.job.findMany({
    where: {
      companyId,
      status: "COMPLETED",
      OR: [{ id: { in: jobIds } }, { sourceQuoteId: { in: quoteIds } }],
    },
    select: { id: true, sourceQuoteId: true, assignedTechnicianId: true },
  });
  const byJob = new Map(jobs.map((job) => [job.id, job.assignedTechnicianId]));
  const byQuote = new Map(
    jobs.map((job) => [job.sourceQuoteId, job.assignedTechnicianId]),
  );
  return ({ invoice }) => {
    if (invoice.jobId) return byJob.get(invoice.jobId) ?? null;
    if (invoice.quoteId) return byQuote.get(invoice.quoteId) ?? null;
    return null;
  };
}

/**
 * Sent quotes still awaiting an answer, as of now (not limited to the period).
 * Quote expiry is applied lazily elsewhere, so a SENT quote past `expiresAt`
 * is filtered out here without being written to.
 */
async function unansweredQuotes(
  companyId: string,
  currency: string,
  now: Date,
) {
  const unanswered = {
    companyId,
    status: "SENT" as const,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
  const [totals, otherCurrencyCount] = await Promise.all([
    prisma.quote.aggregate({
      where: { ...unanswered, currency },
      _count: { _all: true },
      _sum: { totalMinor: true },
    }),
    prisma.quote.count({
      where: { ...unanswered, currency: { not: currency } },
    }),
  ]);
  return {
    count: totals._count._all,
    totalValueMinor: (totals._sum.totalMinor ?? 0n).toString(),
    otherCurrencyCount,
  };
}

/** The owner's report. Read-only. */
export async function getOwnerSummary(companyId: string, days: number) {
  const [timezone, company] = await Promise.all([
    getCompanyTimezone(companyId),
    prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { defaultCurrency: true },
    }),
  ]);
  const currency = company.defaultCurrency;
  const period = reportPeriod(days, timezone);

  const completedInPeriod = {
    companyId,
    status: "COMPLETED" as const,
    completedAt: { gte: period.from, lte: period.to },
  };

  const [movements, completedGroups, callbackJobs, renewals, quotes] =
    await Promise.all([
      listMovements(companyId, period),
      prisma.job.groupBy({
        by: ["assignedTechnicianId"],
        where: completedInPeriod,
        _count: { _all: true },
      }),
      prisma.job.findMany({
        where: { ...completedInPeriod, callbackOfJobId: { not: null } },
        select: { callbackOf: { select: { assignedTechnicianId: true } } },
      }),
      listRenewalsDue({
        companyId,
        withinDays: RENEWAL_WINDOW_DAYS,
        page: 1,
        pageSize: 1,
      }),
      unansweredQuotes(companyId, currency, period.to),
    ]);

  // Amounts in another currency cannot be added up; they are counted instead.
  const inCurrency = movements.filter((item) => item.currency === currency);
  const technicianFor = await technicianForMovements(companyId, inCurrency);

  const totals = new Map<string | null, TechnicianTotals>();
  const totalsFor = (technicianId: string | null) => {
    let entry = totals.get(technicianId);
    if (!entry) {
      entry = {
        collectedMinor: 0n,
        jobsCompleted: 0,
        callbacksAttributed: 0,
      };
      totals.set(technicianId, entry);
    }
    return entry;
  };

  let collectedMinor = 0n;
  for (const movement of inCurrency) {
    collectedMinor += movement.amountMinor;
    totalsFor(technicianFor(movement)).collectedMinor += movement.amountMinor;
  }
  let completedJobs = 0;
  for (const group of completedGroups) {
    completedJobs += group._count._all;
    totalsFor(group.assignedTechnicianId).jobsCompleted = group._count._all;
  }

  // A callback counts against whoever did the original job, not whoever came
  // back to fix it.
  for (const job of callbackJobs) {
    totalsFor(job.callbackOf!.assignedTechnicianId).callbacksAttributed += 1;
  }

  const technicianIds = [...totals.keys()].filter((id) => id !== null);
  const users = await prisma.user.findMany({
    where: { id: { in: technicianIds } },
    select: { id: true, firstName: true, lastName: true },
  });
  const technicians = users
    .map((user) => ({
      technicianId: user.id,
      technicianName: `${user.firstName} ${user.lastName}`.trim(),
      ...totalsFor(user.id),
    }))
    .sort((a, b) => {
      if (a.collectedMinor !== b.collectedMinor) {
        return a.collectedMinor > b.collectedMinor ? -1 : 1;
      }
      return (
        a.technicianName.localeCompare(b.technicianName) ||
        a.technicianId.localeCompare(b.technicianId)
      );
    })
    .map((row) => ({ ...row, collectedMinor: row.collectedMinor.toString() }));
  const unassigned = totals.get(null);

  return {
    period: {
      days,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
    },
    currency,
    revenuePerTech: {
      technicians,
      unassigned: {
        collectedMinor: (unassigned?.collectedMinor ?? 0n).toString(),
        jobsCompleted: unassigned?.jobsCompleted ?? 0,
        callbacksAttributed: unassigned?.callbacksAttributed ?? 0,
      },
    },
    // A fraction from 0 to 1: completed callback jobs over completed jobs.
    callbackRate:
      completedJobs === 0 ? null : callbackJobs.length / completedJobs,
    callbackCounts: { callbacks: callbackJobs.length, completedJobs },
    renewalsDue: renewals.meta.total,
    // Net money collected in the period over jobs completed in the period.
    // These need not be the same jobs, so short periods can look uneven;
    // `averageTicketBasis` exposes both sides.
    averageTicketMinor:
      completedJobs === 0
        ? null
        : divideMinorRounded(collectedMinor, BigInt(completedJobs)).toString(),
    averageTicketBasis: {
      collectedMinor: collectedMinor.toString(),
      completedJobs,
    },
    unsoldQuotes: {
      count: quotes.count,
      totalValueMinor: quotes.totalValueMinor,
    },
    // Payments, refunds and quotes left out of the amounts above.
    excludedOtherCurrencyCount:
      movements.length - inCurrency.length + quotes.otherCurrencyCount,
  };
}
