/**
 * Task 1.8 — token cipher (AES-256-GCM) for accounting OAuth tokens.
 *
 * The key is generated at runtime and injected with vi.stubEnv, so nothing
 * secret is committed and the suite needs no .env.test entry (it also runs
 * unchanged in CI). The production variable is never read from a file here.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TOKEN_CIPHER_KEY_ENV,
  TokenCipherError,
  decryptToken,
  encryptToken,
} from "../src/common/crypto/token-cipher.js";

const newKey = () => randomBytes(32).toString("base64");

// Same shape production callers will use: `${companyId}:${provider}`.
const CTX = "11111111-1111-4111-8111-111111111111:QUICKBOOKS_ONLINE";

/** Decodes one envelope part, lets the caller change it, re-encodes it. */
function mutatePart(
  envelope: string,
  index: 1 | 2 | 3,
  change: (bytes: Buffer) => Buffer,
): string {
  const parts = envelope.split(":");
  parts[index] = change(Buffer.from(parts[index], "base64")).toString("base64");
  return parts.join(":");
}

function flipFirstBit(bytes: Buffer): Buffer {
  const copy = Buffer.from(bytes);
  copy[0] ^= 0x01;
  return copy;
}

function thrownBy(fn: () => unknown): TokenCipherError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TokenCipherError);
    return error as TokenCipherError;
  }
  throw new Error("Expected the call to throw, but it returned");
}

