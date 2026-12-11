/**
 * Task 1.8 — accounting sync schema (AccountingConnection,
 * AccountingExternalMapping, AccountingSyncRun, AccountingSyncError).
 *
 * The database itself must accept a valid connection → mapping / run → error
 * graph within one company, reject any link that crosses a company boundary,
 * and refuse the duplicates the sync engine (1.9) relies on being impossible:
 * a second connection for one provider, and a second mapping for the same
 * local record or the same external record.
 *
 * Each rejection test asserts the specific constraint that fired, not only the
 * Prisma error code, so a test cannot pass because of an unrelated violation.
 * Every rejection case violates exactly one constraint.
 *
 * Not covered here, by design: token encryption (token-cipher.test.ts), and
 * anything about `localId`, which is polymorphic and intentionally has no
 * foreign key — 1.9's service layer must verify it belongs to the company.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db/prisma.js";

const companyIds: string[] = [];
const userIds: string[] = [];

async function makeCompany(label: string) {
  const company = await prisma.company.create({
    data: {
      name: `${label} Accounting Co`,
      slug: `accounting-${label.toLowerCase()}-${crypto.randomUUID()}`,
    },
  });
  companyIds.push(company.id);
  return company;
}

async function makeTenant(label: string) {
  const company = await makeCompany(label);
  const connection = await prisma.accountingConnection.create({
    data: { companyId: company.id, provider: "QUICKBOOKS_ONLINE" },
  });
  return { companyId: company.id, connectionId: connection.id };
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

async function makeUser() {
  const user = await prisma.user.create({
    data: {
      email: `accounting-${crypto.randomUUID()}@example.test`,
      firstName: "Pat",
      lastName: "Owner",
    },
  });
  userIds.push(user.id);
  return user;
}

function makeMapping(
  tenant: Tenant,
  overrides: {
    companyId?: string;
    connectionId?: string;
    entityType?: "CUSTOMER" | "INVOICE" | "PAYMENT";
    localId?: string;
    externalId?: string;
  } = {},
) {
  return prisma.accountingExternalMapping.create({
    data: {
      companyId: overrides.companyId ?? tenant.companyId,
      connectionId: overrides.connectionId ?? tenant.connectionId,
      entityType: overrides.entityType ?? "CUSTOMER",
      localId: overrides.localId ?? crypto.randomUUID(),
      externalId: overrides.externalId ?? `ext-${crypto.randomUUID()}`,
    },
  });
}

function makeRun(
  tenant: Tenant,
  overrides: { companyId?: string; connectionId?: string } = {},
) {
  return prisma.accountingSyncRun.create({
    data: {
      companyId: overrides.companyId ?? tenant.companyId,
      connectionId: overrides.connectionId ?? tenant.connectionId,
      trigger: "MANUAL",
      status: "RUNNING",
    },
  });
}

/**
 * Runs a write that must fail and returns what the database reported: the
 * Prisma error code and the violated constraint's name (foreign keys expose
 * `index`; unique violations expose `index` or the offending `fields`).
 */
async function rejection(write: Promise<unknown>) {
  try {
    await write;
  } catch (error) {
    const err = error as {
      code?: string;
      meta?: {
        driverAdapterError?: {
          cause?: { constraint?: { index?: string; fields?: string[] } };
        };
      };
    };
    const constraint = err.meta?.driverAdapterError?.cause?.constraint;
    return {
      code: err.code,
      constraint: constraint?.index ?? constraint?.fields?.join(","),
    };
  }
  throw new Error("Expected the write to be rejected, but it succeeded");
}

