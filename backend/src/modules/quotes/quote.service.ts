import { AppError } from "../../common/errors.js";
import type { Prisma } from "../../generated/prisma/index.js";
import type { AuthContext } from "../../common/auth/auth.types.js";
import { prisma } from "../../db/prisma.js";
import { env } from "../../config/env.js";
import { isCompanyCancelledForWrite } from "../../common/company-state.js";
import { getNextJobNumber } from "../../common/counters/counter.service.js";
import { assertRequestTransition } from "../requests/request.state.js";
import { notificationPublisher } from "../notifications/notification.port.js";
import { bookingGate } from "../scheduling/booking.gate.js";
import {
  carryDepositToJob,
  evaluateDepositGate,
} from "../invoices/deposit.service.js";
import {
  calculateLineItemTotal,
  calculateSubtotal,
  calculateTax,
  calculateTotal,
  validateMonetaryCalculations,
} from "../../common/money/money.service.js";

export type QuoteStatusValue =
  "DRAFT" | "SENT" | "APPROVED" | "DECLINED" | "EXPIRED";
export type QuoteApprovalActionValue = "APPROVED" | "DECLINED";

export interface QuoteItemInput {
  description: string;
  quantity: string; // Changed to string for exact decimal arithmetic
  unitPriceMinor: number;
}

export interface CreateQuoteInput {
  customerId: string;
  jobId?: string;
  serviceRequestId?: string;
  basisJobId?: string;
  kind?: "INSPECTION" | "REPAIR" | "INSTALLATION" | "CHANGE_ORDER" | "GENERAL";
  currency: string;
  discountMinor?: number;
  taxRateBps?: number;
  expiresAt?: Date;
  assumptions?: string;
  exclusions?: string;
  depositType?: "NONE" | "FIXED" | "PERCENT";
  depositValue?: number;
  items: QuoteItemInput[];
}

function jsonSafe<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, nestedValue: unknown) =>
      typeof nestedValue === "bigint" ? nestedValue.toString() : nestedValue,
    ),
  ) as T;
}

const quoteSelect = {
  id: true,
  companyId: true,
  customerId: true,
  jobId: true,
  serviceRequestId: true,
  basisJobId: true,
  supersedesQuoteId: true,
  kind: true,
  assumptions: true,
  exclusions: true,
  status: true,
  subtotalMinor: true,
  discountMinor: true,
  taxMinor: true,
  taxRateBps: true,
  totalMinor: true,
  currency: true,
  expiresAt: true,
  sentAt: true,
  approvedAt: true,
  declinedAt: true,
  depositType: true,
  depositValue: true,
  depositMinor: true,
  createdAt: true,
  updatedAt: true,
  customer: {
    select: { id: true, firstName: true, lastName: true, email: true },
  },
  job: { select: { id: true, jobNumber: true, status: true } },
  items: {
    orderBy: { sortOrder: "asc" as const },
    select: {
      id: true,
      description: true,
      quantity: true,
      unitPriceMinor: true,
      totalMinor: true,
      sortOrder: true,
    },
  },
  approvalEvents: {
    orderBy: { createdAt: "desc" as const },
    select: {
      id: true,
      action: true,
      source: true,
      createdAt: true,
      actor: { select: { id: true, firstName: true, lastName: true } },
    },
  },
} as const;

export function computeQuoteTotals(
  input: Pick<CreateQuoteInput, "items" | "discountMinor" | "taxRateBps">,
) {
  // Use exact integer arithmetic for all money calculations
  const subtotalMinor = calculateSubtotal(
    input.items.map((item) => ({
      unitPriceMinor: BigInt(item.unitPriceMinor),
      quantity: item.quantity,
    })),
  );
  const discountMinor = BigInt(input.discountMinor ?? 0);
  const taxableMinor = subtotalMinor - discountMinor;
  const taxMinor = calculateTax(taxableMinor, input.taxRateBps ?? 0);
  const totalMinor = calculateTotal(subtotalMinor, discountMinor, taxMinor);

  return {
    subtotalMinor: Number(subtotalMinor),
    discountMinor: Number(discountMinor),
    taxMinor: Number(taxMinor),
    taxRateBps: input.taxRateBps ?? 0,
    totalMinor: Number(totalMinor),
  };
}

/**
 * Phase 7.4 — deposit terms. FIXED depositValue is minor units of the
 * quote currency; PERCENT depositValue is basis points of the total.
 */
export function assertDepositTerms(
  depositType: "NONE" | "FIXED" | "PERCENT",
  depositValue: bigint,
) {
  if (depositType === "NONE") return;
  if (depositValue <= 0n) {
    throw new AppError(
      "QUOTE_INVALID_DEPOSIT",
      "Deposit value must be greater than zero when a deposit is required",
      422,
    );
  }
  if (depositType === "PERCENT" && depositValue > 10_000n) {
    throw new AppError(
      "QUOTE_INVALID_DEPOSIT",
      "Percentage deposit cannot exceed 100%",
      422,
    );
  }
}

export function computeDepositMinor(
  depositType: "NONE" | "FIXED" | "PERCENT",
  depositValue: bigint,
  totalMinor: bigint,
): bigint | null {
  if (depositType === "NONE" || depositValue <= 0n) return null;
  if (depositType === "FIXED") {
    return depositValue < totalMinor ? depositValue : totalMinor;
  }
  // PERCENT: basis points, rounded half-up.
  return (totalMinor * depositValue + 5_000n) / 10_000n;
}

async function assertQuoteReferences(
  context: AuthContext,
  customerId: string,
  jobId?: string,
) {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, companyId: context.companyId, status: "ACTIVE" },
    select: { id: true },
  });
  if (!customer) {
    throw new AppError("QUOTE_INVALID_CUSTOMER", "Customer not found", 422);
  }

  if (jobId) {
    const job = await prisma.job.findFirst({
      where: {
        id: jobId,
        companyId: context.companyId,
        customerId,
        status: { notIn: ["COMPLETED", "CANCELLED"] },
      },
      select: { id: true },
    });
    if (!job) {
      throw new AppError(
        "QUOTE_INVALID_JOB",
        "Job must belong to the customer and remain active",
        422,
      );
    }
  }
}

function assertTotals(totals: ReturnType<typeof computeQuoteTotals>) {
  try {
    validateMonetaryCalculations(
      BigInt(totals.subtotalMinor),
      BigInt(totals.discountMinor),
      totals.taxRateBps,
    );
  } catch {
    throw new AppError("QUOTE_INVALID_TOTALS", "Quote totals are invalid", 422);
  }
}

