/**
 * Phase 3.1, Batch C - POST /api/v1/agent/requests: the voice agent files one
 * service request per call.
 *
 * Proves: bad keys get one 401; the dialled number is pinned to the key's
 * company (uniform 404, nothing written anywhere); a caller is matched to an
 * existing customer only on phone digits AND last name AND ACTIVE, otherwise a
 * new customer is made; addresses are reused on line 1 + postal code; a full
 * unit becomes an Equipment row, a partial one only free text; a retry of the
 * same call replays (also under 10 parallel posts), a reused callId with a
 * different body is refused, and a call without a callId is audited but not
 * idempotent; unknown keys (priority, price, budget...) and missing address
 * parts are 422 and write nothing; a company is capped at 100 agent requests
 * per 24 hours while replays still work at the cap; a cancelled company is
 * read-only; the per-credential write limit bites; and nothing about the
 * caller comes back in the response or reaches a log line.
 *
 * The disabled-flag contract for this route is in agent-disabled.test.ts.
 */
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Logger = (typeof import("../src/common/logger.js"))["logger"];

let app: App;
let prisma: Prisma;
let credentials: Credentials;
let logger: Logger;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  logger = (await import("../src/common/logger.js")).logger;
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

const REQUEST_ID = "agent-writes-test-request";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

function uniqueNumber() {
  const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(
    7,
    "0",
  );
  return `+1555${digits}`;
}

interface Shop {
  companyId: string;
  number: string | null;
  key: string;
  credentialId: string;
}

async function createShop(options: {
  label: string;
  number?: string | null;
  cancelled?: boolean;
}): Promise<Shop> {
  const id = suffix(options.label);
  const number = options.number === undefined ? uniqueNumber() : options.number;
  const company = await prisma.company.create({
    data: {
      name: `Shop ${id}`,
      slug: `shop-${id}`,
      timezone: "UTC",
      agentPhoneE164: number,
      cancelledAt: options.cancelled ? new Date() : null,
    },
    select: { id: true },
  });
  const credential = await credentials.issueAgentCredential({
    companyId: company.id,
    label: options.label,
  });
  return {
    companyId: company.id,
    number,
    key: credential.key,
    credentialId: credential.id,
  };
}

type Body = Record<string, unknown>;

function baseBody(shop: Shop, overrides: Body = {}): Body {
  return {
    dialledNumber: shop.number,
    caller: {
      firstName: "Maria",
      lastName: "Lopez",
      phone: "+15551234567",
    },
    address: {
      line1: "12 Elm St",
      city: "Austin",
      postalCode: "78701",
      countryCode: "US",
    },
    issue: {
      summary: "No cooling",
      description: "The AC blows warm air since this morning",
      category: "AC repair",
    },
    ...overrides,
  };
}

function post(key: string | undefined, body: unknown) {
  const call = request(app)
    .post("/api/v1/agent/requests")
    .set("x-request-id", REQUEST_ID);
  return (
    key === undefined ? call : call.set("Authorization", `Bearer ${key}`)
  ).send(body as object);
}

async function counts(companyId: string) {
  const where = { companyId };
  return {
    customers: await prisma.customer.count({ where }),
    addresses: await prisma.serviceAddress.count({ where }),
    requests: await prisma.serviceRequest.count({ where }),
    events: await prisma.serviceRequestEvent.count({ where }),
    equipment: await prisma.equipment.count({ where }),
    actions: await prisma.agentAction.count({ where }),
    jobs: await prisma.job.count({ where }),
    holds: await prisma.appointmentHold.count({ where }),
  };
}

const NOTHING = {
  customers: 0,
  addresses: 0,
  requests: 0,
  events: 0,
  equipment: 0,
  actions: 0,
  jobs: 0,
  holds: 0,
};

async function seedCustomer(
  shop: Shop,
  data: {
    firstName?: string;
    lastName: string;
    phone: string;
    status?: "ACTIVE" | "ARCHIVED";
    deletedAt?: Date;
  },
) {
  return prisma.customer.create({
    data: {
      companyId: shop.companyId,
      firstName: data.firstName ?? "Seeded",
      lastName: data.lastName,
      phone: data.phone,
      status: data.status ?? "ACTIVE",
      deletedAt: data.deletedAt ?? null,
    },
    select: { id: true },
  });
}

