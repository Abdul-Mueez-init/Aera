/**
 * Task 1.10b — exact money handling for the QuickBooks Online client.
 *
 * Aera carries money as minor-unit integers in decimal STRINGS (see
 * accounting-provider.port.ts). QuickBooks wants decimal JSON numbers
 * (125.50). Two traps sit between them:
 *
 *   1. Converting through `Number` rounds above 2^53. So the conversion here
 *      is pure string math.
 *   2. `JSON.stringify(125.5)` goes through a float too. So amounts are
 *      wrapped in {@link QboAmount} and written into the JSON text as raw
 *      number literals by {@link stringifyQboBody}; no float is ever involved.
 */
import { randomUUID } from "node:crypto";
import { AppError } from "../../common/errors.js";

/** The caller handed the client something it cannot send faithfully. */
export class QboInvalidInputError extends AppError {
  constructor(message: string) {
    super("ACCOUNTING_INVALID_INPUT", message, 422);
    this.name = "QboInvalidInputError";
  }
}

/**
 * Decimal places in `currency`'s minor unit (USD 2, JPY 0, KWD 3), from the
 * ICU data built into Node — no table to maintain, no dependency.
 */
export function currencyExponent(currency: string): number {
  try {
    return new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits as number;
  } catch {
    throw new QboInvalidInputError(`Unsupported currency code: ${currency}`);
  }
}

/**
 * "12550" with exponent 2 -> "125.50". Digits are only ever moved, never
 * computed on, so any length is exact. Non-negative integers only.
 */
export function minorToDecimalString(minor: string, exponent: number): string {
  if (!/^\d+$/.test(minor)) {
    throw new QboInvalidInputError(
      "A money amount must be a non-negative whole number of minor units",
    );
  }
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) {
    throw new QboInvalidInputError("Unsupported currency precision");
  }
  const digits = minor.replace(/^0+(?=\d)/, "");
  if (exponent === 0) return digits;
  const padded = digits.padStart(exponent + 1, "0");
  const whole = padded.slice(0, padded.length - exponent);
  const fraction = padded.slice(padded.length - exponent);
  return `${whole}.${fraction}`;
}

/** A decimal literal that must reach the wire exactly as written. */
export class QboAmount {
  private constructor(readonly literal: string) {}

  static fromMinor(minor: string, exponent: number): QboAmount {
    return new QboAmount(minorToDecimalString(minor, exponent));
  }
}

/**
 * JSON.stringify that writes each {@link QboAmount} as a bare number literal.
 * Amounts are swapped for a per-call random marker string first, then the
 * quoted marker is replaced with the literal. The marker is a fresh UUID, so
 * no customer-entered text (descriptions, names) can collide with it.
 */
export function stringifyQboBody(value: unknown): string {
  const nonce = randomUUID();
  const text = JSON.stringify(value, (_key, item: unknown) =>
    item instanceof QboAmount ? `${nonce}:${item.literal}` : item,
  );
  return text.replace(new RegExp(`"${nonce}:(\\d+(?:\\.\\d+)?)"`, "g"), "$1");
}
