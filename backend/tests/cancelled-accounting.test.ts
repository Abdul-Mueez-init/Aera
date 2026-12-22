/**
 * B1 batch 3 - a cancelled (read-only) company's accounting is stopped.
 *
 * OAuth callbacks are refused before the code is spent and again before
 * anything is saved. A sync does not start, a running one stops between
 * batches, and a sync after reopen finishes without duplicates.
 *
 * Intuit and Xero are never contacted: global `fetch` is mocked.
 */
import { randomBytes } from "node:crypto";
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import type {
  AccountingProviderClient,
  ExternalRecordRef,
} from "../src/modules/accounting/accounting-provider.port.js";
import { AccountingProviderRegistry } from "../src/modules/accounting/accounting-provider.registry.js";
import { runAccountingSync } from "../src/modules/accounting/accounting-sync.engine.js";

const app = buildApp();
const PASSWORD = "correct-horse-battery-staple";
const companyIds: string[] = [];

const TEST_ENV: Record<string, string> = {
  QBO_CLIENT_ID: "test-client-id",
  QBO_CLIENT_SECRET: "test-client-secret",
  QBO_REDIRECT_URI:
    "https://api.example.test/api/v1/accounting/quickbooks/callback",
  QBO_ENVIRONMENT: "sandbox",
  XERO_CLIENT_ID: "xero-test-client-id",
  XERO_CLIENT_SECRET: "xero-test-client-secret",
  XERO_REDIRECT_URI: "https://api.example.test/api/v1/accounting/xero/callback",
  ACCOUNTING_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const savedEnv: Record<string, string | undefined> = {};
const fetchMock = vi.fn();

beforeAll(() => {
  for (const [key, value] of Object.entries(TEST_ENV)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const where = { companyId: { in: companyIds } };
  await prisma.accountingExternalMapping.deleteMany({ where });
  await prisma.accountingConnection.deleteMany({ where });
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("unexpected network call"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---- helpers ---------------------------------------------------------------

async function registerOwner() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `ca-${suffix}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: "Ca",
      companyName: `Ca ${suffix}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  companyIds.push(companyId);
  return {
    companyId,
    auth: { Authorization: `Bearer ${res.body.data.accessToken}` },
  };
}
type Owner = Awaited<ReturnType<typeof registerOwner>>;

async function cancel(owner: Owner) {
  const res = await request(app)
    .post("/api/v1/companies/current/cancel")
    .set(owner.auth)
    .send({ password: PASSWORD });
  expect(res.status).toBe(200);
}

async function reopen(owner: Owner) {
  const res = await request(app)
    .post("/api/v1/companies/current/reactivate")
    .set(owner.auth)
    .send({});
  expect(res.status).toBe(200);
}

async function startFlow(owner: Owner, path: "quickbooks" | "xero") {
  const res = await request(app)
    .post(`/api/v1/accounting/${path}/connect`)
    .set(owner.auth);
  expect(res.status).toBe(200);
  const url = new URL(res.body.data.authorizeUrl as string);
  return url.searchParams.get("state") as string;
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** Answers both providers' calls; `onCall` runs before each answer. */
function providerApi(onCall: (url: string) => Promise<void> = async () => {}) {
  return async (input: string | URL) => {
    const url = String(input);
    await onCall(url);
    if (url.startsWith("https://api.xero.com/connections")) {
      return json([
        {
          id: "c0000000-0000-4000-8000-000000000001",
          tenantId: "11111111-1111-4111-8111-111111111111",
          tenantType: "ORGANISATION",
        },
      ]);
    }
    return json({
      access_token: "access-new",
      refresh_token: "refresh-new",
      expires_in: 3600,
      x_refresh_token_expires_in: 8726400,
      token_type: "bearer",
    });
  };
}

const qboCallback = (state: string, realmId = "9130000001") =>
  request(app)
    .get("/api/v1/accounting/quickbooks/callback")
    .query({ code: "auth-code", realmId, state });

const xeroCallback = (state: string) =>
  request(app)
    .get("/api/v1/accounting/xero/callback")
    .query({ code: "auth-code", state });

const connectionsOf = (owner: Owner) =>
  prisma.accountingConnection.findMany({
    where: { companyId: owner.companyId },
  });

// ---- callbacks -------------------------------------------------------------

const PROVIDERS = [
  ["quickbooks", "QuickBooks", qboCallback],
  ["xero", "Xero", xeroCallback],
] as const;

describe.each(PROVIDERS)("%s callback", (path, label, callback) => {
  it("is refused before the code is exchanged, and stores nothing", async () => {
    const owner = await registerOwner();
    const state = await startFlow(owner, path);
    await cancel(owner);

    const res = await callback(state);

    expect(res.status).toBe(403);
    expect(res.text).toContain(`${label} was not connected`);
    expect(res.text).toContain("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionsOf(owner)).toHaveLength(0);
  });

  it("stores nothing when the company is cancelled during the exchange", async () => {
    const owner = await registerOwner();
    const state = await startFlow(owner, path);
    let cancelled = false;
    fetchMock.mockImplementation(
      providerApi(async () => {
        if (cancelled) return;
        cancelled = true;
        await cancel(owner);
      }),
    );

    const res = await callback(state);

    expect(fetchMock).toHaveBeenCalled();
    expect(res.status).toBe(403);
    expect(await connectionsOf(owner)).toHaveLength(0);
  });

  it("connects again after reopen", async () => {
    const owner = await registerOwner();
    const state = await startFlow(owner, path);
    await cancel(owner);
    await reopen(owner);
    fetchMock.mockImplementation(providerApi());

    const res = await callback(state);

    expect(res.status).toBe(200);
    const [connection] = await connectionsOf(owner);
    expect(connection.status).toBe("CONNECTED");
  });
});

describe("an existing connection", () => {
  it("and its mappings are untouched by a refused reconnect", async () => {
    const owner = await registerOwner();
    fetchMock.mockImplementation(providerApi());
    expect(
      (await qboCallback(await startFlow(owner, "quickbooks"))).status,
    ).toBe(200);
    const [before] = await connectionsOf(owner);
    await prisma.accountingExternalMapping.create({
      data: {
        companyId: owner.companyId,
        connectionId: before.id,
        entityType: "CUSTOMER",
        localId: crypto.randomUUID(),
        externalId: "ext-1",
      },
    });
    const state = await startFlow(owner, "quickbooks");
    fetchMock.mockImplementation(
      providerApi(async () => {
        await cancel(owner);
      }),
    );

    // A different realm would normally drop every mapping.
    const res = await qboCallback(state, "9999999999");

    expect(res.status).toBe(403);
    expect(await connectionsOf(owner)).toEqual([before]);
    expect(
      await prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(1);
  });
});

// ---- sync ------------------------------------------------------------------

/** Counts what reaches the accounting system; `onWrite` runs on each write. */
function fakeProvider() {
  const writes: string[] = [];
  let sequence = 0;
  const hooks = { onWrite: async () => {} };
  const write = async (op: string): Promise<ExternalRecordRef> => {
    writes.push(op);
    await hooks.onWrite();
    sequence += 1;
    return { externalId: `${op}-${sequence}`, externalVersion: "v1" };
  };
  const client: AccountingProviderClient = {
    findCustomerByEmail: async () => null,
    createCustomer: () => write("customer"),
    updateCustomer: () => write("customer-update"),
    createInvoice: () => write("invoice"),
    updateInvoice: () => write("invoice-update"),
    createPayment: () => write("payment"),
  };
  const registry = new AccountingProviderRegistry();
  registry.register("QUICKBOOKS_ONLINE", () => client);
  const count = (op: string) => writes.filter((w) => w === op).length;
  return { registry, writes, hooks, count };
}

/** Five customers; the first has an invoice with one payment. */
async function seedBooks() {
  const owner = await registerOwner();
  const { companyId } = owner;
  const connection = await prisma.accountingConnection.create({
    data: { companyId, provider: "QUICKBOOKS_ONLINE", status: "CONNECTED" },
  });
  const customers = [];
  for (let i = 0; i < 5; i += 1) {
    customers.push(
      await prisma.customer.create({
        data: { companyId, firstName: "Casey", lastName: `Customer${i}` },
      }),
    );
  }
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      customerId: customers[0].id,
      invoiceNumber: `INV-${companyId.slice(0, 8)}`,
      status: "PARTIALLY_PAID",
      subtotalMinor: 20_000n,
      totalMinor: 20_000n,
      amountPaidMinor: 5_000n,
      balanceDueMinor: 15_000n,
      currency: "USD",
      issuedAt: new Date(),
    },
  });
  await prisma.payment.create({
    data: {
      companyId,
      invoiceId: invoice.id,
      amountMinor: 5_000n,
      currency: "USD",
      method: "CASH",
      idempotencyKey: `pay-${invoice.id}`,
    },
  });
  return { owner, connectionId: connection.id };
}

const sync = (
  connectionId: string,
  provider: ReturnType<typeof fakeProvider>,
) =>
  runAccountingSync(connectionId, "MANUAL", {
    registry: provider.registry,
    batchSize: 2,
  });

const connectionRow = (id: string) =>
  prisma.accountingConnection.findUniqueOrThrow({ where: { id } });

const mappingCount = (connectionId: string) =>
  prisma.accountingExternalMapping.count({ where: { connectionId } });

describe("accounting sync", () => {
  it("does not start for a cancelled company", async () => {
    const { owner, connectionId } = await seedBooks();
    await cancel(owner);
    const before = await connectionRow(connectionId);
    const provider = fakeProvider();

    await expect(sync(connectionId, provider)).rejects.toMatchObject({
      code: "COMPANY_CANCELLED",
      statusCode: 403,
    });
    const res = await request(app)
      .post("/api/v1/accounting/sync")
      .set(owner.auth)
      .send({ provider: "QUICKBOOKS_ONLINE" });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("COMPANY_CANCELLED");
    expect(provider.writes).toEqual([]);
    expect(
      await prisma.accountingSyncRun.count({ where: { connectionId } }),
    ).toBe(0);
    expect(await connectionRow(connectionId)).toEqual(before);
  });

  it("stops after the current batch, then finishes after reopen without duplicates", async () => {
    const { owner, connectionId } = await seedBooks();
    const before = await connectionRow(connectionId);
    const provider = fakeProvider();
    provider.hooks.onWrite = async () => {
      if (provider.writes.length === 1) await cancel(owner);
    };

    const stopped = await sync(connectionId, provider);

    expect(provider.writes).toEqual(["customer", "customer"]);
    expect(stopped).toMatchObject({
      status: "PARTIAL",
      createdCount: 2,
      failedCount: 0,
    });
    expect(stopped.errorSummary).toContain("cancelled");
    expect(await mappingCount(connectionId)).toBe(2);
    expect(await connectionRow(connectionId)).toEqual(before);

    await reopen(owner);
    provider.hooks.onWrite = async () => {};
    const resumed = await sync(connectionId, provider);

    expect(resumed).toMatchObject({
      status: "SUCCEEDED",
      createdCount: 5,
      skippedCount: 2,
    });
    expect(provider.count("customer")).toBe(5);
    expect(provider.count("invoice")).toBe(1);
    expect(provider.count("payment")).toBe(1);

    const again = await sync(connectionId, provider);

    expect(again).toMatchObject({ createdCount: 0, skippedCount: 7 });
    expect(provider.writes).toHaveLength(7);
    expect(await mappingCount(connectionId)).toBe(7);
  });

  it("is unaffected for an active company while another is cancelled", async () => {
    const cancelledBooks = await seedBooks();
    const active = await seedBooks();
    await cancel(cancelledBooks.owner);
    const provider = fakeProvider();

    const run = await sync(active.connectionId, provider);

    expect(run).toMatchObject({ status: "SUCCEEDED", createdCount: 7 });
    expect(
      (await connectionRow(active.connectionId)).lastSyncAt,
    ).not.toBeNull();
    expect(await mappingCount(cancelledBooks.connectionId)).toBe(0);
    expect(
      await prisma.accountingSyncRun.count({
        where: { companyId: cancelledBooks.owner.companyId },
      }),
    ).toBe(0);
  });
});
