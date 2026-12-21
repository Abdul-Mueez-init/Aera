/**
 * Phase 3.5 - GET /api/v1/agent/quote-follow-ups and
 * POST /api/v1/agent/quote-follow-ups/outcomes.
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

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

// Older suites wipe whole tables in foreign-key order and do not know this
// one, so rows left here would break them.
const createdCompanyIds: string[] = [];
afterAll(async () => {
  await prisma.quoteFollowUpAttempt.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

const HOUR_MS = 60 * 60 * 1000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
const unique = () => `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
const tenDigits = () =>
  `555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;

interface Shop {
  companyId: string;
  number: string;
  key: string;
}

async function createShop(cancelled = false): Promise<Shop> {
  const number = `+1${tenDigits()}`;
  const company = await prisma.company.create({
    data: {
      name: "Follow-up shop",
      slug: `follow-up-${unique()}`,
      agentPhoneE164: number,
      cancelledAt: cancelled ? new Date() : null,
    },
    select: { id: true },
  });
  createdCompanyIds.push(company.id);
  const { key } = await credentials.issueAgentCredential({
    companyId: company.id,
    label: "follow-up",
  });
  return { companyId: company.id, number, key };
}

async function createCustomer(
  shop: Shop,
  options: {
    phone?: string | null;
    countries?: string[];
    status?: "ACTIVE" | "ARCHIVED";
    deleted?: boolean;
  } = {},
) {
  return prisma.customer.create({
    data: {
      companyId: shop.companyId,
      firstName: "Dana",
      lastName: "Secretname",
      phone: options.phone === undefined ? `+1${tenDigits()}` : options.phone,
      status: options.status ?? "ACTIVE",
      deletedAt: options.deleted ? new Date() : null,
      serviceAddresses: {
        create: (options.countries ?? ["US"]).map((countryCode) => ({
          companyId: shop.companyId,
          label: "Home",
          line1: "1 Test Street",
          city: "Testville",
          countryCode,
        })),
      },
    },
  });
}

async function createQuote(
  shop: Shop,
  customerId: string,
  options: {
    sentHoursAgo?: number;
    status?: "DRAFT" | "SENT" | "APPROVED" | "DECLINED" | "EXPIRED";
    kind?: "GENERAL" | "CHANGE_ORDER";
    expiresAt?: Date;
  } = {},
) {
  const status = options.status ?? "SENT";
  const quote = await prisma.quote.create({
    data: {
      companyId: shop.companyId,
      customerId,
      status,
      kind: options.kind ?? "GENERAL",
      sentAt: status === "DRAFT" ? null : ago(options.sentHoursAgo ?? 100),
      expiresAt: options.expiresAt,
      // Distinctive amounts: none may ever appear in an agent response.
      subtotalMinor: 987_654_321n,
      totalMinor: 987_654_321n,
      currency: "USD",
    },
  });
  return quote.id;
}

async function seedQuote(
  shop: Shop,
  quoteOptions: Parameters<typeof createQuote>[2] = {},
  customerOptions: Parameters<typeof createCustomer>[1] = {},
) {
  const customer = await createCustomer(shop, customerOptions);
  const quoteId = await createQuote(shop, customer.id, quoteOptions);
  return { customerId: customer.id, quoteId, phone: customer.phone };
}

function list(shop: Shop, number = shop.number) {
  return request(app)
    .get("/api/v1/agent/quote-follow-ups")
    .query({ dialledNumber: number })
    .set("Authorization", `Bearer ${shop.key}`);
}

async function listedIds(shop: Shop): Promise<string[]> {
  const response = await list(shop);
  expect(response.status).toBe(200);
  return response.body.data.quotes.map(
    (row: { quoteId: string }) => row.quoteId,
  );
}

function report(shop: Shop, body: Record<string, unknown>) {
  return request(app)
    .post("/api/v1/agent/quote-follow-ups/outcomes")
    .set("Authorization", `Bearer ${shop.key}`)
    .send({ dialledNumber: shop.number, ...body });
}

/** Reports a call, then moves it outside the 72-hour gap. */
async function reportOld(shop: Shop, quoteId: string, outcome: string) {
  const callId = `call-${unique()}`;
  const response = await report(shop, { quoteId, callId, outcome });
  expect(response.status).toBe(201);
  await prisma.quoteFollowUpAttempt.updateMany({
    where: { companyId: shop.companyId, callId },
    data: { createdAt: ago(73) },
  });
}

