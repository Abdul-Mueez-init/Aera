/**
 * Phase 3.1/3.2 - request-body pieces shared by the agent API's two write
 * routes: POST /agent/requests (the fixed 3.1 contract) and
 * POST /agent/retell/requests (the Retell envelope adapter).
 *
 * They live here, once, so the two routes cannot drift apart: a field the
 * contract accepts or refuses is accepted or refused identically by both.
 * Every object is a strictObject on purpose: an unknown key anywhere - above
 * all priority, price or budget, which the agent may not set - is a 422, never
 * silently ignored.
 *
 * Phase 3.3: the one thing the agent may say about urgency is `triage`, a
 * controlled three-value enum. It is NOT a priority: the server maps it to one
 * (see agent.write.service.ts), so the model can never choose a priority value,
 * only report which situation it heard.
 */
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { normalizeE164 } from "./agent.credentials.js";
import { AGENT_MAX_RANGE_DAYS } from "./agent.service.js";

/**
 * Phase 3.3 - what the caller described, as judged by the agent:
 *   SAFETY - life safety (gas smell, CO, fire/smoke, sparking, flooding near
 *            electrics): the agent has told the caller to leave / call 911;
 *   URGENT - urgent but safe (no heat in freezing weather, vulnerable person
 *            without cooling, burst pipe, sewage backup);
 *   NORMAL - everything else.
 * Exact, upper-case, closed: any other value is a 422, never coerced.
 */
export const AGENT_TRIAGE_LEVELS = ["SAFETY", "URGENT", "NORMAL"] as const;
export type AgentTriage = (typeof AGENT_TRIAGE_LEVELS)[number];
export const triageSchema = z.enum(AGENT_TRIAGE_LEVELS);

/** Optional text: trimmed, and an empty string counts as "not given". */
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || undefined);

export const e164Phone = z.string().transform((value, context) => {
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

/** The caller's name and email. The phone is added by each route, because where it comes from differs. */
export const callerNameShape = {
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
};
export const callerEmail = z.email().max(200).optional();

export const addressSchema = z.strictObject({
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
});

export const issueSchema = z.strictObject({
  summary: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(4000),
  category: z.string().trim().min(1).max(120),
});

export const preferredWindowSchema = z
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
  );

export const unitSchema = z.strictObject({
  type: optionalText(120),
  make: optionalText(120),
  model: optionalText(120),
});

/** `rootLabel` names a problem that has no path (for example a body that is not an object). */
export function validationFailed(
  error: z.ZodError,
  rootLabel = "query",
): AppError {
  return new AppError(
    "VALIDATION_FAILED",
    error.issues
      .map((issue) => `${issue.path.join(".") || rootLabel}: ${issue.message}`)
      .join(", "),
    422,
  );
}
