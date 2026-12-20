/**
 * Phase 3.1 — authentication for the AI voice agent's API.
 *
 * This is a separate world from staff and portal auth:
 *  - it sets `request.agent` and NEVER `request.auth`, so a staff route behind
 *    `requireAuth` cannot be reached with an agent key (the key is not a JWT)
 *    and an agent route cannot be reached with a staff JWT (a JWT is not an
 *    agent key);
 *  - every way of failing - no header, malformed key, unknown key, revoked
 *    key - gives the SAME 401, so a caller learns nothing about which keys
 *    exist.
 *
 * A cancelled company is read-only here exactly as it is for staff: reads
 * work, every write is refused. `requireAuth` has its own copy of that gate;
 * the two are pinned together by tests/agent-auth.test.ts.
 */
import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import { prisma } from "../../db/prisma.js";
import { hashAgentKey, isWellFormedAgentKey } from "./agent.credentials.js";

export interface AgentContext {
  credentialId: string;
  companyId: string;
  label: string;
  /** The number this company's agent is dialled on, or null if none is set. */
  agentPhoneE164: string | null;
  /** Non-null when the company is cancelled (read-only). */
  companyCancelledAt: Date | null;
}

declare global {
  // Express's own extension point for request fields (same as
  // common/auth/auth.types.ts); a namespace is the only way to merge into it.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      agent?: AgentContext;
    }
  }
}

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function authInvalid(): AppError {
  return new AppError(
    "AGENT_AUTH_INVALID",
    "Agent authentication required",
    401,
  );
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.header("authorization");
  return authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
}

export async function requireAgent(
  request: Request,
  _response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const token = bearerToken(request);
    if (!token || !isWellFormedAgentKey(token)) {
      next(authInvalid());
      return;
    }

    // The lookup is an exact match on a unique hash index, so there is no
    // secret comparison here that could leak through timing.
    const credential = await prisma.agentCredential.findUnique({
      where: { keyHash: hashAgentKey(token) },
      select: {
        id: true,
        companyId: true,
        label: true,
        revokedAt: true,
        company: { select: { cancelledAt: true, agentPhoneE164: true } },
      },
    });
    if (!credential) {
      next(authInvalid());
      return;
    }
    if (credential.revokedAt !== null) {
      // Worth knowing about internally; the caller sees the same 401 as for
      // an unknown key.
      logger.warn(
        { credentialId: credential.id, companyId: credential.companyId },
        "Revoked agent credential used",
      );
      next(authInvalid());
      return;
    }

    // Decided here, on every request, from the database. Same code, status
    // and body shape as requireAuth's gate.
    if (
      credential.company.cancelledAt !== null &&
      !READ_ONLY_METHODS.has(request.method)
    ) {
      next(
        new AppError(
          "COMPANY_CANCELLED",
          "This company's account is cancelled, so changes are turned off. You can still look at everything and export your data.",
          403,
          { state: "CANCELLED", cancelledAt: credential.company.cancelledAt },
        ),
      );
      return;
    }

    request.agent = {
      credentialId: credential.id,
      companyId: credential.companyId,
      label: credential.label,
      agentPhoneE164: credential.company.agentPhoneE164,
      companyCancelledAt: credential.company.cancelledAt,
    };
    next();
  } catch (error) {
    next(error);
  }
}
