/**
 * Task 1.5 — ServiceAgreement + ServiceAgreementVisit schema.
 *
 * The database itself must accept an agreement and its visits within one
 * company, reject any link that crosses a company boundary, and refuse to
 * let one job consume more than one visit (the idempotency guard 1.6 relies
 * on).
 *
 * Each rejection test asserts the specific constraint that fired, not only
 * the Prisma error code, so a test cannot pass because of an unrelated
 * violation. Every rejection case violates exactly one constraint.
 *
 * Not covered here, by design: soft delete (no read path yet — same as
 * Equipment) and same-company-but-different-customer links, which the
 * schema does not enforce and 1.6's service layer must.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db/prisma.js";

async function makeTenant(label: string) {
  const company = await prisma.company.create({
    data: {
      name: `${label} Agreement Co`,
      slug: `agreement-${label.toLowerCase()}-${crypto.randomUUID()}`,
    },
  });
  const customer = await prisma.customer.create({
    data: { companyId: company.id, firstName: "Pat", lastName: label },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId: company.id,
      customerId: customer.id,
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    },
  });
  const equipment = await prisma.equipment.create({
    data: {
      companyId: company.id,
      customerId: customer.id,
      serviceAddressId: address.id,
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
    },
  });
  return {
    companyId: company.id,
    customerId: customer.id,
    serviceAddressId: address.id,
    equipmentId: equipment.id,
  };
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let nextJobNumber = 1;

async function makeJob(tenant: Tenant) {
  return prisma.job.create({
    data: {
      companyId: tenant.companyId,
      customerId: tenant.customerId,
      serviceAddressId: tenant.serviceAddressId,
      jobNumber: nextJobNumber++,
      serviceType: "Maintenance",
      problemDescription: "Seasonal tune-up",
    },
  });
}

function makeAgreement(
  tenant: Tenant,
  overrides: { customerId?: string; equipmentId?: string | null } = {},
) {
  return prisma.serviceAgreement.create({
    data: {
      companyId: tenant.companyId,
      customerId: overrides.customerId ?? tenant.customerId,
      equipmentId:
        overrides.equipmentId === undefined
          ? tenant.equipmentId
          : overrides.equipmentId,
      planName: "Gold Maintenance Plan",
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-12-31"),
      visitsIncluded: 2,
      priceMinor: 19900n,
      currency: "USD",
      billingCycle: "ANNUAL",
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

describe("ServiceAgreement schema", () => {
  let tenantA: Tenant;
  let tenantB: Tenant;

  beforeAll(async () => {
    tenantA = await makeTenant("A");
    tenantB = await makeTenant("B");
  });

  afterAll(async () => {
    const companyIds = [tenantA.companyId, tenantB.companyId];
    // Children first: every link below is ON DELETE RESTRICT, and RESTRICT
    // is checked immediately, so a company cascade alone cannot clear them.
    await prisma.serviceAgreementVisit.deleteMany({
      where: { companyId: { in: companyIds } },
    });
    await prisma.serviceAgreement.deleteMany({
      where: { companyId: { in: companyIds } },
    });
    await prisma.job.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.equipment.deleteMany({
      where: { companyId: { in: companyIds } },
    });
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
  });

  describe("agreements", () => {
    it("creates an agreement for a customer and unit of the same company", async () => {
      const created = await makeAgreement(tenantA);

      expect(created).toMatchObject({
        companyId: tenantA.companyId,
        customerId: tenantA.customerId,
        equipmentId: tenantA.equipmentId,
        planName: "Gold Maintenance Plan",
        status: "ACTIVE",
        startDate: new Date("2026-01-01"),
        endDate: new Date("2026-12-31"),
        visitsIncluded: 2,
        priceMinor: 19900n,
        currency: "USD",
        billingCycle: "ANNUAL",
        autoRenew: false,
        notes: null,
        deletedAt: null,
      });
    });

    it("creates a whole-customer agreement with a null equipmentId", async () => {
      const created = await makeAgreement(tenantA, { equipmentId: null });

      expect(created.equipmentId).toBeNull();
      expect(created.customerId).toBe(tenantA.customerId);
    });

    it("rejects a customer from another company", async () => {
      await expect(
        rejection(makeAgreement(tenantA, { customerId: tenantB.customerId })),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "service_agreements_customerId_companyId_fkey",
      });
    });

    it("rejects equipment from another company", async () => {
      await expect(
        rejection(makeAgreement(tenantA, { equipmentId: tenantB.equipmentId })),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "service_agreements_equipmentId_companyId_fkey",
      });
    });
  });

  describe("visits", () => {
    it("creates a visit for an agreement and job of the same company", async () => {
      const agreement = await makeAgreement(tenantA);
      const job = await makeJob(tenantA);

      const visit = await prisma.serviceAgreementVisit.create({
        data: {
          companyId: tenantA.companyId,
          agreementId: agreement.id,
          jobId: job.id,
        },
      });

      expect(visit).toMatchObject({
        companyId: tenantA.companyId,
        agreementId: agreement.id,
        jobId: job.id,
      });
      expect(visit.consumedAt).toBeInstanceOf(Date);
      expect(visit.createdAt).toBeInstanceOf(Date);
    });

    it("rejects an agreement from another company", async () => {
      const agreementB = await makeAgreement(tenantB);
      const jobA = await makeJob(tenantA);

      await expect(
        rejection(
          prisma.serviceAgreementVisit.create({
            data: {
              companyId: tenantA.companyId,
              agreementId: agreementB.id,
              jobId: jobA.id,
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "service_agreement_visits_agreementId_companyId_fkey",
      });
    });

    it("rejects a job from another company", async () => {
      const agreementA = await makeAgreement(tenantA);
      const jobB = await makeJob(tenantB);

      await expect(
        rejection(
          prisma.serviceAgreementVisit.create({
            data: {
              companyId: tenantA.companyId,
              agreementId: agreementA.id,
              jobId: jobB.id,
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2003",
        constraint: "service_agreement_visits_jobId_companyId_fkey",
      });
    });

    it("rejects a second visit for the same job, even on another agreement", async () => {
      const first = await makeAgreement(tenantA);
      const second = await makeAgreement(tenantA, { equipmentId: null });
      const job = await makeJob(tenantA);

      await prisma.serviceAgreementVisit.create({
        data: {
          companyId: tenantA.companyId,
          agreementId: first.id,
          jobId: job.id,
        },
      });

      // Same agreement again.
      await expect(
        rejection(
          prisma.serviceAgreementVisit.create({
            data: {
              companyId: tenantA.companyId,
              agreementId: first.id,
              jobId: job.id,
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2002",
        constraint: "service_agreement_visits_jobId_key",
      });

      // A different agreement of the same company: a job still consumes at
      // most one visit, ever.
      await expect(
        rejection(
          prisma.serviceAgreementVisit.create({
            data: {
              companyId: tenantA.companyId,
              agreementId: second.id,
              jobId: job.id,
            },
          }),
        ),
      ).resolves.toEqual({
        code: "P2002",
        constraint: "service_agreement_visits_jobId_key",
      });

      expect(
        await prisma.serviceAgreementVisit.count({ where: { jobId: job.id } }),
      ).toBe(1);
    });
  });
});