describe("agent writes: authentication and pinning", () => {
  it("gives one identical 401 for every bad credential", async () => {
    const shop = await createShop({ label: "w-auth" });
    const revoked = await credentials.issueAgentCredential({
      companyId: shop.companyId,
      label: "revoked",
    });
    await credentials.revokeAgentCredential(shop.companyId, revoked.id);

    const outcomes = [];
    for (const key of [
      undefined,
      "not-a-key",
      credentials.generateAgentKey(),
      revoked.key,
    ]) {
      const response = await post(key, baseBody(shop));
      outcomes.push({ status: response.status, body: response.body });
    }
    expect(outcomes[0].status).toBe(401);
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });

  it("answers every dialled-number miss with one 404 and writes nothing anywhere", async () => {
    const shopA = await createShop({ label: "w-pin-a" });
    const shopB = await createShop({ label: "w-pin-b" });
    const noNumber = await createShop({ label: "w-pin-none", number: null });

    const outcomes = [];
    for (const attempt of [
      { key: shopA.key, number: uniqueNumber() },
      { key: shopA.key, number: shopB.number },
      { key: noNumber.key, number: shopA.number },
    ]) {
      const response = await post(
        attempt.key,
        baseBody(shopA, { dialledNumber: attempt.number }),
      );
      outcomes.push({ status: response.status, body: response.body });
    }
    expect(outcomes[0].status).toBe(404);
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);

    const missing = await post(
      shopA.key,
      baseBody(shopA, { dialledNumber: undefined }),
    );
    expect(missing.status).toBe(422);
    const malformed = await post(
      shopA.key,
      baseBody(shopA, { dialledNumber: "5551234567" }),
    );
    expect(malformed.status).toBe(422);

    for (const shop of [shopA, shopB, noNumber]) {
      expect(await counts(shop.companyId)).toEqual(NOTHING);
    }
  });
});

