/**
 * Task 1.9 — provider-agnostic accounting sync engine.
 *
 * The engine only knows `AccountingProviderClient`; every test injects the
 * in-memory fake defined below through its own `AccountingProviderRegistry`,
 * so no OAuth, network or real provider is involved. Everything else is real:
 * the tests run against the shared Postgres test database, because the
 * behaviours that matter here (mappings, unique constraints, the advisory
 * lock, tenant scoping) live in the database.
 *
 * Money assertions use strings on purpose: the contract is that minor units
 * stay decimal strings end to end.
 */
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db/prisma.js";
import type {
  AccountingConnection,
  InvoiceStatus,
  PaymentMethod,
} from "../src/generated/prisma/index.js";
import type {
  AccountingCustomerDto,
  AccountingInvoiceDto,
  AccountingPaymentDto,
  AccountingProviderClient,
  ExternalRecordRef,
} from "../src/modules/accounting/accounting-provider.port.js";
import { AccountingProviderRegistry } from "../src/modules/accounting/accounting-provider.registry.js";
import { runAccountingSync } from "../src/modules/accounting/accounting-sync.engine.js";
import {
  AccountingConnectionNotConnectedError,
  AccountingConnectionNotFoundError,
  AccountingSyncRunInProgressError,
} from "../src/modules/accounting/accounting-sync.errors.js";

// ------------------------------------------------------------------- fake

interface RecordedCall {
  op: string;
  dto: unknown;
  existing?: ExternalRecordRef;
}

/** In-memory stand-in for a provider adapter. Lives here, never in src. */
class FakeAccountingClient implements AccountingProviderClient {
  readonly calls: RecordedCall[] = [];
  /** Customers that already exist in the "accounting system". */
  readonly externalCustomers = new Map<
    string,
    { name: string; email?: string }
  >();
  /** Return a message to make that call throw; null lets it succeed. */
  failWhen: (op: string, dto: unknown) => string | null = () => null;
  /** Artificial latency per write, to hold a run open in concurrency tests. */
  delayMs = 0;
  private sequence = 0;

  callsOf(op: string): RecordedCall[] {
    return this.calls.filter((call) => call.op === op);
  }

  seedCustomer(email: string, name = "Existing Customer"): ExternalRecordRef {
    const ref = this.nextRef("seed");
    this.externalCustomers.set(ref.externalId, { name, email });
    return ref;
  }

  async findCustomerByEmail(email: string) {
    await this.enter("findCustomerByEmail", { email });
    for (const [externalId, customer] of this.externalCustomers) {
      if (customer.email?.toLowerCase() === email.toLowerCase()) {
        return { externalId, externalVersion: "v-seed" };
      }
    }
    return null;
  }

  async createCustomer(dto: AccountingCustomerDto) {
    await this.enter("createCustomer", dto);
    const ref = this.nextRef("cust");
    this.externalCustomers.set(ref.externalId, {
      name: dto.name,
      email: dto.email,
    });
    return ref;
  }

  async updateCustomer(
    existing: ExternalRecordRef,
    dto: AccountingCustomerDto,
  ) {
    await this.enter("updateCustomer", dto, existing);
    return {
      externalId: existing.externalId,
      externalVersion: `${existing.externalVersion}+`,
    };
  }

  async createInvoice(dto: AccountingInvoiceDto) {
    await this.enter("createInvoice", dto);
    return this.nextRef("inv");
  }

  async updateInvoice(existing: ExternalRecordRef, dto: AccountingInvoiceDto) {
    await this.enter("updateInvoice", dto, existing);
    return {
      externalId: existing.externalId,
      externalVersion: `${existing.externalVersion}+`,
    };
  }

  async createPayment(dto: AccountingPaymentDto) {
    await this.enter("createPayment", dto);
    return this.nextRef("pay");
  }

  private async enter(op: string, dto: unknown, existing?: ExternalRecordRef) {
    this.calls.push({ op, dto, existing });
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    const failure = this.failWhen(op, dto);
    if (failure) throw new Error(failure);
  }

  private nextRef(prefix: string): ExternalRecordRef {
    this.sequence += 1;
    return { externalId: `${prefix}-${this.sequence}`, externalVersion: "v1" };
  }
}

function registryFor(client: AccountingProviderClient) {
  const registry = new AccountingProviderRegistry();
  registry.register("QUICKBOOKS_ONLINE", () => client);
  return registry;
}

// --------------------------------------------------------------- fixtures

const companyIds: string[] = [];