describe("follow-up call list", () => {
  it("returns exactly the allowed fields and no pricing anywhere", async () => {
    const shop = await createShop();
    const seeded = await seedQuote(shop, { sentHoursAgo: 100 });

    const response = await list(shop);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        state: "ACTIVE",
        skippedNoUsablePhone: 0,
        quotes: [
          {
            quoteId: seeded.quoteId,
            customerFirstName: "Dana",
            phone: seeded.phone,
            quoteAgeDays: 4,
            attemptCount: 0,
          },
        ],
      },
    });
    const text = JSON.stringify(response.body);
    expect(text).not.toMatch(/price|total|amount|minor|currency|deposit|USD/i);
    expect(text).not.toContain("987654321");
    expect(text).not.toContain("9876543.21");
    expect(text).not.toContain("Secretname");
  });

  it("lists only sent, unexpired, stale, non change-order quotes", async () => {
    const shop = await createShop();
    const old = await seedQuote(shop, { sentHoursAgo: 73 });
    await seedQuote(shop, { sentHoursAgo: 71 });
    await seedQuote(shop, { status: "DRAFT" });
    await seedQuote(shop, { status: "APPROVED" });
    await seedQuote(shop, { status: "DECLINED" });
    await seedQuote(shop, { status: "EXPIRED" });
    await seedQuote(shop, { expiresAt: ago(1) });
    await seedQuote(shop, { kind: "CHANGE_ORDER" });
    await seedQuote(shop, {}, { status: "ARCHIVED" });
    await seedQuote(shop, {}, { deleted: true });

    expect(await listedIds(shop)).toEqual([old.quoteId]);
  });

  it("formats only numbers it can dial safely and counts the rest", async () => {
    const shop = await createShop();
    const local = tenDigits();
    const formatted = `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`;
    const us = await seedQuote(
      shop,
      { sentHoursAgo: 200 },
      { phone: formatted },
    );
    await seedQuote(shop, {}, { phone: tenDigits(), countries: ["PK"] });
    await seedQuote(shop, {}, { phone: tenDigits(), countries: [] });
    await seedQuote(shop, {}, { phone: "12345" });
    await seedQuote(shop, {}, { phone: null });

    const response = await list(shop);

    expect(response.body.data.quotes).toHaveLength(1);
    expect(response.body.data.quotes[0]).toMatchObject({
      quoteId: us.quoteId,
      phone: `+1${local}`,
    });
    expect(response.body.data.skippedNoUsablePhone).toBe(4);
  });

  it("lists one quote per number, the longest waiting", async () => {
    const shop = await createShop();
    const first = await seedQuote(shop, { sentHoursAgo: 300 });
    await createQuote(shop, first.customerId, { sentHoursAgo: 200 });
    await seedQuote(shop, { sentHoursAgo: 100 }, { phone: first.phone });

    expect(await listedIds(shop)).toEqual([first.quoteId]);
  });

  it("waits 72 hours after an attempt, for every quote on that number", async () => {
    const shop = await createShop();
    const first = await seedQuote(shop, { sentHoursAgo: 300 });
    await createQuote(shop, first.customerId, { sentHoursAgo: 200 });
    await report(shop, {
      quoteId: first.quoteId,
      callId: `call-${unique()}`,
      outcome: "NO_ANSWER",
    }).expect(201);

    expect(await listedIds(shop)).toEqual([]);

    await prisma.quoteFollowUpAttempt.updateMany({
      where: { companyId: shop.companyId },
      data: { createdAt: ago(73) },
    });
    const response = await list(shop);
    expect(response.body.data.quotes).toMatchObject([
      { quoteId: first.quoteId, attemptCount: 1 },
    ]);
  });

  it("stops after two attempts on a quote", async () => {
    const shop = await createShop();
    const { quoteId } = await seedQuote(shop);
    await reportOld(shop, quoteId, "NO_ANSWER");
    expect(await listedIds(shop)).toEqual([quoteId]);
    await reportOld(shop, quoteId, "CALLBACK_LATER");
    expect(await listedIds(shop)).toEqual([]);
  });

  it.each(["INTERESTED", "DECLINED"])(
    "%s ends calls for that quote only, without changing its status",
    async (outcome) => {
      const shop = await createShop();
      const first = await seedQuote(shop, { sentHoursAgo: 300 });
      const second = await createQuote(shop, first.customerId);
      await reportOld(shop, first.quoteId, outcome);

      expect(await listedIds(shop)).toEqual([second]);
      const quote = await prisma.quote.findUniqueOrThrow({
        where: { id: first.quoteId },
      });
      expect(quote.status).toBe("SENT");
    },
  );

  it("never lists a do-not-call customer or number again", async () => {
    const shop = await createShop();
    const first = await seedQuote(shop);
    await reportOld(shop, first.quoteId, "DO_NOT_CALL");

    await createQuote(shop, first.customerId);
    await seedQuote(shop, {}, { phone: first.phone });
    expect(await listedIds(shop)).toEqual([]);

    // A new number on the same customer does not lift the block.
    await prisma.customer.update({
      where: { id: first.customerId },
      data: { phone: `+1${tenDigits()}` },
    });
    expect(await listedIds(shop)).toEqual([]);
  });

  it("blocks a wrong number but not the customer's corrected one", async () => {
    const shop = await createShop();
    const first = await seedQuote(shop, { sentHoursAgo: 300 });
    const second = await createQuote(shop, first.customerId);
    await reportOld(shop, first.quoteId, "WRONG_NUMBER");
    expect(await listedIds(shop)).toEqual([]);

    await prisma.customer.update({
      where: { id: first.customerId },
      data: { phone: `+1${tenDigits()}` },
    });
    expect(await listedIds(shop)).toEqual([second]);
  });

  it("is empty for a cancelled company", async () => {
    const shop = await createShop(true);
    await seedQuote(shop);

    const response = await list(shop);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      state: "CANCELLED",
      quotes: [],
      skippedNoUsablePhone: 0,
    });
  });

  it("stays inside the key's company", async () => {
    const shop = await createShop();
    const other = await createShop();
    await seedQuote(other);

    expect(await listedIds(shop)).toEqual([]);
    const wrongNumber = await list(shop, other.number);
    expect(wrongNumber.status).toBe(404);
  });

  it("requires a valid key", async () => {
    const shop = await createShop();
    const response = await list({ ...shop, key: "not-a-key" });
    expect(response.status).toBe(401);
  });
});

