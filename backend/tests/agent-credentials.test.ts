/**
 * Phase 3.1, Batch A - agent credentials, the agent phone number, and the
 * AgentAction audit table's database guarantees.
 *
 * Proves: a key is stored as a hash only; at most 5 keys are active per
 * company, also under parallel issuing; revoking is safe to repeat and cannot
 * cross companies; the agent number is strict E.164, unique across companies
 * and separate from Company.phone; AgentAction's idempotency unique and
 * tenant-pinned, Restrict foreign keys hold at the database.
 *
 * The HTTP behaviour of agent keys is covered in agent-auth.test.ts.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/db/prisma.js";
import {
  AGENT_KEY_PREFIX,
  MAX_ACTIVE_AGENT_CREDENTIALS,
  hashAgentKey,
  isWellFormedAgentKey,
  issueAgentCredential,
  normalizeE164,
  revokeAgentCredential,
  setCompanyAgentPhone,
} from "../src/modules/agent/agent.credentials.js";

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

async function createCompany(label: string) {
  const id = suffix(label);
  return prisma.company.create({
    data: {
      name: `Company ${id}`,
      slug: `company-${id}`,
      phone: "+15550000000",
    },
    select: { id: true },
  });
}

/** A valid E.164 number that no other test run is likely to hold. */
function uniqueNumber() {
  const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(
    7,
    "0",
  );
  return `+1555${digits}`;
}

async function createRequestFixture(companyId: string) {
  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Ada", lastName: "Khan" },
    select: { id: true },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId,
      customerId: customer.id,
      label: "Home",
      line1: "1 Test St",
      city: "Austin",
      countryCode: "US",
    },
    select: { id: true },
  });
  const serviceRequest = await prisma.serviceRequest.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      requestNumber: 1,
      title: "No cooling",
      description: "AC blows warm air",
      serviceCategory: "AC repair",
      source: "PHONE",
    },
    select: { id: true },
  });
  return {
    customerId: customer.id,
    addressId: address.id,
    requestId: serviceRequest.id,
  };
}

