/**
 * Task 1.13a — client idempotency keys for job execution writes.
 *
 * The device outbox replays a write when it never saw the response, so the
 * same write can arrive twice. With an `Idempotency-Key: <uuid>` header the
 * first request claims (companyId, key), runs, and records its response;
 * repeats get that response back without running the handler. Without the
 * header nothing here runs.
 *
 * The unique index on (companyId, key) is the only arbiter between concurrent
 * requests. The loser gets 409 IDEMPOTENCY_KEY_IN_PROGRESS and retries.
 *
 * Stored: 2xx, and the 422s that judge the request itself (below). Every other
 * outcome releases the claim, so a retry executes again.
 *
 * Limit: the record is written after the domain write commits, not in the same
 * transaction. If the process dies (or the record cannot be saved) between the
 * two, a retry after CLAIM_LEASE_MS executes again. We prefer that to locking
 * the key, because a crash before the commit would otherwise lose the write.
 *
 * Mount after requireAuth (and requireRole), so revoked or suspended callers
 * never reach a stored response.
 */
import { createHmac, randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { assertCanExecuteJobWork } from "../../modules/jobs/job.policy.js";
import type { AuthContext } from "../auth/auth.types.js";
import { AppError } from "../errors.js";
import { logger } from "../logger.js";

export const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long an unfinished claim blocks retries. Far above any request here. */
export const CLAIM_LEASE_MS = 2 * 60 * 1000;

// Other 422s depend on job state (e.g. JOB_AFTER_PHOTO_REQUIRED) and can
// succeed later, so they are deliberately not stored.
const STORABLE_ERROR_CODES = new Set([
  "VALIDATION_FAILED",
  // Stored so a replayed wrong code does not burn a second lockout attempt.
  "HANDSHAKE_INVALID",
]);

const keySchema = z.uuid();

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Keyed, not a plain hash: /start bodies are a six-digit handshake code, which
// must not be recoverable from a database row.
function fingerprintOf(request: Request): string {
  return createHmac("sha256", env.JWT_SECRET)
    .update(
      `idempotency\n${request.method}\n${request.originalUrl}\n${canonicalJson(request.body)}`,
    )
    .digest("hex");
}

/**
 * The handler is skipped on replay, so its access checks are repeated here: a
 * caller whose role changed, or a technician taken off the job, must not read
 * the stored response.
 */
async function assertMayReplay(
  auth: AuthContext,
  request: Request,
  record: { role: string; responseStatus: number },
) {
  if (auth.role !== record.role) {
    throw new AppError("AUTH_FORBIDDEN", "Insufficient permissions", 403);
  }
  // Stored errors carry no job data, and their path may not hold a valid id.
  if (auth.role !== "TECHNICIAN" || record.responseStatus >= 300) return;

  const job = await prisma.job.findFirst({
    where: { id: String(request.params.jobId), companyId: auth.companyId },
    select: { id: true, companyId: true, assignedTechnicianId: true },
  });
  if (!job) {
    throw new AppError("RESOURCE_NOT_FOUND", "Job not found", 404);
  }
  assertCanExecuteJobWork(auth, job);
}

function isStorable(status: number, body: unknown): boolean {
  if (status >= 200 && status < 300) return true;
  const code = (body as { error?: { code?: string } } | undefined)?.error?.code;
  return status === 422 && code !== undefined && STORABLE_ERROR_CODES.has(code);
}

/** Records or releases the claim before the response leaves the server. */
function settleOnResponse(
  response: Response,
  claim: { companyId: string; key: string; claimToken: string },
) {
  const send = response.json.bind(response);

  response.json = (body: unknown) => {
    response.json = send;
    const settle = isStorable(response.statusCode, body)
      ? prisma.idempotencyKey.updateMany({
          where: claim,
          data: {
            responseStatus: response.statusCode,
            // Text, not jsonb, so a replay is byte-identical.
            responseBody: JSON.stringify(body),
          },
        })
      : prisma.idempotencyKey.deleteMany({ where: claim });

    void settle
      .catch((error: unknown) => {
        // The write already happened; answer the client regardless. The
        // claim stays until its lease lapses (see the file header).
        logger.error(
          { err: error, companyId: claim.companyId },
          "Could not settle idempotency claim",
        );
      })
      .then(() => send(body));
    return response;
  };
}

export async function idempotent(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const header = request.header("idempotency-key");
  if (header === undefined) {
    next();
    return;
  }
  const parsed = keySchema.safeParse(header);
  if (!parsed.success) {
    throw new AppError(
      "VALIDATION_FAILED",
      "Idempotency-Key must be a UUID",
      422,
    );
  }

  const auth = request.auth!;
  const identity = {
    companyId: auth.companyId,
    key: parsed.data.toLowerCase(),
  };
  const fingerprint = fingerprintOf(request);
  const claimToken = randomUUID();
  const now = new Date();

  // An expired row is as good as absent.
  await prisma.idempotencyKey.deleteMany({
    where: { ...identity, expiresAt: { lte: now } },
  });

  const inserted = await prisma.idempotencyKey.createMany({
    data: {
      ...identity,
      userId: auth.userId,
      role: auth.role,
      fingerprint,
      claimToken,
      claimedAt: now,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    },
    skipDuplicates: true,
  });

  if (inserted.count === 0) {
    const record = await prisma.idempotencyKey.findUnique({
      where: { companyId_key: identity },
    });
    const inProgress = new AppError(
      "IDEMPOTENCY_KEY_IN_PROGRESS",
      "A request with this key is still being processed; retry shortly",
      409,
    );
    // Released between our insert and this read: the retry will claim it.
    if (!record) throw inProgress;

    if (record.userId !== auth.userId || record.fingerprint !== fingerprint) {
      throw new AppError(
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used for a different request",
        422,
      );
    }

    if (record.responseStatus !== null && record.responseBody !== null) {
      await assertMayReplay(auth, request, {
        role: record.role,
        responseStatus: record.responseStatus,
      });
      response
        .status(record.responseStatus)
        .type("application/json")
        .send(record.responseBody);
      return;
    }

    // Unfinished claim: take it over only once its lease has lapsed.
    const takenOver = await prisma.idempotencyKey.updateMany({
      where: {
        ...identity,
        responseStatus: null,
        claimedAt: { lte: new Date(now.getTime() - CLAIM_LEASE_MS) },
      },
      data: { claimToken, claimedAt: now, role: auth.role },
    });
    if (takenOver.count !== 1) throw inProgress;
  }

  settleOnResponse(response, { ...identity, claimToken });
  next();
}

/** Removes expired rows. Not scheduled yet; expiry is also enforced on use. */
export async function deleteExpiredIdempotencyKeys(
  now = new Date(),
): Promise<number> {
  const result = await prisma.idempotencyKey.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  return result.count;
}
