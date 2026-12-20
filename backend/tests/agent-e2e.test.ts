/**
 * Phase 3.1, Batch D - the 3.1 done-when, end to end: a test call creates a
 * real request and customer in a test company.
 *
 * One flow, nothing mocked, the same code an operator runs:
 *   provisioning core (what scripts/issue-agent-credential.ts calls) sets the
 *   shop's agent number and issues a key
 *   -> GET  /api/v1/agent/company       resolves the shop by the dialled number
 *   -> GET  /api/v1/agent/availability  offers real windows
 *   -> POST /api/v1/agent/requests      creates the customer and the request
 *   -> GET  /api/v1/service-requests    the shop's OWNER sees it as staff.
 *
 * AGENT_API_ENABLED is set here, in the test process only: it is not in
 * .env.test, so every other suite still proves the default (off). It must be
 * set before any src module is imported, because env.ts reads it once.
 */
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

process.env.AGENT_API_ENABLED = "true";
process.env.REQUESTS_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Provisioning = typeof import("../src/modules/agent/agent.provisioning.js");
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");

let app: App;
let prisma: Prisma;
let provisioning: Provisioning;
let credentials: Credentials;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  provisioning = await import("../src/modules/agent/agent.provisioning.js");
  credentials = await import("../src/modules/agent/agent.credentials.js");
}, 180_000);

const DAY_MS = 24 * 60 * 60 * 1000;

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

/** A valid E.164 number that no other test run is likely to hold. */
function uniqueNumber() {
  const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(
    7,
    "0",
  );
  return `+1555${digits}`;
}

/** Midnight UTC at the start of tomorrow: always in the future. */
function tomorrowUtc(): number {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime() + DAY_MS;
}

describe("agent end to end (Phase 3.1 done-when)", () => {
  it("provisions a shop, then a test call becomes a real customer and request the owner can see", async () => {
    const id = suffix("e2e");

    // --- A real shop, registered the way a customer of Aera registers. ----
    const registered = await request(app)
      .post("/api/v1/auth/register")
      .send({
        email: `owner-${id}@example.com`,
        password: "correct-horse-battery-staple",
        firstName: "Olive",
        lastName: "Owner",
        companyName: `E2E Shop ${id}`,
      });
    expect(registered.status).toBe(201);
    const ownerToken = registered.body.data.accessToken as string;
    const companyId = registered.body.data.company.id as string;

    // Open every day 09:00-17:00 UTC with one technician, so the availability
    // engine has something real to offer (without hours the agent API says
    // NOT_CONFIGURED on purpose).
    await prisma.company.update({
      where: { id: companyId },
      data: { timezone: "UTC" },
    });
    await prisma.companyBusinessHours.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        companyId,
        weekday,
        open: "09:00",
        close: "17:00",
      })),
    });
    const technician = await prisma.user.create({
      data: {
        email: `tech-${id}@example.com`,
        passwordHash: "x",
        firstName: "Tia",
        lastName: "Tech",
      },
      select: { id: true },
    });
    await prisma.companyMember.create({
      data: {
        companyId,
        userId: technician.id,
        role: "TECHNICIAN",
        status: "ACTIVE",
      },
    });

    // --- Provisioning: the CLI's core, not a hand-made credential. --------
    const number = uniqueNumber();
    const provisioned = await provisioning.provisionAgent({
      company: { id: companyId },
      phone: number,
      label: "e2e line",
    });
    expect(provisioned.agentPhoneE164).toBe(number);
    expect(provisioned.numberChanged).toBe(true);
    const key = provisioned.credential.key;
    expect(credentials.isWellFormedAgentKey(key)).toBe(true);

    // The number is on the company; the key is in the database only as a hash.
    const company = await prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { agentPhoneE164: true, name: true },
    });
    expect(company.agentPhoneE164).toBe(number);
    const stored = await prisma.agentCredential.findUniqueOrThrow({
      where: { id: provisioned.credential.id },
      select: { keyHash: true, companyId: true, revokedAt: true },
    });
    expect(stored.companyId).toBe(companyId);
    expect(stored.revokedAt).toBeNull();
    expect(stored.keyHash).toBe(credentials.hashAgentKey(key));
    expect(stored.keyHash).not.toContain(key);

    const agent = (path: string) =>
      request(app).get(path).set("Authorization", `Bearer ${key}`);

    // --- 1. The shop is resolved by the number that was dialled. ----------
    const resolved = await agent("/api/v1/agent/company").query({
      dialledNumber: number,
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toEqual({
      name: company.name,
      timezone: "UTC",
      state: "ACTIVE",
    });

    // --- 2. Real availability. -------------------------------------------
    const rangeStart = tomorrowUtc();
    const availability = await agent("/api/v1/agent/availability").query({
      dialledNumber: number,
      startsAt: new Date(rangeStart).toISOString(),
      endsAt: new Date(rangeStart + DAY_MS).toISOString(),
      durationMinutes: 60,
    });
    expect(availability.status).toBe(200);
    expect(availability.body.data.status).toBe("OK");
    expect(availability.body.data.state).toBe("ACTIVE");
    const windows = availability.body.data.windows as Array<{
      startsAt: string;
      endsAt: string;
    }>;
    expect(windows.length).toBeGreaterThan(0);
    const offered = windows[0];

    // --- 3. The write: one request, the caller becomes a customer. --------
    const marker = `E2E-${id}`;
    const callerPhone = uniqueNumber();
    const created = await request(app)
      .post("/api/v1/agent/requests")
      .set("Authorization", `Bearer ${key}`)
      .send({
        dialledNumber: number,
        callId: `call-${id}`,
        caller: {
          firstName: "Maria",
          lastName: "Lopez",
          phone: callerPhone,
        },
        address: {
          line1: "12 Elm St",
          city: "Austin",
          postalCode: "78701",
          countryCode: "US",
        },
        issue: {
          summary: `No cooling ${marker}`,
          description: "The AC blows warm air since this morning",
          category: "AC repair",
        },
        preferredWindow: offered,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.replayed).toBe(false);
    expect(created.body.data.customer).toBe("NEW");
    const requestId = created.body.data.requestId as string;
    const requestNumber = created.body.data.requestNumber as number;
    expect(typeof requestNumber).toBe("number");

    // --- 4. The shop's owner sees it through the ordinary staff API. -------
    const listed = await request(app)
      .get("/api/v1/service-requests")
      .query({ search: marker })
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(listed.status).toBe(200);
    expect(listed.body.data.meta.total).toBe(1);
    const item = listed.body.data.items[0];
    expect(item.id).toBe(requestId);
    expect(item.requestNumber).toBe(requestNumber);
    expect(item.companyId).toBe(companyId);
    expect(item.source).toBe("PHONE");
    expect(item.status).toBe("SUBMITTED");
    expect(item.priority).toBe("NORMAL");
    expect(item.title).toBe(`No cooling ${marker}`);
    expect(item.customer.firstName).toBe("Maria");
    expect(item.customer.lastName).toBe("Lopez");
    expect(item.customer.phone).toBe(callerPhone);
    expect(item.preferredWindows).toEqual([offered]);

    // And it is the audited work of THIS credential, in THIS company.
    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId, requestId },
      select: { credentialId: true, callId: true, customerId: true },
    });
    expect(action.credentialId).toBe(provisioned.credential.id);
    expect(action.callId).toBe(`call-${id}`);
    expect(action.customerId).toBe(item.customer.id);
  });
});
