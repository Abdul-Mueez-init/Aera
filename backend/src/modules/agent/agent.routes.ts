/**
 * Phase 3.1, Batch B - /api/v1/agent read endpoints for the AI voice agent.
 *
 * Mounted by app.ts only when AGENT_API_ENABLED is true; otherwise none of
 * these paths exist. Order of every request:
 *   IP limiter -> requireAgent (key) -> per-credential limiter -> dialled
 *   number pinned to the key's company -> handler.
 * Reads are structured-logged (identifiers and outcomes only). They write no
 * audit rows: AgentAction records what the agent WROTE.
 */
import { Router } from "express";
import { z } from "zod";
import { QuoteFollowUpOutcome } from "../../generated/prisma/index.js";
import { logger } from "../../common/logger.js";
import { env } from "../../config/env.js";
import {
  agentPreAuthRateLimiter,
  agentReadRateLimiter,
  agentWriteRateLimiter,
} from "../../common/rateLimit.js";
import { requireAgent } from "./agent.auth.js";
import {
  requireDialledNumber,
  requireDialledNumberInBody,
} from "./agent.pinning.js";
import { retellRouter } from "./agent.retell.js";
import {
  addressSchema,
  callerEmail,
  callerNameShape,
  e164Phone,
  issueSchema,
  preferredWindowSchema,
  triageSchema,
  unitSchema,
  validationFailed,
} from "./agent.schemas.js";
import { createAgentRequest } from "./agent.write.service.js";
import {
  AGENT_MAX_DURATION_MINUTES,
  AGENT_MIN_DURATION_MINUTES,
  getAgentAvailability,
  getAgentCompany,
} from "./agent.service.js";
import {
  FOLLOW_UP_NOTE_MAX_LENGTH,
  getFollowUpCallList,
  recordFollowUpOutcome,
} from "./agent.follow-up.service.js";

const router = Router();

// strictObject: an unknown parameter (notably serviceId) is refused instead of
// being silently ignored, so a caller never believes a filter was applied.
const availabilityQuerySchema = z.strictObject({
  dialledNumber: z.string(),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  durationMinutes: z.coerce
    .number()
    .int()
    .min(AGENT_MIN_DURATION_MINUTES)
    .max(AGENT_MAX_DURATION_MINUTES),
});

const companyQuerySchema = z.strictObject({ dialledNumber: z.string() });

// strictObject all the way down: an unknown key anywhere - above all priority,
// price or budget, which the agent may not set - is a 422, never ignored. The
// pieces are shared with the Retell adapter in agent.schemas.ts.
const createRequestBodySchema = z.strictObject({
  dialledNumber: z.string(),
  callId: z.string().trim().min(1).max(128).optional(),
  caller: z.strictObject({
    ...callerNameShape,
    phone: e164Phone,
    email: callerEmail,
  }),
  address: addressSchema,
  issue: issueSchema,
  preferredWindow: preferredWindowSchema.optional(),
  unit: unitSchema.optional(),
  // Phase 3.3: a controlled enum, never a priority. Omitted means NORMAL.
  triage: triageSchema.optional(),
});

// Phase 3.5. strictObject: an unknown key (a price, a phone number) is a 422.
const followUpOutcomeBodySchema = z.strictObject({
  dialledNumber: z.string(),
  quoteId: z.uuid(),
  callId: z.string().trim().min(1).max(128),
  outcome: z.enum(QuoteFollowUpOutcome),
  note: z.string().trim().max(FOLLOW_UP_NOTE_MAX_LENGTH).optional(),
});

router.use(agentPreAuthRateLimiter);
router.use(requireAgent);
router.use((_request, response, next) => {
  response.setHeader("Cache-Control", "no-store");
  next();
});

router.get(
  "/company",
  agentReadRateLimiter,
  requireDialledNumber,
  async (request, response) => {
    const parsed = companyQuerySchema.safeParse(request.query);
    if (!parsed.success) throw validationFailed(parsed.error);
    const agent = request.agent!;
    const data = await getAgentCompany(agent);
    logger.info(
      {
        credentialId: agent.credentialId,
        companyId: agent.companyId,
        endpoint: "GET /agent/company",
        state: data.state,
      },
      "Agent read",
    );
    response.status(200).json({ data });
  },
);

