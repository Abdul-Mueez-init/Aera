/**
 * Encryption at rest for third-party OAuth tokens (accounting sync, 1.9–1.11).
 *
 * Algorithm: AES-256-GCM via node:crypto — authenticated, so a modified
 * ciphertext, a modified auth tag or the wrong key all fail to decrypt rather
 * than yielding garbage.
 *
 * Stored format:  v1:<iv>:<authTag>:<ciphertext>   (each part standard base64)
 *   - iv: 12 random bytes, fresh for every call (never reuse an IV under one
 *     key with GCM).
 *   - authTag: 16 bytes.
 * Base64's alphabet has no ":", so the format splits unambiguously. The "v1"
 * prefix is what lets a later key-rotation format coexist.
 *
 * Context binding: every call takes a required `context` string that is fed to
 * AES-GCM as additional authenticated data (AAD). The context is NOT stored in
 * the envelope; the caller must supply the same string to decrypt (callers
 * pass `${companyId}:${provider}`). A ciphertext copied to another row, company
 * or provider therefore fails authentication instead of decrypting. Changing
 * the context for existing ciphertext makes it undecryptable, so a caller must
 * derive it only from immutable identifiers.
 *
 * Key: env ACCOUNTING_TOKEN_ENCRYPTION_KEY — base64 of exactly 32 bytes. It is
 * read and validated lazily, on each call, and is deliberately NOT part of the
 * boot-time schema in config/env.ts: the API must start without it and fail
 * only when an accounting token is actually encrypted or decrypted.
 *
 * Secrecy: no function here logs, and no error message contains a token, a key
 * or any part of either. Callers must not log them either.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const TOKEN_CIPHER_KEY_ENV = "ACCOUNTING_TOKEN_ENCRYPTION_KEY";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type TokenCipherErrorCode =
  | "KEY_MISSING"
  | "KEY_INVALID"
  | "INVALID_INPUT"
  | "FORMAT_INVALID"
  | "DECRYPT_FAILED";

export class TokenCipherError extends Error {
  constructor(
    public readonly code: TokenCipherErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TokenCipherError";
  }
}

/**
 * Strict base64: standard alphabet, padded, and canonical — decoding then
 * re-encoding must reproduce the input. Buffer.from(x, "base64") alone is
 * lenient and silently skips invalid characters, which would let a corrupted
 * key or envelope through as different bytes.
 */
function decodeStrictBase64(value: string): Buffer | null {
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

function loadKey(): Buffer {
  const raw = process.env[TOKEN_CIPHER_KEY_ENV]?.trim();
  if (!raw) {
    throw new TokenCipherError(
      "KEY_MISSING",
      `${TOKEN_CIPHER_KEY_ENV} is not set; it is required to encrypt or decrypt accounting tokens`,
    );
  }
  const key = decodeStrictBase64(raw);
  if (!key || key.length !== KEY_BYTES) {
    throw new TokenCipherError(
      "KEY_INVALID",
      `${TOKEN_CIPHER_KEY_ENV} must be the base64 encoding of exactly ${KEY_BYTES} bytes`,
    );
  }
  return key;
}

/** The AAD must be a non-empty string; an empty one would bind nothing. */
function contextToAad(context: string): Buffer {
  if (typeof context !== "string" || context.length === 0) {
    throw new TokenCipherError(
      "INVALID_INPUT",
      "A non-empty context is required to bind the token",
    );
  }
  return Buffer.from(context, "utf8");
}

/**
 * Encrypts a token into the `v1:<iv>:<authTag>:<ciphertext>` envelope, bound to
 * `context` (see the header). The same `context` is required to decrypt.
 */
export function encryptToken(plaintext: string, context: string): string {
  const key = loadKey();
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new TokenCipherError(
      "INVALID_INPUT",
      "Cannot encrypt an empty token",
    );
  }
  const aad = contextToAad(context);

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString("base64"),
    authTag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

/**
 * Decrypts an envelope produced by {@link encryptToken}.
 *
 * `context` must equal the string passed to encryption.
 *
 * Throws TokenCipherError: INVALID_INPUT if `context` is empty; FORMAT_INVALID
 * if the input is not a well-formed v1 envelope; DECRYPT_FAILED if
 * authentication fails (wrong key, wrong context, or the stored value was
 * modified).
 */
export function decryptToken(stored: string, context: string): string {
  const key = loadKey();
  const aad = contextToAad(context);

  const parts = typeof stored === "string" ? stored.split(":") : [];
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new TokenCipherError(
      "FORMAT_INVALID",
      `Stored token is not a ${VERSION} envelope`,
    );
  }
  const iv = decodeStrictBase64(parts[1]);
  const authTag = decodeStrictBase64(parts[2]);
  const ciphertext = decodeStrictBase64(parts[3]);
  if (
    !iv ||
    iv.length !== IV_BYTES ||
    !authTag ||
    authTag.length !== TAG_BYTES ||
    !ciphertext ||
    ciphertext.length === 0
  ) {
    throw new TokenCipherError(
      "FORMAT_INVALID",
      `Stored token is not a well-formed ${VERSION} envelope`,
    );
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(authTag);
    decipher.setAAD(aad);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Deliberately drop the underlying error: this is the authentication
    // failure path and nothing from it should reach logs or clients.
    throw new TokenCipherError(
      "DECRYPT_FAILED",
      "Stored token could not be decrypted: wrong key, wrong context or the value was modified",
    );
  }
}
