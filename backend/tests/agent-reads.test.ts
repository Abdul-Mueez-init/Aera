/**
 * Phase 3.1, Batch B - the voice agent's read endpoints
 * (GET /api/v1/agent/company and GET /api/v1/agent/availability).
 *
 * Proves: bad keys all get one 401 before anything else is looked at; the
 * dialled number is pinned to the key's company with one uniform 404 for
 * every kind of miss; one company's data never reaches another's answers;
 * responses carry only the allowed fields (no capacity, technicians, service
 * ids, pricing or customer data) and results are capped; a shop with no
 * business hours is NOT_CONFIGURED instead of "open 24/7"; a cancelled shop
 * offers nothing; the per-credential and per-IP limits bite; reads are
 * structured-logged and leave no audit rows and no holds.
 *
 * The disabled-flag contract lives in agent-disabled.test.ts (the flag is
 * read once at import, so it needs its own file).
 *
 * ORDER MATTERS in this file: the last test exhausts the per-IP limiter for
 * the whole file, so it must stay last.
 */
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Logger = (typeof import("../src/common/logger.js"))["logger"];
type GetAvailability =
  (typeof import("../src/modules/scheduling/booking.service.js"))["getAvailability"];

let app: App;
let prisma: Prisma;
let credentials: Credentials;
let logger: Logger;
let getAvailability: GetAvailability;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  logger = (await import("../src/common/logger.js")).logger;
  getAvailability = (
    await import("../src/modules/scheduling/booking.service.js")
  ).getAvailability;
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

const PASSWORD = "correct-horse-battery-staple";
const REQUEST_ID = "agent-reads-test-request";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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

interface Shop {
  companyId: string;
  number: string | null;
  key: string;
  credentialId: string;
  technicianIds: string[];
}

async function createTechnician(companyId: string, firstName: string) {
  const user = await prisma.user.create({
    data: {
      email: `${suffix("tech")}@example.com`,
      passwordHash: "x",
      firstName,
      lastName: "Tech",
    },
    select: { id: true },
  });
  await prisma.companyMember.create({
    data: {
      companyId,
      userId: user.id,
      role: "TECHNICIAN",
      status: "ACTIVE",
    },
  });
  return user.id;
}

async function createShop(options: {
  label: string;
  number?: string | null;
  withHours?: boolean;
  technicianNames?: string[];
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
  if (options.withHours ?? true) {
    await prisma.companyBusinessHours.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        companyId: company.id,
        weekday,
        open: "09:00",
        close: "17:00",
      })),
    });
  }
  const technicianIds: string[] = [];
  for (const name of options.technicianNames ?? ["Tia"]) {
    technicianIds.push(await createTechnician(company.id, name));
  }
  const credential = await credentials.issueAgentCredential({
    companyId: company.id,
    label: options.label,
  });
  return {
    companyId: company.id,
    number,
    key: credential.key,
    credentialId: credential.id,
    technicianIds,
  };
}

async function createScheduledJob(
  shop: Shop,
  customerName: string,
  startsAt: number,
  endsAt: number,
) {
  const customer = await prisma.customer.create({
    data: {
      companyId: shop.companyId,
      firstName: customerName,
      lastName: "Cust",
    },
    select: { id: true },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId: shop.companyId,
      customerId: customer.id,
      label: "Home",
      line1: "1 Secret Street",
      city: "Nowhere",
      countryCode: "US",
    },
    select: { id: true },
  });
  const job = await prisma.job.create({
    data: {
      companyId: shop.companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      assignedTechnicianId: shop.technicianIds[0],
      jobNumber: 1,
      serviceType: "Repair",
      problemDescription: "Secret problem",
      status: "SCHEDULED",
      scheduledStart: new Date(startsAt),
      scheduledEnd: new Date(endsAt),
    },
    select: { id: true },
  });
  return { customerId: customer.id, jobId: job.id };
}