export async function createQuote(
  context: AuthContext,
  input: CreateQuoteInput,
) {
  await assertQuoteReferences(context, input.customerId, input.jobId);
  if (input.serviceRequestId) {
    const request = await prisma.serviceRequest.findFirst({
      where: {
        id: input.serviceRequestId,
        companyId: context.companyId,
        customerId: input.customerId,
      },
      select: { id: true },
    });
    if (!request) {
      throw new AppError(
        "QUOTE_INVALID_REQUEST",
        "Service request not found",
        422,
      );
    }
  }
  if (input.basisJobId) {
    const basisJob = await prisma.job.findFirst({
      where: {
        id: input.basisJobId,
        companyId: context.companyId,
        customerId: input.customerId,
      },
      select: { id: true },
    });
    if (!basisJob) {
      throw new AppError(
        "QUOTE_INVALID_JOB",
        "Basis job must belong to the customer",
        422,
      );
    }
  }
  if (env.QUOTE_BEFORE_JOB_ENABLED && !input.jobId && !input.serviceRequestId) {
    throw new AppError(
      "QUOTE_REQUIRES_REQUEST",
      "Quote must be linked to a service request or job",
      422,
    );
  }
  const totals = computeQuoteTotals(input);
  assertTotals(totals);

  // Phase 7.4 — deposit terms default from company settings when the
  // caller doesn't specify them.
  const company = await prisma.company.findUniqueOrThrow({
    where: { id: context.companyId },
    select: { defaultDepositType: true, defaultDepositValue: true },
  });
  const depositType = input.depositType ?? company.defaultDepositType;
  const depositValue =
    input.depositValue !== undefined
      ? BigInt(input.depositValue)
      : company.defaultDepositValue;
  assertDepositTerms(depositType, depositValue);

  const quote = await prisma.$transaction(async (transaction) => {
    return transaction.quote.create({
      data: {
        companyId: context.companyId,
        customerId: input.customerId,
        jobId: input.jobId,
        serviceRequestId: input.serviceRequestId,
        basisJobId: input.basisJobId,
        kind: input.kind ?? "GENERAL",
        depositType,
        depositValue,
        assumptions: input.assumptions?.trim(),
        exclusions: input.exclusions?.trim(),
        currency: input.currency.toUpperCase(),
        expiresAt: input.expiresAt,
        ...totals,
        items: {
          create: input.items.map((item, index) => ({
            companyId: context.companyId,
            description: item.description.trim(),
            quantity: item.quantity,
            unitPriceMinor: BigInt(item.unitPriceMinor),
            totalMinor: calculateLineItemTotal(
              BigInt(item.unitPriceMinor),
              item.quantity,
            ),
            sortOrder: index,
          })),
        },
      },
      select: quoteSelect,
    });
  });
  return jsonSafe(quote);
}

export async function listQuotes(
  context: AuthContext,
  status?: QuoteStatusValue,
  page = 1,
  pageSize = 20,
) {
  if (status === "SENT" || status === "EXPIRED" || !status) {
    await prisma.quote.updateMany({
      where: {
        companyId: context.companyId,
        status: "SENT",
        expiresAt: { lte: new Date() },
      },
      data: { status: "EXPIRED" },
    });
  }

  // Same pagination contract as listJobs: { items, meta }. The old
  // silent `take: 100` truncated the list while the client labelled
  // `quotes.length` as the total count.
  const where = {
    companyId: context.companyId,
    ...(status ? { status } : {}),
  };
  const [items, total] = await prisma.$transaction([
    prisma.quote.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: quoteSelect,
    }),
    prisma.quote.count({ where }),
  ]);
  return {
    items: jsonSafe(items),
    meta: {
      page,
      pageSize,
      total,
      pageCount: Math.ceil(total / pageSize),
    },
  };
}

/** Newest follow-up calls shown on a quote; recording is not capped. */
const FOLLOW_UP_HISTORY_LIMIT = 20;

/**
 * Manager-only: the route refuses technicians. Follow-up call history is added
 * here, not to quoteSelect, so no other quote response carries the notes.
 */
export async function getQuote(context: AuthContext, quoteId: string) {
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, companyId: context.companyId },
    select: {
      ...quoteSelect,
      followUpAttempts: {
        where: { companyId: context.companyId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: FOLLOW_UP_HISTORY_LIMIT,
        // The date is when Aera recorded the call, not when it was dialled.
        select: { outcome: true, createdAt: true, note: true },
      },
    },
  });
  if (!quote) {
    throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  }

  if (
    quote.status === "SENT" &&
    quote.expiresAt &&
    quote.expiresAt.getTime() <= Date.now()
  ) {
    await prisma.quote.updateMany({
      where: { id: quoteId, status: "SENT" },
      data: { status: "EXPIRED" },
    });
    quote.status = "EXPIRED";
  }

  return jsonSafe(quote);
}

export async function updateQuote(
  context: AuthContext,
  quoteId: string,
  input: Omit<CreateQuoteInput, "customerId" | "jobId" | "serviceRequestId">,
) {
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, companyId: context.companyId },
    select: { id: true, status: true },
  });
  if (!quote) throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  if (quote.status !== "DRAFT") {
    throw new AppError(
      "QUOTE_NOT_EDITABLE",
      "Only draft quotes can be edited",
      409,
    );
  }
  const totals = computeQuoteTotals(input);
  assertTotals(totals);
  const depositType = input.depositType ?? "NONE";
  const depositValue = BigInt(input.depositValue ?? 0);
  assertDepositTerms(depositType, depositValue);
  const updated = await prisma.$transaction(async (transaction) => {
    await transaction.quoteItem.deleteMany({
      where: { quoteId, companyId: context.companyId },
    });
    return transaction.quote.update({
      where: { id: quoteId },
      data: {
        currency: input.currency.toUpperCase(),
        kind: input.kind ?? "GENERAL",
        depositType,
        depositValue,
        depositMinor: null,
        assumptions: input.assumptions?.trim(),
        exclusions: input.exclusions?.trim(),
        expiresAt: input.expiresAt,
        ...totals,
        items: {
          create: input.items.map((item, index) => ({
            companyId: context.companyId,
            description: item.description.trim(),
            quantity: item.quantity,
            unitPriceMinor: BigInt(item.unitPriceMinor),
            totalMinor: calculateLineItemTotal(
              BigInt(item.unitPriceMinor),
              item.quantity,
            ),
            sortOrder: index,
          })),
        },
      },
      select: quoteSelect,
    });
  });
  return jsonSafe(updated);
}

