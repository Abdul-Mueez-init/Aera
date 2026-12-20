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
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import {
  agentPreAuthRateLimiter,
  agentReadRateLimiter,
} from "../../common/rateLimit.js";
import { requireAgent } from "./agent.auth.js";
import { requireDialledNumber } from "./agent.pinning.js";
import {
  AGENT_MAX_DURATION_MINUTES,
  AGENT_MIN_DURATION_MINUTES,
  getAgentAvailability,
  getAgentCompany,
} from "./agent.service.js";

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

function validationFailed(error: z.ZodError): AppError {
  return new AppError(
    "VALIDATION_FAILED",
    error.issues
      .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
      .join(", "),
    422,
  );
}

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

export { router as agentRouter };