describe("accounting sync schema", () => {
  let tenantA: Tenant;
  let tenantB: Tenant;

  beforeAll(async () => {
    tenantA = await makeTenant("A");
    tenantB = await makeTenant("B");
  });

  afterAll(async () => {
    // Every accounting link cascades from the company, so deleting the
    // companies clears the whole graph.
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  describe("connections", () => {
    it("starts DISCONNECTED with no credentials and no error", async () => {
      const connection = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenantA.connectionId },
      });

      expect(connection).toMatchObject({
        companyId: tenantA.companyId,
        provider: "QUICKBOOKS_ONLINE",
        status: "DISCONNECTED",
        externalCompanyId: null,
        accessTokenEncrypted: null,
        refreshTokenEncrypted: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        scopes: null,
        connectedById: null,
        lastSyncAt: null,
        lastError: null,
      });
      expect(connection.createdAt).toBeInstanceOf(Date);
      expect(connection.updatedAt).toBeInstanceOf(Date);
    });

    it("allows one connection per provider in a company, and the same provider in other companies", async () => {
      const company = await makeCompany("C");

      const qbo = await prisma.accountingConnection.create({
        data: { companyId: company.id, provider: "QUICKBOOKS_ONLINE" },
      });
      const xero = await prisma.accountingConnection.create({
        data: { companyId: company.id, provider: "XERO" },
      });

      expect(qbo.provider).toBe("QUICKBOOKS_ONLINE");
      expect(xero.provider).toBe("XERO");
      // Company A already has a QuickBooks connection of its own.
      expect(tenantA.connectionId).not.toBe(qbo.id);
    });

    it("rejects a second connection for the same provider in one company", async () => {
      await expect(
        rejection(
          prisma.accountingConnection.create({
            data: {
              companyId: tenantA.companyId,
              provider: "QUICKBOOKS_ONLINE",
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2002",
        constraint: "accounting_connections_companyId_provider_key",
      });
    });

    it("rejects a connectedById that is not a user", async () => {
      const company = await makeCompany("D");

      await expect(
        rejection(
          prisma.accountingConnection.create({
            data: {
              companyId: company.id,
              provider: "XERO",
              connectedById: crypto.randomUUID(),
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "accounting_connections_connectedById_fkey",
      });
    });

    it("clears connectedById, and keeps the connection, when that user is deleted", async () => {
      const company = await makeCompany("E");
      const user = await makeUser();
      const connection = await prisma.accountingConnection.create({
        data: {
          companyId: company.id,
          provider: "XERO",
          connectedById: user.id,
        },
      });

      await prisma.user.delete({ where: { id: user.id } });

      const after = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: connection.id },
      });
      expect(after.connectedById).toBeNull();
    });
  });

  describe("external mappings", () => {
    it("creates a mapping for a connection of the same company", async () => {
      const localId = crypto.randomUUID();

      const mapping = await prisma.accountingExternalMapping.create({
        data: {
          companyId: tenantA.companyId,
          connectionId: tenantA.connectionId,
          entityType: "INVOICE",
          localId,
          externalId: "QBO-INV-1001",
          externalVersion: "3",
          lastSyncedAt: new Date("2026-12-01T10:00:00Z"),
        },
      });

      expect(mapping).toMatchObject({
        companyId: tenantA.companyId,
        connectionId: tenantA.connectionId,
        entityType: "INVOICE",
        localId,
        externalId: "QBO-INV-1001",
        externalVersion: "3",
      });
    });

    it("rejects a connection from another company", async () => {
      await expect(
        rejection(makeMapping(tenantA, { connectionId: tenantB.connectionId })),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "accounting_external_mappings_connectionId_companyId_fkey",
      });
    });

    it("rejects a second mapping for the same local record, even to a different external record", async () => {
      const first = await makeMapping(tenantA, { entityType: "CUSTOMER" });

      await expect(
        rejection(
          makeMapping(tenantA, {
            entityType: "CUSTOMER",
            localId: first.localId,
            externalId: `other-${crypto.randomUUID()}`,
          }),
        ),
      ).resolves.toEqual({
        code: "P2002",
        constraint: "accounting_external_mappings_conn_type_local_key",
      });
    });

    it("rejects a second mapping for the same external record, even from a different local record", async () => {
      const first = await makeMapping(tenantA, { entityType: "PAYMENT" });

      await expect(
        rejection(
          makeMapping(tenantA, {
            entityType: "PAYMENT",
            externalId: first.externalId,
          }),
        ),
      ).resolves.toEqual({
        code: "P2002",
        constraint: "accounting_external_mappings_conn_type_external_key",
      });
    });

    it("keeps entity types, and connections, independent", async () => {
      const localId = crypto.randomUUID();
      const externalId = `shared-${crypto.randomUUID()}`;

      await makeMapping(tenantA, {
        entityType: "CUSTOMER",
        localId,
        externalId,
      });
      // Same ids under another entity type: a different record space.
      await makeMapping(tenantA, {
        entityType: "INVOICE",
        localId,
        externalId,
      });
      // Same ids on another company's connection: a different system.
      await makeMapping(tenantB, {
        entityType: "CUSTOMER",
        localId,
        externalId,
      });

      expect(
        await prisma.accountingExternalMapping.count({
          where: { localId, externalId },
        }),
      ).toBe(3);
    });
  });

  describe("sync runs", () => {
    it("creates a run with zeroed counters and an open end", async () => {
      const run = await makeRun(tenantA);

      expect(run).toMatchObject({
        companyId: tenantA.companyId,
        connectionId: tenantA.connectionId,
        trigger: "MANUAL",
        status: "RUNNING",
        finishedAt: null,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        errorSummary: null,
      });
      expect(run.startedAt).toBeInstanceOf(Date);
    });

    it("rejects a connection from another company", async () => {
      await expect(
        rejection(makeRun(tenantA, { connectionId: tenantB.connectionId })),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "accounting_sync_runs_connectionId_companyId_fkey",
      });
    });
  });

  describe("sync errors", () => {
    it("creates an error for a run of the same company, with or without record ids", async () => {
      const run = await makeRun(tenantA);

      const withIds = await prisma.accountingSyncError.create({
        data: {
          companyId: tenantA.companyId,
          runId: run.id,
          entityType: "INVOICE",
          localId: crypto.randomUUID(),
          externalId: "QBO-INV-1002",
          message: "Customer not found in QuickBooks",
        },
      });
      const bare = await prisma.accountingSyncError.create({
        data: {
          companyId: tenantA.companyId,
          runId: run.id,
          entityType: "CUSTOMER",
          message: "Rate limited",
        },
      });

      expect(withIds.runId).toBe(run.id);
      expect(bare).toMatchObject({ localId: null, externalId: null });
    });

    it("rejects a run from another company", async () => {
      const runB = await makeRun(tenantB);

      await expect(
        rejection(
          prisma.accountingSyncError.create({
            data: {
              companyId: tenantA.companyId,
              runId: runB.id,
              entityType: "CUSTOMER",
              message: "cross-company link",
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "accounting_sync_errors_runId_companyId_fkey",
      });
    });
  });

  describe("a full valid graph", () => {
    it("links connection → mappings / runs → errors within one company, and cascades with the company", async () => {
      const company = await makeCompany("F");
      const user = await makeUser();
      const tenant: Tenant = {
        companyId: company.id,
        connectionId: (
          await prisma.accountingConnection.create({
            data: {
              companyId: company.id,
              provider: "XERO",
              status: "CONNECTED",
              externalCompanyId: "xero-tenant-123",
              accessTokenEncrypted: "v1:iv:tag:ciphertext",
              refreshTokenEncrypted: "v1:iv:tag:ciphertext",
              accessTokenExpiresAt: new Date("2026-12-12T12:30:00Z"),
              refreshTokenExpiresAt: new Date("2027-02-12T12:00:00Z"),
              scopes: "accounting.transactions accounting.contacts",
              connectedById: user.id,
              lastSyncAt: new Date("2026-12-12T12:05:00Z"),
            },
          })
        ).id,
      };
      const mapping = await makeMapping(tenant);
      const run = await makeRun(tenant);
      await prisma.accountingSyncError.create({
        data: {
          companyId: tenant.companyId,
          runId: run.id,
          entityType: "CUSTOMER",
          localId: mapping.localId,
          message: "Duplicate contact name",
        },
      });

      const graph = await prisma.accountingConnection.findUniqueOrThrow({
        where: { id: tenant.connectionId },
        include: {
          connectedBy: true,
          externalMappings: true,
          syncRuns: { include: { errors: true } },
        },
      });
      expect(graph.status).toBe("CONNECTED");
      expect(graph.connectedBy?.id).toBe(user.id);
      expect(graph.externalMappings.map((m) => m.id)).toEqual([mapping.id]);
      expect(graph.syncRuns).toHaveLength(1);
      expect(graph.syncRuns[0].errors).toHaveLength(1);

      await prisma.company.delete({ where: { id: company.id } });

      const where = { companyId: company.id };
      expect(await prisma.accountingConnection.count({ where })).toBe(0);
      expect(await prisma.accountingExternalMapping.count({ where })).toBe(0);
      expect(await prisma.accountingSyncRun.count({ where })).toBe(0);
      expect(await prisma.accountingSyncError.count({ where })).toBe(0);
    });
  });
});