async function registerOwner(label: string) {
  const id = suffix(label);
  const response = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${id}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${id}`,
    });
  expect(response.status).toBe(201);
  return response.body.data.accessToken as string;
}

function agentGet(
  path: "/company" | "/availability",
  key: string | undefined,
  query: Record<string, string | number>,
) {
  const call = request(app)
    .get(`/api/v1/agent${path}`)
    .query(query)
    .set("x-request-id", REQUEST_ID);
  return key === undefined ? call : call.set("Authorization", `Bearer ${key}`);
}

function companyQuery(number: string) {
  return { dialledNumber: number };
}

function availabilityQuery(
  number: string,
  startsAt: number,
  endsAt: number,
  durationMinutes = 60,
) {
  return {
    dialledNumber: number,
    startsAt: new Date(startsAt).toISOString(),
    endsAt: new Date(endsAt).toISOString(),
    durationMinutes,
  };
}

/** Every object key anywhere in a JSON value. */
function collectKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      into.add(key);
      collectKeys(nested, into);
    }
  }
  return into;
}

describe("agent reads: authentication", () => {
  it("gives one identical 401 for every bad credential, before any other check", async () => {
    const shop = await createShop({ label: "auth-denial" });
    const revoked = await credentials.issueAgentCredential({
      companyId: shop.companyId,
      label: "soon revoked",
    });
    await credentials.revokeAgentCredential(shop.companyId, revoked.id);
    const staffToken = await registerOwner("auth-denial-jwt");
    const start = tomorrowUtc();

    const attempts: Array<{ name: string; key: string | undefined }> = [
      { name: "no header", key: undefined },
      { name: "garbage", key: "not-a-key" },
      { name: "well-formed but unknown", key: credentials.generateAgentKey() },
      { name: "revoked", key: revoked.key },
      { name: "a staff access token", key: staffToken },
    ];

    const outcomes: Array<{ status: number; body: unknown }> = [];
    for (const attempt of attempts) {
      const calls = [
        agentGet("/company", attempt.key, companyQuery(shop.number!)),
        agentGet(
          "/availability",
          attempt.key,
          availabilityQuery(shop.number!, start, start + DAY_MS),
        ),
        // No dialledNumber at all: still 401, not 422 - authentication first.
        agentGet("/company", attempt.key, {}),
      ];
      for (const call of calls) {
        const response = await call;
        outcomes.push({ status: response.status, body: response.body });
      }
    }

    expect(outcomes[0].status).toBe(401);
    expect((outcomes[0].body as { error: { code: string } }).error.code).toBe(
      "AGENT_AUTH_INVALID",
    );
    for (const outcome of outcomes) {
      expect(outcome).toEqual(outcomes[0]);
    }
  });
});

describe("agent reads: tenant pinning", () => {
  it("answers every kind of dialled-number miss with the same 404", async () => {
    const shopA = await createShop({ label: "pin-a" });
    const shopB = await createShop({ label: "pin-b" });
    const noNumber = await createShop({ label: "pin-none", number: null });
    const start = tomorrowUtc();
    const unknownNumber = uniqueNumber();

    const misses: Array<{ name: string; key: string; number: string }> = [
      { name: "unknown number", key: shopA.key, number: unknownNumber },
      {
        name: "another company's number",
        key: shopA.key,
        number: shopB.number!,
      },
      { name: "reverse direction", key: shopB.key, number: shopA.number! },
      {
        name: "company with no agent number",
        key: noNumber.key,
        number: shopA.number!,
      },
      {
        name: "company with no agent number, unknown",
        key: noNumber.key,
        number: unknownNumber,
      },
    ];

    const outcomes: Array<{ status: number; body: unknown }> = [];
    for (const miss of misses) {
      const company = await agentGet(
        "/company",
        miss.key,
        companyQuery(miss.number),
      );
      const availability = await agentGet(
        "/availability",
        miss.key,
        availabilityQuery(miss.number, start, start + DAY_MS),
      );
      outcomes.push(
        { status: company.status, body: company.body },
        { status: availability.status, body: availability.body },
      );
    }
    expect(outcomes[0].status).toBe(404);
    for (const outcome of outcomes) {
      expect(outcome).toEqual(outcomes[0]);
    }

    // The matching number works.
    const ok = await agentGet(
      "/company",
      shopA.key,
      companyQuery(shopA.number!),
    );
    expect(ok.status).toBe(200);

    // Missing or malformed is a 422: it depends only on the request text.
    for (const query of [
      {} as Record<string, string>,
      { dialledNumber: "" },
      { dialledNumber: "15551234567" },
      { dialledNumber: "+0123456789" },
      { dialledNumber: "(555) 123-4567" },
    ]) {
      const response = await agentGet("/company", shopA.key, query);
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe("VALIDATION_FAILED");
    }
    // A "+" that was not percent-encoded arrives as a space: refused, not guessed.
    const unencoded = await request(app)
      .get(`/api/v1/agent/company?dialledNumber=${shopA.number}`)
      .set("Authorization", `Bearer ${shopA.key}`);
    expect(unencoded.status).toBe(422);
  });

  it("never lets one company's data reach another company's answers", async () => {
    const shopA = await createShop({
      label: "leak-a",
      technicianNames: ["ZZLEAKTECHA"],
    });
    const shopB = await createShop({
      label: "leak-b",
      technicianNames: ["ZZLEAKTECHB"],
    });
    const start = tomorrowUtc();
    // B's only technician is busy 09:00-10:00 tomorrow; A has no jobs at all.
    const jobB = await createScheduledJob(
      shopB,
      "ZZLEAKCUSTOMERB",
      start + 9 * HOUR_MS,
      start + 10 * HOUR_MS,
    );

    // A's key cannot see B, whichever endpoint, whatever B's real number is.
    for (const response of [
      await agentGet("/company", shopA.key, companyQuery(shopB.number!)),
      await agentGet(
        "/availability",
        shopA.key,
        availabilityQuery(shopB.number!, start, start + 2 * DAY_MS),
      ),
    ]) {
      expect(response.status).toBe(404);
      const text = JSON.stringify(response.body);
      for (const secret of [
        "ZZLEAK",
        shopB.companyId,
        jobB.customerId,
        shopB.technicianIds[0],
      ]) {
        expect(text).not.toContain(secret);
      }
    }

    // Each company's availability reflects only its own jobs.
    const forA = await agentGet(
      "/availability",
      shopA.key,
      availabilityQuery(shopA.number!, start, start + 2 * DAY_MS),
    );
    const forB = await agentGet(
      "/availability",
      shopB.key,
      availabilityQuery(shopB.number!, start, start + 2 * DAY_MS),
    );
    expect(forA.status).toBe(200);
    expect(forB.status).toBe(200);
    expect(forA.body.data.windows[0].startsAt).toBe(
      new Date(start + 9 * HOUR_MS).toISOString(),
    );
    expect(forB.body.data.windows[0].startsAt).toBe(
      new Date(start + 10 * HOUR_MS).toISOString(),
    );
    const aText = JSON.stringify(forA.body);
    for (const secret of [
      "ZZLEAK",
      shopB.companyId,
      jobB.customerId,
      shopB.technicianIds[0],
    ]) {
      expect(aText).not.toContain(secret);
    }
  });
});

describe("agent reads: what is returned", () => {
  it("returns only the allowed fields, caps results, and logs reads without audit rows", async () => {
    const shop = await createShop({
      label: "shape",
      technicianNames: ["ZZSHAPETECHONE", "ZZSHAPETECHTWO"],
    });
    const start = tomorrowUtc();
    const seeded = await createScheduledJob(
      shop,
      "ZZSHAPECUSTOMER",
      start + 12 * HOUR_MS,
      start + 13 * HOUR_MS,
    );
    await prisma.jobPart.create({
      data: {
        companyId: shop.companyId,
        jobId: seeded.jobId,
        name: "ZZSHAPEPART",
        quantity: "1",
        unitPriceMinor: BigInt(987654321),
        currency: "USD",
      },
    });
    const info = vi.spyOn(logger, "info");

    const company = await agentGet(
      "/company",
      shop.key,
      companyQuery(shop.number!),
    );
    const availability = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start, start + 2 * DAY_MS),
    );

    expect(company.status).toBe(200);
    expect(company.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(company.body.data).sort()).toEqual([
      "name",
      "state",
      "timezone",
    ]);
    expect(company.body.data.state).toBe("ACTIVE");
    expect(company.body.data.timezone).toBe("UTC");

    expect(availability.status).toBe(200);
    expect(Object.keys(availability.body.data).sort()).toEqual([
      "state",
      "status",
      "windows",
    ]);
    expect(availability.body.data.status).toBe("OK");
    expect(availability.body.data.windows.length).toBeGreaterThan(0);
    for (const window of availability.body.data.windows) {
      expect(Object.keys(window).sort()).toEqual(["endsAt", "startsAt"]);
    }

    // Deep scan: no capacity, technician, service, pricing or customer field
    // or value anywhere in either response.
    const everyKey = [
      ...collectKeys(company.body),
      ...collectKeys(availability.body),
    ];
    expect(
      everyKey.filter((key) =>
        /capacity|tech|service|price|amount|minor|cost|customer|invoice|quote|email|phone|address|^id$|Id$/i.test(
          key,
        ),
      ),
    ).toEqual([]);
    const text = JSON.stringify([company.body, availability.body]);
    for (const secret of [
      "ZZSHAPE",
      "987654321",
      shop.companyId,
      seeded.customerId,
      ...shop.technicianIds,
    ]) {
      expect(text).not.toContain(secret);
    }

    // Parameters that would narrow by service or technician are refused,
    // not silently ignored.
    const withService = await agentGet("/availability", shop.key, {
      ...availabilityQuery(shop.number!, start, start + DAY_MS),
      serviceId: "00000000-0000-4000-8000-000000000000",
    });
    expect(withService.status).toBe(422);

    // Cap: 3 days x 8 hourly windows = 24 available; only the earliest 20
    // come back, in order.
    const capped = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start, start + 3 * DAY_MS),
    );
    expect(capped.status).toBe(200);
    const times = capped.body.data.windows.map(
      (window: { startsAt: string }) => window.startsAt,
    ) as string[];
    expect(times).toHaveLength(20);
    expect([...times].sort()).toEqual(times);
    expect(times[0]).toBe(new Date(start + 9 * HOUR_MS).toISOString());

    // 14 days is allowed, 15 is not; duration and order are bounded.
    const fourteen = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start, start + 14 * DAY_MS),
    );
    expect(fourteen.status).toBe(200);
    for (const bad of [
      availabilityQuery(shop.number!, start, start + 14 * DAY_MS + 1000),
      availabilityQuery(shop.number!, start, start),
      availabilityQuery(shop.number!, start + DAY_MS, start),
      availabilityQuery(shop.number!, start, start + DAY_MS, 5),
      availabilityQuery(shop.number!, start, start + DAY_MS, 9999),
    ]) {
      const response = await agentGet("/availability", shop.key, bad);
      expect(response.status).toBe(422);
    }

    // Windows already in the past are never offered.
    const spanningNow = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start - 2 * DAY_MS, start + DAY_MS),
    );
    expect(spanningNow.status).toBe(200);
    for (const window of spanningNow.body.data.windows as Array<{
      startsAt: string;
    }>) {
      expect(new Date(window.startsAt).getTime()).toBeGreaterThan(Date.now());
    }

    // Reads are structured-logged (identifiers and outcomes, never the key)...
    const reads = info.mock.calls.filter((call) => call[1] === "Agent read");
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads[0][0]).toMatchObject({
      credentialId: shop.credentialId,
      companyId: shop.companyId,
      endpoint: "GET /agent/company",
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain(shop.key);
    // ...and leave no audit rows and no holds behind.
    expect(
      await prisma.agentAction.count({ where: { companyId: shop.companyId } }),
    ).toBe(0);
    expect(
      await prisma.appointmentHold.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(0);
  });

  it("reports NOT_CONFIGURED instead of offering a 24/7 schedule", async () => {
    const shop = await createShop({ label: "nohours", withHours: false });
    const start = tomorrowUtc();

    // Why the guard exists: asked directly, the engine treats "no hours
    // anywhere" as open all day. If a future change makes this empty, the
    // guard is merely redundant, not wrong.
    const raw = await getAvailability(
      { companyId: shop.companyId },
      new Date(start),
      new Date(start + DAY_MS),
      60,
    );
    expect(raw.windows.length).toBeGreaterThan(0);

    const response = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start, start + DAY_MS),
    );
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      status: "NOT_CONFIGURED",
      state: "ACTIVE",
      windows: [],
    });
  });

  it("offers nothing for a cancelled company but still answers reads", async () => {
    const shop = await createShop({ label: "cancelled", cancelled: true });
    const start = tomorrowUtc();

    const company = await agentGet(
      "/company",
      shop.key,
      companyQuery(shop.number!),
    );
    expect(company.status).toBe(200);
    expect(company.body.data.state).toBe("CANCELLED");

    const availability = await agentGet(
      "/availability",
      shop.key,
      availabilityQuery(shop.number!, start, start + 2 * DAY_MS),
    );
    expect(availability.status).toBe(200);
    expect(availability.body.data).toEqual({
      status: "OK",
      state: "CANCELLED",
      windows: [],
    });
  });
});

describe("agent reads: rate limits", () => {
  it("limits each credential to 60 reads a minute, independently of its siblings", async () => {
    const shop = await createShop({ label: "limit" });
    const sibling = await credentials.issueAgentCredential({
      companyId: shop.companyId,
      label: "sibling",
    });

    for (let call = 1; call <= 60; call += 1) {
      const response = await agentGet(
        "/company",
        shop.key,
        companyQuery(shop.number!),
      );
      expect(response.status).toBe(200);
    }
    const limited = await agentGet(
      "/company",
      shop.key,
      companyQuery(shop.number!),
    );
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");

    // A wrong number spends allowance too, so it cannot be probed for free.
    const stillLimited = await agentGet(
      "/company",
      shop.key,
      companyQuery(uniqueNumber()),
    );
    expect(stillLimited.status).toBe(429);

    // A second key for the same company has its own allowance.
    const other = await agentGet(
      "/company",
      sibling.key,
      companyQuery(shop.number!),
    );
    expect(other.status).toBe(200);
  });

  // MUST STAY LAST: it exhausts this file's per-IP bucket.
  it("limits unauthenticated traffic per IP before any key is checked", async () => {
    const shop = await createShop({ label: "ip-limit" });

    let limitedAt = 0;
    for (let attempt = 1; attempt <= 400; attempt += 1) {
      const response = await request(app)
        .get("/api/v1/agent/company")
        .set("Authorization", "Bearer not-a-key");
      if (response.status === 429) {
        limitedAt = attempt;
        expect(response.body.error.code).toBe("RATE_LIMITED");
        break;
      }
      expect(response.status).toBe(401);
    }
    expect(limitedAt).toBeGreaterThan(0);

    // Even a perfectly valid key is stopped at the door now.
    const valid = await agentGet(
      "/company",
      shop.key,
      companyQuery(shop.number!),
    );
    expect(valid.status).toBe(429);
    expect(valid.body.error.code).toBe("RATE_LIMITED");
  });
});
