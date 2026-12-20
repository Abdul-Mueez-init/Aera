/**
 * Phase 3.1, Batch C - what the AI voice agent may WRITE: one service request
 * per call, with the caller as a customer, their address and (when the agent
 * heard a full make/model) their unit.
 *
 * Everything for one call happens in ONE transaction, under a lock on the
 * company row: customer, address, unit, request number, request, its event and
 * the AgentAction audit row. The lock makes the daily cap exact and makes two
 * parallel posts of the same callId resolve to one request (the second waits,
 * then replays the first's answer). The agent never sets priority, price or
 * budget, and never creates a hold or a job.
 *
 * Phase 3.3: the agent reports a `triage` level from a closed enum
 * (SAFETY / URGENT / NORMAL). The SERVER maps it to the request's priority
 * (TRIAGE_PRIORITY below) and records the level on the request's CREATED event
 * and on the AgentAction audit row. No schema change: priority is the existing
 * ServiceRequest.priority column; the level itself lives in Json metadata.
 */
import { AppError } from "../../common/errors.js";
import { getNextCounter } from "../../common/counters/counter.service.js";
import { logger } from "../../common/logger.js";
import { prisma } from "../../db/prisma.js";
import { notificationPublisher } from "../notifications/notification.port.js";
import type { AgentContext } from "./agent.auth.js";
import { bodyFingerprint } from "./agent.fingerprint.js";
import type { AgentTriage } from "./agent.schemas.js";

export const CREATE_REQUEST_ACTION = "CREATE_REQUEST";
export const AGENT_DAILY_REQUEST_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The only place a triage level becomes a priority. SAFETY and URGENT both
 * land as URGENT: the difference between them is recorded in metadata (and
 * shapes what the agent SAID to the caller), not in a second priority value.
 */
const TRIAGE_PRIORITY: Record<AgentTriage, "URGENT" | "NORMAL"> = {
  SAFETY: "URGENT",
  URGENT: "URGENT",
  NORMAL: "NORMAL",
};

type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Db = typeof prisma | Transaction;

export interface CreateAgentRequestInput {
  /** Telephony call id. With it a retry is idempotent; without, it is not. */
  callId?: string;
  caller: {
    firstName: string;
    lastName: string;
    /** E.164, already validated. */
    phone: string;
    email?: string;
  };
  address: {
    line1: string;
    line2?: string;
    city: string;
    region?: string;
    postalCode?: string;
    /** Two letters, upper case. */
    countryCode: string;
  };
  issue: { summary: string; description: string; category: string };
  /** A preference stored on the request. It books nothing. */
  preferredWindow?: { startsAt: Date; endsAt: Date };
  unit?: { type?: string; make?: string; model?: string };
  /** Controlled enum, already validated. Absent means NORMAL. */
  triage?: AgentTriage;
}

// A type alias, not an interface: it is written to a Json column, and only
// type aliases are assignable to Prisma's JSON input type.
type StoredResult = {
  requestId: string;
  requestNumber: number;
  customer: "NEW" | "EXISTING";
  unitRecorded: boolean;
};

