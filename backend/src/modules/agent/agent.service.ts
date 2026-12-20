/**
 * Phase 3.1, Batch B - what the AI voice agent may READ.
 *
 * Two answers only: who the shop is, and a hint of when it could take a visit.
 * Nothing here returns pricing, capacity, technicians, service ids or any
 * customer data, and nothing here writes (no hold, no audit row; reads are
 * only structured-logged by the routes).
 */
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import { getAvailability } from "../scheduling/booking.service.js";
import { agentTargetNotFound } from "./agent.pinning.js";
import type { AgentContext } from "./agent.auth.js";

export type AgentCompanyState = "ACTIVE" | "CANCELLED";
export type AgentAvailabilityStatus = "OK" | "NOT_CONFIGURED";

export const AGENT_MAX_RANGE_DAYS = 14;
export const AGENT_MAX_WINDOWS = 20;
export const AGENT_MIN_DURATION_MINUTES = 15;
export const AGENT_MAX_DURATION_MINUTES = 480;

const DAY_MS = 24 * 60 * 60 * 1000;

function stateOf(cancelledAt: Date | null): AgentCompanyState {
  return cancelledAt === null ? "ACTIVE" : "CANCELLED";
}

export async function getAgentCompany(agent: AgentContext) {
  const company = await prisma.company.findUnique({
    where: { id: agent.companyId },
    select: { name: true, timezone: true, cancelledAt: true },
  });
  if (!company) {
    // Deleted between authentication and here. Same answer as any other miss.
    throw agentTargetNotFound();
  }
  return {
    name: company.name,
    timezone: company.timezone,
    state: stateOf(company.cancelledAt),
  };
}

export interface AgentAvailabilityInput {
  startsAt: Date;
  endsAt: Date;
  durationMinutes: number;
}

export interface AgentAvailabilityResult {
  status: AgentAvailabilityStatus;
  state: AgentCompanyState;
  windows: Array<{ startsAt: string; endsAt: string }>;
}

export function assertAgentAvailabilityRange(input: AgentAvailabilityInput) {
  if (input.endsAt.getTime() <= input.startsAt.getTime()) {
    throw new AppError(
      "VALIDATION_FAILED",
      "endsAt must be after startsAt",
      422,
    );
  }
  if (
    input.endsAt.getTime() - input.startsAt.getTime() >
    AGENT_MAX_RANGE_DAYS * DAY_MS
  ) {
    throw new AppError(
      "VALIDATION_FAILED",
      `The range can be at most ${AGENT_MAX_RANGE_DAYS} days`,
      422,
    );
  }
}

/**
 * A hint of the earliest free windows. The existing availability engine does
 * the work (one implementation of "free"); this function only guards its
 * edges and strips everything but the window times.
 */
export async function getAgentAvailability(
  agent: AgentContext,
  input: AgentAvailabilityInput,
): Promise<AgentAvailabilityResult> {
  assertAgentAvailabilityRange(input);
  const state = stateOf(agent.companyCancelledAt);

  // A cancelled company takes no new work: say so and offer nothing.
  if (state === "CANCELLED") {
    return { status: "OK", state, windows: [] };
  }

  // The engine treats a company with no business hours (and technicians with
  // no hours of their own) as open 24/7. For a voice agent that would mean
  // offering 3am visits to a shop that never finished setup, so the empty
  // case is stopped here, before the engine is asked.
  const businessHoursRows = await prisma.companyBusinessHours.count({
    where: { companyId: agent.companyId },
  });
  if (businessHoursRows === 0) {
    return { status: "NOT_CONFIGURED", state, windows: [] };
  }

  const computed = await getAvailability(
    { companyId: agent.companyId },
    input.startsAt,
    input.endsAt,
    input.durationMinutes,
  );

  const now = Date.now();
  // The engine's windows also carry `capacity`; only the times leave here.
  // (Its dates arrive JSON-serialised, so go through Date either way.)
  const windows = computed.windows
    .map((window) => ({
      startsAt: new Date(window.startsAt),
      endsAt: new Date(window.endsAt),
    }))
    .filter((window) => window.startsAt.getTime() > now)
    .slice(0, AGENT_MAX_WINDOWS)
    .map((window) => ({
      startsAt: window.startsAt.toISOString(),
      endsAt: window.endsAt.toISOString(),
    }));

  return { status: "OK", state, windows };
}