describe("agent writes: creating the request", () => {
  it("creates customer, address, request, event and audit row, and says nothing about the caller", async () => {
    const shop = await createShop({ label: "w-happy" });
    const start = new Date(Date.now() + DAY_MS);
    const window = {
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 2 * HOUR_MS).toISOString(),
    };
    const info = vi.spyOn(logger, "info");

    const response = await post(
      shop.key,
      baseBody(shop, { callId: "call-happy", preferredWindow: window }),
    );

    expect(response.status).toBe(201);
    expect(Object.keys(response.body.data).sort()).toEqual([
      "customer",
      "replayed",
      "requestId",
      "requestNumber",
      "unitRecorded",
    ]);
    expect(response.body.data).toMatchObject({
      requestNumber: 1,
      customer: "NEW",
      unitRecorded: false,
      replayed: false,
    });
    const text = JSON.stringify(response.body);
    for (const secret of [
      "Maria",
      "Lopez",
      "5551234567",
      "Elm",
      shop.companyId,
    ]) {
      expect(text).not.toContain(secret);
    }

    const saved = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: response.body.data.requestId },
      include: { customer: true, serviceAddress: true },
    });
    expect(saved).toMatchObject({
      companyId: shop.companyId,
      source: "PHONE",
      priority: "NORMAL",
      status: "SUBMITTED",
      title: "No cooling",
      serviceCategory: "AC repair",
      equipmentInfo: null,
      requiresInspection: false,
      budgetMinMinor: null,
      budgetMaxMinor: null,
    });
    expect(saved.preferredWindows).toEqual([window]);
    expect(saved.customer).toMatchObject({
      firstName: "Maria",
      lastName: "Lopez",
      phone: "+15551234567",
      status: "ACTIVE",
    });
    expect(saved.serviceAddress).toMatchObject({
      line1: "12 Elm St",
      city: "Austin",
      postalCode: "78701",
      countryCode: "US",
    });

    const event = await prisma.serviceRequestEvent.findFirstOrThrow({
      where: { requestId: saved.id },
    });
    expect(event).toMatchObject({ type: "CREATED", toStatus: "SUBMITTED" });
    expect(event.metadata).toEqual({
      via: "AGENT",
      credentialId: shop.credentialId,
      triage: "NORMAL",
    });

    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });
    expect(action).toMatchObject({
      action: "CREATE_REQUEST",
      callId: "call-happy",
      credentialId: shop.credentialId,
      requestId: saved.id,
      customerId: saved.customerId,
      equipmentId: null,
    });
    expect(action.bodyFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // A preference, not a booking.
    expect(await counts(shop.companyId)).toEqual({
      customers: 1,
      addresses: 1,
      requests: 1,
      events: 1,
      equipment: 0,
      actions: 1,
      jobs: 0,
      holds: 0,
    });

    // Reads and writes are logged without caller details.
    expect(info.mock.calls.some((call) => call[1] === "Agent write")).toBe(
      true,
    );
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of ["Maria", "Lopez", "5551234567", "Elm St", shop.key]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("reuses an existing customer and address, and adds a new address when it differs", async () => {
    const shop = await createShop({ label: "w-existing" });
    const seeded = await seedCustomer(shop, {
      firstName: "Mia",
      lastName: "lopez",
      phone: "(555) 123-4567",
    });
    await prisma.serviceAddress.create({
      data: {
        companyId: shop.companyId,
        customerId: seeded.id,
        label: "Home",
        line1: "12 ELM ST",
        city: "Austin",
        postalCode: "78701",
        countryCode: "US",
      },
    });

    const same = await post(shop.key, baseBody(shop));
    expect(same.status).toBe(201);
    expect(same.body.data.customer).toBe("EXISTING");
    const first = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: same.body.data.requestId },
    });
    expect(first.customerId).toBe(seeded.id);
    expect(
      await prisma.customer.count({ where: { companyId: shop.companyId } }),
    ).toBe(1);
    expect(
      await prisma.serviceAddress.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(1);
    // The existing customer is not rewritten.
    expect(
      (await prisma.customer.findUniqueOrThrow({ where: { id: seeded.id } }))
        .firstName,
    ).toBe("Mia");

    const other = await post(
      shop.key,
      baseBody(shop, {
        address: {
          line1: "99 Oak Ave",
          city: "Austin",
          postalCode: "78701",
          countryCode: "us",
        },
      }),
    );
    expect(other.status).toBe(201);
    expect(other.body.data.customer).toBe("EXISTING");
    expect(
      await prisma.serviceAddress.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(2);
    const added = await prisma.serviceAddress.findFirstOrThrow({
      where: { companyId: shop.companyId, line1: "99 Oak Ave" },
    });
    expect(added.countryCode).toBe("US");
  });

  it("creates a new customer unless phone AND last name match exactly one ACTIVE customer", async () => {
    const shop = await createShop({ label: "w-nomatch" });
    const call = async (phone: string, lastName: string) => {
      const response = await post(
        shop.key,
        baseBody(shop, { caller: { firstName: "Maria", lastName, phone } }),
      );
      expect(response.status).toBe(201);
      return response.body.data.customer as string;
    };
    const customers = () =>
      prisma.customer.count({ where: { companyId: shop.companyId } });

    // Same phone, different last name.
    await seedCustomer(shop, { lastName: "Garcia", phone: "555-000-0001" });
    expect(await call("+15550000001", "Lopez")).toBe("NEW");
    expect(await customers()).toBe(2);

    // Same phone and name, but archived / deleted.
    await seedCustomer(shop, {
      lastName: "Lopez",
      phone: "555-000-0002",
      status: "ARCHIVED",
    });
    await seedCustomer(shop, {
      lastName: "Lopez",
      phone: "555-000-0002",
      deletedAt: new Date(),
    });
    expect(await call("+15550000002", "Lopez")).toBe("NEW");
    expect(await customers()).toBe(5);

    // Two ACTIVE matches: ambiguous, so never guess.
    await seedCustomer(shop, { lastName: "Dup", phone: "555-000-0003" });
    await seedCustomer(shop, { lastName: "Dup", phone: "+1 (555) 000-0003" });
    expect(await call("+15550000003", "Dup")).toBe("NEW");
    expect(await customers()).toBe(8);

    // A stored number with the country code still matches a national caller.
    await seedCustomer(shop, { lastName: "Kim", phone: "+1 555 000 0004" });
    expect(await call("+15550000004", "Kim")).toBe("EXISTING");
    expect(await customers()).toBe(9);
  });

  it("records a full unit as Equipment and a partial one only as free text", async () => {
    const shop = await createShop({ label: "w-unit" });
    const full = await post(
      shop.key,
      baseBody(shop, {
        unit: { type: "Air conditioner", make: "Carrier", model: "24ACC6" },
      }),
    );
    expect(full.status).toBe(201);
    expect(full.body.data.unitRecorded).toBe(true);
    const request1 = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: full.body.data.requestId },
    });
    expect(request1.equipmentInfo).toBeNull();
    const unit = await prisma.equipment.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });
    expect(unit).toMatchObject({
      type: "Air conditioner",
      make: "Carrier",
      model: "24ACC6",
      customerId: request1.customerId,
      serviceAddressId: request1.serviceAddressId,
    });
    const action = await prisma.agentAction.findFirstOrThrow({
      where: { requestId: request1.id },
    });
    expect(action.equipmentId).toBe(unit.id);

    // The same unit at the same address is reused, not duplicated.
    const again = await post(
      shop.key,
      baseBody(shop, {
        unit: { type: "AIR CONDITIONER", make: "carrier", model: "24acc6" },
      }),
    );
    expect(again.body.data.unitRecorded).toBe(true);
    expect(
      await prisma.equipment.count({ where: { companyId: shop.companyId } }),
    ).toBe(1);

    // Partial: free text only, no Equipment row.
    const partial = await post(
      shop.key,
      baseBody(shop, { unit: { make: "Trane" } }),
    );
    expect(partial.body.data.unitRecorded).toBe(false);
    expect(
      (
        await prisma.serviceRequest.findUniqueOrThrow({
          where: { id: partial.body.data.requestId },
        })
      ).equipmentInfo,
    ).toBe("Make: Trane");
    const two = await post(
      shop.key,
      baseBody(shop, { unit: { type: "Furnace", model: "G95" } }),
    );
    expect(two.body.data.unitRecorded).toBe(false);
    expect(
      (
        await prisma.serviceRequest.findUniqueOrThrow({
          where: { id: two.body.data.requestId },
        })
      ).equipmentInfo,
    ).toBe("Type: Furnace; Model: G95");

    // Blank strings count as not heard.
    const blank = await post(
      shop.key,
      baseBody(shop, { unit: { type: "", make: " ", model: "" } }),
    );
    expect(blank.body.data.unitRecorded).toBe(false);
    expect(
      (
        await prisma.serviceRequest.findUniqueOrThrow({
          where: { id: blank.body.data.requestId },
        })
      ).equipmentInfo,
    ).toBeNull();
    expect(
      await prisma.equipment.count({ where: { companyId: shop.companyId } }),
    ).toBe(1);
  });
});

