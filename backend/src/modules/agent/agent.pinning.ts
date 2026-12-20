/**
 * Phase 3.1 - tenant pinning for the AI voice agent's API.
 *
 * Every agent endpoint names the number that was dialled. That number must be
 * the number of the company the credential belongs to. A key for company A
 * asking about company B's number, a number nobody owns, and a company with
 * no agent number at all are all answered with the SAME 404, so the endpoint
 * cannot be used to learn which numbers belong to which shops.
 *
 * The comparison is against the number already loaded for the credential's
 * company by requireAgent. Because `agentPhoneE164` is unique across
 * companies, "the dialled number maps to the credential's company" and "the
 * dialled number equals the credential company's number" are the same
 * statement - and this form never looks another company up, so there is no
 * second query whose presence or timing could differ.
 *
 * A missing or malformed number is a 422, not a 404: that answer depends only
 * on the request text, never on any stored data, so it reveals nothing.
 */
import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../common/errors.js";
import { normalizeE164 } from "./agent.credentials.js";

export function agentTargetNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Not found", 404);
}

type PinSource = "query" | "body" | "retell-call";

function pinDialledNumber(source: PinSource) {
  return (request: Request, _response: Response, next: NextFunction): void =>
    pin(request, next, source);
}

/** Reads GET endpoints: the number arrives as ?dialledNumber=. */
export const requireDialledNumber = pinDialledNumber("query");
/** Write endpoints: the number arrives as `dialledNumber` in the JSON body. */
export const requireDialledNumberInBody = pinDialledNumber("body");
/**
 * The Retell adapter: the number is the platform's `call.to_number`, never a
 * value the model supplied. Everything after reading it is the same pin.
 */
export const requireDialledNumberFromRetellCall =
  pinDialledNumber("retell-call");

function pin(request: Request, next: NextFunction, source: PinSource): void {
  const agent = request.agent;
  if (!agent) {
    // requireAgent must run first. Fail closed if the wiring is ever wrong.
    next(
      new AppError("AGENT_AUTH_INVALID", "Agent authentication required", 401),
    );
    return;
  }

  const label = source === "retell-call" ? "call.to_number" : "dialledNumber";
  const raw: unknown =
    source === "query"
      ? request.query.dialledNumber
      : source === "body"
        ? (request.body as { dialledNumber?: unknown } | undefined)
            ?.dialledNumber
        : (
            (request.body as { call?: unknown } | undefined)?.call as
              { to_number?: unknown } | null | undefined
          )?.to_number;
  if (typeof raw !== "string" || raw.trim() === "") {
    next(new AppError("VALIDATION_FAILED", `${label} is required`, 422));
    return;
  }
  const dialled = normalizeE164(raw);
  if (dialled === null) {
    next(
      new AppError(
        "VALIDATION_FAILED",
        source === "retell-call"
          ? `${label} must be in E.164 format, for example +15551234567`
          : `${label} must be in E.164 format, for example +15551234567 (in a URL query, percent-encode the + as %2B)`,
        422,
      ),
    );
    return;
  }

  if (agent.agentPhoneE164 === null || dialled !== agent.agentPhoneE164) {
    next(agentTargetNotFound());
    return;
  }
  next();
}