afterAll(async () => {
  // Invoice -> Customer is ON DELETE RESTRICT, so invoices (and, by cascade,
  // their items and payments) go first; the company delete cascades the rest,
  // including every accounting table.
  const where = { companyId: { in: companyIds } };
  await prisma.invoice.deleteMany({ where });
  await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
});

async function makeTenant(
  options: {
    timezone?: string;
    status?: AccountingConnection["status"];
  } = {},
) {
  const company = await prisma.company.create({
    data: {
      name: "Sync Test Co",
      slug: `sync-${crypto.randomUUID()}`,
      timezone: options.timezone ?? "UTC",
    },
  });
  companyIds.push(company.id);
  const connection = await prisma.accountingConnection.create({
    data: {
      companyId: company.id,
      provider: "QUICKBOOKS_ONLINE",
      status: options.status ?? "CONNECTED",
    },
  });
  const client = new FakeAccountingClient();
  return {
    companyId: company.id,
    connectionId: connection.id,
    client,
    registry: registryFor(client),
  };
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

function sync(tenant: Tenant, batchSize?: number) {
  return runAccountingSync(tenant.connectionId, "MANUAL", {
    registry: tenant.registry,
    ...(batchSize ? { batchSize } : {}),
  });
}

let sequence = 0;

function makeCustomer(
  companyId: string,
  overrides: {
    firstName?: string;
    lastName?: string;
    email?: string | null;
    phone?: string | null;
    status?: "ACTIVE" | "ARCHIVED";
    deletedAt?: Date | null;
  } = {},
) {
  sequence += 1;
  return prisma.customer.create({
    data: {
      companyId,
      firstName: overrides.firstName ?? "Casey",
      lastName: overrides.lastName ?? `Customer${sequence}`,
      email:
        overrides.email === undefined
          ? `casey${sequence}-${crypto.randomUUID()}@example.test`
          : overrides.email,
      phone: overrides.phone === undefined ? null : overrides.phone,
      status: overrides.status ?? "ACTIVE",
      deletedAt: overrides.deletedAt ?? null,
    },
  });
}

function makeInvoice(
  companyId: string,
  customerId: string,
  overrides: {
    status?: InvoiceStatus;
    invoiceNumber?: string;
    totalMinor?: bigint;
    discountMinor?: bigint;
    taxMinor?: bigint;
    issuedAt?: Date | null;
    dueAt?: Date | null;
    items?: { description: string; totalMinor: bigint; sortOrder: number }[];
  } = {},
) {
  sequence += 1;
  const total = overrides.totalMinor ?? 10000n;
  const items = overrides.items ?? [
    { description: "Service call", totalMinor: total, sortOrder: 0 },
  ];
  return prisma.invoice.create({
    data: {
      companyId,
      customerId,
      invoiceNumber: overrides.invoiceNumber ?? `INV-${sequence}-${Date.now()}`,
      status: overrides.status ?? "ISSUED",
      subtotalMinor: total,
      discountMinor: overrides.discountMinor ?? 0n,
      taxMinor: overrides.taxMinor ?? 0n,
      totalMinor: total,
      balanceDueMinor: total,
      currency: "USD",
      issuedAt:
        overrides.issuedAt === undefined
          ? new Date("2026-06-01T15:00:00.000Z")
          : overrides.issuedAt,
      dueAt: overrides.dueAt === undefined ? null : overrides.dueAt,
      items: {
        create: items.map((item) => ({
          companyId,
          description: item.description,
          quantity: 1,
          unitPriceMinor: item.totalMinor,
          totalMinor: item.totalMinor,
          sortOrder: item.sortOrder,
        })),
      },
    },
  });
}

function makePayment(
  companyId: string,
  invoiceId: string,
  overrides: {
    amountMinor?: bigint;
    method?: PaymentMethod;
    receivedAt?: Date;
  } = {},
) {
  return prisma.payment.create({
    data: {
      companyId,
      invoiceId,
      amountMinor: overrides.amountMinor ?? 2500n,
      currency: "USD",
      method: overrides.method ?? "CASH",
      idempotencyKey: `pay-${crypto.randomUUID()}`,
      ...(overrides.receivedAt ? { receivedAt: overrides.receivedAt } : {}),
    },
  });
}

/** One customer + one issued invoice + one payment, fully wired. */
async function makeBilledCustomer(tenant: Tenant) {
  const customer = await makeCustomer(tenant.companyId);
  const invoice = await makeInvoice(tenant.companyId, customer.id);
  const payment = await makePayment(tenant.companyId, invoice.id);
  return { customer, invoice, payment };
}

const mappingsOf = (
  tenant: Tenant,
  entityType?: "CUSTOMER" | "INVOICE" | "PAYMENT",
) =>
  prisma.accountingExternalMapping.findMany({
    where: {
      connectionId: tenant.connectionId,
      ...(entityType ? { entityType } : {}),
    },
  });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------- tests

describe("accounting sync engine", () => {
  describe("first run", () => {
    it("creates customers, invoices and payments, with mappings, in that order", async () => {
      const tenant = await makeTenant();
      const { customer, invoice, payment } = await makeBilledCustomer(tenant);

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "SUCCEEDED",
        createdCount: 3,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        errorSummary: null,
      });
      expect(tenant.client.calls.map((call) => call.op)).toEqual([
        "findCustomerByEmail",
        "createCustomer",
        "createInvoice",
        "createPayment",
      ]);

      const mappings = await mappingsOf(tenant);
      expect(mappings.map((m) => [m.entityType, m.localId]).sort()).toEqual(
        [
          ["CUSTOMER", customer.id],
          ["INVOICE", invoice.id],
          ["PAYMENT", payment.id],
        ].sort(),
      );
      for (const mapping of mappings) {
        expect(mapping.companyId).toBe(tenant.companyId);
        expect(mapping.externalVersion).toBe("v1");
        expect(mapping.lastSyncedAt).not.toBeNull();
      }
    });

    it("finalizes the run row and the connection", async () => {
      const tenant = await makeTenant();
      await makeBilledCustomer(tenant);

      const result = await sync(tenant);

      const run = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: result.runId },
      });
      expect(run).toMatchObject({
        status: "SUCCEEDED",
        trigger: "MANUAL",
        createdCount: 3,
        failedCount: 0,
      });
      expect(run.finishedAt).not.toBeNull();
      const connection = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenant.connectionId },
      });
      expect(connection.lastSyncAt).not.toBeNull();
      expect(connection.lastError).toBeNull();
    });

    it("sends normalized payloads: minor-unit strings, company-local dates, ordered lines", async () => {
      // America/Chicago is UTC-5 in March 2026 (DST began 8 March), so a UTC
      // instant just after midnight is still the previous evening locally.
      const tenant = await makeTenant({ timezone: "America/Chicago" });
      const customer = await makeCustomer(tenant.companyId, {
        firstName: "  Dana ",
        lastName: "Reyes  ",
        email: " dana@example.test ",
        phone: " 555-0100 ",
      });
      const invoice = await makeInvoice(tenant.companyId, customer.id, {
        invoiceNumber: "INV-DTO-1",
        totalMinor: 17280n,
        discountMinor: 1000n,
        taxMinor: 1280n,
        issuedAt: new Date("2026-03-10T03:30:00.000Z"),
        dueAt: new Date("2026-03-24T04:59:00.000Z"),
        items: [
          { description: "Labor", totalMinor: 12000n, sortOrder: 1 },
          { description: "Capacitor", totalMinor: 5000n, sortOrder: 0 },
        ],
      });
      await makePayment(tenant.companyId, invoice.id, {
        amountMinor: 7280n,
        method: "BANK_TRANSFER",
        receivedAt: new Date("2026-03-11T02:00:00.000Z"),
      });

      await sync(tenant);

      expect(tenant.client.callsOf("findCustomerByEmail")[0].dto).toEqual({
        email: "dana@example.test",
      });
      expect(tenant.client.callsOf("createCustomer")[0].dto).toEqual({
        name: "Dana Reyes",
        email: "dana@example.test",
        phone: "555-0100",
      });
      const customerMapping = (await mappingsOf(tenant, "CUSTOMER"))[0];
      expect(tenant.client.callsOf("createInvoice")[0].dto).toEqual({
        customerExternalId: customerMapping.externalId,
        invoiceNumber: "INV-DTO-1",
        issueDate: "2026-03-09",
        dueDate: "2026-03-23",
        currency: "USD",
        totalMinor: "17280",
        discountMinor: "1000",
        taxMinor: "1280",
        lines: [
          { description: "Capacitor", amountMinor: "5000" },
          { description: "Labor", amountMinor: "12000" },
        ],
      });
      const invoiceMapping = (await mappingsOf(tenant, "INVOICE"))[0];
      expect(tenant.client.callsOf("createPayment")[0].dto).toEqual({
        invoiceExternalId: invoiceMapping.externalId,
        customerExternalId: customerMapping.externalId,
        amountMinor: "7280",
        currency: "USD",
        date: "2026-03-10",
        method: "BANK_TRANSFER",
      });
    });

    it("keeps amounts above 2^53 exact (no float round-trip)", async () => {
      const tenant = await makeTenant();
      const customer = await makeCustomer(tenant.companyId);
      await makeInvoice(tenant.companyId, customer.id, {
        totalMinor: 9007199254740993n,
      });

      await sync(tenant);

      const dto = tenant.client.callsOf("createInvoice")[0]
        .dto as AccountingInvoiceDto;
      expect(dto.totalMinor).toBe("9007199254740993");
      expect(dto.lines[0].amountMinor).toBe("9007199254740993");
    });

    it("omits optional customer and invoice fields instead of sending blanks", async () => {
      const tenant = await makeTenant();
      const customer = await makeCustomer(tenant.companyId, {
        email: "   ",
        phone: null,
      });
      await makeInvoice(tenant.companyId, customer.id, { dueAt: null });

      await sync(tenant);

      expect(tenant.client.callsOf("findCustomerByEmail")).toHaveLength(0);
      const customerDto = tenant.client.callsOf("createCustomer")[0].dto;
      expect(customerDto).not.toHaveProperty("email");
      expect(customerDto).not.toHaveProperty("phone");
      expect(tenant.client.callsOf("createInvoice")[0].dto).not.toHaveProperty(
        "dueDate",
      );
    });
  });

  describe("second run (the done-condition)", () => {
    it("creates nothing: every record is skipped and no mapping is added", async () => {
      const tenant = await makeTenant();
      await makeBilledCustomer(tenant);
      await makeBilledCustomer(tenant);
      await sync(tenant);
      const callsAfterFirstRun = tenant.client.calls.length;
      const mappingsAfterFirstRun = await mappingsOf(tenant);

      const second = await sync(tenant);

      expect(second).toMatchObject({
        status: "SUCCEEDED",
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 6,
        failedCount: 0,
      });
      expect(tenant.client.calls).toHaveLength(callsAfterFirstRun);
      expect(await mappingsOf(tenant)).toHaveLength(
        mappingsAfterFirstRun.length,
      );
    });

    it("updates a changed customer and invoice, skips the untouched ones", async () => {
      const tenant = await makeTenant();
      const changed = await makeBilledCustomer(tenant);
      const untouched = await makeBilledCustomer(tenant);
      await sync(tenant);
      await pause(5);

      await prisma.customer.update({
        where: { id: changed.customer.id },
        data: { firstName: "Renamed" },
      });
      await prisma.invoice.update({
        where: { id: changed.invoice.id },
        data: { status: "PAID", paidAt: new Date() },
      });

      const second = await sync(tenant);

      expect(second).toMatchObject({
        status: "SUCCEEDED",
        createdCount: 0,
        updatedCount: 2,
        failedCount: 0,
        // untouched customer + untouched invoice + both payments
        skippedCount: 4,
      });
      const customerUpdate = tenant.client.callsOf("updateCustomer");
      expect(customerUpdate).toHaveLength(1);
      expect((customerUpdate[0].dto as AccountingCustomerDto).name).toMatch(
        /^Renamed /,
      );
      const customerMapping = (await mappingsOf(tenant, "CUSTOMER")).find(
        (m) => m.localId === changed.customer.id,
      );
      // The stored version was handed back to the provider and the new one kept.
      expect(customerUpdate[0].existing).toEqual({
        externalId: customerMapping?.externalId,
        externalVersion: "v1",
      });
      expect(customerMapping?.externalVersion).toBe("v1+");
      expect(tenant.client.callsOf("updateInvoice")).toHaveLength(1);
      expect(untouched.invoice.id).toBeDefined();
    });

    it("sends a payment recorded after the first run, once", async () => {
      const tenant = await makeTenant();
      const { invoice } = await makeBilledCustomer(tenant);
      await sync(tenant);
      await makePayment(tenant.companyId, invoice.id, { amountMinor: 700n });

      const second = await sync(tenant);
      const third = await sync(tenant);

      expect(second.createdCount).toBe(1);
      expect(tenant.client.callsOf("createPayment")).toHaveLength(2);
      expect(third.createdCount).toBe(0);
      expect(tenant.client.callsOf("createPayment")).toHaveLength(2);
    });
  });

  describe("customer matching", () => {
    it("adopts an existing external customer by email instead of creating a duplicate", async () => {
      const tenant = await makeTenant();
      const existing = tenant.client.seedCustomer("Match@Example.test");
      const customer = await makeCustomer(tenant.companyId, {
        email: "match@example.test",
      });

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "SUCCEEDED",
        createdCount: 0,
        updatedCount: 1,
      });
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(0);
      // Adopting links the records; it must not overwrite the owner's data.
      expect(tenant.client.callsOf("updateCustomer")).toHaveLength(0);
      const mappings = await mappingsOf(tenant, "CUSTOMER");
      expect(mappings).toHaveLength(1);
      expect(mappings[0]).toMatchObject({
        localId: customer.id,
        externalId: existing.externalId,
        externalVersion: "v-seed",
      });
    });

    it("never adopts one external customer for two Aera customers", async () => {
      const tenant = await makeTenant();
      tenant.client.seedCustomer("shared@example.test");
      const first = await makeCustomer(tenant.companyId, {
        email: "shared@example.test",
      });
      const second = await makeCustomer(tenant.companyId, {
        email: "shared@example.test",
      });
      // Deterministic: the engine walks customers in id order.
      const [winner, loser] = [first, second].sort((a, b) =>
        a.id.localeCompare(b.id),
      );

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "PARTIAL",
        updatedCount: 1,
        failedCount: 1,
      });
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(0);
      const mappings = await mappingsOf(tenant, "CUSTOMER");
      expect(mappings.map((m) => m.localId)).toEqual([winner.id]);
      const errors = await prisma.accountingSyncError.findMany({
        where: { runId: result.runId },
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        entityType: "CUSTOMER",
        localId: loser.id,
        externalId: mappings[0].externalId,
      });
      expect(errors[0].message).toContain("already linked");
    });

    it("creates when the email is not found in the accounting system", async () => {
      const tenant = await makeTenant();
      tenant.client.seedCustomer("someone-else@example.test");
      await makeCustomer(tenant.companyId, { email: "new@example.test" });

      const result = await sync(tenant);

      expect(result.createdCount).toBe(1);
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(1);
    });
  });

  describe("error policy", () => {
    it("one failing record: error row, PARTIAL, everything else still syncs, and it self-heals", async () => {
      const tenant = await makeTenant();
      const good = await makeBilledCustomer(tenant);
      const bad = await makeBilledCustomer(tenant);
      tenant.client.failWhen = (op, dto) =>
        op === "createInvoice" &&
        (dto as AccountingInvoiceDto).invoiceNumber ===
          bad.invoice.invoiceNumber
          ? "Provider rejected the invoice"
          : null;

      const first = await sync(tenant);

      expect(first).toMatchObject({
        status: "PARTIAL",
        // 2 customers + 1 invoice + 1 payment
        createdCount: 4,
        failedCount: 1,
      });
      expect(first.errorSummary).toContain("1 record(s) failed");
      const errors = await prisma.accountingSyncError.findMany({
        where: { runId: first.runId },
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        companyId: tenant.companyId,
        entityType: "INVOICE",
        localId: bad.invoice.id,
        message: "Provider rejected the invoice",
      });
      // The failed invoice's payment is not attempted; the good one's is.
      const paymentMappings = await mappingsOf(tenant, "PAYMENT");
      expect(paymentMappings.map((m) => m.localId)).toEqual([good.payment.id]);
      const afterPartial = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenant.connectionId },
      });
      expect(afterPartial.lastSyncAt).not.toBeNull();
      expect(afterPartial.lastError).toBe(first.errorSummary);

      tenant.client.failWhen = () => null;
      const second = await sync(tenant);

      expect(second).toMatchObject({
        status: "SUCCEEDED",
        // the failed invoice, then its payment
        createdCount: 2,
        failedCount: 0,
      });
      const afterRecovery = await prisma.accountingConnection.findUniqueOrThrow(
        {
          where: { id: tenant.connectionId },
        },
      );
      expect(afterRecovery.lastError).toBeNull();
    });

    it("every record failing is FAILED, and lastSyncAt is not advanced", async () => {
      const tenant = await makeTenant();
      await makeBilledCustomer(tenant);
      await makeBilledCustomer(tenant);
      tenant.client.failWhen = () => "Provider is down";

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "FAILED",
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        // 2 customers + 2 invoices that cannot send without their customer
        failedCount: 4,
      });
      const errors = await prisma.accountingSyncError.findMany({
        where: { runId: result.runId },
      });
      expect(errors.map((e) => e.entityType).sort()).toEqual([
        "CUSTOMER",
        "CUSTOMER",
        "INVOICE",
        "INVOICE",
      ]);
      expect(errors.find((e) => e.entityType === "INVOICE")?.message).toContain(
        "not synced to the accounting system",
      );
      expect(await mappingsOf(tenant)).toHaveLength(0);
      const connection = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenant.connectionId },
      });
      expect(connection.lastSyncAt).toBeNull();
      expect(connection.lastError).toBe(result.errorSummary);
    });

    it("an engine-level failure (no client registered) is a FAILED run that does not block the next one", async () => {
      const tenant = await makeTenant();
      await makeBilledCustomer(tenant);

      const failed = await runAccountingSync(tenant.connectionId, "SCHEDULED", {
        registry: new AccountingProviderRegistry(),
      });

      expect(failed.status).toBe("FAILED");
      expect(failed.errorSummary).toContain("No accounting provider client");
      const run = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: failed.runId },
      });
      expect(run.status).toBe("FAILED");
      expect(run.finishedAt).not.toBeNull();
      const connection = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenant.connectionId },
      });
      expect(connection.lastError).toBe(failed.errorSummary);

      const recovered = await sync(tenant);
      expect(recovered.status).toBe("SUCCEEDED");
    });

    it("a customer with no name fails with a readable reason", async () => {
      const tenant = await makeTenant();
      const nameless = await makeCustomer(tenant.companyId, {
        firstName: " ",
        lastName: "",
      });
      await makeCustomer(tenant.companyId);

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "PARTIAL",
        createdCount: 1,
        failedCount: 1,
      });
      const error = await prisma.accountingSyncError.findFirstOrThrow({
        where: { runId: result.runId },
      });
      expect(error.localId).toBe(nameless.id);
      expect(error.message).toContain("has no name");
    });
  });

  describe("refusals", () => {
    it("refuses while another run for the connection is RUNNING, and says which", async () => {
      const tenant = await makeTenant();
      await makeBilledCustomer(tenant);
      const running = await prisma.accountingSyncRun.create({
        data: {
          companyId: tenant.companyId,
          connectionId: tenant.connectionId,
          trigger: "SCHEDULED",
          status: "RUNNING",
        },
      });

      const attempt = sync(tenant);

      await expect(attempt).rejects.toBeInstanceOf(
        AccountingSyncRunInProgressError,
      );
      await expect(attempt).rejects.toMatchObject({
        code: "ACCOUNTING_SYNC_RUN_IN_PROGRESS",
        statusCode: 409,
        runningRunId: running.id,
      });
      expect(tenant.client.calls).toHaveLength(0);
      expect(
        await prisma.accountingSyncRun.count({
          where: { connectionId: tenant.connectionId },
        }),
      ).toBe(1);
    });

    it("lets exactly one of several simultaneous runs proceed", async () => {
      const tenant = await makeTenant();
      await makeCustomer(tenant.companyId);
      // Holds the winner's run open so no loser can arrive after it finished.
      tenant.client.delayMs = 250;
      // Check-then-create normally takes a few milliseconds, too short for
      // callers to overlap reliably. This trigger (scoped to this connection
      // only) makes inserting a run row take 300ms, so without the
      // per-connection lock every contender would pass the "no RUNNING run"
      // check before any insert committed, and each would create a run.
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION accounting_sync_test_slow_insert()
        RETURNS trigger AS $$
        BEGIN
          IF NEW."connectionId" = '${tenant.connectionId}'::uuid THEN
            PERFORM pg_sleep(0.3);
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER accounting_sync_test_slow_insert
        BEFORE INSERT ON accounting_sync_runs
        FOR EACH ROW EXECUTE FUNCTION accounting_sync_test_slow_insert()`);
      const contenders = 4;

      let outcomes: PromiseSettledResult<unknown>[];
      try {
        outcomes = await Promise.allSettled(
          Array.from({ length: contenders }, () => sync(tenant)),
        );
      } finally {
        await prisma.$executeRawUnsafe(
          "DROP TRIGGER IF EXISTS accounting_sync_test_slow_insert ON accounting_sync_runs",
        );
        await prisma.$executeRawUnsafe(
          "DROP FUNCTION IF EXISTS accounting_sync_test_slow_insert()",
        );
      }

      const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
      const rejected = outcomes.filter(
        (o): o is PromiseRejectedResult => o.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(contenders - 1);
      for (const outcome of rejected) {
        expect(outcome.reason).toBeInstanceOf(AccountingSyncRunInProgressError);
      }
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(1);
      expect(
        await prisma.accountingSyncRun.count({
          where: { connectionId: tenant.connectionId },
        }),
      ).toBe(1);
    });

    it.each(["DISCONNECTED", "ERROR"] as const)(
      "refuses a %s connection without creating a run or calling the provider",
      async (status) => {
        const tenant = await makeTenant({ status });
        await makeBilledCustomer(tenant);

        const attempt = sync(tenant);

        await expect(attempt).rejects.toBeInstanceOf(
          AccountingConnectionNotConnectedError,
        );
        await expect(attempt).rejects.toMatchObject({
          code: "ACCOUNTING_CONNECTION_NOT_CONNECTED",
          connectionStatus: status,
        });
        expect(tenant.client.calls).toHaveLength(0);
        expect(
          await prisma.accountingSyncRun.count({
            where: { connectionId: tenant.connectionId },
          }),
        ).toBe(0);
      },
    );

    it("refuses an unknown connection", async () => {
      await expect(
        runAccountingSync(crypto.randomUUID(), "MANUAL", {
          registry: new AccountingProviderRegistry(),
        }),
      ).rejects.toBeInstanceOf(AccountingConnectionNotFoundError);
    });
  });

  describe("stale run recovery", () => {
    const MINUTE = 60_000;

    function runningRun(tenant: Tenant, startedAgoMs: number) {
      return prisma.accountingSyncRun.create({
        data: {
          companyId: tenant.companyId,
          connectionId: tenant.connectionId,
          trigger: "SCHEDULED",
          status: "RUNNING",
          startedAt: new Date(Date.now() - startedAgoMs),
        },
      });
    }

    it("marks a RUNNING run older than 30 minutes FAILED and lets the new run proceed", async () => {
      const tenant = await makeTenant();
      await makeCustomer(tenant.companyId);
      const stale = await runningRun(tenant, 31 * MINUTE);
      const before = Date.now();

      const result = await sync(tenant);

      expect(result.status).toBe("SUCCEEDED");
      expect(result.runId).not.toBe(stale.id);
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(1);

      const recovered = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: stale.id },
      });
      expect(recovered.status).toBe("FAILED");
      expect(recovered.errorSummary).toBe("stale run recovered");
      expect(recovered.finishedAt).not.toBeNull();
      expect(recovered.finishedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(
        await prisma.accountingSyncRun.count({
          where: { connectionId: tenant.connectionId },
        }),
      ).toBe(2);
    });

    it("still refuses when the RUNNING run is fresh (29 minutes old)", async () => {
      const tenant = await makeTenant();
      await makeCustomer(tenant.companyId);
      const fresh = await runningRun(tenant, 29 * MINUTE);

      await expect(sync(tenant)).rejects.toMatchObject({
        code: "ACCOUNTING_SYNC_RUN_IN_PROGRESS",
        runningRunId: fresh.id,
      });

      const untouched = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: fresh.id },
      });
      expect(untouched.status).toBe("RUNNING");
      expect(untouched.finishedAt).toBeNull();
      expect(untouched.errorSummary).toBeNull();
      expect(tenant.client.calls).toHaveLength(0);
    });

    it("still refuses on a fresh RUNNING run even when a stale one also exists", async () => {
      const tenant = await makeTenant();
      await runningRun(tenant, 45 * MINUTE);
      const fresh = await runningRun(tenant, 1 * MINUTE);

      await expect(sync(tenant)).rejects.toMatchObject({
        code: "ACCOUNTING_SYNC_RUN_IN_PROGRESS",
        runningRunId: fresh.id,
      });

      const untouched = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: fresh.id },
      });
      expect(untouched.status).toBe("RUNNING");
      expect(tenant.client.calls).toHaveLength(0);
    });

    it("does not touch a stale RUNNING run that belongs to another connection", async () => {
      const tenant = await makeTenant();
      const other = await makeTenant();
      const otherStale = await runningRun(other, 60 * MINUTE);

      await sync(tenant);

      const untouched = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: otherStale.id },
      });
      expect(untouched.status).toBe("RUNNING");
      expect(untouched.finishedAt).toBeNull();
    });

    it("does not recover anything when the connection is refused as not CONNECTED", async () => {
      const tenant = await makeTenant({ status: "DISCONNECTED" });
      const stale = await runningRun(tenant, 60 * MINUTE);

      await expect(sync(tenant)).rejects.toBeInstanceOf(
        AccountingConnectionNotConnectedError,
      );

      const untouched = await prisma.accountingSyncRun.findUniqueOrThrow({
        where: { id: stale.id },
      });
      expect(untouched.status).toBe("RUNNING");
    });
  });

  describe("scope", () => {
    it("does not sync archived or deleted customers, nor draft or void invoices", async () => {
      const tenant = await makeTenant();
      const active = await makeCustomer(tenant.companyId);
      const archived = await makeCustomer(tenant.companyId, {
        status: "ARCHIVED",
      });
      const softDeleted = await makeCustomer(tenant.companyId, {
        deletedAt: new Date(),
      });
      const issued = await makeInvoice(tenant.companyId, active.id);
      const draft = await makeInvoice(tenant.companyId, active.id, {
        status: "DRAFT",
      });
      const voided = await makeInvoice(tenant.companyId, active.id, {
        status: "VOID",
      });
      // An issued invoice (with a payment) on an archived customer is out of scope too.
      const archivedInvoice = await makeInvoice(tenant.companyId, archived.id);
      const archivedPayment = await makePayment(
        tenant.companyId,
        archivedInvoice.id,
      );
      const draftPayment = await makePayment(tenant.companyId, draft.id);
      const voidPayment = await makePayment(tenant.companyId, voided.id);

      const result = await sync(tenant);

      expect(result).toMatchObject({
        status: "SUCCEEDED",
        createdCount: 2,
        failedCount: 0,
      });
      const synced = new Set((await mappingsOf(tenant)).map((m) => m.localId));
      expect(synced).toEqual(new Set([active.id, issued.id]));
      for (const excluded of [
        archived.id,
        softDeleted.id,
        draft.id,
        voided.id,
        archivedInvoice.id,
        archivedPayment.id,
        draftPayment.id,
        voidPayment.id,
      ]) {
        expect(synced.has(excluded)).toBe(false);
      }
    });

    it.each(["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] as const)(
      "syncs a %s invoice and its payment",
      async (status) => {
        const tenant = await makeTenant();
        const customer = await makeCustomer(tenant.companyId);
        const invoice = await makeInvoice(tenant.companyId, customer.id, {
          status,
        });
        const payment = await makePayment(tenant.companyId, invoice.id);

        const result = await sync(tenant);

        expect(result).toMatchObject({ status: "SUCCEEDED", createdCount: 3 });
        const synced = (await mappingsOf(tenant)).map((m) => m.localId);
        expect(synced).toEqual(
          expect.arrayContaining([customer.id, invoice.id, payment.id]),
        );
      },
    );

    it("pages through more rows than one batch without skipping or repeating any", async () => {
      const tenant = await makeTenant();
      for (let i = 0; i < 5; i += 1) await makeBilledCustomer(tenant);

      const first = await sync(tenant, 2);
      const second = await sync(tenant, 2);

      expect(first).toMatchObject({ status: "SUCCEEDED", createdCount: 15 });
      expect(tenant.client.callsOf("createCustomer")).toHaveLength(5);
      expect(tenant.client.callsOf("createInvoice")).toHaveLength(5);
      expect(tenant.client.callsOf("createPayment")).toHaveLength(5);
      expect(second).toMatchObject({
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 15,
      });
    });
  });

  describe("tenant isolation", () => {
    it("never reads, sends or maps another company's data", async () => {
      const tenantA = await makeTenant();
      const tenantB = await makeTenant();
      // Same email in both companies: must not be cross-adopted or confused.
      const sharedEmail = `shared-${crypto.randomUUID()}@example.test`;
      const a = await makeCustomer(tenantA.companyId, { email: sharedEmail });
      const invoiceA = await makeInvoice(tenantA.companyId, a.id);
      const b = await makeCustomer(tenantB.companyId, {
        email: sharedEmail,
        firstName: "OtherTenant",
      });
      const invoiceB = await makeInvoice(tenantB.companyId, b.id);
      const paymentB = await makePayment(tenantB.companyId, invoiceB.id);

      const resultA = await sync(tenantA);

      expect(resultA).toMatchObject({ status: "SUCCEEDED", createdCount: 2 });
      const sentToA = JSON.stringify(tenantA.client.calls);
      expect(sentToA).not.toContain("OtherTenant");
      expect(sentToA).not.toContain(invoiceB.invoiceNumber);
      expect(tenantB.client.calls).toHaveLength(0);
      const mappingsForA = await mappingsOf(tenantA);
      expect(mappingsForA.every((m) => m.companyId === tenantA.companyId)).toBe(
        true,
      );
      expect(mappingsForA.map((m) => m.localId).sort()).toEqual(
        [a.id, invoiceA.id].sort(),
      );
      // Company B has no mapping, run or error rows from A's run.
      expect(await mappingsOf(tenantB)).toHaveLength(0);
      expect(
        await prisma.accountingSyncRun.count({
          where: { companyId: tenantB.companyId },
        }),
      ).toBe(0);
      expect(paymentB.id).toBeDefined();

      // B syncs independently with its own data.
      const resultB = await sync(tenantB);
      expect(resultB).toMatchObject({ status: "SUCCEEDED", createdCount: 3 });
      expect((await mappingsOf(tenantB)).map((m) => m.localId).sort()).toEqual(
        [b.id, invoiceB.id, paymentB.id].sort(),
      );
      expect(await mappingsOf(tenantA)).toHaveLength(2);
    });
  });
});