describe("agent writes: idempotency", () => {
  it("replays a retry, refuses a reused callId with a different body, and survives key reordering", async () => {
    const shop = await createShop({ label: "w-replay" });
    const body = baseBody(shop, { callId: "call-replay" });

    const first = await post(shop.key, body);
    expect(first.status).toBe(201);

    // Same content, different key order: still the same call.
    const reordered = {
      issue: body.issue,
      address: body.address,
      caller: body.caller,
      callId: "call-replay",
      dialledNumber: shop.number,
    };
    const second = await post(shop.key, reordered);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ ...first.body.data, replayed: true });
    const after = await counts(shop.companyId);
    expect(after).toMatchObject({
      customers: 1,
      requests: 1,
      actions: 1,
      events: 1,
    });

    for (const changed of [
      baseBody(shop, {
        callId: "call-replay",
        issue: {
          ...(body.issue as Body),
          description: "Something else entirely",
        },
      }),
      baseBody(shop, {
        callId: "call-replay",
        caller: { ...(body.caller as Body), phone: "+15559998888" },
      }),
    ]) {
      const reused = await post(shop.key, changed);
      expect(reused.status).toBe(422);
      expect(reused.body.error.code).toBe("AGENT_CALL_ID_REUSED");
    }
    expect(await counts(shop.companyId)).toEqual(after);
  });

  it("turns 8 parallel posts of one callId into exactly one request", async () => {
    const shop = await createShop({ label: "w-parallel" });
    const body = baseBody(shop, { callId: "call-parallel" });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => post(shop.key, body)),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(7);
    const ids = new Set(responses.map((r) => r.body.data.requestId as string));
    expect(ids.size).toBe(1);
    expect(await counts(shop.companyId)).toMatchObject({
      customers: 1,
      requests: 1,
      actions: 1,
    });
  });

  it("audits a call without a callId but does not make it idempotent", async () => {
    const shop = await createShop({ label: "w-nocall" });
    const one = await post(shop.key, baseBody(shop));
    const two = await post(shop.key, baseBody(shop));
    expect(one.body.data.requestNumber).toBe(1);
    expect(two.body.data.requestNumber).toBe(2);
    expect(two.body.data.customer).toBe("EXISTING");
    const actions = await prisma.agentAction.findMany({
      where: { companyId: shop.companyId },
    });
    expect(actions).toHaveLength(2);
    expect(actions.every((action) => action.callId === null)).toBe(true);
    expect(
      await prisma.customer.count({ where: { companyId: shop.companyId } }),
    ).toBe(1);
  });
});

