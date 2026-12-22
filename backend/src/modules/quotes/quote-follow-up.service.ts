import type { Prisma } from "../../generated/prisma/index.js";
import type { AuthContext } from "../../common/auth/auth.types.js";
import { prisma } from "../../db/prisma.js";

/**
 * Task 1.16a — the "quotes to follow up" queue. Read-only: it never writes
 * (no lazy EXPIRED flip, no sending). Two buckets:
 *
 * WAITING  — SENT, unanswered, not expired. `waitingWhere` is also what the
 *            owner summary's `unsoldQuotes` and the agent's call list use, so
 *            the three agree. Oldest `sentAt` first.
 *
 * APPROVED_UNINVOICED — "stuck approvals": APPROVED, not superseded by a
 *            revision, not a CHANGE_ORDER (change orders fold into the job's
 *            invoice), no STANDARD invoice linked, and either no job exists
 *            yet or every linked job is COMPLETED. A job that is still
 *            scheduled or in progress is normal work, not a stall.
 *            Oldest `approvedAt` first.
 *
 * Neither bucket lists a quote for cancelled work: a linked job or the quote's
 * service request is CANCELLED. `basisJobId` (the job the findings came from)
 * is not a link in this sense.
 *
 * A quote's linked jobs are `Quote.jobId` and the job whose `sourceQuoteId`
 * is the quote (normally the same job). A STANDARD invoice is linked when it
 * points at the quote (`Invoice.quoteId`) or at a linked job. DEPOSIT
 * invoices never count as invoiced. Any STANDARD invoice counts, whatever its
 * status (DRAFT and VOID included).
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type FollowUpBucket = "WAITING" | "APPROVED_UNINVOICED";

const rowSelect = {
  id: true,
  kind: true,
  status: true,
  customerId: true,
  jobId: true,
  totalMinor: true,
  currency: true,
  expiresAt: true,
  sentAt: true,
  approvedAt: true,
  createdAt: true,
  updatedAt: true,
  customer: { select: { firstName: true, lastName: true } },
  job: { select: { jobNumber: true } },
  sourceJobs: { select: { id: true, jobNumber: true } },
  serviceRequest: { select: { requestNumber: true } },
} as const satisfies Prisma.QuoteSelect;

type QueueQuote = Prisma.QuoteGetPayload<{ select: typeof rowSelect }>;

const NOT_ON_CANCELLED_WORK: Prisma.QuoteWhereInput[] = [
  { OR: [{ jobId: null }, { job: { is: { status: { not: "CANCELLED" } } } }] },
  { sourceJobs: { none: { status: "CANCELLED" } } },
  {
    OR: [
      { serviceRequestId: null },
      { serviceRequest: { is: { status: { not: "CANCELLED" } } } },
    ],
  },
];

export function waitingWhere(
  companyId: string,
  now: Date,
): Prisma.QuoteWhereInput {
  return {
    companyId,
    status: "SENT",
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    AND: NOT_ON_CANCELLED_WORK,
  };
}

function approvedUninvoicedWhere(companyId: string): Prisma.QuoteWhereInput {
  const standardInvoice = { companyId, kind: "STANDARD" as const };
  return {
    companyId,
    status: "APPROVED",
    supersededByQuoteId: null,
    kind: { not: "CHANGE_ORDER" },
    invoices: { none: standardInvoice },
    AND: [
      ...NOT_ON_CANCELLED_WORK,
      // The job on the quote itself: absent, or completed and not invoiced.
      {
        OR: [
          { jobId: null },
          {
            job: {
              is: {
                status: "COMPLETED",
                invoices: { none: standardInvoice },
              },
            },
          },
        ],
      },
      // Any job spawned from this quote must also be completed and not
      // invoiced; none at all is fine.
      {
        sourceJobs: {
          none: {
            OR: [
              { status: { not: "COMPLETED" } },
              { invoices: { some: standardInvoice } },
            ],
          },
        },
      },
    ],
  };
}

function daysSince(anchor: Date, now: Date): number {
  return Math.max(
    0,
    Math.floor((now.getTime() - anchor.getTime()) / MS_PER_DAY),
  );
}

function toRow(quote: QueueQuote, anchor: Date, now: Date) {
  const sourceJob = quote.sourceJobs[0];
  return {
    quoteId: quote.id,
    kind: quote.kind,
    status: quote.status,
    customerId: quote.customerId,
    customerName:
      `${quote.customer.firstName} ${quote.customer.lastName}`.trim(),
    jobId: quote.jobId ?? sourceJob?.id ?? null,
    jobNumber: quote.job?.jobNumber ?? sourceJob?.jobNumber ?? null,
    requestNumber: quote.serviceRequest?.requestNumber ?? null,
    totalMinor: quote.totalMinor.toString(),
    currency: quote.currency,
    sentAt: quote.sentAt,
    approvedAt: quote.approvedAt,
    expiresAt: quote.expiresAt,
    daysWaiting: daysSince(anchor, now),
  };
}

interface CurrencyTotal {
  currency: string;
  count: number;
  totalValueMinor: bigint;
}

interface CurrencyGroup {
  currency: string;
  _count: { _all: number };
  _sum: { totalMinor: bigint | null };
}

function serializeTotals(totals: CurrencyTotal[]) {
  return totals.map((row) => ({
    currency: row.currency,
    count: row.count,
    totalValueMinor: row.totalValueMinor.toString(),
  }));
}

function mergeTotals(...lists: CurrencyTotal[][]): CurrencyTotal[] {
  const merged = new Map<string, CurrencyTotal>();
  for (const row of lists.flat()) {
    const existing = merged.get(row.currency);
    if (existing) {
      existing.count += row.count;
      existing.totalValueMinor += row.totalValueMinor;
    } else {
      merged.set(row.currency, { ...row });
    }
  }
  return [...merged.values()].sort((a, b) =>
    a.currency.localeCompare(b.currency),
  );
}

function sumCounts(totals: CurrencyTotal[]): number {
  return totals.reduce((sum, row) => sum + row.count, 0);
}

function pageMeta(page: number, pageSize: number, total: number) {
  return { page, pageSize, total, pageCount: Math.ceil(total / pageSize) };
}

export async function getFollowUpQueue(
  context: AuthContext,
  page = 1,
  pageSize = 20,
) {
  const now = new Date();
  const waiting = waitingWhere(context.companyId, now);
  const stuck = approvedUninvoicedWhere(context.companyId);
  const paging = { skip: (page - 1) * pageSize, take: pageSize };

  const [waitingRows, stuckRows, waitingTotals, stuckTotals] =
    await prisma.$transaction([
      prisma.quote.findMany({
        where: waiting,
        orderBy: [{ sentAt: { sort: "asc", nulls: "last" } }, { id: "asc" }],
        select: rowSelect,
        ...paging,
      }),
      prisma.quote.findMany({
        where: stuck,
        orderBy: [
          { approvedAt: { sort: "asc", nulls: "last" } },
          { id: "asc" },
        ],
        select: rowSelect,
        ...paging,
      }),
      prisma.quote.groupBy({
        by: ["currency"],
        where: waiting,
        orderBy: { currency: "asc" },
        _count: { _all: true },
        _sum: { totalMinor: true },
      }),
      prisma.quote.groupBy({
        by: ["currency"],
        where: stuck,
        orderBy: { currency: "asc" },
        _count: { _all: true },
        _sum: { totalMinor: true },
      }),
    ]);

  const toTotals = (groups: CurrencyGroup[]): CurrencyTotal[] =>
    groups.map((group) => ({
      currency: group.currency,
      count: group._count._all,
      totalValueMinor: group._sum.totalMinor ?? 0n,
    }));
  const waitingByCurrency = toTotals(waitingTotals);
  const stuckByCurrency = toTotals(stuckTotals);
  const waitingCount = sumCounts(waitingByCurrency);
  const stuckCount = sumCounts(stuckByCurrency);

  return {
    summary: {
      waiting: {
        count: waitingCount,
        byCurrency: serializeTotals(waitingByCurrency),
      },
      approvedUninvoiced: {
        count: stuckCount,
        byCurrency: serializeTotals(stuckByCurrency),
      },
      totalCount: waitingCount + stuckCount,
      byCurrency: serializeTotals(
        mergeTotals(waitingByCurrency, stuckByCurrency),
      ),
    },
    waiting: {
      items: waitingRows.map((quote) =>
        toRow(quote, quote.sentAt ?? quote.createdAt, now),
      ),
      meta: pageMeta(page, pageSize, waitingCount),
    },
    approvedUninvoiced: {
      items: stuckRows.map((quote) =>
        toRow(quote, quote.approvedAt ?? quote.updatedAt, now),
      ),
      meta: pageMeta(page, pageSize, stuckCount),
    },
  };
}