describe("issuing an agent credential", () => {
  it("returns the key once and stores only its hash", async () => {
    const company = await createCompany("hash-only");
    const issued = await issueAgentCredential({
      companyId: company.id,
      label: "Retell main line",
    });

    expect(issued.key.startsWith(AGENT_KEY_PREFIX)).toBe(true);
    expect(issued.key).toHaveLength(AGENT_KEY_PREFIX.length + 43);
    expect(isWellFormedAgentKey(issued.key)).toBe(true);

    const row = await prisma.agentCredential.findUniqueOrThrow({
      where: { id: issued.id },
    });
    expect(row.keyHash).toBe(
      createHash("sha256").update(issued.key).digest("hex"),
    );
    expect(row.keyHash).toBe(hashAgentKey(issued.key));
    expect(row.keyPrefix).toBe(issued.key.slice(0, row.keyPrefix.length));
    expect(row.keyPrefix.length).toBeLessThan(issued.key.length / 2);
    expect(row.revokedAt).toBeNull();

    // Nothing in the stored row (read two ways) contains the secret part.
    const secretPart = issued.key.slice(AGENT_KEY_PREFIX.length);
    const raw = await prisma.$queryRaw`
      SELECT * FROM agent_credentials WHERE id = ${issued.id}::uuid
    `;
    expect(JSON.stringify(row)).not.toContain(secretPart);
    expect(JSON.stringify(raw)).not.toContain(secretPart);
    // And the result's own shape is the only place the plaintext appears.
    expect(Object.keys(issued).sort()).toEqual(
      ["companyId", "createdAt", "id", "key", "keyPrefix", "label"].sort(),
    );
  });

  it("allows at most 5 active keys per company, and revoking frees a slot", async () => {
    const company = await createCompany("limit");
    const keys: Array<{ id: string }> = [];
    for (let index = 0; index < MAX_ACTIVE_AGENT_CREDENTIALS; index += 1) {
      keys.push(
        await issueAgentCredential({
          companyId: company.id,
          label: `key ${index}`,
        }),
      );
    }
    await expect(
      issueAgentCredential({ companyId: company.id, label: "one too many" }),
    ).rejects.toMatchObject({
      code: "AGENT_CREDENTIAL_LIMIT",
      statusCode: 409,
    });

    await revokeAgentCredential(company.id, keys[0].id);
    const replacement = await issueAgentCredential({
      companyId: company.id,
      label: "replacement",
    });
    expect(replacement.id).not.toBe(keys[0].id);

    // The limit is per company: another company is unaffected.
    const other = await createCompany("limit-other");
    await expect(
      issueAgentCredential({ companyId: other.id, label: "fresh" }),
    ).resolves.toMatchObject({ companyId: other.id });
  });

  it("cannot be pushed past the limit by parallel issuing", async () => {
    const company = await createCompany("limit-race");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        issueAgentCredential({ companyId: company.id, label: `race ${index}` }),
      ),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(MAX_ACTIVE_AGENT_CREDENTIALS);
    expect(rejected).toHaveLength(8 - MAX_ACTIVE_AGENT_CREDENTIALS);
    for (const failure of rejected) {
      expect(failure.reason).toMatchObject({ code: "AGENT_CREDENTIAL_LIMIT" });
    }
    expect(
      await prisma.agentCredential.count({
        where: { companyId: company.id, revokedAt: null },
      }),
    ).toBe(MAX_ACTIVE_AGENT_CREDENTIALS);
  });

  it("rejects a blank label, a bad company id, and an unknown company", async () => {
    const company = await createCompany("validation");
    await expect(
      issueAgentCredential({ companyId: company.id, label: "   " }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED", statusCode: 422 });
    await expect(
      issueAgentCredential({ companyId: "not-a-uuid", label: "x" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      issueAgentCredential({
        companyId: "00000000-0000-4000-8000-000000000000",
        label: "x",
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", statusCode: 404 });
  });
});

describe("revoking an agent credential", () => {
  it("is safe to repeat and keeps the first revocation time", async () => {
    const company = await createCompany("revoke");
    const issued = await issueAgentCredential({
      companyId: company.id,
      label: "to revoke",
    });

    await expect(revokeAgentCredential(company.id, issued.id)).resolves.toEqual(
      { revoked: true },
    );
    const first = await prisma.agentCredential.findUniqueOrThrow({
      where: { id: issued.id },
      select: { revokedAt: true },
    });
    expect(first.revokedAt).not.toBeNull();

    await expect(revokeAgentCredential(company.id, issued.id)).resolves.toEqual(
      { revoked: false },
    );
    const second = await prisma.agentCredential.findUniqueOrThrow({
      where: { id: issued.id },
      select: { revokedAt: true },
    });
    expect(second.revokedAt?.getTime()).toBe(first.revokedAt?.getTime());
  });

  it("cannot reach another company's credential", async () => {
    const owner = await createCompany("revoke-owner");
    const attacker = await createCompany("revoke-attacker");
    const issued = await issueAgentCredential({
      companyId: owner.id,
      label: "mine",
    });

    await expect(
      revokeAgentCredential(attacker.id, issued.id),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", statusCode: 404 });
    const row = await prisma.agentCredential.findUniqueOrThrow({
      where: { id: issued.id },
      select: { revokedAt: true },
    });
    expect(row.revokedAt).toBeNull();
  });
});

describe("the agent phone number", () => {
  it("accepts only strict E.164", () => {
    expect(normalizeE164("+15551234567")).toBe("+15551234567");
    expect(normalizeE164("  +923001234567 ")).toBe("+923001234567");
    for (const bad of [
      "15551234567",
      "+0555123456",
      "(555) 123-4567",
      "+1 555 123 4567",
      "+155512",
      "+1555123456789012",
      "",
      null,
      undefined,
      15551234567,
    ]) {
      expect(normalizeE164(bad)).toBeNull();
    }
  });

  it("is unique across companies, separate from Company.phone, and clearable", async () => {
    const first = await createCompany("number-first");
    const second = await createCompany("number-second");
    const number = uniqueNumber();

    await expect(setCompanyAgentPhone(first.id, number)).resolves.toEqual({
      companyId: first.id,
      agentPhoneE164: number,
    });
    await expect(setCompanyAgentPhone(second.id, number)).rejects.toMatchObject(
      { code: "AGENT_NUMBER_IN_USE", statusCode: 409 },
    );
    expect(
      (
        await prisma.company.findUniqueOrThrow({
          where: { id: second.id },
          select: { agentPhoneE164: true },
        })
      ).agentPhoneE164,
    ).toBeNull();

    // Re-setting the same company's own number is fine.
    await expect(setCompanyAgentPhone(first.id, number)).resolves.toMatchObject(
      {
        agentPhoneE164: number,
      },
    );

    // The shop's public number is a different field and was never touched.
    const stored = await prisma.company.findUniqueOrThrow({
      where: { id: first.id },
      select: { phone: true, agentPhoneE164: true },
    });
    expect(stored.phone).toBe("+15550000000");
    expect(stored.agentPhoneE164).toBe(number);

    // Clearing frees the number, and any number of companies may have none.
    await setCompanyAgentPhone(first.id, null);
    await setCompanyAgentPhone(second.id, null);
    await expect(
      setCompanyAgentPhone(second.id, number),
    ).resolves.toMatchObject({ agentPhoneE164: number });
    await setCompanyAgentPhone(second.id, null);
  });

  it("rejects a malformed number in the service and at the database", async () => {
    const company = await createCompany("number-invalid");
    await expect(
      setCompanyAgentPhone(company.id, "555-123-4567"),
    ).rejects.toMatchObject({ code: "AGENT_NUMBER_INVALID", statusCode: 422 });
    await expect(
      setCompanyAgentPhone(
        "00000000-0000-4000-8000-000000000000",
        uniqueNumber(),
      ),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    // Even a direct write cannot store a non-E.164 value: the CHECK refuses.
    await expect(
      prisma.$executeRaw`
        UPDATE companies SET "agentPhoneE164" = '555-123-4567'
        WHERE id = ${company.id}::uuid
      `,
    ).rejects.toThrow();
    expect(
      (
        await prisma.company.findUniqueOrThrow({
          where: { id: company.id },
          select: { agentPhoneE164: true },
        })
      ).agentPhoneE164,
    ).toBeNull();
  });
});

describe("AgentAction database guarantees", () => {
  async function createAction(
    companyId: string,
    credentialId: string,
    fixture: { customerId: string; requestId: string },
    overrides: {
      action?: string;
      callId?: string | null;
      equipmentId?: string;
    } = {},
  ) {
    return prisma.agentAction.create({
      data: {
        companyId,
        credentialId,
        action: overrides.action ?? "CREATE_REQUEST",
        callId: overrides.callId === undefined ? "call-1" : overrides.callId,
        customerId: fixture.customerId,
        requestId: fixture.requestId,
        equipmentId: overrides.equipmentId,
        bodyFingerprint: "fingerprint",
      },
      select: { id: true },
    });
  }

  it("allows one action per (company, callId, action) and nothing else to collide", async () => {
    const company = await createCompany("action-unique");
    const credential = await issueAgentCredential({
      companyId: company.id,
      label: "audit",
    });
    const fixture = await createRequestFixture(company.id);

    await createAction(company.id, credential.id, fixture);
    await expect(
      createAction(company.id, credential.id, fixture),
    ).rejects.toMatchObject({ code: "P2002" });

    // Same call, different action: allowed. No callId: never collides.
    await createAction(company.id, credential.id, fixture, {
      action: "OTHER_ACTION",
    });
    await createAction(company.id, credential.id, fixture, { callId: null });
    await createAction(company.id, credential.id, fixture, { callId: null });
  });

  it("scopes callIds per company", async () => {
    const first = await createCompany("action-tenant-a");
    const second = await createCompany("action-tenant-b");
    const firstCredential = await issueAgentCredential({
      companyId: first.id,
      label: "a",
    });
    const secondCredential = await issueAgentCredential({
      companyId: second.id,
      label: "b",
    });
    const firstFixture = await createRequestFixture(first.id);
    const secondFixture = await createRequestFixture(second.id);

    await createAction(first.id, firstCredential.id, firstFixture);
    await expect(
      createAction(second.id, secondCredential.id, secondFixture),
    ).resolves.toMatchObject({ id: expect.any(String) });
  });

  it("refuses to point at another company's credential, customer, request or equipment", async () => {
    const mine = await createCompany("action-fk-mine");
    const theirs = await createCompany("action-fk-theirs");
    const myCredential = await issueAgentCredential({
      companyId: mine.id,
      label: "mine",
    });
    const theirCredential = await issueAgentCredential({
      companyId: theirs.id,
      label: "theirs",
    });
    const myFixture = await createRequestFixture(mine.id);
    const theirFixture = await createRequestFixture(theirs.id);
    const theirEquipment = await prisma.equipment.create({
      data: {
        companyId: theirs.id,
        customerId: theirFixture.customerId,
        serviceAddressId: theirFixture.addressId,
        type: "Air conditioner",
        make: "Carrier",
        model: "24ACC6",
      },
      select: { id: true },
    });

    await expect(
      createAction(mine.id, theirCredential.id, myFixture),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      createAction(mine.id, myCredential.id, {
        customerId: theirFixture.customerId,
        requestId: myFixture.requestId,
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      createAction(mine.id, myCredential.id, {
        customerId: myFixture.customerId,
        requestId: theirFixture.requestId,
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      createAction(mine.id, myCredential.id, myFixture, {
        callId: "equipment-call",
        equipmentId: theirEquipment.id,
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("blocks deleting anything an audit row points at", async () => {
    const company = await createCompany("action-restrict");
    const credential = await issueAgentCredential({
      companyId: company.id,
      label: "audit",
    });
    const fixture = await createRequestFixture(company.id);
    await createAction(company.id, credential.id, fixture);

    await expect(
      prisma.serviceRequest.delete({ where: { id: fixture.requestId } }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      prisma.agentCredential.delete({ where: { id: credential.id } }),
    ).rejects.toMatchObject({ code: "P2003" });
    expect(
      await prisma.serviceRequest.count({ where: { id: fixture.requestId } }),
    ).toBe(1);
    expect(
      await prisma.agentCredential.count({ where: { id: credential.id } }),
    ).toBe(1);
  });
});
