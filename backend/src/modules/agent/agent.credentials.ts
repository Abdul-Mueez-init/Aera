/**
 * Phase 3.1 — credentials for the AI voice agent's API (/api/v1/agent).
 *
 * A key looks like `aera_agent_<43 base64url chars>` (32 random bytes). Only
 * its SHA-256 is stored, so a database read cannot reveal a usable key. The
 * plaintext is returned once by `issueAgentCredential` and is never logged.
 * The key has 256 bits of entropy, so a plain (unsalted, fast) hash is the
 * right tool here; slow password hashing would only slow every call down.
 *
 * Provisioning is an operator action (a CLI script in a later batch), not an
 * API: there are deliberately no owner-facing routes for any of this.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import { prisma } from "../../db/prisma.js";

export const AGENT_KEY_PREFIX = "aera_agent_";
/** Active (not revoked) keys per company. Two is enough for a rotation. */
export const MAX_ACTIVE_AGENT_CREDENTIALS = 5;

// 32 random bytes in base64url is exactly 43 characters, no padding.
const AGENT_KEY_PATTERN = /^aera_agent_[A-Za-z0-9_-]{43}$/;
const KEY_PREFIX_RANDOM_CHARS = 6;

/** E.164: "+", a non-zero first digit, 7 to 15 digits in all. */
const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;

const issueInputSchema = z.object({
  companyId: z.uuid(),
  label: z.string().trim().min(1).max(80),
});

export interface IssuedAgentCredential {
  id: string;
  companyId: string;
  label: string;
  keyPrefix: string;
  createdAt: Date;
  /** The only time the plaintext key exists outside the agent's own config. */
  key: string;
}

export function generateAgentKey(): string {
  return `${AGENT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashAgentKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Shape check only. A well-formed key can still be unknown or revoked. */
export function isWellFormedAgentKey(value: string): boolean {
  return AGENT_KEY_PATTERN.test(value);
}

/**
 * The one place a phone number becomes an E.164 string. Trims whitespace and
 * nothing else: it never guesses at "(555) 123-4567" style input, because a
 * number that is silently reformatted wrongly would route calls to the wrong
 * shop. Returns null when the value is not already E.164.
 */
export function normalizeE164(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return E164_PATTERN.test(trimmed) ? trimmed : null;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function isRecordNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2025"
  );
}

/**
 * Issues a new key for a company. The company row is locked for the
 * transaction, so two parallel issues cannot both pass the limit check.
 */
export async function issueAgentCredential(input: {
  companyId: string;
  label: string;
}): Promise<IssuedAgentCredential> {
  const parsed = issueInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      "VALIDATION_FAILED",
      "A company id and a label of 1 to 80 characters are required",
      422,
    );
  }
  const { companyId, label } = parsed.data;
  const key = generateAgentKey();

  const created = await prisma.$transaction(async (transaction) => {
    const locked = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM companies WHERE id = ${companyId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new AppError("RESOURCE_NOT_FOUND", "Company not found", 404);
    }
    const active = await transaction.agentCredential.count({
      where: { companyId, revokedAt: null },
    });
    if (active >= MAX_ACTIVE_AGENT_CREDENTIALS) {
      throw new AppError(
        "AGENT_CREDENTIAL_LIMIT",
        `A company can have at most ${MAX_ACTIVE_AGENT_CREDENTIALS} active agent keys. Revoke one first.`,
        409,
      );
    }
    return transaction.agentCredential.create({
      data: {
        companyId,
        label,
        keyPrefix: key.slice(
          0,
          AGENT_KEY_PREFIX.length + KEY_PREFIX_RANDOM_CHARS,
        ),
        keyHash: hashAgentKey(key),
      },
      select: {
        id: true,
        companyId: true,
        label: true,
        keyPrefix: true,
        createdAt: true,
      },
    });
  });

  // Identifiers only. The key itself must never reach a log line.
  logger.info(
    { credentialId: created.id, companyId, label },
    "Agent credential issued",
  );
  return { ...created, key };
}

/**
 * Revokes a key. Safe to repeat: `revoked` is false when it was already
 * revoked. A credential id from another company is "not found", exactly like
 * an unknown id.
 */
export async function revokeAgentCredential(
  companyId: string,
  credentialId: string,
): Promise<{ revoked: boolean }> {
  const credential = await prisma.agentCredential.findFirst({
    where: { id: credentialId, companyId },
    select: { id: true },
  });
  if (!credential) {
    throw new AppError("RESOURCE_NOT_FOUND", "Agent credential not found", 404);
  }
  // Conditional on revokedAt IS NULL, so the first revoke wins and the
  // original revokedAt is never overwritten.
  const result = await prisma.agentCredential.updateMany({
    where: { id: credentialId, companyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (result.count > 0) {
    logger.info({ credentialId, companyId }, "Agent credential revoked");
  }
  return { revoked: result.count > 0 };
}

/**
 * Sets (or, with null, clears) the number a company's voice agent is dialled
 * on. Never touches `Company.phone`.
 */
export async function setCompanyAgentPhone(
  companyId: string,
  phone: string | null,
): Promise<{ companyId: string; agentPhoneE164: string | null }> {
  const normalized = phone === null ? null : normalizeE164(phone);
  if (phone !== null && normalized === null) {
    throw new AppError(
      "AGENT_NUMBER_INVALID",
      "The agent number must be in E.164 format, for example +15551234567",
      422,
    );
  }
  try {
    const updated = await prisma.company.update({
      where: { id: companyId },
      data: { agentPhoneE164: normalized },
      select: { id: true, agentPhoneE164: true },
    });
    return { companyId: updated.id, agentPhoneE164: updated.agentPhoneE164 };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(
        "AGENT_NUMBER_IN_USE",
        "That number is already assigned to another company",
        409,
      );
    }
    if (isRecordNotFound(error)) {
      throw new AppError("RESOURCE_NOT_FOUND", "Company not found", 404);
    }
    throw error;
  }
}