export async function reviseQuote(context: AuthContext, quoteId: string) {
  const original = await prisma.quote.findFirst({
    where: { id: quoteId, companyId: context.companyId },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!original)
    throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  if (!["SENT", "APPROVED", "DECLINED", "EXPIRED"].includes(original.status)) {
    throw new AppError(
      "QUOTE_NOT_REVISIONABLE",
      "Quote cannot be revised in its current state",
      409,
    );
  }
  const revision = await prisma.quote.create({
    data: {
      companyId: context.companyId,
      customerId: original.customerId,
      jobId: original.jobId,
      serviceRequestId: original.serviceRequestId,
      kind: original.kind,
      depositType: original.depositType,
      depositValue: original.depositValue,
      supersedesQuoteId: original.id,
      currency: original.currency,
      assumptions: original.assumptions,
      exclusions: original.exclusions,
      subtotalMinor: original.subtotalMinor,
      discountMinor: original.discountMinor,
      taxMinor: original.taxMinor,
      taxRateBps: original.taxRateBps,
      totalMinor: original.totalMinor,
      expiresAt: original.expiresAt,
      items: {
        create: original.items.map((item) => ({
          companyId: context.companyId,
          description: item.description,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          totalMinor: item.totalMinor,
          sortOrder: item.sortOrder,
        })),
      },
    },
    select: quoteSelect,
  });
  return jsonSafe(revision);
}

export interface SendQuoteOptions {
  /**
   * The office confirmed a courtesy quote. Lets an ALL-$0 quote through;
   * it never lets a mixed priced + $0 quote through.
   */
  allowZeroAmount?: boolean;
}

/** A quote line that would show the customer $0.00. */
export type UnpricedQuoteItem = { id: string; name: string };

/**
 * Refuses a quote that would reach a customer with a $0 line (B4b).
 *
 * - No $0 lines: passes.
 * - Every line is $0: passes only with `allowZeroAmount` (courtesy quote).
 * - Mixed priced + $0 lines: ALWAYS refused. A priced total hiding a $0
 *   placeholder is the exact case this guard exists for.
 *
 * `allZero` in the error payload is how the app tells "confirm a courtesy
 * quote" apart from "price these first" without guessing from line items.
 * Pure: no I/O, so it can run inside the send transaction.
 */
export function assertNoUnpricedQuoteLines(
  items: { id: string; description: string; totalMinor: bigint }[],
  allowZeroAmount: boolean,
) {
  const unpriced: UnpricedQuoteItem[] = items
    .filter((item) => item.totalMinor === 0n)
    .map((item) => ({ id: item.id, name: item.description }));
  if (unpriced.length === 0) return;
  const allZero = unpriced.length === items.length;
  if (allZero && allowZeroAmount) return;
  throw new AppError(
    "QUOTE_UNPRICED_ITEMS",
    "Price every line on this quote before sending it",
    422,
    {
      itemIds: unpriced.map((item) => item.id),
      items: unpriced,
      allZero,
    },
  );
}

export async function sendQuote(
  context: AuthContext,
  quoteId: string,
  options: SendQuoteOptions = {},
) {
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, companyId: context.companyId },
    select: {
      id: true,
      status: true,
      jobId: true,
      serviceRequestId: true,
      supersedesQuoteId: true,
      expiresAt: true,
    },
  });
  if (!quote) {
    throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  }
  if (quote.status !== "DRAFT" && quote.status !== "DECLINED") {
    throw new AppError(
      "QUOTE_NOT_SENDABLE",
      "Quote cannot be sent in its current state",
      409,
    );
  }
  if (!env.QUOTE_BEFORE_JOB_ENABLED && !quote.jobId) {
    throw new AppError(
      "QUOTE_REQUIRES_JOB",
      "Connect this quote to a job first",
      422,
    );
  }
  if (quote.expiresAt && quote.expiresAt.getTime() <= Date.now()) {
    throw new AppError(
      "QUOTE_EXPIRED",
      "Cannot send an expired quote. Update expiration date first",
      422,
    );
  }

  const sent = await prisma.$transaction(async (transaction) => {
    // Phase 7.4 — freeze the deposit amount at send time so later edits
    // to terms can't change what an accepted customer owes.
    const depositQuote = await transaction.quote.findUniqueOrThrow({
      where: { id: quoteId },
      select: {
        depositType: true,
        depositValue: true,
        totalMinor: true,
        items: {
          orderBy: { sortOrder: "asc" },
          select: { id: true, description: true, totalMinor: true },
        },
      },
    });
    // B4b — read the lines inside the send transaction, right before the
    // status flips, so the guard sees what is actually being sent. This is
    // the only code path that moves a quote to SENT (staff send and resend
    // of a DECLINED quote both land here; portal never sends).
    assertNoUnpricedQuoteLines(
      depositQuote.items,
      options.allowZeroAmount === true,
    );
    const depositMinor = computeDepositMinor(
      depositQuote.depositType,
      depositQuote.depositValue,
      depositQuote.totalMinor,
    );
    const updated = await transaction.quote.update({
      where: { id: quoteId },
      data: {
        status: "SENT",
        sentAt: new Date(),
        declinedAt: null,
        depositMinor,
      },
      select: quoteSelect,
    });
    if (quote.supersedesQuoteId) {
      await transaction.quote.updateMany({
        where: {
          id: quote.supersedesQuoteId,
          companyId: context.companyId,
          status: "SENT",
        },
        data: {
          status: "EXPIRED",
          supersededByQuoteId: quoteId,
        },
      });
    }
    if (env.QUOTE_BEFORE_JOB_ENABLED && quote.serviceRequestId) {
      const request = await transaction.serviceRequest.findFirstOrThrow({
        where: {
          id: quote.serviceRequestId!,
          companyId: context.companyId,
        },
        select: { status: true },
      });
      // A revision of accepted work leaves the request ACCEPTED: the earlier
      // approval stays in force until this one is approved.
      const revisingAccepted =
        request.status === "ACCEPTED" &&
        (await revisesApprovedQuote(transaction, context.companyId, quote));
      if (request.status !== "QUOTED" && !revisingAccepted) {
        assertRequestTransition(request.status, "QUOTED");
        await transaction.serviceRequest.update({
          where: { id: quote.serviceRequestId! },
          data: { status: "QUOTED" },
        });
        await transaction.serviceRequestEvent.create({
          data: {
            companyId: context.companyId,
            requestId: quote.serviceRequestId!,
            actorUserId: context.userId,
            type: "STATUS_CHANGED",
            fromStatus: request.status,
            toStatus: "QUOTED",
          },
        });
      }
    }
    return updated;
  });
  void notificationPublisher.publish({
    type: "QUOTE_SENT",
    companyId: context.companyId,
    quoteId,
    // A quote can only be sent again after a decline, so the latest decision
    // (none on a first send) names this send.
    occurrenceId: sent.approvalEvents[0]?.id,
  });
  return jsonSafe(sent);
}

export interface ProcessQuoteResponseOptions {
  quoteId: string;
  companyId: string;
  jobId: string | null;
  action: QuoteApprovalActionValue;
  source: "CUSTOMER" | "STAFF";
  actorUserId?: string;
  reason?: string;
  now?: Date;
  portalSessionId?: string;
  userAgentHash?: string;
}

/**
 * Phase 4.4 — acceptance gates. An ordered list evaluated inside the
 * acceptance transaction after the quote is marked APPROVED and the
 * acceptance snapshot is written. A WAIT result leaves a durable state
 * (request ACCEPTED, no job) that the gate's completion path resumes by
 * calling `createJobFromQuote` again. Phase 4 ships with no gates; Phase 5
 * adds BookingGate and Phase 7 adds DepositGate.
 */
export interface AcceptanceGateContext {
  companyId: string;
  quoteId: string;
  serviceRequestId: string | null;
  /** The acceptance transaction — gates must read/write through it so
   *  they see uncommitted acceptance state and roll back with it. */
  transaction?: Prisma.TransactionClient;
}
export interface AcceptanceGateResult {
  result: "PASS" | "WAIT";
  reason?: string;
}
export interface AcceptanceGate {
  name: string;
  evaluate(ctx: AcceptanceGateContext): Promise<AcceptanceGateResult>;
}

