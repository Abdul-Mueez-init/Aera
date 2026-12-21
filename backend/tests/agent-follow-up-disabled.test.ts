/**
 * Phase 3.5 - AGENT_FOLLOW_UP_ENABLED=false contract.
 *
 * With the agent API on and the follow-up flag off (its default), the call
 * list does not exist. Recording an outcome and the inbound agent API keep
 * working.
 * The flag is deleted from the environment below so this proves the DEFAULT.
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";
delete process.env.AGENT_FOLLOW_UP_ENABLED;

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");

let app: App;
let prisma: Prisma;
let credentials: Credentials;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
});

// Older suites wipe whole tables and do not know this one.
const createdCompanyIds: string[] = [];
afterAll(async () => {
  await prisma.quoteFollowUpAttempt.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

describe("agent quote follow-up disabled", () => {
  it("removes the call list but still records a do-not-call", async () => {
    const id = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const number = `+1555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
    const company = await prisma.company.create({
      data: {
        name: `Follow-up off ${id}`,
        slug: `follow-up-off-${id}`,
        agentPhoneE164: number,
      },
      select: { id: true },
    });
    createdCompanyIds.push(company.id);
    const customer = await prisma.customer.create({
      data: { companyId: company.id, firstName: "Dana", lastName: "Doe" },
    });
    const quote = await prisma.quote.create({
      data: {
        companyId: company.id,
        customerId: customer.id,
        status: "SENT",
        sentAt: new Date(),
        subtotalMinor: 100n,
        totalMinor: 100n,
        currency: "USD",
      },
    });
    const { key } = await credentials.issueAgentCredential({
      companyId: company.id,
      label: "follow-up-off",
    });
    const auth = { Authorization: `Bearer ${key}` };

    const listed = await request(app)
      .get("/api/v1/agent/quote-follow-ups")
      .query({ dialledNumber: number })
      .set(auth);
    expect(listed.status).toBe(404);
    expect(listed.body.error.code).toBe("NOT_FOUND");

    const reported = await request(app)
      .post("/api/v1/agent/quote-follow-ups/outcomes")
      .set(auth)
      .send({
        dialledNumber: number,
        quoteId: quote.id,
        callId: `call-${id}`,
        outcome: "DO_NOT_CALL",
      });
    expect(reported.status).toBe(201);
    expect(
      await prisma.quoteFollowUpAttempt.count({
        where: { companyId: company.id, outcome: "DO_NOT_CALL" },
      }),
    ).toBe(1);

    // Inbound agent: same key, same number, still served.
    const inbound = await request(app)
      .get("/api/v1/agent/company")
      .query({ dialledNumber: number })
      .set(auth);
    expect(inbound.status).toBe(200);
  });
});
