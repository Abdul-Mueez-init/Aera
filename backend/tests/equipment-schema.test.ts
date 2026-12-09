/**
 * Task 1.1 — Equipment schema.
 *
 * The database itself must accept a unit linked within one company and
 * reject a customer or service address that belongs to another company.
 *
 * Soft delete is not covered: customers are hidden by `status`, no query
 * filters on `deletedAt`, and Equipment has no read path yet.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db/prisma.js";

async function makeTenant(label: string) {
  const company = await prisma.company.create({
    data: {
      name: `${label} Equipment Co`,
      slug: `equipment-${label.toLowerCase()}-${crypto.randomUUID()}`,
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
  return {
    companyId: company.id,
    customerId: customer.id,
    serviceAddressId: address.id,
  };
}

const unit = { type: "AC", make: "Carrier", model: "24ACC636" };

describe("Equipment schema", () => {
  let tenantA: Awaited<ReturnType<typeof makeTenant>>;
  let tenantB: Awaited<ReturnType<typeof makeTenant>>;

  beforeAll(async () => {
    tenantA = await makeTenant("A");
    tenantB = await makeTenant("B");
  });

  afterAll(async () => {
    const companyIds = [tenantA.companyId, tenantB.companyId];
    // Equipment first: its customer/address links are ON DELETE RESTRICT.
    await prisma.equipment.deleteMany({
      where: { companyId: { in: companyIds } },
    });
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
  });

  it("creates equipment for a customer and address of the same company", async () => {
    const created = await prisma.equipment.create({
      data: {
        ...tenantA,
        ...unit,
        installDate: new Date("2019-06-15"),
      },
    });

    expect(created).toMatchObject({
      ...tenantA,
      ...unit,
      installDate: new Date("2019-06-15"),
      serialNumber: null,
      nameplatePhotoKey: null,
      notes: null,
      deletedAt: null,
    });
  });

  it("rejects a customer from another company", async () => {
    await expect(
      prisma.equipment.create({
        data: { ...tenantA, ...unit, customerId: tenantB.customerId },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("rejects a service address from another company", async () => {
    await expect(
      prisma.equipment.create({
        data: {
          ...tenantA,
          ...unit,
          serviceAddressId: tenantB.serviceAddressId,
        },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });
});
