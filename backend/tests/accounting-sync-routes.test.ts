/**
 * Task 1.10c — manual sync trigger, run history and provider bootstrap.
 *
 * No network: the provider is an in-memory fake registered into the real
 * process-wide registry (the one `runAccountingSync` uses by default), which
 * is what makes these routes end-to-end — route, service, engine, database.
 * `isolate: true` gives every test file its own module registry, so that
 * registration cannot leak into other suites.
 *
 * The routes are OWNER-only and tenant-scoped; the cross-company tests check
 * that another company can neither read a run nor start a sync.
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import type {
  AccountingConnection,
  AccountingConnectionStatus,
} from "../src/generated/prisma/index.js";
import type {
  AccountingProviderClient,
  ExternalRecordRef,
} from "../src/modules/accounting/accounting-provider.port.js";
import {
  AccountingProviderRegistry,
  accountingProviderRegistry,
} from "../src/modules/accounting/accounting-provider.registry.js";
import { registerAccountingProviders } from "../src/modules/accounting/accounting.bootstrap.js";
import { MAX_ERRORS_IN_RUN_DETAIL } from "../src/modules/accounting/accounting-sync.service.js";
import { AccountingNotConfiguredError } from "../src/modules/accounting/qbo.config.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

// ------------------------------------------------------------------- fake

/** In-memory stand-in for a provider adapter. Lives here, never in src. */
class FakeAccountingClient implements AccountingProviderClient {
  readonly calls: string[] = [];
  /** Return a message to make that call throw; null lets it succeed. */
  failWhen: (op: string) => string | null = () => null;
  /** Latency per call, to hold a run open in the concurrency test. */
  delayMs = 0;
  private sequence = 0;

  async findCustomerByEmail() {
    await this.enter("findCustomerByEmail");
    return null;
  }
  async createCustomer() {
    await this.enter("createCustomer");
    return this.nextRef("cust");
  }
  async updateCustomer(existing: ExternalRecordRef) {
    await this.enter("updateCustomer");
    return existing;
  }
  async createInvoice() {
    await this.enter("createInvoice");
    return this.nextRef("inv");
  }
  async updateInvoice(existing: ExternalRecordRef) {
    await this.enter("updateInvoice");
    return existing;
  }
  async createPayment() {
    await this.enter("createPayment");
    return this.nextRef("pay");
  }

  private async enter(op: string) {
    this.calls.push(op);
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    const failure = this.failWhen(op);
    if (failure) throw new Error(failure);
  }

  private nextRef(prefix: string): ExternalRecordRef {
    this.sequence += 1;
    return { externalId: `${prefix}-${this.sequence}`, externalVersion: "v1" };
  }
}

/** The client the registered factory hands out; each test installs its own. */
let activeClient = new FakeAccountingClient();

beforeAll(() => {
  accountingProviderRegistry.register("QUICKBOOKS_ONLINE", () => activeClient);
});

afterAll(async () => {
  // Invoice -> Customer is ON DELETE RESTRICT, so invoices (and by cascade
  // their items and payments) go first; the company delete cascades the rest,
  // including every accounting table.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.invoice.deleteMany({ where });
  await prisma.company.deleteMany({ where: { id: { in: createdCompanyIds } } });
});

// ---------------------------------------------------------------- helpers

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function registerOwner(label: string) {
  const suffix = uniqueSuffix(label);
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${suffix}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${suffix}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  createdCompanyIds.push(companyId);
  return { accessToken: res.body.data.accessToken as string, companyId };
}