/**
 * Ordered gates evaluated on quote acceptance. Phase 5 registers the
 * BookingGate when BOOKING_ENABLED is on; Phase 7 adds DepositGate.
 */
export const QUOTE_ACCEPTANCE_GATES: AcceptanceGate[] = [
  ...(env.BOOKING_ENABLED ? [bookingGate] : []),
  ...(env.DEPOSITS_ENABLED
    ? [
        {
          name: "deposit",
          evaluate: (ctx: AcceptanceGateContext) =>
            evaluateDepositGate({
              companyId: ctx.companyId,
              quoteId: ctx.quoteId,
              serviceRequestId: ctx.serviceRequestId,
              transaction: ctx.transaction,
            }),
        },
      ]
    : []),
];

/**
 * Phase 7.4 — called by every payment-commit path (checkout settlement,
 * staff recordPayment, operation sweep) after an invoice balance is
 * recomputed. When a DEPOSIT invoice has just become PAID, resume the
 * accepted quote. If this quote or any revision of it already has a job, the
 * deposit carries to that job; otherwise the job is created. Nothing is
 * refunded here.
 */
export async function resumeJobAfterDepositPayment(
  transaction: Prisma.TransactionClient,
  args: { companyId: string; invoiceId: string },
): Promise<void> {
  const invoice = await transaction.invoice.findFirst({
    where: { id: args.invoiceId, companyId: args.companyId },
    select: { kind: true, status: true, quoteId: true },
  });
  if (
    invoice?.kind !== "DEPOSIT" ||
    invoice.status !== "PAID" ||
    !invoice.quoteId
  ) {
    return;
  }
  const quote = await transaction.quote.findFirst({
    where: { id: invoice.quoteId, companyId: args.companyId },
    select: {
      id: true,
      kind: true,
      supersedesQuoteId: true,
      serviceRequestId: true,
    },
  });
  if (!quote) return;
  // A change order adds to a job; it never stands for one.
  if (quote.kind !== "CHANGE_ORDER") {
    await lockRevisionChain(transaction, args.companyId, quote);
    const { job, chain } = await findJobAcrossRevisions(
      transaction,
      args.companyId,
      quote,
    );
    if (job) {
      await carryDepositToJob(transaction, {
        companyId: args.companyId,
        invoiceId: args.invoiceId,
        job,
      });
      return;
    }
    // A cancelled, reopened or otherwise unquoted request cannot take a job.
    // Throwing here would roll the payment back, so the money is recorded and
    // stays on the paid deposit invoice until a job is billed or staff refund.
    if (
      quote.serviceRequestId &&
      !(await lockRequestOpenForJob(
        transaction,
        args.companyId,
        quote.serviceRequestId,
      ))
    ) {
      return;
    }
    // No job yet: a newer approved revision is the contract, so an older
    // revision's deposit must not create a job on the old terms.
    const approved = await transaction.quote.findMany({
      where: {
        companyId: args.companyId,
        id: { in: chain },
        status: "APPROVED",
        kind: { not: "CHANGE_ORDER" },
      },
      orderBy: { approvedAt: "desc" },
      select: { id: true, kind: true, supersedesQuoteId: true },
    });
    const [contract] = await quotesInForce(
      transaction,
      args.companyId,
      approved,
    );
    await createJobFromQuote(transaction, {
      companyId: args.companyId,
      quoteId: contract?.id ?? quote.id,
      actorUserId: null,
    });
    return;
  }
  await createJobFromQuote(transaction, {
    companyId: args.companyId,
    quoteId: quote.id,
    actorUserId: null,
  });
}

/**
 * Phase 4.5 — single place that derives request status from quote states.
 * When no SENT or APPROVED quote remains for a request sitting in QUOTED,
 * it moves to [toStatus] (DECLINED after a decline, EXPIRED after the last
 * open quote lapses) and records the event. No-op otherwise.
 */
export async function recomputeRequestStatusAfterQuoteEvent(
  transaction: Prisma.TransactionClient,
  args: {
    companyId: string;
    requestId: string;
    toStatus: "DECLINED" | "EXPIRED";
    actorUserId?: string | null;
  },
) {
  const openQuote = await transaction.quote.findFirst({
    where: {
      serviceRequestId: args.requestId,
      companyId: args.companyId,
      status: { in: ["SENT", "APPROVED"] },
    },
    select: { id: true },
  });
  if (openQuote) return;
  const request = await transaction.serviceRequest.findFirst({
    where: { id: args.requestId, companyId: args.companyId },
    select: { status: true },
  });
  if (request?.status !== "QUOTED") return;
  await transaction.serviceRequest.update({
    where: { id: args.requestId },
    data: { status: args.toStatus },
  });
  await transaction.serviceRequestEvent.create({
    data: {
      companyId: args.companyId,
      requestId: args.requestId,
      actorUserId: args.actorUserId ?? null,
      type: "STATUS_CHANGED",
      fromStatus: "QUOTED",
      toStatus: args.toStatus,
    },
  });
}

/**
 * Shared quote-decision domain logic (handoff 5.5): transition-guarded
 * status update, QuoteApprovalEvent, and linked-job advancement on
 * approval. Used by the staff respond command and the customer portal
 * respond so both surfaces enforce identical expiry/idempotency rules.
 */
/**
 * Phase 5.5 — idempotent job creation from an accepted request-linked
 * quote. `Job.sourceQuoteId` is globally unique, so a second call (gate
 * resume, retried hold confirm, parallel accepts) returns the existing
 * job instead of duplicating. Returns null for CHANGE_ORDER quotes and
 * quotes without a service request.
 */
