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
  agentWriteRateLimiter,
} from "../../common/rateLimit.js";
import { requireAgent } from "./agent.auth.js";
import { normalizeE164 } from "./agent.credentials.js";
import {
  requireDialledNumber,
  requireDialledNumberInBody,
} from "./agent.pinning.js";
import { createAgentRequest } from "./agent.write.service.js";
import {
  AGENT_MAX_DURATION_MINUTES,
  AGENT_MAX_RANGE_DAYS,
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

/** Optional text: trimmed, and an empty string counts as "not given". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || undefined);

const e164Phone = z.string().transform((value, context) => {
  const normalized = normalizeE164(value);
  if (normalized === null) {
    context.addIssue({
      code: "custom",
      message: "must be in E.164 format, for example +15551234567",
    });
    return z.NEVER;
  }
  return normalized;
});

// strictObject all the way down: an unknown key anywhere - above all priority,
// price or budget, which the agent may not set - is a 422, never ignored.
const createRequestBodySchema = z.strictObject({
  dialledNumber: z.string(),
  callId: z.string().trim().min(1).max(128).optional(),
  caller: z.strictObject({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
    phone: e164Phone,
    email: z.email().max(200).optional(),
  }),
  address: z.strictObject({
    line1: z.string().trim().min(1).max(200),
    line2: optionalText(200),
    city: z.string().trim().min(1).max(100),
    region: optionalText(100),
    postalCode: optionalText(20),
    countryCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, "must be a 2-letter country code")
      .transform((value) => value.toUpperCase()),
  }),
  issue: z.strictObject({
    summary: z.string().trim().min(1).max(160),
    description: z.string().trim().min(1).max(4000),
    category: z.string().trim().min(1).max(120),
  }),
  preferredWindow: z
    .strictObject({
      startsAt: z.iso.datetime({ offset: true }),
      endsAt: z.iso.datetime({ offset: true }),
    })
    .refine(
      (window) =>
        Date.parse(window.endsAt) > Date.parse(window.startsAt) &&
        Date.parse(window.endsAt) - Date.parse(window.startsAt) <=
          AGENT_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000,
      `endsAt must be after startsAt, within ${AGENT_MAX_RANGE_DAYS} days`,
    )
    .optional(),
  unit: z
    .strictObject({
      type: optionalText(120),
      make: optionalText(120),
      model: optionalText(120),
    })
    .optional(),
});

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
      },
      "Agent write",
    );
    response.status(data.replayed ? 200 : 201).json({ data });
  },
);

export { router as agentRouter };
