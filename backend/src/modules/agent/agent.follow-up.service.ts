/**
 * Phase 3.5 - outbound follow-up on unsold quotes. Aera lists who may be
 * called and records what happened; dialling happens outside Aera. Nothing
 * here returns a price or a total.
 *
 * A quote is listed when ALL of these hold:
 *  - it is in the 1.16 queue's WAITING bucket (SENT, not expired), was sent at
 *    least 72 hours ago and is not a change order;
 *  - the customer is active and has a diallable number;
 *  - it has fewer than 2 recorded attempts and none with a closing outcome;
 *  - no attempt on the quote or on that number in the last 72 hours;
 *  - the customer never said do-not-call, and the number was never reported
 *    do-not-call or wrong.
 * One quote per number per list, the longest waiting first.
 *
 * The limits are enforced when the list is built, from REPORTED outcomes. A
 * caller that dials and never reports, or runs twice at once, is not stopped.
 */
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import type { QuoteFollowUpOutcome } from "../../generated/prisma/index.js";
import { waitingWhere } from "../quotes/quote-follow-up.service.js";
import type { AgentContext } from "./agent.auth.js";
import { normalizeE164 } from "./agent.credentials.js";
import { bodyFingerprint } from "./agent.fingerprint.js";

export const FOLLOW_UP_MIN_AGE_HOURS = 72;
export const FOLLOW_UP_MIN_GAP_HOURS = 72;
export const FOLLOW_UP_MAX_ATTEMPTS = 2;
export const FOLLOW_UP_LIST_LIMIT = 50;
export const FOLLOW_UP_NOTE_MAX_LENGTH = 500;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NANP_COUNTRIES = new Set(["US", "CA"]);

/** No further calls about the same quote. */
const CLOSING_OUTCOMES: QuoteFollowUpOutcome[] = [
  "INTERESTED",
  "DECLINED",
  "WRONG_NUMBER",
  "DO_NOT_CALL",
];
/** No further calls to the same number, whatever the quote. */
const NUMBER_BLOCKING_OUTCOMES: QuoteFollowUpOutcome[] = [
  "WRONG_NUMBER",
  "DO_NOT_CALL",
];

function digitsOf(phone: string | null): string {
  return (phone ?? "").replace(/[^0-9]/g, "");
}

/** Compares numbers written with and without a country code. */
function numberKey(digits: string | null): string | null {
  return digits ? digits.slice(-10) : null;
}

/**
 * A stored free-text phone as E.164, or null when it cannot be dialled safely.
 * "+1" is assumed only for a 10-digit number of a customer whose addresses are
 * all in the US or Canada; no other country is ever guessed.
 */
export function toDialableNumber(
  phone: string | null,
  countryCodes: string[],
): string | null {
  const compact = (phone ?? "").replace(/[\s().-]/g, "");
  const exact = normalizeE164(compact);
  if (exact !== null) return exact;
  const isNanpCustomer =
    countryCodes.length > 0 &&
    countryCodes.every((code) => NANP_COUNTRIES.has(code.toUpperCase()));
  return isNanpCustomer && /^[2-9][0-9]{9}$/.test(compact)
    ? `+1${compact}`
    : null;
}

export interface FollowUpCall {
  quoteId: string;
  customerFirstName: string;
  phone: string;
  quoteAgeDays: number;
  attemptCount: number;
}