export async function createJobFromQuote(
  transaction: Prisma.TransactionClient,
  input: {
    companyId: string;
    quoteId: string;
    actorUserId?: string | null;
  },
): Promise<{ id: string } | null> {
  const quote = await transaction.quote.findFirst({
    where: { id: input.quoteId, companyId: input.companyId },
    select: {
      id: true,
      kind: true,
      serviceRequestId: true,
      supersedesQuoteId: true,
    },
  });
  if (!quote?.serviceRequestId || quote.kind === "CHANGE_ORDER") return null;
  await lockRevisionChain(transaction, input.companyId, quote);

  const existing = await transaction.job.findFirst({
    where: { sourceQuoteId: quote.id },
    select: { id: true },
  });
  if (existing) return existing;

  const request = await transaction.serviceRequest.findFirstOrThrow({
    where: { id: quote.serviceRequestId, companyId: input.companyId },
    select: {
      id: true,
      customerId: true,
      serviceAddressId: true,
      serviceCategory: true,
      description: true,
      priority: true,
      status: true,
    },
  });
  if (request.status !== "ACCEPTED") {
    assertRequestTransition(request.status, "ACCEPTED");
    await transaction.serviceRequest.update({
      where: { id: request.id },
      data: { status: "ACCEPTED" },
    });
    await transaction.serviceRequestEvent.create({
      data: {
        companyId: input.companyId,
        requestId: request.id,
        actorUserId: input.actorUserId ?? null,
        type: "STATUS_CHANGED",
        fromStatus: request.status,
        toStatus: "ACCEPTED",
      },
    });
  }

  const type =
    quote.kind === "INSPECTION"
      ? "DIAGNOSTIC"
      : quote.kind === "REPAIR"
        ? "REPAIR"
        : quote.kind === "INSTALLATION"
          ? "INSTALLATION"
          : "OTHER";
  const jobNumber = await getNextJobNumber(input.companyId, transaction);
  const createdJob = await transaction.job.create({
    data: {
      companyId: input.companyId,
      customerId: request.customerId,
      serviceAddressId: request.serviceAddressId,
      serviceRequestId: request.id,
      sourceQuoteId: quote.id,
      jobNumber,
      type,
      serviceType: request.serviceCategory,
      problemDescription: request.description,
      priority: request.priority,
    },
  });
  // Link the quote back to the job it created: request-first quotes are
  // created with serviceRequestId only, so without this the job's
  // `quotes` relation (used by invoice generation and job context) never
  // sees its own accepted quote.
  await transaction.quote.updateMany({
    where: { id: quote.id, companyId: input.companyId, jobId: null },
    data: { jobId: createdJob.id },
  });

  const historyActorId =
    input.actorUserId ??
    (
      await transaction.companyMember.findFirst({
        where: { companyId: input.companyId, role: "OWNER", status: "ACTIVE" },
        select: { userId: true },
      })
    )?.userId;
  if (historyActorId) {
    await transaction.jobStatusHistory.create({
      data: {
        companyId: input.companyId,
        jobId: createdJob.id,
        actorUserId: historyActorId,
        toStatus: "NEW",
        reason: "Created from accepted quote",
      },
    });
  }
  return createdJob;
}

/**
 * True while the accepted quote's deposit is unpaid, issuing the deposit
 * invoice if acceptance never got that far. The caller must hold the
 * `quote-job:<quoteId>` advisory lock (so only one invoice is issued) and
 * must commit, not throw, or the invoice is rolled back.
 */
async function isDepositOutstanding(
  transaction: Prisma.TransactionClient,
  args: {
    companyId: string;
    quoteId: string;
    serviceRequestId: string | null;
  },
): Promise<boolean> {
  if (!env.DEPOSITS_ENABLED) return false;
  const paid = await transaction.invoice.findFirst({
    where: {
      companyId: args.companyId,
      quoteId: args.quoteId,
      kind: "DEPOSIT",
      status: "PAID",
    },
    select: { id: true },
  });
  if (paid) return false;
  const gate = await evaluateDepositGate({ ...args, transaction });
  return gate.result === "WAIT";
}

const JOB_SUMMARY = { id: true, jobNumber: true, status: true } as const;

/** This quote's id, then each quote it supersedes, ending at the original. */
async function quoteAndAncestorIds(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quote: { id: string; supersedesQuoteId: string | null },
): Promise<string[]> {
  const ids = [quote.id];
  let parentId = quote.supersedesQuoteId;
  while (parentId && !ids.includes(parentId)) {
    ids.push(parentId);
    const parent = await transaction.quote.findFirst({
      where: { id: parentId, companyId },
      select: { supersedesQuoteId: true },
    });
    parentId = parent?.supersedesQuoteId ?? null;
  }
  return ids;
}

/**
 * One lock for every revision of a quote, held until commit, so two revisions
 * cannot each find no job and both act on that. Re-entrant in a transaction.
 */
async function lockRevisionChain(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quote: { id: string; supersedesQuoteId: string | null },
) {
  const ids = await quoteAndAncestorIds(transaction, companyId, quote);
  await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quote-chain:${ids[ids.length - 1]}`}))`;
}

/**
 * The job already made for this quote or any revision of it, and whether a
 * newer revision has been approved. Office create-job and booking
 * confirmation both decide from this, so one piece of work gets one job.
 */
