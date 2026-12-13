/**
 * Task 1.10a2 / 1.11a — signed OAuth `state` for the accounting connect flows
 * (QuickBooks Online and Xero share this mechanism).
 *
 * The state ties the Intuit callback (which arrives in a browser with NO Aera
 * credentials) back to the owner who started the flow: it carries companyId,
 * userId and a nonce, expires after 10 minutes, and is HMAC-signed.
 *
 * Purpose binding: the signing key is a SUBKEY derived as
 *   HMAC-SHA256(env.JWT_SECRET, "aera:accounting-oauth-state:v1")
 * so a state can never be confused with (or forged from) anything else that
 * JWT_SECRET protects, and an access token is never a valid state. The payload
 * also names the provider and verification requires the EXPECTED provider, so a
 * QuickBooks state is useless on the Xero callback and vice versa (1.11a).
 *
 * Format: base64url(payload JSON) "." base64url(HMAC-SHA256(subkey, first part))
 *
 * The state is stateless, so it is replayable within its TTL; that is safe
 * because every callback also needs a fresh single-use authorization `code`
 * from Intuit and the user is re-checked as an active OWNER at callback time.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { env } from "../../config/env.js";
import { QBO_PROVIDER } from "./qbo.config.js";

/** Providers that use the signed-state connect flow. */
export type OAuthStateProvider = typeof QBO_PROVIDER | "XERO";
const STATE_PROVIDERS = [QBO_PROVIDER, "XERO"] as const;

const STATE_KEY_LABEL = "aera:accounting-oauth-state:v1";
export const QBO_STATE_TTL_SECONDS = 10 * 60;
const MAX_FUTURE_SKEW_SECONDS = 60;
const MAX_STATE_LENGTH = 1024;

const payloadSchema = z.object({
  v: z.literal(1),
  p: z.enum(STATE_PROVIDERS),
  cid: z.string().uuid(),
  uid: z.string().uuid(),
  n: z.string().min(16).max(64),
  iat: z.number().int(),
  exp: z.number().int(),
});

export interface OAuthStateSubject {
  companyId: string;
  userId: string;
}
export type QboStateSubject = OAuthStateSubject;

function stateKey(): Buffer {
  return createHmac("sha256", env.JWT_SECRET).update(STATE_KEY_LABEL).digest();
}

function sign(encodedPayload: string): Buffer {
  return createHmac("sha256", stateKey()).update(encodedPayload).digest();
}

/** Issues a signed, expiring state for the given owner and provider. */
export function signOAuthState(
  provider: OAuthStateProvider,
  subject: OAuthStateSubject,
  now: Date = new Date(),
): string {
  const iat = Math.floor(now.getTime() / 1000);
  const payload = {
    v: 1,
    p: provider,
    cid: subject.companyId,
    uid: subject.userId,
    n: randomBytes(16).toString("base64url"),
    iat,
    exp: iat + QBO_STATE_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  return `${encoded}.${sign(encoded).toString("base64url")}`;
}

/**
 * Returns the subject when the state is authentic, unexpired AND was issued
 * for `provider`, otherwise null. Deliberately gives no reason: callers must
 * not tell a probing client which check failed.
 */
export function verifyOAuthState(
  provider: OAuthStateProvider,
  state: unknown,
  now: Date = new Date(),
): OAuthStateSubject | null {
  if (typeof state !== "string" || state.length === 0) return null;
  if (state.length > MAX_STATE_LENGTH) return null;

  const parts = state.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [encodedPayload, encodedSignature] = parts;

  const expected = sign(encodedPayload);
  const provided = Buffer.from(encodedSignature, "base64url");
  if (provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;

  let json: unknown;
  try {
    json = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) return null;
  if (parsed.data.p !== provider) return null;

  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (parsed.data.exp <= nowSeconds) return null;
  if (parsed.data.iat > nowSeconds + MAX_FUTURE_SKEW_SECONDS) return null;

  return { companyId: parsed.data.cid, userId: parsed.data.uid };
}

/** QuickBooks wrapper (kept so existing callers and tests are unchanged). */
export function signQboState(
  subject: OAuthStateSubject,
  now: Date = new Date(),
): string {
  return signOAuthState(QBO_PROVIDER, subject, now);
}

export function verifyQboState(
  state: unknown,
  now: Date = new Date(),
): OAuthStateSubject | null {
  return verifyOAuthState(QBO_PROVIDER, state, now);
}
