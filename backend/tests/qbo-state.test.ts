/**
 * Task 1.10a2 — signed OAuth state for the QuickBooks connect flow.
 * Pure unit tests: no database, no network.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  QBO_STATE_TTL_SECONDS,
  signQboState,
  verifyQboState,
} from "../src/modules/accounting/qbo.state.js";

const subject = {
  companyId: "11111111-1111-4111-8111-111111111111",
  userId: "22222222-2222-4222-8222-222222222222",
};

function forge(payload: Record<string, unknown>, key: Buffer | string) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", key).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function validPayload(overrides: Record<string, unknown> = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return {
    v: 1,
    p: "QUICKBOOKS_ONLINE",
    cid: subject.companyId,
    uid: subject.userId,
    n: "AAAAAAAAAAAAAAAAAAAAAA",
    iat,
    exp: iat + QBO_STATE_TTL_SECONDS,
    ...overrides,
  };
}

const subkey = () =>
  createHmac("sha256", env.JWT_SECRET)
    .update("aera:accounting-oauth-state:v1")
    .digest();

describe("QuickBooks OAuth state", () => {
  it("round-trips the company and user", () => {
    expect(verifyQboState(signQboState(subject))).toEqual(subject);
  });

  it("issues a different state each time (nonce)", () => {
    expect(signQboState(subject)).not.toBe(signQboState(subject));
  });

  it("rejects a modified payload", () => {
    const [payload, signature] = signQboState(subject).split(".");
    const tampered = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString()),
        cid: "33333333-3333-4333-8333-333333333333",
      }),
    ).toString("base64url");
    expect(verifyQboState(`${tampered}.${signature}`)).toBeNull();
  });

  it("rejects a modified signature", () => {
    const state = signQboState(subject);
    const flipped = state.slice(0, -2) + (state.endsWith("AA") ? "BB" : "AA");
    expect(verifyQboState(flipped)).toBeNull();
  });

  it("rejects an expired state and accepts one just inside the TTL", () => {
    const issuedAt = new Date("2026-12-01T10:00:00Z");
    const state = signQboState(subject, issuedAt);
    const justInside = new Date(
      issuedAt.getTime() + (QBO_STATE_TTL_SECONDS - 1) * 1000,
    );
    const atExpiry = new Date(
      issuedAt.getTime() + QBO_STATE_TTL_SECONDS * 1000,
    );
    expect(verifyQboState(state, justInside)).toEqual(subject);
    expect(verifyQboState(state, atExpiry)).toBeNull();
  });

  it("rejects a state issued in the future", () => {
    const future = new Date(Date.now() + 10 * 60 * 1000);
    expect(verifyQboState(signQboState(subject, future))).toBeNull();
  });

  it("is purpose-bound: signing with the raw JWT secret is not enough", () => {
    expect(verifyQboState(forge(validPayload(), env.JWT_SECRET))).toBeNull();
    // Control: the same payload signed with the derived subkey is accepted,
    // so the rejection above is about the key, not the payload.
    expect(verifyQboState(forge(validPayload(), subkey()))).toEqual(subject);
  });

  it("rejects a payload for another provider or shape even when signed correctly", () => {
    expect(
      verifyQboState(forge(validPayload({ p: "XERO" }), subkey())),
    ).toBeNull();
    expect(
      verifyQboState(forge(validPayload({ cid: "not-a-uuid" }), subkey())),
    ).toBeNull();
    expect(verifyQboState(forge(validPayload({ v: 2 }), subkey()))).toBeNull();
  });

  it("rejects garbage without throwing", () => {
    for (const value of [
      undefined,
      null,
      42,
      "",
      "abc",
      "a.b.c",
      ".",
      "a.",
      ".b",
      "x".repeat(5000),
    ]) {
      expect(verifyQboState(value)).toBeNull();
    }
  });
});