async function findJobAcrossRevisions(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quote: { id: string; supersedesQuoteId: string | null },
) {
  const chain = new Set(
    await quoteAndAncestorIds(transaction, companyId, quote),
  );
  let newerApproved = false;
  let frontier = [...chain];
  while (frontier.length > 0) {
    const revisions = await transaction.quote.findMany({
      where: {
        companyId,
        supersedesQuoteId: { in: frontier },
        id: { notIn: [...chain] },
      },
      select: { id: true, status: true },
    });
    frontier = revisions.map((revision) => revision.id);
    for (const revision of revisions) {
      chain.add(revision.id);
      if (revision.status === "APPROVED") newerApproved = true;
    }
  }

  const job = await transaction.job.findFirst({
    where: {
      companyId,
      OR: [
        { sourceQuoteId: { in: [...chain] } },
        { quotes: { some: { id: { in: [...chain] } } } },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: JOB_SUMMARY,
  });
  return { job, newerApproved, chain: [...chain] };
}

/** True when this quote is a revision and another version was approved. */
async function revisesApprovedQuote(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quote: { id: string; supersedesQuoteId: string | null },
): Promise<boolean> {
  if (!quote.supersedesQuoteId) return false;
  const { chain } = await findJobAcrossRevisions(transaction, companyId, quote);
  const approved = await transaction.quote.findFirst({
    where: { companyId, id: { in: chain }, status: "APPROVED" },
    select: { id: true },
  });
  return approved !== null;
}

/**
 * Whether a job can be made for this request now. The row stays locked until
 * commit, so a cancel cannot slip in between this check and the job.
 */
async function lockRequestOpenForJob(
  transaction: Prisma.TransactionClient,
  companyId: string,
  requestId: string,
): Promise<boolean> {
  const [request] = await transaction.$queryRaw<{ status: string }[]>`
    SELECT status::text AS status FROM service_requests
    WHERE id = ${requestId}::uuid AND "companyId" = ${companyId}::uuid
    FOR NO KEY UPDATE`;
  return request?.status === "QUOTED" || request?.status === "ACCEPTED";
}

/**
 * True when a deposit is paid, and not refunded, on this quote or any revision
 * of it, so the same work is not charged a second deposit.
 */
export async function hasPaidDepositAcrossRevisions(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quoteId: string,
): Promise<boolean> {
  const quote = await transaction.quote.findFirst({
    where: { id: quoteId, companyId },
    select: { id: true, supersedesQuoteId: true },
  });
  if (!quote) return false;
  const { chain } = await findJobAcrossRevisions(transaction, companyId, quote);
  const paid = await transaction.invoice.findFirst({
    where: {
      companyId,
      quoteId: { in: chain },
      kind: "DEPOSIT",
      status: "PAID",
      refunds: { none: { status: { not: "FAILED" } } },
    },
    select: { id: true },
  });
  return paid !== null;
}

/**
 * The approved quotes that still count. A revision replaces the versions before
 * it (the latest approval wins between two revisions of one quote); change
 * orders add to each other and to the base quote. `approved` is newest first.
 */
export async function quotesInForce<
  Q extends { id: string; kind: string; supersedesQuoteId: string | null },
>(
  transaction: Prisma.TransactionClient,
  companyId: string,
  approved: Q[],
): Promise<Q[]> {
  const isChangeOrder = (quote: Q) => quote.kind === "CHANGE_ORDER";
  const byId = new Map(approved.map((quote) => [quote.id, quote]));
  const replaced = new Set<string>();
  const originalOf = new Map<string, string>();
  for (const quote of approved) {
    const ids = await quoteAndAncestorIds(transaction, companyId, quote);
    originalOf.set(quote.id, ids[ids.length - 1]);
    for (const id of ids.slice(1)) {
      const older = byId.get(id);
      if (older && isChangeOrder(older) === isChangeOrder(quote)) {
        replaced.add(id);
      }
    }
  }
  const counted = new Set<string>();
  return approved.filter((quote) => {
    if (replaced.has(quote.id)) return false;
    if (isChangeOrder(quote)) return true;
    const original = originalOf.get(quote.id)!;
    if (counted.has(original)) return false;
    counted.add(original);
    return true;
  });
}

/**
 * For a revision whose work already has a job: links the revision to it, so the
 * job bills the new terms and no second job is made. `accepted` is true when
 * another version was approved before, so its deposit and booking steps ran.
 */
async function linkRevisionToExistingJob(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quote: { id: string; kind: string; supersedesQuoteId: string | null },
): Promise<{ accepted: boolean } | null> {
  if (!quote.supersedesQuoteId || quote.kind === "CHANGE_ORDER") return null;
  await lockRevisionChain(transaction, companyId, quote);
  const { job, chain } = await findJobAcrossRevisions(
    transaction,
    companyId,
    quote,
  );
  if (!job) return null;
  await transaction.quote.updateMany({
    where: { id: quote.id, companyId, jobId: null },
    data: { jobId: job.id },
  });
  const earlier = await transaction.quote.findFirst({
    where: {
      companyId,
      id: { in: chain.filter((id) => id !== quote.id) },
      status: "APPROVED",
    },
    select: { id: true },
  });
  return { accepted: earlier !== null };
}

/**
 * True when a deposit on this quote no longer decides the request's fate: its
 * work has a job, or a newer revision has been approved.
 */
export async function isWorkStillLive(
  transaction: Prisma.TransactionClient,
  companyId: string,
  quoteId: string,
): Promise<boolean> {
  const quote = await transaction.quote.findFirst({
    where: { id: quoteId, companyId },
    select: { id: true, supersedesQuoteId: true },
  });
  if (!quote) return false;
  await lockRevisionChain(transaction, companyId, quote);
  const { job, newerApproved } = await findJobAcrossRevisions(
    transaction,
    companyId,
    quote,
  );
  return job !== null || newerApproved;
}

/**
 * Office action: the job for an APPROVED quote that has none (a booking or
 * deposit gate left it waiting). Returns the existing job, `created: false`,
 * when this quote or any revision of it already has one.
 *
 * It deliberately skips the booking gate (the office is booking the work
 * itself) but never the deposit gate. Acceptance stops at the first gate that
 * waits, so the deposit invoice may not exist yet: the refusal issues it, and
 * paying it creates the job through the normal settlement path.
 */
export async function createJobForApprovedQuote(
  context: AuthContext,
  quoteId: string,
) {
  const run = () =>
    prisma.$transaction(
      async (transaction) => {
        // Serializes repeat clicks. An advisory lock, not a row lock, so it
        // cannot deadlock against the payment and booking paths.
        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quote-job:${quoteId}`}))`;
        const { companyId } = context;
        if (await isCompanyCancelledForWrite(transaction, companyId)) {
          throw new AppError(
            "COMPANY_CANCELLED",
            "This company's account is cancelled, so changes are turned off.",
            403,
          );
        }
        const quote = await transaction.quote.findFirst({
          where: { id: quoteId, companyId },
          select: {
            id: true,
            status: true,
            kind: true,
            supersedesQuoteId: true,
            serviceRequestId: true,
            customer: { select: { status: true } },
            serviceRequest: { select: { status: true } },
          },
        });
        if (!quote) {
          throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
        }
        if (quote.status !== "APPROVED") {
          throw new AppError(
            "QUOTE_NOT_ACCEPTED",
            "Only an approved quote can become a job",
            409,
          );
        }

        const { job: existing, newerApproved } = await findJobAcrossRevisions(
          transaction,
          companyId,
          quote,
        );
        if (existing) return { job: existing, created: false };

        if (newerApproved) {
          throw new AppError(
            "QUOTE_SUPERSEDED",
            "A newer version of this quote was approved. Create the job from that one.",
            409,
          );
        }
        if (quote.kind === "CHANGE_ORDER") {
          throw new AppError(
            "QUOTE_JOB_NOT_SUPPORTED",
            "A change order adds to a job that already exists, so it cannot start a new one",
            422,
          );
        }
        if (!quote.serviceRequest) {
          throw new AppError(
            "QUOTE_JOB_NOT_SUPPORTED",
            "This quote has no service request, so there is no address for the job. Add the job from the Jobs screen.",
            422,
          );
        }
        if (!["QUOTED", "ACCEPTED"].includes(quote.serviceRequest.status)) {
          throw new AppError(
            "QUOTE_REQUEST_NOT_OPEN",
            "The service request for this quote is no longer open",
            409,
          );
        }
        if (quote.customer.status !== "ACTIVE") {
          throw new AppError(
            "JOB_INVALID_REFERENCES",
            "This customer is archived",
            422,
          );
        }
        if (
          await isDepositOutstanding(transaction, {
            companyId,
            quoteId,
            serviceRequestId: quote.serviceRequestId,
          })
        ) {
          // Returned, not thrown: throwing would roll the invoice back.
          return { depositUnpaid: true as const };
        }

        const made = await createJobFromQuote(transaction, {
          companyId,
          quoteId,
          actorUserId: context.userId,
        });
        const job = await transaction.job.findFirstOrThrow({
          where: { id: made!.id, companyId },
          select: JOB_SUMMARY,
        });
        return { job, created: true };
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

  // The payment or booking path can create the job first and win the unique
  // sourceQuoteId. A second run then finds and returns that job.
  const result = await run().catch((error: unknown) => {
    if ((error as { code?: string }).code === "P2002") return run();
    throw error;
  });
  if ("depositUnpaid" in result) {
    throw new AppError(
      "QUOTE_DEPOSIT_UNPAID",
      "The deposit for this quote has not been paid yet. Collect the deposit invoice first.",
      409,
    );
  }
  return result;
}

/**
 * Phase 5.5 — resumes an accepted quote whose BookingGate returned WAIT.
 * Called when a SELF_SERVE_WINDOWS hold is confirmed: creates the job
 * (idempotent) and, when the hold carries a technician, schedules it.
 *
 * Returns "DEPOSIT_UNPAID" instead of creating a job while the deposit is
 * owed. The caller must then leave the hold unconfirmed and commit, so the
 * issued deposit invoice survives.
 */
export async function resumeAcceptedQuoteBooking(
  transaction: Prisma.TransactionClient,
  input: {
    companyId: string;
    quoteId: string;
    actorUserId?: string | null;
    schedule?: {
      technicianId: string;
      windowStart: Date;
      windowEnd: Date;
    };
  },
): Promise<{ id: string } | "DEPOSIT_UNPAID" | null> {
  // Same lock as createJobForApprovedQuote, so office and booking serialize.
  await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quote-job:${input.quoteId}`}))`;
  if (await isCompanyCancelledForWrite(transaction, input.companyId)) {
    throw new AppError(
      "COMPANY_CANCELLED",
      "This company's account is cancelled, so changes are turned off.",
      403,
    );
  }
  const quote = await transaction.quote.findFirst({
    where: { id: input.quoteId, companyId: input.companyId },
    select: {
      id: true,
      status: true,
      kind: true,
      supersedesQuoteId: true,
      serviceRequestId: true,
      serviceRequest: { select: { status: true } },
    },
  });
  if (!quote || quote.status !== "APPROVED" || !quote.serviceRequestId) {
    throw new AppError(
      "QUOTE_NOT_ACCEPTED",
      "Quote has not been accepted",
      409,
    );
  }
  // A change order never starts or schedules a job from a booking.
  const revisions =
    quote.kind === "CHANGE_ORDER"
      ? null
      : await findJobAcrossRevisions(transaction, input.companyId, quote);
  const existing = revisions?.job ?? null;
  if (revisions && !existing) {
    if (revisions.newerApproved) {
      throw new AppError(
        "QUOTE_SUPERSEDED",
        "A newer version of this quote was approved, so this one cannot be booked.",
        409,
      );
    }
    // A closed request falls through to createJobFromQuote's transition
    // check, with no deposit invoice issued.
    if (
      ["QUOTED", "ACCEPTED"].includes(quote.serviceRequest?.status ?? "") &&
      (await isDepositOutstanding(transaction, {
        companyId: input.companyId,
        quoteId: quote.id,
        serviceRequestId: quote.serviceRequestId,
      }))
    ) {
      return "DEPOSIT_UNPAID";
    }
  }

  const job = existing ?? (await createJobFromQuote(transaction, input));
  if (job && input.schedule) {
    await transaction.job.updateMany({
      where: { id: job.id, companyId: input.companyId, status: "NEW" },
      data: {
        assignedTechnicianId: input.schedule.technicianId,
        scheduledStart: input.schedule.windowStart,
        scheduledEnd: input.schedule.windowEnd,
        status: "SCHEDULED",
      },
    });
  }
  return job;
}

export async function processQuoteResponse(
  options: ProcessQuoteResponseOptions,
) {
  const { quoteId, companyId, jobId, action, source, actorUserId } = options;
  const now = options.now ?? new Date();
  let decisionEventId: string | undefined;

  await prisma.$transaction(async (transaction) => {
    const result = await transaction.quote.updateMany({
      where: {
        id: quoteId,
        companyId,
        status: "SENT",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      data: {
        status: action,
        ...(action === "APPROVED" ? { approvedAt: now } : { declinedAt: now }),
      },
    });

    if (result.count !== 1) {
      const current = await transaction.quote.findFirst({
        where: { id: quoteId, companyId },
        select: { status: true, expiresAt: true },
      });
      if (current?.status === action) {
        return;
      }
      if (
        current?.status === "EXPIRED" ||
        (current?.expiresAt && current.expiresAt.getTime() <= now.getTime())
      ) {
        throw new AppError("QUOTE_EXPIRED", "This quote link has expired", 410);
      }
      throw new AppError(
        "QUOTE_ALREADY_RESOLVED",
        "Quote has already been resolved",
        409,
      );
    }

    const quote = await transaction.quote.findFirstOrThrow({
      where: { id: quoteId, companyId },
      select: {
        customerId: true,
        serviceRequestId: true,
        kind: true,
        supersedesQuoteId: true,
        assumptions: true,
        exclusions: true,
        subtotalMinor: true,
        discountMinor: true,
        taxMinor: true,
        totalMinor: true,
        currency: true,
        depositMinor: true,
        items: {
          orderBy: { sortOrder: "asc" },
          select: {
            description: true,
            quantity: true,
            unitPriceMinor: true,
            totalMinor: true,
            sortOrder: true,
          },
        },
      },
    });

    const decision = await transaction.quoteApprovalEvent.create({
      data: {
        companyId,
        quoteId,
        actorUserId: actorUserId ?? null,
        action,
        source,
        reason: options.reason?.trim() || null,
      },
    });
    decisionEventId = decision.id;

    if (action === "APPROVED") {
      await transaction.quoteAcceptance.create({
        data: {
          quoteId,
          companyId,
          acceptedByType: source === "STAFF" ? "STAFF" : "PORTAL",
          actorUserId: actorUserId ?? null,
          portalSessionId: options.portalSessionId ?? null,
          subtotalMinor: quote.subtotalMinor,
          discountMinor: quote.discountMinor,
          taxMinor: quote.taxMinor,
          totalMinor: quote.totalMinor,
          currency: quote.currency,
          depositMinor: quote.depositMinor ?? 0n,
          itemsSnapshot: quote.items.map((item) => ({
            description: item.description,
            quantity: item.quantity.toString(),
            unitPriceMinor: item.unitPriceMinor.toString(),
            totalMinor: item.totalMinor.toString(),
            sortOrder: item.sortOrder,
          })),
          termsSnapshot: {
            assumptions: quote.assumptions,
            exclusions: quote.exclusions,
          },
          userAgentHash: options.userAgentHash,
          acceptedAt: now,
        },
      });

      // Phase 4.4: evaluate acceptance gates inside the same transaction.
      // A WAIT leaves a durable state — request ACCEPTED, no job — that
      // the gate's completion path resumes via createJobFromQuote.
      let gateWaitReason: string | undefined;
      const revisedJob = await linkRevisionToExistingJob(
        transaction,
        companyId,
        {
          id: quoteId,
          kind: quote.kind,
          supersedesQuoteId: quote.supersedesQuoteId,
        },
      );
      // Work already accepted and booked as a job is not gated again, so a
      // revision never asks for a second deposit.
      for (const gate of revisedJob?.accepted ? [] : QUOTE_ACCEPTANCE_GATES) {
        const verdict = await gate.evaluate({
          companyId,
          quoteId,
          serviceRequestId: quote.serviceRequestId,
          transaction,
        });
        if (verdict.result === "WAIT") {
          gateWaitReason = verdict.reason ?? gate.name;
          break;
        }
      }

      if (quote.serviceRequestId) {
        const request = await transaction.serviceRequest.findFirstOrThrow({
          where: { id: quote.serviceRequestId, companyId },
          select: {
            id: true,
            customerId: true,
            serviceAddressId: true,
            serviceCategory: true,
            description: true,
            priority: true,
            status: true,
          },
        });
        if (request.status !== "ACCEPTED") {
          assertRequestTransition(request.status, "ACCEPTED");
          await transaction.serviceRequest.update({
            where: { id: request.id },
            data: { status: "ACCEPTED" },
          });
          await transaction.serviceRequestEvent.create({
            data: {
              companyId,
              requestId: request.id,
              actorUserId: actorUserId ?? null,
              type: "STATUS_CHANGED",
              fromStatus: request.status,
              toStatus: "ACCEPTED",
              metadata: gateWaitReason
                ? { acceptanceGate: gateWaitReason }
                : undefined,
            },
          });
        }

        if (gateWaitReason === undefined && !revisedJob) {
          await createJobFromQuote(transaction, {
            companyId,
            quoteId,
            actorUserId,
          });
        }
      }
    }
    if (action === "DECLINED" && quote.serviceRequestId) {
      await recomputeRequestStatusAfterQuoteEvent(transaction, {
        companyId,
        requestId: quote.serviceRequestId,
        toStatus: "DECLINED",
        actorUserId: actorUserId ?? null,
      });
    }

    if (action === "APPROVED" && jobId) {
      const job = await transaction.job.findFirst({
        where: { id: jobId, companyId },
        select: {
          id: true,
          status: true,
          scheduledStart: true,
        },
      });

      if (job && job.status === "QUOTING") {
        const nextStatus = job.scheduledStart ? "SCHEDULED" : "NEW";
        await transaction.job.update({
          where: { id: job.id },
          data: { status: nextStatus },
        });

        let historyActorId = actorUserId;
        if (!historyActorId) {
          const fallbackMember = await transaction.companyMember.findFirst({
            where: { companyId, role: "OWNER", status: "ACTIVE" },
            select: { userId: true },
          });
          historyActorId = fallbackMember?.userId;
        }

        if (historyActorId) {
          await transaction.jobStatusHistory.create({
            data: {
              companyId,
              jobId: job.id,
              actorUserId: historyActorId,
              fromStatus: "QUOTING",
              toStatus: nextStatus,
              reason:
                source === "STAFF"
                  ? "Quote approved by staff"
                  : "Quote approved by customer via shared link",
            },
          });
        }
      }
    }
  });

  // A repeat of a decision already recorded changes nothing: nothing to send.
  if (!decisionEventId) return;
  void notificationPublisher.publish({
    type: action === "APPROVED" ? "QUOTE_APPROVED" : "QUOTE_DECLINED",
    companyId,
    quoteId,
    occurrenceId: decisionEventId,
  });
}

export async function respondToQuote(
  context: AuthContext,
  quoteId: string,
  action: QuoteApprovalActionValue,
  reason?: string,
) {
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, companyId: context.companyId },
    select: {
      id: true,
      companyId: true,
      status: true,
      expiresAt: true,
      jobId: true,
    },
  });
  if (!quote) {
    throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  }

  if (quote.status === action) {
    return getQuote(context, quoteId);
  }

  const now = new Date();
  const isPastExpiry =
    quote.expiresAt !== null && quote.expiresAt.getTime() <= now.getTime();
  const isExpired =
    quote.status === "EXPIRED" ||
    (quote.status !== "APPROVED" &&
      quote.status !== "DECLINED" &&
      isPastExpiry);

  if (isExpired) {
    if (quote.status !== "EXPIRED") {
      await prisma.quote.updateMany({
        where: { id: quote.id, status: { in: ["DRAFT", "SENT"] } },
        data: { status: "EXPIRED" },
      });
    }
    throw new AppError("QUOTE_EXPIRED", "This quote has expired", 410);
  }

  if (quote.status !== "SENT") {
    throw new AppError(
      "QUOTE_ALREADY_RESOLVED",
      "Quote has already been resolved",
      409,
    );
  }

  // Phase 4.7: staff accept-on-behalf requires an audit reason, recorded
  // on the QuoteApprovalEvent. Only enforced on a real transition — an
  // idempotent repeat of the same decision returns early above.
  if (action === "APPROVED" && !reason?.trim()) {
    throw new AppError(
      "VALIDATION_FAILED",
      "A reason is required when approving on behalf of the customer",
      422,
    );
  }

  await processQuoteResponse({
    quoteId: quote.id,
    companyId: quote.companyId,
    jobId: quote.jobId,
    action,
    source: "STAFF",
    actorUserId: context.userId,
    reason,
    now,
  });

  return getQuote(context, quoteId);
}

/**
 * Phase 4.5 — ask-a-question on a quote. Posts a CUSTOMER message on the
 * linked service request (reusing the 3.4 conversation) without touching
 * the quote status, and notifies staff. Only meaningful for request-linked
 * quotes that are still open.
 */
export async function askQuoteQuestion(
  context: { companyId: string; customerId: string; sessionId?: string },
  quoteId: string,
  jobId: string | null,
  body: string,
) {
  const quote = await prisma.quote.findFirst({
    where: {
      id: quoteId,
      companyId: context.companyId,
      customerId: context.customerId,
      ...(jobId ? { jobId } : {}),
    },
    select: { id: true, status: true, serviceRequestId: true },
  });
  if (!quote) {
    throw new AppError("RESOURCE_NOT_FOUND", "Quote not found", 404);
  }
  if (!quote.serviceRequestId) {
    throw new AppError(
      "QUOTE_NOT_LINKED_TO_REQUEST",
      "This quote is not linked to a service request",
      422,
    );
  }
  if (quote.status !== "SENT" && quote.status !== "APPROVED") {
    throw new AppError(
      "QUOTE_ALREADY_RESOLVED",
      "Questions can only be asked on open quotes",
      409,
    );
  }
  const message = await prisma.serviceRequestMessage.create({
    data: {
      companyId: context.companyId,
      requestId: quote.serviceRequestId,
      authorType: "CUSTOMER",
      portalSessionId: context.sessionId ?? null,
      body: body.trim(),
    },
  });
  void notificationPublisher.publish({
    type: "REQUEST_INFO_PROVIDED",
    companyId: context.companyId,
    requestId: quote.serviceRequestId,
    occurrenceId: message.id,
  });
  return jsonSafe(message);
}

export async function sweepExpiredQuotes(
  now = new Date(),
): Promise<{ expiredCount: number }> {
  // Capture the SENT quotes about to lapse so their requests can be
  // recomputed — a request returns to EXPIRED only when no other quote
  // is still SENT or APPROVED (Phase 4.5).
  const expiring = await prisma.quote.findMany({
    where: {
      status: "SENT",
      expiresAt: { lte: now },
      serviceRequestId: { not: null },
    },
    select: { companyId: true, serviceRequestId: true },
  });
  const result = await prisma.quote.updateMany({
    where: {
      status: { in: ["DRAFT", "SENT"] },
      expiresAt: { lte: now },
    },
    data: {
      status: "EXPIRED",
    },
  });
  const affected = new Map<string, { companyId: string; requestId: string }>();
  for (const quote of expiring) {
    if (quote.serviceRequestId) {
      affected.set(`${quote.companyId}:${quote.serviceRequestId}`, {
        companyId: quote.companyId,
        requestId: quote.serviceRequestId,
      });
    }
  }
  for (const target of affected.values()) {
    await prisma.$transaction((transaction) =>
      recomputeRequestStatusAfterQuoteEvent(transaction, {
        ...target,
        toStatus: "EXPIRED",
      }),
    );
  }
  return { expiredCount: result.count };
}