describe("follow-up outcomes", () => {
  it("records an audit row and replays the same call", async () => {
    const shop = await createShop();
    const seeded = await seedQuote(shop);
    const body = {
      quoteId: seeded.quoteId,
      callId: `call-${unique()}`,
      outcome: "INTERESTED",
      note: "Wants to talk on Friday",
    };

    const first = await report(shop, body);
    const retry = await report(shop, body);

    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(retry.body.data).toEqual({
      quoteId: seeded.quoteId,
      outcome: "INTERESTED",
      replayed: true,
    });
    const rows = await prisma.quoteFollowUpAttempt.findMany({
      where: { companyId: shop.companyId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      customerId: seeded.customerId,
      note: "Wants to talk on Friday",
      phoneDigits: seeded.phone!.slice(1),
    });
    expect(rows[0].credentialId).toBeTruthy();
  });

  it("stores one row when the same call is posted in parallel", async () => {
    const shop = await createShop();
    const { quoteId } = await seedQuote(shop);
    const body = { quoteId, callId: `call-${unique()}`, outcome: "NO_ANSWER" };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => report(shop, body)),
    );

    expect(responses.map((r) => r.status).sort()).toEqual([
      200, 200, 200, 200, 201,
    ]);
    expect(
      await prisma.quoteFollowUpAttempt.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(1);
  });

  it("refuses a callId reused with a different outcome", async () => {
    const shop = await createShop();
    const { quoteId } = await seedQuote(shop);
    const callId = `call-${unique()}`;
    await report(shop, { quoteId, callId, outcome: "NO_ANSWER" }).expect(201);

    const reused = await report(shop, { quoteId, callId, outcome: "DECLINED" });

    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe("AGENT_CALL_ID_REUSED");
  });

  it("accepts a late do-not-call on an approved quote", async () => {
    const shop = await createShop();
    const { quoteId } = await seedQuote(shop, { status: "APPROVED" });
    const response = await report(shop, {
      quoteId,
      callId: `call-${unique()}`,
      outcome: "DO_NOT_CALL",
    });
    expect(response.status).toBe(201);
  });

  it("answers 404 for another company's quote and for a draft", async () => {
    const shop = await createShop();
    const other = await createShop();
    const foreign = await seedQuote(other);
    const draft = await seedQuote(shop, { status: "DRAFT" });

    for (const quoteId of [foreign.quoteId, draft.quoteId]) {
      const response = await report(shop, {
        quoteId,
        callId: `call-${unique()}`,
        outcome: "DO_NOT_CALL",
      });
      expect(response.status).toBe(404);
    }
    expect(
      await prisma.quoteFollowUpAttempt.count({
        where: { quoteId: { in: [foreign.quoteId, draft.quoteId] } },
      }),
    ).toBe(0);
  });

  it("rejects unknown keys and unknown outcomes", async () => {
    const shop = await createShop();
    const { quoteId } = await seedQuote(shop);
    const base = { quoteId, callId: `call-${unique()}`, outcome: "NO_ANSWER" };

    await report(shop, { ...base, price: 100 }).expect(422);
    await report(shop, { ...base, outcome: "SOLD" }).expect(422);
    await report(shop, { ...base, note: "x".repeat(501) }).expect(422);
    await report(shop, { ...base, callId: "" }).expect(422);
  });

  it("is refused for a cancelled company", async () => {
    const shop = await createShop(true);
    const { quoteId } = await seedQuote(shop);
    const response = await report(shop, {
      quoteId,
      callId: `call-${unique()}`,
      outcome: "NO_ANSWER",
    });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("COMPANY_CANCELLED");
  });
});