export async function getFollowUpCallList(agent: AgentContext): Promise<{
  state: "ACTIVE" | "CANCELLED";
  quotes: FollowUpCall[];
  skippedNoUsablePhone: number;
}> {
  // requireAgent lets a cancelled company read, so it is excluded here.
  if (agent.companyCancelledAt !== null) {
    return { state: "CANCELLED", quotes: [], skippedNoUsablePhone: 0 };
  }
  const { companyId } = agent;
  const now = new Date();
  const gapStart = new Date(now.getTime() - FOLLOW_UP_MIN_GAP_HOURS * HOUR_MS);

  const candidates = await prisma.quote.findMany({
    where: {
      AND: [
        waitingWhere(companyId, now),
        {
          kind: { not: "CHANGE_ORDER" },
          sentAt: {
            lte: new Date(now.getTime() - FOLLOW_UP_MIN_AGE_HOURS * HOUR_MS),
          },
          customer: { is: { status: "ACTIVE", deletedAt: null } },
          followUpAttempts: { none: { outcome: { in: CLOSING_OUTCOMES } } },
        },
      ],
    },
    orderBy: [{ sentAt: "asc" }, { id: "asc" }],
    // No totals, items or currency are ever loaded.
    select: {
      id: true,
      customerId: true,
      sentAt: true,
      customer: {
        select: {
          firstName: true,
          phone: true,
          serviceAddresses: { select: { countryCode: true } },
        },
      },
    },
  });

  // Only the history that can exclude a candidate: permanent blocks, anything
  // inside the gap, and the candidates' own attempts.
  const history = await prisma.quoteFollowUpAttempt.findMany({
    where: {
      companyId,
      OR: [
        { outcome: { in: NUMBER_BLOCKING_OUTCOMES } },
        { createdAt: { gt: gapStart } },
        { quoteId: { in: candidates.map((quote) => quote.id) } },
      ],
    },
    select: {
      quoteId: true,
      customerId: true,
      phoneDigits: true,
      outcome: true,
      createdAt: true,
    },
  });

  const doNotCallCustomers = new Set<string>();
  const blockedNumbers = new Set<string>();
  const recentNumbers = new Set<string>();
  const recentQuotes = new Set<string>();
  const attemptCounts = new Map<string, number>();
  for (const attempt of history) {
    const key = numberKey(attempt.phoneDigits);
    if (attempt.outcome === "DO_NOT_CALL") {
      doNotCallCustomers.add(attempt.customerId);
    }
    if (key && NUMBER_BLOCKING_OUTCOMES.includes(attempt.outcome)) {
      blockedNumbers.add(key);
    }
    if (attempt.createdAt > gapStart) {
      recentQuotes.add(attempt.quoteId);
      if (key) recentNumbers.add(key);
    }
    attemptCounts.set(
      attempt.quoteId,
      (attemptCounts.get(attempt.quoteId) ?? 0) + 1,
    );
  }

  const quotes: FollowUpCall[] = [];
  const listedNumbers = new Set<string>();
  let skippedNoUsablePhone = 0;
  for (const quote of candidates) {
    const attemptCount = attemptCounts.get(quote.id) ?? 0;
    if (
      attemptCount >= FOLLOW_UP_MAX_ATTEMPTS ||
      recentQuotes.has(quote.id) ||
      doNotCallCustomers.has(quote.customerId)
    ) {
      continue;
    }
    const phone = toDialableNumber(
      quote.customer.phone,
      quote.customer.serviceAddresses.map((address) => address.countryCode),
    );
    if (phone === null) {
      skippedNoUsablePhone += 1;
      continue;
    }
    const key = digitsOf(phone).slice(-10);
    if (
      blockedNumbers.has(key) ||
      recentNumbers.has(key) ||
      listedNumbers.has(key) ||
      quotes.length >= FOLLOW_UP_LIST_LIMIT
    ) {
      continue;
    }
    listedNumbers.add(key);
    quotes.push({
      quoteId: quote.id,
      customerFirstName: quote.customer.firstName,
      phone,
      // Non-null: the query requires sentAt.
      quoteAgeDays: Math.floor(
        (now.getTime() - quote.sentAt!.getTime()) / DAY_MS,
      ),
      attemptCount,
    });
  }
  return { state: "ACTIVE", quotes, skippedNoUsablePhone };
}

export interface FollowUpOutcomeInput {
  quoteId: string;
  callId: string;
  outcome: QuoteFollowUpOutcome;
  note?: string;
}

export interface FollowUpOutcomeResult {
  quoteId: string;
  outcome: QuoteFollowUpOutcome;
  replayed: boolean;
}

/**
 * Records one call. Accepted for any quote of this company that was ever sent,
 * even if it has since been answered or has reached the attempt cap: a
 * do-not-call request must never be refused. It changes nothing on the quote.
 */
export async function recordFollowUpOutcome(
  agent: AgentContext,
  input: FollowUpOutcomeInput,
): Promise<FollowUpOutcomeResult> {
  const { companyId, credentialId } = agent;
  const note = input.note || null;
  const fingerprint = bodyFingerprint({
    quoteId: input.quoteId,
    outcome: input.outcome,
    note,
  });
  const result = { quoteId: input.quoteId, outcome: input.outcome };

  return prisma.$transaction(async (transaction) => {
    // Serialises parallel posts of one callId: the second sees the first's row.
    await transaction.$queryRaw`
      SELECT id FROM companies WHERE id = ${companyId}::uuid FOR UPDATE
    `;
    const existing = await transaction.quoteFollowUpAttempt.findUnique({
      where: { companyId_callId: { companyId, callId: input.callId } },
      select: { bodyFingerprint: true },
    });
    if (existing) {
      if (existing.bodyFingerprint !== fingerprint) {
        throw new AppError(
          "AGENT_CALL_ID_REUSED",
          "This callId was already used with a different request",
          422,
        );
      }
      return { ...result, replayed: true };
    }

    const quote = await transaction.quote.findFirst({
      where: { id: input.quoteId, companyId, sentAt: { not: null } },
      select: { customerId: true, customer: { select: { phone: true } } },
    });
    if (!quote) {
      throw new AppError("RESOURCE_NOT_FOUND", "Not found", 404);
    }
    await transaction.quoteFollowUpAttempt.create({
      data: {
        companyId,
        quoteId: input.quoteId,
        customerId: quote.customerId,
        credentialId,
        callId: input.callId,
        outcome: input.outcome,
        phoneDigits: digitsOf(quote.customer.phone) || null,
        note,
        bodyFingerprint: fingerprint,
      },
    });
    return { ...result, replayed: false };
  });
}