export type AgentRequestResult = StoredResult & { replayed: boolean };

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function key(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** What identifies "the same call asked for the same thing", independent of field order. */
function canonicalBody(input: CreateAgentRequestInput) {
  const triage = input.triage ?? "NORMAL";
  return {
    // Only a non-NORMAL level enters the fingerprint, so (a) an omitted triage
    // and an explicit NORMAL are the same call, and (b) fingerprints stored
    // before Phase 3.3 still match a retry. A retry that changes the level
    // (NORMAL -> SAFETY or back) is a different body: AGENT_CALL_ID_REUSED.
    ...(triage === "NORMAL" ? {} : { triage }),
    caller: input.caller,
    address: input.address,
    issue: input.issue,
    preferredWindow: input.preferredWindow
      ? {
          startsAt: input.preferredWindow.startsAt.toISOString(),
          endsAt: input.preferredWindow.endsAt.toISOString(),
        }
      : undefined,
    unit: input.unit
      ? {
          type: present(input.unit.type),
          make: present(input.unit.make),
          model: present(input.unit.model),
        }
      : undefined,
  };
}

async function findReplay(
  db: Db,
  companyId: string,
  callId: string,
  fingerprint: string,
): Promise<AgentRequestResult | null> {
  const existing = await db.agentAction.findFirst({
    where: { companyId, callId, action: CREATE_REQUEST_ACTION },
    select: { bodyFingerprint: true, result: true },
  });
  if (!existing) return null;
  if (existing.bodyFingerprint !== fingerprint) {
    throw new AppError(
      "AGENT_CALL_ID_REUSED",
      "This callId was already used with a different request",
      422,
    );
  }
  if (existing.result === null) {
    throw new Error(`AgentAction for call ${callId} has no stored result`);
  }
  return { ...(existing.result as unknown as StoredResult), replayed: true };
}

/**
 * Matches a caller to ONE existing customer: ACTIVE, not deleted, same last
 * name (case-insensitive) and same phone digits. Stored phones are free text
 * ("(555) 123-4567"), so both sides are reduced to digits; when both have at
 * least 10 digits the last 10 are compared, which absorbs a missing or present
 * country code. Zero matches or more than one: no match (a new customer is
 * created rather than guessing which of two people is calling).
 */
async function findMatchingCustomer(
  transaction: Transaction,
  companyId: string,
  caller: CreateAgentRequestInput["caller"],
): Promise<string | null> {
  const digits = caller.phone.replace(/[^0-9]/g, "");
  const tail = digits.slice(-10);
  const matches = await transaction.$queryRaw<Array<{ id: string }>>`
    SELECT c."id"
    FROM "customers" c
    WHERE c."companyId" = ${companyId}::uuid
      AND c."status" = 'ACTIVE'
      AND c."deletedAt" IS NULL
      AND c."phone" IS NOT NULL
      AND lower(btrim(c."lastName")) = lower(btrim(${caller.lastName}::text))
      AND (
        regexp_replace(c."phone", '[^0-9]', '', 'g') = ${digits}::text
        OR (
          length(regexp_replace(c."phone", '[^0-9]', '', 'g')) >= 10
          AND length(${digits}::text) >= 10
          AND right(regexp_replace(c."phone", '[^0-9]', '', 'g'), 10) = ${tail}::text
        )
      )
    LIMIT 2
  `;
  return matches.length === 1 ? matches[0].id : null;
}

export async function createAgentRequest(
  agent: AgentContext,
  input: CreateAgentRequestInput,
): Promise<AgentRequestResult> {
  const { companyId, credentialId } = agent;
  const fingerprint = bodyFingerprint(canonicalBody(input));
  const triage: AgentTriage = input.triage ?? "NORMAL";

  // Cheap path first: a retry never needs the lock.
  if (input.callId) {
    const replay = await findReplay(
      prisma,
      companyId,
      input.callId,
      fingerprint,
    );
    if (replay) return replay;
  }

  let outcome: { replay: AgentRequestResult } | { created: StoredResult };
  try {
    outcome = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM companies WHERE id = ${companyId}::uuid FOR UPDATE
      `;

      // Re-check under the lock: a parallel post of the same callId has
      // finished by now, and its answer is the answer.
      if (input.callId) {
        const replay = await findReplay(
          transaction,
          companyId,
          input.callId,
          fingerprint,
        );
        if (replay) return { replay };
      }

      const recent = await transaction.agentAction.count({
        where: {
          companyId,
          action: CREATE_REQUEST_ACTION,
          createdAt: { gte: new Date(Date.now() - DAY_MS) },
        },
      });
      if (recent >= AGENT_DAILY_REQUEST_LIMIT) {
        throw new AppError(
          "AGENT_DAILY_LIMIT",
          "The daily limit of agent-created requests has been reached",
          429,
        );
      }

      // Customer.
      let customerId = await findMatchingCustomer(
        transaction,
        companyId,
        input.caller,
      );
      const customerIsNew = customerId === null;
      if (customerId === null) {
        const customer = await transaction.customer.create({
          data: {
            companyId,
            firstName: input.caller.firstName,
            lastName: input.caller.lastName,
            phone: input.caller.phone,
            email: input.caller.email,
          },
          select: { id: true },
        });
        customerId = customer.id;
      }

      // Address: reuse one of THIS customer's with the same line 1 and postal
      // code (case-insensitive), otherwise add one.
      const addresses = await transaction.serviceAddress.findMany({
        where: { companyId, customerId },
        select: { id: true, line1: true, postalCode: true },
      });
      let serviceAddressId = addresses.find(
        (address) =>
          key(address.line1) === key(input.address.line1) &&
          key(address.postalCode) === key(input.address.postalCode),
      )?.id;
      if (serviceAddressId === undefined) {
        const created = await transaction.serviceAddress.create({
          data: {
            companyId,
            customerId,
            label: "Service address",
            line1: input.address.line1,
            line2: input.address.line2,
            city: input.address.city,
            region: input.address.region,
            postalCode: input.address.postalCode,
            countryCode: input.address.countryCode,
          },
          select: { id: true },
        });
        serviceAddressId = created.id;
      }

      // Unit: type + make + model all heard -> a real Equipment record
      // (an identical unit already at this address is reused, not duplicated).
      // Anything less goes into the request's free-text equipmentInfo only.
      const type = present(input.unit?.type);
      const make = present(input.unit?.make);
      const model = present(input.unit?.model);
      let equipmentId: string | null = null;
      let equipmentInfo: string | undefined;
      if (type && make && model) {
        const existing = await transaction.equipment.findFirst({
          where: {
            companyId,
            customerId,
            serviceAddressId,
            deletedAt: null,
            type: { equals: type, mode: "insensitive" },
            make: { equals: make, mode: "insensitive" },
            model: { equals: model, mode: "insensitive" },
          },
          select: { id: true },
        });
        equipmentId =
          existing?.id ??
          (
            await transaction.equipment.create({
              data: {
                companyId,
                customerId,
                serviceAddressId,
                type,
                make,
                model,
              },
              select: { id: true },
            })
          ).id;
      } else if (type || make || model) {
        equipmentInfo = [
          type && `Type: ${type}`,
          make && `Make: ${make}`,
          model && `Model: ${model}`,
        ]
          .filter(Boolean)
          .join("; ");
      }

      // Request. Priority is never the agent's to set: it is derived here,
      // from the controlled triage level, and nowhere else.
      const requestNumber = await getNextCounter(
        companyId,
        "SERVICE_REQUEST",
        transaction,
      );
      const request = await transaction.serviceRequest.create({
        data: {
          companyId,
          customerId,
          serviceAddressId,
          requestNumber,
          priority: TRIAGE_PRIORITY[triage],
          title: input.issue.summary,
          description: input.issue.description,
          serviceCategory: input.issue.category,
          source: "PHONE",
          preferredWindows: input.preferredWindow
            ? [
                {
                  startsAt: input.preferredWindow.startsAt.toISOString(),
                  endsAt: input.preferredWindow.endsAt.toISOString(),
                },
              ]
            : undefined,
          equipmentInfo,
        },
        select: { id: true },
      });
      await transaction.serviceRequestEvent.create({
        data: {
          companyId,
          requestId: request.id,
          type: "CREATED",
          toStatus: "SUBMITTED",
          metadata: { via: "AGENT", credentialId, triage },
        },
      });

      const result: StoredResult = {
        requestId: request.id,
        requestNumber,
        customer: customerIsNew ? "NEW" : "EXISTING",
        unitRecorded: equipmentId !== null,
      };
      await transaction.agentAction.create({
        data: {
          companyId,
          credentialId,
          action: CREATE_REQUEST_ACTION,
          callId: input.callId ?? null,
          customerId,
          requestId: request.id,
          equipmentId,
          bodyFingerprint: fingerprint,
          result,
          metadata: { triage },
        },
      });
      return { created: result };
    });
  } catch (error) {
    // Defence in depth: the company lock already serialises same-call posts,
    // so this only fires if something wrote the audit row outside this path.
    if (input.callId && isUniqueViolation(error)) {
      const replay = await findReplay(
        prisma,
        companyId,
        input.callId,
        fingerprint,
      );
      if (replay) return replay;
    }
    throw error;
  }

  if ("replay" in outcome) return outcome.replay;

  void notificationPublisher.publish({
    type: "REQUEST_SUBMITTED",
    companyId,
    requestId: outcome.created.requestId,
  });
  logger.info(
    {
      credentialId,
      companyId,
      requestId: outcome.created.requestId,
      customer: outcome.created.customer,
      unitRecorded: outcome.created.unitRecorded,
      triage,
    },
    "Agent request created",
  );
  return { ...outcome.created, replayed: false };
}