async function dispatcherToken(ownerAccessToken: string) {
  const email = `dispatcher-${uniqueSuffix("sync")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerAccessToken))
    .send({ email, firstName: "Team", lastName: "User", role: "DISPATCHER" });
  expect(invite.status).toBe(201);
  const accept = await request(app)
    .post("/api/v1/auth/accept-invitation")
    .send({
      token: invite.body.data.invitationToken,
      email,
      password: "TestPassword123!",
    });
  expect(accept.status).toBe(200);
  return accept.body.data.accessToken as string;
}

/** An owner plus (optionally) a QuickBooks connection in the given status. */
async function makeOwner(
  label: string,
  connection: AccountingConnectionStatus | null = "CONNECTED",
) {
  const owner = await registerOwner(label);
  const row = connection
    ? await prisma.accountingConnection.create({
        data: {
          companyId: owner.companyId,
          provider: "QUICKBOOKS_ONLINE",
          status: connection,
          externalCompanyId: "9130000001",
        },
      })
    : null;
  return { ...owner, connectionId: row?.id ?? null };
}

let sequence = 0;

/** One customer + one issued invoice + one payment: 3 records to sync. */
async function seedBilling(companyId: string) {
  sequence += 1;
  const customer = await prisma.customer.create({
    data: {
      companyId,
      firstName: "Casey",
      lastName: `Customer${sequence}`,
      email: `casey${sequence}-${crypto.randomUUID()}@example.test`,
    },
  });
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      customerId: customer.id,
      invoiceNumber: `INV-${sequence}-${Date.now()}`,
      status: "ISSUED",
      subtotalMinor: 10000n,
      totalMinor: 10000n,
      balanceDueMinor: 10000n,
      currency: "USD",
      issuedAt: new Date("2026-06-01T15:00:00.000Z"),
      items: {
        create: [
          {
            companyId,
            description: "Service call",
            quantity: 1,
            unitPriceMinor: 10000n,
            totalMinor: 10000n,
            sortOrder: 0,
          },
        ],
      },
    },
  });
  await prisma.payment.create({
    data: {
      companyId,
      invoiceId: invoice.id,
      amountMinor: 2500n,
      currency: "USD",
      method: "CASH",
      idempotencyKey: `pay-${crypto.randomUUID()}`,
    },
  });
  return { customer, invoice };
}

function postSync(owner: { accessToken: string }, body: unknown) {
  return request(app)
    .post("/api/v1/accounting/sync")
    .set(bearer(owner.accessToken))
    .send(body as object);
}

const runCount = (companyId: string) =>
  prisma.accountingSyncRun.count({ where: { companyId } });

// ------------------------------------------------------------ POST /sync

describe("POST /api/v1/accounting/sync", () => {
  it("runs a MANUAL sync, returns the finished run summary and persists it", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("happy");
    await seedBilling(owner.companyId);

    const res = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      provider: "QUICKBOOKS_ONLINE",
      trigger: "MANUAL",
      status: "SUCCEEDED",
      createdCount: 3, // customer + invoice + payment
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      errorSummary: null,
    });
    expect(Number.isFinite(Date.parse(res.body.data.startedAt))).toBe(true);
    expect(Number.isFinite(Date.parse(res.body.data.finishedAt))).toBe(true);
    // Nothing token-shaped is ever part of the response.
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);

    const stored = await prisma.accountingSyncRun.findUniqueOrThrow({
      where: { id: res.body.data.id },
    });
    expect(stored).toMatchObject({
      companyId: owner.companyId,
      connectionId: owner.connectionId,
      trigger: "MANUAL",
      status: "SUCCEEDED",
      createdCount: 3,
    });
    expect(stored.finishedAt).not.toBeNull();
    expect(activeClient.calls).toEqual(
      expect.arrayContaining([
        "createCustomer",
        "createInvoice",
        "createPayment",
      ]),
    );

    // Re-running is idempotent: everything is skipped, nothing is duplicated.
    const again = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({
      status: "SUCCEEDED",
      createdCount: 0,
      skippedCount: 3,
    });
    expect(again.body.data.id).not.toBe(res.body.data.id);
  });

  it("returns 200 with a FAILED run (not an HTTP error) when the provider cannot be used", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("failed");
    await seedBilling(owner.companyId);
    activeClient.failWhen = () => "provider down";

    const res = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("FAILED");
    expect(res.body.data.failedCount).toBeGreaterThan(0);
    const stored = await prisma.accountingSyncRun.findUniqueOrThrow({
      where: { id: res.body.data.id },
    });
    expect(stored.status).toBe("FAILED");
  });

  it("answers 404 when the company has no connection for the provider", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("noconn", null);

    const res = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ACCOUNTING_CONNECTION_NOT_FOUND");

    const xero = await postSync(owner, { provider: "XERO" });
    expect(xero.status).toBe(404);

    expect(await runCount(owner.companyId)).toBe(0);
    expect(activeClient.calls).toHaveLength(0);
  });

  it.each(["DISCONNECTED", "ERROR"] as const)(
    "answers 409 and runs nothing when the connection is %s",
    async (status) => {
      activeClient = new FakeAccountingClient();
      const owner = await makeOwner(`status-${status}`, status);
      await seedBilling(owner.companyId);

      const res = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("ACCOUNTING_CONNECTION_NOT_CONNECTED");
      expect(await runCount(owner.companyId)).toBe(0);
      expect(activeClient.calls).toHaveLength(0);
    },
  );

  it("answers 409 with runningRunId when a run is already in progress", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("busy");
    const running = await prisma.accountingSyncRun.create({
      data: {
        companyId: owner.companyId,
        connectionId: owner.connectionId!,
        trigger: "SCHEDULED",
        status: "RUNNING",
        startedAt: new Date(),
      },
    });

    const res = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ACCOUNTING_SYNC_RUN_IN_PROGRESS");
    expect(res.body.data).toEqual({ runningRunId: running.id });
    expect(await runCount(owner.companyId)).toBe(1); // no second run started
    expect(activeClient.calls).toHaveLength(0);
  });

  it("lets exactly one of two simultaneous requests run; the other gets 409", async () => {
    activeClient = new FakeAccountingClient();
    activeClient.delayMs = 400;
    const owner = await makeOwner("race");
    await seedBilling(owner.companyId);

    const [first, second] = await Promise.all([
      postSync(owner, { provider: "QUICKBOOKS_ONLINE" }),
      postSync(owner, { provider: "QUICKBOOKS_ONLINE" }),
    ]);

    const ok = [first, second].find((res) => res.status === 200);
    const refused = [first, second].find((res) => res.status === 409);
    expect(ok).toBeDefined();
    expect(refused).toBeDefined();
    expect(refused!.body.error.code).toBe("ACCOUNTING_SYNC_RUN_IN_PROGRESS");
    expect(refused!.body.data.runningRunId).toBe(ok!.body.data.id);
    expect(await runCount(owner.companyId)).toBe(1);
  });

  it("refuses anyone but an OWNER, and unauthenticated callers, before touching anything", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("gate");
    await seedBilling(owner.companyId);
    const dispatcher = await dispatcherToken(owner.accessToken);
    const run = await prisma.accountingSyncRun.create({
      data: {
        companyId: owner.companyId,
        connectionId: owner.connectionId!,
        trigger: "MANUAL",
        status: "SUCCEEDED",
        finishedAt: new Date(),
      },
    });

    const post = await request(app)
      .post("/api/v1/accounting/sync")
      .set(bearer(dispatcher))
      .send({ provider: "QUICKBOOKS_ONLINE" });
    const list = await request(app)
      .get("/api/v1/accounting/sync-runs")
      .set(bearer(dispatcher));
    const detail = await request(app)
      .get(`/api/v1/accounting/sync-runs/${run.id}`)
      .set(bearer(dispatcher));
    expect([post.status, list.status, detail.status]).toEqual([403, 403, 403]);

    const anonymous = await request(app)
      .post("/api/v1/accounting/sync")
      .send({ provider: "QUICKBOOKS_ONLINE" });
    expect(anonymous.status).toBe(401);

    expect(await runCount(owner.companyId)).toBe(1); // only the seeded one
    expect(activeClient.calls).toHaveLength(0);
  });

  it("validates the body: unknown provider, missing body and any extra key are 422", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("validate");

    const bad = [
      { provider: "SAGE" },
      { provider: "quickbooks_online" },
      {},
      // The connection is found by provider; naming one (or a company) is refused.
      { provider: "QUICKBOOKS_ONLINE", connectionId: owner.connectionId },
      { provider: "QUICKBOOKS_ONLINE", companyId: owner.companyId },
    ];
    for (const body of bad) {
      const res = await postSync(owner, body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    const noBody = await request(app)
      .post("/api/v1/accounting/sync")
      .set(bearer(owner.accessToken));
    expect(noBody.status).toBe(422);

    expect(await runCount(owner.companyId)).toBe(0);
  });
});

// ------------------------------------------------------- GET /sync-runs

describe("GET /api/v1/accounting/sync-runs", () => {
  it("lists runs newest first with provider, status and counts, and paginates like other lists", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("list");
    const base = Date.parse("2026-06-01T10:00:00.000Z");
    const seeded = [] as { id: string }[];
    for (let i = 0; i < 3; i += 1) {
      seeded.push(
        await prisma.accountingSyncRun.create({
          data: {
            companyId: owner.companyId,
            connectionId: owner.connectionId!,
            trigger: "MANUAL",
            status: "SUCCEEDED",
            startedAt: new Date(base + i * 60_000),
            finishedAt: new Date(base + i * 60_000 + 1000),
            createdCount: i,
          },
        }),
      );
    }

    const page1 = await request(app)
      .get("/api/v1/accounting/sync-runs?pageSize=2")
      .set(bearer(owner.accessToken));
    expect(page1.status).toBe(200);
    expect(page1.body.data.meta).toEqual({
      page: 1,
      pageSize: 2,
      total: 3,
      pageCount: 2,
    });
    expect(page1.body.data.items.map((r: { id: string }) => r.id)).toEqual([
      seeded[2].id,
      seeded[1].id,
    ]);
    expect(page1.body.data.items[0]).toMatchObject({
      provider: "QUICKBOOKS_ONLINE",
      trigger: "MANUAL",
      status: "SUCCEEDED",
      createdCount: 2,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
    });

    const page2 = await request(app)
      .get("/api/v1/accounting/sync-runs?pageSize=2&page=2")
      .set(bearer(owner.accessToken));
    expect(page2.body.data.items.map((r: { id: string }) => r.id)).toEqual([
      seeded[0].id,
    ]);

    for (const query of ["page=0", "pageSize=0", "pageSize=101", "page=x"]) {
      const bad = await request(app)
        .get(`/api/v1/accounting/sync-runs?${query}`)
        .set(bearer(owner.accessToken));
      expect(bad.status).toBe(422);
    }
  });

  it("only ever lists the caller's own company's runs", async () => {
    activeClient = new FakeAccountingClient();
    const a = await makeOwner("list-a");
    const b = await makeOwner("list-b");
    await seedBilling(a.companyId);
    expect((await postSync(a, { provider: "QUICKBOOKS_ONLINE" })).status).toBe(
      200,
    );

    const mine = await request(app)
      .get("/api/v1/accounting/sync-runs")
      .set(bearer(a.accessToken));
    const theirs = await request(app)
      .get("/api/v1/accounting/sync-runs")
      .set(bearer(b.accessToken));

    expect(mine.body.data.meta.total).toBe(1);
    expect(theirs.status).toBe(200);
    expect(theirs.body.data.items).toEqual([]);
    expect(theirs.body.data.meta.total).toBe(0);
  });
});

// -------------------------------------------------- GET /sync-runs/:id

describe("GET /api/v1/accounting/sync-runs/:id", () => {
  it("returns the run with its per-record error rows", async () => {
    activeClient = new FakeAccountingClient();
    activeClient.failWhen = (op) =>
      op === "createInvoice" ? "boom-invoice" : null;
    const owner = await makeOwner("detail");
    const { invoice } = await seedBilling(owner.companyId);

    const triggered = await postSync(owner, { provider: "QUICKBOOKS_ONLINE" });
    expect(triggered.status).toBe(200);
    expect(triggered.body.data.status).toBe("PARTIAL");

    const res = await request(app)
      .get(`/api/v1/accounting/sync-runs/${triggered.body.data.id}`)
      .set(bearer(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: triggered.body.data.id,
      provider: "QUICKBOOKS_ONLINE",
      status: "PARTIAL",
      createdCount: 1,
      failedCount: 1,
      errorsTruncated: false,
    });
    expect(res.body.data.errors).toHaveLength(1);
    expect(res.body.data.errors[0]).toMatchObject({
      entityType: "INVOICE",
      localId: invoice.id,
    });
    expect(res.body.data.errors[0].message).toContain("boom-invoice");
  });

  it("returns at most the cap of error rows and says when more exist", async () => {
    activeClient = new FakeAccountingClient();
    const owner = await makeOwner("cap");
    const run = await prisma.accountingSyncRun.create({
      data: {
        companyId: owner.companyId,
        connectionId: owner.connectionId!,
        trigger: "MANUAL",
        status: "FAILED",
        finishedAt: new Date(),
        failedCount: MAX_ERRORS_IN_RUN_DETAIL + 1,
      },
    });
    await prisma.accountingSyncError.createMany({
      data: Array.from({ length: MAX_ERRORS_IN_RUN_DETAIL + 1 }, (_, i) => ({
        companyId: owner.companyId,
        runId: run.id,
        entityType: "CUSTOMER" as const,
        message: `failure ${i}`,
      })),
    });

    const res = await request(app)
      .get(`/api/v1/accounting/sync-runs/${run.id}`)
      .set(bearer(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.data.errors).toHaveLength(MAX_ERRORS_IN_RUN_DETAIL);
    expect(res.body.data.errorsTruncated).toBe(true);
  });

  it("answers 404 for another company's run and for an unknown run, 422 for a malformed id", async () => {
    activeClient = new FakeAccountingClient();
    const a = await makeOwner("iso-a");
    const b = await makeOwner("iso-b");
    await seedBilling(a.companyId);
    const aRun = await postSync(a, { provider: "QUICKBOOKS_ONLINE" });
    expect(aRun.status).toBe(200);

    const crossCompany = await request(app)
      .get(`/api/v1/accounting/sync-runs/${aRun.body.data.id}`)
      .set(bearer(b.accessToken));
    expect(crossCompany.status).toBe(404);
    expect(crossCompany.body.error.code).toBe("ACCOUNTING_SYNC_RUN_NOT_FOUND");
    // Nothing about the other company's run leaks into the refusal.
    expect(JSON.stringify(crossCompany.body)).not.toContain(aRun.body.data.id);

    const unknown = await request(app)
      .get(`/api/v1/accounting/sync-runs/${crypto.randomUUID()}`)
      .set(bearer(b.accessToken));
    expect(unknown.status).toBe(404);

    const malformed = await request(app)
      .get("/api/v1/accounting/sync-runs/not-a-uuid")
      .set(bearer(b.accessToken));
    expect(malformed.status).toBe(422);
  });

  it("does not let another company start a sync against this company's connection", async () => {
    activeClient = new FakeAccountingClient();
    const a = await makeOwner("trig-a");
    const b = await makeOwner("trig-b", null); // B has NO connection
    await seedBilling(a.companyId);

    const res = await postSync(b, { provider: "QUICKBOOKS_ONLINE" });

    expect(res.status).toBe(404);
    expect(await runCount(a.companyId)).toBe(0);
    expect(await runCount(b.companyId)).toBe(0);
    expect(activeClient.calls).toHaveLength(0);
  });
});

// ------------------------------------------------- provider bootstrap

describe("registerAccountingProviders", () => {
  const QBO_KEYS = [
    "QBO_CLIENT_ID",
    "QBO_CLIENT_SECRET",
    "QBO_REDIRECT_URI",
    "QBO_ENVIRONMENT",
  ] as const;
  const saved: Partial<Record<(typeof QBO_KEYS)[number], string | undefined>> =
    {};

  beforeAll(() => {
    for (const key of QBO_KEYS) saved[key] = process.env[key];
  });
  afterAll(() => {
    for (const key of QBO_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const qboConnection = {
    id: crypto.randomUUID(),
    companyId: crypto.randomUUID(),
    provider: "QUICKBOOKS_ONLINE",
    externalCompanyId: "9130000001",
  } as AccountingConnection;

  it("registers QuickBooks Online without needing QBO_* configuration to boot", async () => {
    for (const key of QBO_KEYS) delete process.env[key];
    const registry = new AccountingProviderRegistry();

    expect(() => registerAccountingProviders(registry)).not.toThrow();
    // Configuration is read lazily, so the failure appears at sync time.
    await expect(registry.resolve(qboConnection)).rejects.toBeInstanceOf(
      AccountingNotConfiguredError,
    );
  });

  it("makes a QuickBooks connection resolvable to a real provider client", async () => {
    process.env.QBO_CLIENT_ID = "test-client-id";
    process.env.QBO_CLIENT_SECRET = "test-client-secret";
    process.env.QBO_REDIRECT_URI = "https://api.example.test/cb";
    process.env.QBO_ENVIRONMENT = "sandbox";
    const registry = new AccountingProviderRegistry();
    registerAccountingProviders(registry);

    const client = await registry.resolve(qboConnection);

    for (const method of [
      "findCustomerByEmail",
      "createCustomer",
      "updateCustomer",
      "createInvoice",
      "updateInvoice",
      "createPayment",
    ] as const) {
      expect(typeof client[method]).toBe("function");
    }
  });

  it("refuses to register twice (a wiring bug must be loud)", () => {
    const registry = new AccountingProviderRegistry();
    registerAccountingProviders(registry);
    expect(() => registerAccountingProviders(registry)).toThrow();
  });
});
