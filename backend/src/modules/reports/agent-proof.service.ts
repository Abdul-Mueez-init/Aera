/**
 * Phase 3.4 - the owner's "proof" numbers for the AI voice agent, computed
 * ONLY from this company's own rows. Read-only.
 *
 * What is counted, and why each number is honest:
 *
 * - requestsTakenByAi: AgentAction rows (action CREATE_REQUEST) created in the
 *   period. Aera logs a row only when the agent successfully files a request.
 *   There is no call log, so total calls, missed calls and hang-ups are NOT
 *   known and are never reported. (A replayed retry writes no row at all -
 *   agent.write.service.ts returns before the insert - so "duplicates
 *   prevented" cannot be derived and is deliberately absent.)
 * - byTriage: the level the agent reported, read from AgentAction.metadata.
 *   Rows from before Phase 3.3 carry none; they are counted as `notRecorded`
 *   rather than guessed to be NORMAL.
 * - requestsConverted: of those requests, how many have at least one job that
 *   is not cancelled. A job is linked to a request directly
 *   (Job.serviceRequestId) or through the quote that spawned it
 *   (Job.sourceQuote.serviceRequestId).
 * - collected: net money (payments minus COMPLETED refunds) on invoices linked
 *   to those requests - by Invoice.serviceRequestId, by the invoice's job, or
 *   by the invoice's quote (deposit invoices). It is "so far": it follows the
 *   requests created in the period, whenever they were paid. Payments in a
 *   currency other than the company's are counted, not added. No ticket value
 *   is ever estimated.
 *
 * No id lists are passed to the database: cohort membership is expressed as a
 * relation filter, so the query size does not grow with the number of
 * requests.
 */
import { prisma } from "../../db/prisma.js";
import { getCompanyTimezone } from "../ai/tools/timezone.util.js";
import { reportPeriod } from "./owner-summary.service.js";

const CREATE_REQUEST_ACTION = "CREATE_REQUEST";
const TRIAGE_LEVELS = ["SAFETY", "URGENT", "NORMAL"] as const;
type TriageLevel = (typeof TRIAGE_LEVELS)[number];

function triageOf(metadata: unknown): TriageLevel | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const value = (metadata as { triage?: unknown }).triage;
  return TRIAGE_LEVELS.find((level) => level === value) ?? null;
}

export async function getAgentProof(companyId: string, days: number) {
  const [timezone, company] = await Promise.all([
    getCompanyTimezone(companyId),
    prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { defaultCurrency: true },
    }),
  ]);
  const currency = company.defaultCurrency;
  const period = reportPeriod(days, timezone);
  const inPeriod = { gte: period.from, lte: period.to };

  const [actions, lifetimeCount] = await Promise.all([
    prisma.agentAction.findMany({
      where: {
        companyId,
        action: CREATE_REQUEST_ACTION,
        createdAt: inPeriod,
      },
      select: { requestId: true, metadata: true },
    }),
    prisma.agentAction.count({
      where: { companyId, action: CREATE_REQUEST_ACTION },
    }),
  ]);

  const byTriage = { safety: 0, urgent: 0, normal: 0, notRecorded: 0 };
  const cohort = new Set<string>();
  for (const action of actions) {
    cohort.add(action.requestId);
    const level = triageOf(action.metadata);
    if (level === "SAFETY") byTriage.safety += 1;
    else if (level === "URGENT") byTriage.urgent += 1;
    else if (level === "NORMAL") byTriage.normal += 1;
    else byTriage.notRecorded += 1;
  }

  // "This request was taken by the agent in the period", as a relation filter.
  const agentRequest = {
    companyId,
    agentActions: {
      some: { companyId, action: CREATE_REQUEST_ACTION, createdAt: inPeriod },
    },
  };
  const agentJob = {
    companyId,
    OR: [
      { serviceRequest: agentRequest },
      { sourceQuote: { serviceRequest: agentRequest } },
    ],
  };
  const agentInvoice = {
    companyId,
    OR: [
      { serviceRequest: agentRequest },
      { job: agentJob },
      { quote: { serviceRequest: agentRequest } },
    ],
  };

  const [jobs, payments, refunds] = await Promise.all([
    prisma.job.findMany({
      where: agentJob,
      select: {
        status: true,
        serviceRequestId: true,
        sourceQuote: { select: { serviceRequestId: true } },
      },
    }),
    prisma.payment.groupBy({
      by: ["currency"],
      where: { companyId, invoice: agentInvoice },
      _sum: { amountMinor: true },
      _count: { _all: true },
    }),
    prisma.refund.findMany({
      where: {
        companyId,
        status: "COMPLETED",
        payment: { companyId, invoice: agentInvoice },
      },
      select: { amountMinor: true, payment: { select: { currency: true } } },
    }),
  ]);

  // A cancelled job is not a conversion. A job counts for every cohort request
  // it is linked to (directly or through its source quote).
  const converted = new Set<string>();
  let jobsCompleted = 0;
  for (const job of jobs) {
    if (job.status === "CANCELLED") continue;
    const linked = [job.serviceRequestId, job.sourceQuote?.serviceRequestId]
      .filter((key): key is string => typeof key === "string")
      .filter((key) => cohort.has(key));
    if (linked.length === 0) continue;
    if (job.status === "COMPLETED") jobsCompleted += 1;
    for (const key of linked) converted.add(key);
  }

  let collectedMinor = 0n;
  let paymentsCount = 0;
  let excludedOtherCurrencyCount = 0;
  for (const group of payments) {
    if (group.currency === currency) {
      collectedMinor += group._sum.amountMinor ?? 0n;
      paymentsCount += group._count._all;
    } else {
      excludedOtherCurrencyCount += group._count._all;
    }
  }
  for (const refund of refunds) {
    if (refund.payment.currency === currency) {
      collectedMinor -= refund.amountMinor;
    } else {
      excludedOtherCurrencyCount += 1;
    }
  }

  return {
    period: {
      days,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
    },
    currency,
    // True once the agent has ever filed a request for this company, so the
    // screen can tell "not set up / nothing yet" from "quiet period".
    hasEverTakenRequest: lifetimeCount > 0,
    requestsTakenByAi: cohort.size,
    byTriage,
    requestsConverted: converted.size,
    jobsCompleted,
    collected: {
      amountMinor: collectedMinor.toString(),
      paymentsCount,
      excludedOtherCurrencyCount,
    },
  };
}