describe("token cipher", () => {
  let key: string;

  beforeEach(() => {
    key = newKey();
    vi.stubEnv(TOKEN_CIPHER_KEY_ENV, key);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("round trip", () => {
    it.each([
      ["a short token", "abc123"],
      [
        "a JWT-shaped token",
        "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl",
      ],
      ["unicode", "tökén-✓-令牌"],
      ["a very long token", "x".repeat(8192)],
      ["a token containing the envelope separator", "a:b:c:d"],
    ])("decrypts what it encrypted: %s", (_label, token) => {
      expect(decryptToken(encryptToken(token, CTX), CTX)).toBe(token);
    });

    it("produces a v1:<iv>:<authTag>:<ciphertext> envelope with the right sizes", () => {
      const parts = encryptToken("secret-token", CTX).split(":");

      expect(parts).toHaveLength(4);
      expect(parts[0]).toBe("v1");
      expect(Buffer.from(parts[1], "base64")).toHaveLength(12);
      expect(Buffer.from(parts[2], "base64")).toHaveLength(16);
      expect(Buffer.from(parts[3], "base64").length).toBeGreaterThan(0);
    });

    it("uses a fresh IV every time, so equal tokens never encrypt equally", () => {
      const first = encryptToken("same-token", CTX);
      const second = encryptToken("same-token", CTX);

      expect(first).not.toBe(second);
      expect(first.split(":")[1]).not.toBe(second.split(":")[1]);
      expect(decryptToken(first, CTX)).toBe("same-token");
      expect(decryptToken(second, CTX)).toBe("same-token");
    });

    it("does not leave the plaintext readable in the stored value", () => {
      const stored = encryptToken("super-secret-refresh-token", CTX);

      expect(stored).not.toContain("super-secret-refresh-token");
      expect(
        Buffer.from(stored.split(":")[3], "base64").toString("utf8"),
      ).not.toContain("super-secret");
    });

    it("rejects an empty token instead of storing one", () => {
      expect(thrownBy(() => encryptToken("", CTX)).code).toBe("INVALID_INPUT");
    });
  });

  describe("tampering and wrong key", () => {
    it("fails when the ciphertext is modified", () => {
      const stored = encryptToken("secret-token", CTX);
      const tampered = mutatePart(stored, 3, flipFirstBit);

      expect(thrownBy(() => decryptToken(tampered, CTX)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("fails when the auth tag is modified", () => {
      const stored = encryptToken("secret-token", CTX);
      const tampered = mutatePart(stored, 2, flipFirstBit);

      expect(thrownBy(() => decryptToken(tampered, CTX)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("fails when the IV is modified", () => {
      const stored = encryptToken("secret-token", CTX);
      const tampered = mutatePart(stored, 1, flipFirstBit);

      expect(thrownBy(() => decryptToken(tampered, CTX)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("fails when the ciphertext is truncated", () => {
      const stored = encryptToken("a-reasonably-long-secret-token", CTX);
      const truncated = mutatePart(stored, 3, (bytes) =>
        bytes.subarray(0, bytes.length - 1),
      );

      expect(thrownBy(() => decryptToken(truncated, CTX)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("fails under a different (but valid) key", () => {
      const stored = encryptToken("secret-token", CTX);
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, newKey());

      expect(thrownBy(() => decryptToken(stored, CTX)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("re-reads the key on every call instead of caching it", () => {
      const stored = encryptToken("secret-token", CTX);
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, newKey());
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, key);

      expect(decryptToken(stored, CTX)).toBe("secret-token");
    });
  });

  describe("context binding (AAD)", () => {
    const COMPANY_A = "11111111-1111-4111-8111-111111111111";
    const COMPANY_B = "22222222-2222-4222-8222-222222222222";

    it("round-trips under the same context", () => {
      const context = `${COMPANY_A}:QUICKBOOKS_ONLINE`;
      const stored = encryptToken("secret-token", context);

      expect(decryptToken(stored, context)).toBe("secret-token");
    });

    it.each([
      ["another company", `${COMPANY_B}:QUICKBOOKS_ONLINE`],
      ["another provider", `${COMPANY_A}:XERO`],
      ["a different case", `${COMPANY_A}:quickbooks_online`],
      ["a trailing character", `${COMPANY_A}:QUICKBOOKS_ONLINE `],
    ])("fails under %s with DECRYPT_FAILED", (_label, wrongContext) => {
      const stored = encryptToken(
        "secret-token",
        `${COMPANY_A}:QUICKBOOKS_ONLINE`,
      );

      expect(thrownBy(() => decryptToken(stored, wrongContext)).code).toBe(
        "DECRYPT_FAILED",
      );
    });

    it("does not store the context in the envelope", () => {
      const stored = encryptToken("secret-token", CTX);

      expect(stored).not.toContain(CTX);
      expect(stored.split(":")).toHaveLength(4);
    });

    it.each([
      ["encrypt", () => encryptToken("secret-token", "")],
      ["decrypt", () => decryptToken(encryptToken("secret-token", CTX), "")],
    ])("rejects an empty context on %s with INVALID_INPUT", (_label, call) => {
      expect(thrownBy(call).code).toBe("INVALID_INPUT");
    });

    it("never puts the context in the wrong-context error", () => {
      const stored = encryptToken("secret-token", CTX);
      const wrong = `${COMPANY_B}:XERO`;

      const error = thrownBy(() => decryptToken(stored, wrong));

      expect(error.message).not.toContain(wrong);
      expect(error.message).not.toContain(CTX);
    });
  });

  describe("malformed envelopes", () => {
    const valid = () => encryptToken("secret-token", CTX);

    it.each([
      ["an unknown version", (s: string) => s.replace(/^v1:/, "v2:")],
      ["no version prefix", (s: string) => s.split(":").slice(1).join(":")],
      ["too few parts", (s: string) => s.split(":").slice(0, 3).join(":")],
      ["too many parts", (s: string) => `${s}:extra`],
      ["an empty string", () => ""],
      ["plain text", () => "not-an-envelope"],
      [
        "an empty ciphertext part",
        (s: string) => `${s.split(":").slice(0, 3).join(":")}:`,
      ],
      [
        "non-base64 characters in a part",
        (s: string) => s.replace(/^v1:[^:]+/, "v1:!!!!"),
      ],
      [
        "an IV of the wrong length",
        (s: string) => mutatePart(s, 1, (b) => b.subarray(0, 8)),
      ],
      [
        "an auth tag of the wrong length",
        (s: string) => mutatePart(s, 2, (b) => b.subarray(0, 8)),
      ],
    ])("rejects %s with FORMAT_INVALID", (_label, break_) => {
      expect(thrownBy(() => decryptToken(break_(valid()), CTX)).code).toBe(
        "FORMAT_INVALID",
      );
    });
  });

  describe("key handling", () => {
    it.each([
      ["unset", undefined],
      ["empty", ""],
      ["whitespace only", "   "],
    ])("reports a missing key clearly when it is %s", (_label, value) => {
      if (value === undefined) {
        vi.stubEnv(TOKEN_CIPHER_KEY_ENV, undefined);
      } else {
        vi.stubEnv(TOKEN_CIPHER_KEY_ENV, value);
      }

      for (const call of [
        () => encryptToken("secret-token", CTX),
        () => decryptToken("v1:AAAA:AAAA:AAAA", CTX),
      ]) {
        const error = thrownBy(call);
        expect(error.code).toBe("KEY_MISSING");
        expect(error.message).toContain(TOKEN_CIPHER_KEY_ENV);
      }
    });

    it.each([
      ["16 bytes", randomBytes(16).toString("base64")],
      ["31 bytes", randomBytes(31).toString("base64")],
      ["33 bytes", randomBytes(33).toString("base64")],
      ["not base64", "this is definitely not base64 !!"],
      [
        "unpadded base64",
        randomBytes(32).toString("base64").replace(/=+$/, ""),
      ],
      // 43 URL-safe characters + padding decodes to 32 bytes in Node, but is
      // not the canonical standard-base64 form, so it must still be rejected.
      ["URL-safe base64", `${"-".repeat(43)}=`],
    ])("rejects a key that is %s with KEY_INVALID", (_label, badKey) => {
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, badKey);

      const error = thrownBy(() => encryptToken("secret-token", CTX));
      expect(error.code).toBe("KEY_INVALID");
      expect(error.message).toContain("32 bytes");
      // The message names the requirement, never the offending value.
      expect(error.message).not.toContain(badKey);
    });

    it("tolerates surrounding whitespace in the key", () => {
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, `  ${key}\n`);

      expect(decryptToken(encryptToken("secret-token", CTX), CTX)).toBe(
        "secret-token",
      );
    });

    it("does not need the key just to be imported (the app must boot without it)", async () => {
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, undefined);
      vi.resetModules();

      const fresh = await import("../src/common/crypto/token-cipher.js");

      expect(typeof fresh.encryptToken).toBe("function");
      expect(typeof fresh.decryptToken).toBe("function");
    });
  });

  describe("secrecy", () => {
    it("never puts the token or the key in an error message", () => {
      const token = "very-secret-oauth-token-value";
      const stored = encryptToken(token, CTX);
      const failures: TokenCipherError[] = [];

      failures.push(
        thrownBy(() => decryptToken(mutatePart(stored, 3, flipFirstBit), CTX)),
        thrownBy(() => decryptToken(`${stored}:extra`, CTX)),
      );
      vi.stubEnv(TOKEN_CIPHER_KEY_ENV, newKey());
      failures.push(thrownBy(() => decryptToken(stored, CTX)));

      for (const failure of failures) {
        expect(failure.message).not.toContain(token);
        expect(failure.message).not.toContain(key);
        expect(failure.message).not.toContain(stored.split(":")[3]);
      }
    });
  });
});