describe("agent writes: validation", () => {
  it("rejects missing parts and every unknown key, and writes nothing", async () => {
    const shop = await createShop({ label: "w-validation" });
    const drop = (path: string[]) => {
      const body = JSON.parse(JSON.stringify(baseBody(shop))) as Body;
      let target = body;
      for (const part of path.slice(0, -1)) target = target[part] as Body;
      delete target[path[path.length - 1]];
      return body;
    };
    const withIn = (section: string, extra: Body) => {
      const body = baseBody(shop);
      return { ...body, [section]: { ...(body[section] as Body), ...extra } };
    };
    const window = {
      startsAt: new Date(Date.now() + DAY_MS).toISOString(),
      endsAt: new Date(Date.now() + DAY_MS + HOUR_MS).toISOString(),
    };

    const bad: Array<{ name: string; body: unknown; mentions?: string }> = [
      { name: "no address", body: drop(["address"]) },
      { name: "no line1", body: drop(["address", "line1"]) },
      { name: "no city", body: drop(["address", "city"]) },
      { name: "no countryCode", body: drop(["address", "countryCode"]) },
      {
        name: "3-letter country",
        body: withIn("address", { countryCode: "USA" }),
      },
      {
        name: "phone without +",
        body: withIn("caller", { phone: "5551234567" }),
      },
      {
        name: "phone formatted",
        body: withIn("caller", { phone: "(555) 123-4567" }),
      },
      { name: "no summary", body: drop(["issue", "summary"]) },
      {
        name: "priority",
        body: baseBody(shop, { priority: "URGENT" }),
        mentions: "priority",
      },
      {
        name: "budget",
        body: baseBody(shop, { budgetMinMinor: 100 }),
        mentions: "budgetMinMinor",
      },
      { name: "price", body: baseBody(shop, { price: 5 }), mentions: "price" },
      {
        name: "issue price",
        body: withIn("issue", { price: 5 }),
        mentions: "price",
      },
      {
        name: "unit price",
        body: baseBody(shop, { unit: { price: 1 } }),
        mentions: "price",
      },
      { name: "caller extra", body: withIn("caller", { notes: "x" }) },
      { name: "address coordinates", body: withIn("address", { lat: 1 }) },
      {
        name: "reversed window",
        body: baseBody(shop, {
          preferredWindow: { startsAt: window.endsAt, endsAt: window.startsAt },
        }),
      },
      {
        name: "window extra key",
        body: baseBody(shop, { preferredWindow: { ...window, hold: true } }),
      },
      { name: "empty body", body: {} },
    ];
    for (const attempt of bad) {
      const response = await post(shop.key, attempt.body);
      expect(response.status, attempt.name).toBe(422);
      expect(response.body.error.code, attempt.name).toBe("VALIDATION_FAILED");
      if (attempt.mentions) {
        expect(response.body.error.message, attempt.name).toContain(
          attempt.mentions,
        );
      }
    }
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });
});

describe("agent writes: limits and company state", () => {
  it("caps a company at 100 agent requests per 24 hours, but still replays at the cap", async () => {
    const shop = await createShop({ label: "w-cap" });
    const first = await post(shop.key, baseBody(shop, { callId: "cap-first" }));
    expect(first.status).toBe(201);
    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });

    // 99 more recent actions bring the company to exactly 100.
    await prisma.agentAction.createMany({
      data: Array.from({ length: 99 }, (_, index) => ({
        companyId: shop.companyId,
        credentialId: shop.credentialId,
        action: "CREATE_REQUEST",
        callId: `seed-${index}`,
        customerId: action.customerId,
        requestId: action.requestId,
        bodyFingerprint: "seed",
        result: {},
      })),
    });

    const blocked = await post(shop.key, baseBody(shop, { callId: "cap-new" }));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("AGENT_DAILY_LIMIT");
    expect(
      await prisma.serviceRequest.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(1);

    const replay = await post(
      shop.key,
      baseBody(shop, { callId: "cap-first" }),
    );
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);

    // Actions older than 24 hours stop counting.
    await prisma.agentAction.updateMany({
      where: {
        companyId: shop.companyId,
        callId: { in: ["seed-0", "seed-1", "seed-2", "seed-3", "seed-4"] },
      },
      data: { createdAt: new Date(Date.now() - 25 * HOUR_MS) },
    });
    const allowed = await post(
      shop.key,
      baseBody(shop, { callId: "cap-after" }),
    );
    expect(allowed.status).toBe(201);
  });

  it("refuses writes for a cancelled company and writes nothing", async () => {
    const shop = await createShop({ label: "w-cancelled", cancelled: true });
    const response = await post(shop.key, baseBody(shop));
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("COMPANY_CANCELLED");
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });

  it("limits each credential to 20 writes a minute", async () => {
    const shop = await createShop({ label: "w-limit" });
    for (let call = 1; call <= 20; call += 1) {
      const response = await post(shop.key, baseBody(shop));
      expect(response.status).toBe(201);
    }
    const limited = await post(shop.key, baseBody(shop));
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(
      await prisma.serviceRequest.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(20);
  });
});
