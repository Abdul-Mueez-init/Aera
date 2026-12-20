/**
 * Phase 3.2, Batch B - POST /api/v1/agent/retell/requests: the Retell adapter.
 *
 * Why it exists. A Retell custom function posts an envelope
 *   { name, args, call }
 * where `args` is whatever the language model filled in and `call` is what the
 * PLATFORM asserts about the call. The 3.1 route (POST /agent/requests) has a
 * fixed, strict contract that needs the call id, the dialled number and the
 * caller's phone as exact values. A model must not be the source of those: a
 * hallucinated call id breaks idempotency, a wrong phone number is stored on a
 * customer. So this route takes them ONLY from `call`:
 *
 *   callId        <- call.call_id
 *   dialledNumber <- call.to_number     (pinned to the key's company)
 *   caller.phone  <- call.from_number   (must already be E.164)
 *
 * and everything else from `args`, which is validated with exactly the same
 * schemas as the 3.1 route (agent.schemas.ts) and then handed to the SAME
 * service (createAgentRequest). Auth, tenant pinning, the cancelled-company
 * gate, the per-credential write limiter, the daily cap, idempotency on the
 * call id and the AgentAction audit row are therefore the 3.1 ones, not copies.
 * The response is the 3.1 response, byte for byte in shape.
 *
 * Assumptions about Retell (from documentation as remembered, not verified
 * against a live account; the runbook has the checks):
 *  - the envelope carries `args` and `call`; `name` is the configured function
 *    name and is accepted but never used to decide anything;
 *  - `call.call_id`, `call.from_number` and `call.to_number` are the call id
 *    and the two E.164 numbers of a phone call. A dashboard WEB test call has
 *    no phone numbers, so it is refused here with a 422: use a real phone call;
 *  - `call` and the envelope carry many other fields (transcript, metadata,
 *    timestamps, ...) that change over time. They are tolerated and ignored,
 *    and never logged;
 *  - a model sometimes sends `null` for an optional field instead of leaving
 *    it out. Nulls inside `args` are dropped before validation.
 *
 * Deliberately NOT tolerated: unknown keys inside `args` (so a model-supplied
 * `dialledNumber`, `callId`, `caller.phone`, priority or price is a 422 naming
 * the key, never silently used or ignored), `args` or `call` missing, and a
 * caller number that is not E.164 (withheld or "unknown" caller ID): the
 * request is refused rather than stored with a made-up number.
 */
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import { agentWriteRateLimiter } from "../../common/rateLimit.js";
import { normalizeE164 } from "./agent.credentials.js";
import { requireDialledNumberFromRetellCall } from "./agent.pinning.js";
import {
  addressSchema,
  callerEmail,
  callerNameShape,
  issueSchema,
  preferredWindowSchema,
  triageSchema,
  unitSchema,
  validationFailed,
} from "./agent.schemas.js";
import { createAgentRequest } from "./agent.write.service.js";

/**
 * What the model may supply. Note what is NOT here: call id, numbers, priority,
 * price. `triage` (Phase 3.3) is here as a closed enum, not as a priority.
 */
const retellArgsSchema = z.strictObject({
  caller: z.strictObject({ ...callerNameShape, email: callerEmail }),
  address: addressSchema,
  issue: issueSchema,
  preferredWindow: preferredWindowSchema.optional(),
  unit: unitSchema.optional(),
  triage: triageSchema.optional(),
});

/** What the platform asserts. Loose: Retell sends many other fields and may add more. */
const retellCallSchema = z.looseObject({
  call_id: z.string().trim().min(1).max(128),
  // Read through normalizeE164 below; a missing or odd value is not a schema error.
  from_number: z.unknown().optional(),
});

const retellEnvelopeSchema = z.looseObject({
  name: z.string().max(200).optional(),
  args: retellArgsSchema,
  call: retellCallSchema,
});

/** Drops `null` entries (not empty strings) from plain objects, recursively. */
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, nested]) => nested !== null)
        .map(([key, nested]) => [key, dropNulls(nested)]),
    );
  }
  return value;
}

/** Only `args` is cleaned; `call` is the platform's and is read as it arrives. */
function prepareEnvelope(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return body;
  }
  const envelope = body as Record<string, unknown>;
  return "args" in envelope
    ? { ...envelope, args: dropNulls(envelope.args) }
    : envelope;
}

const router = Router();

router.post(
  "/requests",
  agentWriteRateLimiter,
  requireDialledNumberFromRetellCall,
  async (request, response) => {
    const parsed = retellEnvelopeSchema.safeParse(
      prepareEnvelope(request.body ?? {}),
    );
    if (!parsed.success) throw validationFailed(parsed.error, "body");
    const { args, call } = parsed.data;

    const callerPhone = normalizeE164(call.from_number);
    if (callerPhone === null) {
      throw new AppError(
        "AGENT_CALLER_NUMBER_UNAVAILABLE",
        "The caller's number was not provided in E.164 format, so no request was created",
        422,
      );
    }

    const agent = request.agent!;
    const { preferredWindow, ...rest } = args;
    const data = await createAgentRequest(agent, {
      ...rest,
      callId: call.call_id,
      caller: { ...rest.caller, phone: callerPhone },
      preferredWindow: preferredWindow
        ? {
            startsAt: new Date(preferredWindow.startsAt),
            endsAt: new Date(preferredWindow.endsAt),
          }
        : undefined,
    });
    // Identifiers and outcomes only: never the envelope, the transcript or any
    // detail about the caller.
    logger.info(
      {
        credentialId: agent.credentialId,
        companyId: agent.companyId,
        endpoint: "POST /agent/retell/requests",
        replayed: data.replayed,
        customer: data.customer,
        unitRecorded: data.unitRecorded,
        triage: args.triage ?? "NORMAL",
      },
      "Agent write",
    );
    response.status(data.replayed ? 200 : 201).json({ data });
  },
);

export { router as retellRouter };
