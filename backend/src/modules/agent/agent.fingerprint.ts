/**
 * Phase 3.1, Batch C - the body fingerprint stored on AgentAction.
 *
 * It lets a retry of a call be told apart from a REUSED callId: same callId and
 * same fingerprint is a retry (replay the stored answer); same callId and a
 * different fingerprint is refused. It is an HMAC, not a plain hash, because
 * the body holds a caller's phone number and name: a database read must not be
 * enough to confirm a guessed phone number against a fingerprint.
 *
 * The key is derived from JWT_SECRET with a fixed domain label, so no new
 * environment variable exists and the key is not the JWT key itself. Rotating
 * JWT_SECRET only means a retry of a call made before the rotation is treated
 * as a reused callId.
 */
import { createHmac } from "node:crypto";
import { env } from "../../config/env.js";

const FINGERPRINT_LABEL = "aera/agent-body-fingerprint/v1";

const fingerprintKey = createHmac("sha256", env.JWT_SECRET)
  .update(FINGERPRINT_LABEL)
  .digest();

/** JSON with object keys sorted and undefined dropped, so field order never matters. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(
        ([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`,
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function bodyFingerprint(value: unknown): string {
  return createHmac("sha256", fingerprintKey)
    .update(canonicalJson(value), "utf8")
    .digest("hex");
}