router.get(
  "/availability",
  agentReadRateLimiter,
  requireDialledNumber,
  async (request, response) => {
    const parsed = availabilityQuerySchema.safeParse(request.query);
    if (!parsed.success) throw validationFailed(parsed.error);
    const agent = request.agent!;
    const data = await getAgentAvailability(agent, {
      startsAt: new Date(parsed.data.startsAt),
      endsAt: new Date(parsed.data.endsAt),
      durationMinutes: parsed.data.durationMinutes,
    });
    logger.info(
      {
        credentialId: agent.credentialId,
        companyId: agent.companyId,
        endpoint: "GET /agent/availability",
        durationMinutes: parsed.data.durationMinutes,
        status: data.status,
        state: data.state,
        windowCount: data.windows.length,
      },
      "Agent read",
    );
    response.status(200).json({ data });
  },
);

router.post(
  "/requests",
  agentWriteRateLimiter,
  requireDialledNumberInBody,
  async (request, response) => {
    const parsed = createRequestBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw validationFailed(parsed.error);
    const { dialledNumber: _dialled, preferredWindow, ...rest } = parsed.data;
    void _dialled;
    const agent = request.agent!;
    const data = await createAgentRequest(agent, {
      ...rest,
      preferredWindow: preferredWindow
        ? {
            startsAt: new Date(preferredWindow.startsAt),
            endsAt: new Date(preferredWindow.endsAt),
          }
        : undefined,
    });
    logger.info(
      {
        credentialId: agent.credentialId,
        companyId: agent.companyId,
        endpoint: "POST /agent/requests",
        replayed: data.replayed,
        customer: data.customer,
        unitRecorded: data.unitRecorded,
        triage: parsed.data.triage ?? "NORMAL",
      },
      "Agent write",
    );
    response.status(data.replayed ? 200 : 201).json({ data });
  },
);

// Phase 3.5: Aera only lists who may be called and records what happened. It
// never dials. AGENT_FOLLOW_UP_ENABLED gates the call list only: recording
// stays open so a do-not-call from a call already made is never refused.
if (env.AGENT_FOLLOW_UP_ENABLED) {
  router.get(
    "/quote-follow-ups",
    agentReadRateLimiter,
    requireDialledNumber,
    async (request, response) => {
      const parsed = companyQuerySchema.safeParse(request.query);
      if (!parsed.success) throw validationFailed(parsed.error);
      const agent = request.agent!;
      const data = await getFollowUpCallList(agent);
      logger.info(
        {
          credentialId: agent.credentialId,
          companyId: agent.companyId,
          endpoint: "GET /agent/quote-follow-ups",
          state: data.state,
          quoteCount: data.quotes.length,
          skippedNoUsablePhone: data.skippedNoUsablePhone,
        },
        "Agent read",
      );
      response.status(200).json({ data });
    },
  );
}

router.post(
  "/quote-follow-ups/outcomes",
  agentWriteRateLimiter,
  requireDialledNumberInBody,
  async (request, response) => {
    const parsed = followUpOutcomeBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw validationFailed(parsed.error);
    const { dialledNumber: _dialled, ...input } = parsed.data;
    void _dialled;
    const agent = request.agent!;
    const data = await recordFollowUpOutcome(agent, input);
    logger.info(
      {
        credentialId: agent.credentialId,
        companyId: agent.companyId,
        endpoint: "POST /agent/quote-follow-ups/outcomes",
        quoteId: data.quoteId,
        outcome: data.outcome,
        replayed: data.replayed,
      },
      "Agent write",
    );
    response.status(data.replayed ? 200 : 201).json({ data });
  },
);

// Phase 3.2: the Retell envelope adapter. Behind the same middleware above
// (IP limiter, key, no-store); the contract of every route above is unchanged.
router.use("/retell", retellRouter);

export { router as agentRouter };
