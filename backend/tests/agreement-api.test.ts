/**
 * Task 1.6a — Service agreement CRUD API.
 *
 * Covers role gates, tenant isolation (404, never data), the same-customer
 * rule the database FKs cannot express, money as strings, PATCH clearing,
 * soft delete and the visit counts derived from visit rows.
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

afterAll(async () => {
  // These links are ON DELETE RESTRICT; remove ours, children first, so
  // other suites' company clean-up is never blocked by them.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.serviceAgreementVisit.deleteMany({ where });
  await prisma.serviceAgreement.deleteMany({ where });
  await prisma.job.deleteMany({ where });
  await prisma.equipment.deleteMany({ where });
});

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
  createdCompanyIds.push(res.body.data.company.id as string);
  return {
    accessToken: res.body.data.accessToken as string,
    companyId: res.body.data.company.id as string,
  };
}

async function inviteAndAccept(
  ownerAccessToken: string,
  role: "DISPATCHER" | "TECHNICIAN",
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix("agr")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerAccessToken))
    .send({ email, firstName: "Team", lastName: "User", role });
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

/** A customer with one address and one unit. */
async function createTarget(accessToken: string, firstName: string) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(accessToken))
    .send({ firstName, lastName: "Customer" });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;

  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(accessToken))
    .send({
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  const serviceAddressId = address.body.data.id as string;

  const unit = await request(app)
    .post("/api/v1/equipment")
    .set(bearer(accessToken))
    .send({
      customerId,
      serviceAddressId,
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
    });
  expect(unit.status).toBe(201);
  return {
    customerId,
    serviceAddressId,
    equipmentId: unit.body.data.id as string,
  };
}

function body(
  target: { customerId: string },
  overrides: Record<string, unknown> = {},
) {
  return {
    customerId: target.customerId,
    planName: "Gold Maintenance Plan",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    visitsIncluded: 2,
    priceMinor: "19900",
    currency: "usd",
    billingCycle: "ANNUAL",
    ...overrides,
  };
}

function post(token: string, payload: Record<string, unknown>) {
  return request(app)
    .post("/api/v1/agreements")
    .set(bearer(token))
    .send(payload);
}

function patch(token: string, id: string, payload: Record<string, unknown>) {
  return request(app)
    .patch(`/api/v1/agreements/${id}`)
    .set(bearer(token))
    .send(payload);
}

function get(token: string, id: string) {
  return request(app).get(`/api/v1/agreements/${id}`).set(bearer(token));
}

function list(token: string, query: Record<string, unknown> = {}) {
  return request(app).get("/api/v1/agreements").query(query).set(bearer(token));
}

async function create(token: string, payload: Record<string, unknown>) {
  const res = await post(token, payload);
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

function ids(res: { body: { data: { items: Array<{ id: string }> } } }) {
  return res.body.data.items.map((item) => item.id).sort();
}

let jobNumber = 1;

async function consumeVisits(
  companyId: string,
  target: { customerId: string; serviceAddressId: string },
  agreementId: string,
  count: number,
) {
  for (let i = 0; i < count; i += 1) {
    const job = await prisma.job.create({
      data: {
        companyId,
        customerId: target.customerId,
        serviceAddressId: target.serviceAddressId,
        jobNumber: jobNumber++,
        serviceType: "Maintenance",
        problemDescription: "Tune-up",
      },
    });
    await prisma.serviceAgreementVisit.create({
      data: { companyId, agreementId, jobId: job.id },
    });
  }
}

describe("agreement API — roles and office-only fields", () => {
  it("rejects unauthenticated requests with 401", async () => {
    expect((await request(app).get("/api/v1/agreements")).status).toBe(401);
    expect(
      (await request(app).post("/api/v1/agreements").send({})).status,
    ).toBe(401);
  });

  it("lets OWNER and DISPATCHER write, and strips customer name and price for a TECHNICIAN", async () => {
    const owner = await registerOwner("agr-roles");
    const dispatcher = await inviteAndAccept(owner.accessToken, "DISPATCHER");
    const tech = await inviteAndAccept(owner.accessToken, "TECHNICIAN");
    const target = await createTarget(owner.accessToken, "Pat");
    const id = await create(
      owner.accessToken,
      body(target, { equipmentId: target.equipmentId }),
    );
    await create(dispatcher, body(target));

    expect((await post(tech, body(target))).status).toBe(403);
    expect((await patch(tech, id, { planName: "x" })).status).toBe(403);
    const del = await request(app)
      .delete(`/api/v1/agreements/${id}`)
      .set(bearer(tech));
    expect(del.status).toBe(403);

    const techList = await list(tech);
    const techOne = await get(tech, id);
    expect(techList.status).toBe(200);
    expect(techList.body.data.items).toHaveLength(2);
    for (const item of [...techList.body.data.items, techOne.body.data]) {
      for (const key of ["customerName", "priceMinor", "currency"]) {
        expect(item).not.toHaveProperty(key);
      }
      // What a technician does need: the plan and its remaining visits.
      expect(item).toMatchObject({
        planName: "Gold Maintenance Plan",
        visitsRemaining: 2,
      });
    }
    expect(techOne.body.data).toMatchObject({
      equipmentMake: "Carrier",
      equipmentModel: "24ACC636",
    });
    for (const token of [owner.accessToken, dispatcher]) {
      const one = (await get(token, id)).body.data;
      const many = (await list(token)).body.data.items;
      for (const item of [one, ...many]) {
        expect(item).toMatchObject({
          customerName: "Pat Customer",
          priceMinor: "19900",
          currency: "USD",
        });
      }
    }
  });
});

describe("agreement API — create, money and tenancy", () => {
  it("round-trips priceMinor as a string and returns a clean response", async () => {
    const owner = await registerOwner("agr-money");
    const other = await registerOwner("agr-money-other");
    const target = await createTarget(owner.accessToken, "Pat");
    // Above Number.MAX_SAFE_INTEGER: any pass through a float would change it.
    const price = "900719925474099312";

    const res = await post(
      owner.accessToken,
      body(target, { priceMinor: price, companyId: other.companyId }),
    );

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      priceMinor: price,
      currency: "USD",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      status: "ACTIVE",
      autoRenew: false,
      equipmentId: null,
      equipmentMake: null,
      equipmentModel: null,
      visitsUsed: 0,
      visitsRemaining: 2,
    });
    for (const key of ["companyId", "deletedAt", "customer", "_count"]) {
      expect(res.body.data).not.toHaveProperty(key);
    }
    const stored = await get(owner.accessToken, res.body.data.id);
    expect(stored.body.data.priceMinor).toBe(price);
    const row = await prisma.serviceAgreement.findUniqueOrThrow({
      where: { id: res.body.data.id },
    });
    expect(row.companyId).toBe(owner.companyId);
  });

  it("returns 404 to another company on read, update and delete", async () => {
    const a = await registerOwner("agr-tenant-a");
    const b = await registerOwner("agr-tenant-b");
    const target = await createTarget(a.accessToken, "Ann");
    const id = await create(a.accessToken, body(target));

    const read = await get(b.accessToken, id);
    expect(read.status).toBe(404);
    expect(read.body.error.code).toBe("RESOURCE_NOT_FOUND");
    expect((await patch(b.accessToken, id, { planName: "x" })).status).toBe(
      404,
    );
    const del = await request(app)
      .delete(`/api/v1/agreements/${id}`)
      .set(bearer(b.accessToken));
    expect(del.status).toBe(404);
    const listB = await list(b.accessToken, {
      customerId: target.customerId,
    });
    expect(listB.body.data.items).toEqual([]);
    expect((await get(a.accessToken, id)).body.data.planName).toBe(
      "Gold Maintenance Plan",
    );
  });
});

describe("agreement API — validation", () => {
  it("rejects invalid customer and equipment links on create", async () => {
    const owner = await registerOwner("agr-links");
    const other = await registerOwner("agr-links-other");
    const first = await createTarget(owner.accessToken, "First");
    const second = await createTarget(owner.accessToken, "Second");
    const foreign = await createTarget(other.accessToken, "Foreign");
    const archived = await createTarget(owner.accessToken, "Gone");
    const archive = await request(app)
      .delete(`/api/v1/customers/${archived.customerId}`)
      .set(bearer(owner.accessToken));
    expect(archive.status).toBeLessThan(300);
    const removed = await request(app)
      .delete(`/api/v1/equipment/${second.equipmentId}`)
      .set(bearer(owner.accessToken));
    expect(removed.status).toBe(204);

    const cases: Array<[Record<string, unknown>, string]> = [
      [body(foreign), "AGREEMENT_INVALID_CUSTOMER"],
      [body(archived), "AGREEMENT_INVALID_CUSTOMER"],
      [
        body(first, { equipmentId: foreign.equipmentId }),
        "AGREEMENT_INVALID_EQUIPMENT",
      ],
      [
        body(second, { equipmentId: second.equipmentId }),
        "AGREEMENT_INVALID_EQUIPMENT",
      ],
      [
        body(second, { equipmentId: first.equipmentId }),
        "AGREEMENT_EQUIPMENT_CUSTOMER_MISMATCH",
      ],
    ];
    for (const [payload, code] of cases) {
      const res = await post(owner.accessToken, payload);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(code);
    }
    expect(
      await prisma.serviceAgreement.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(0);
  });

  it("enforces the effective customer/equipment pair and date order on PATCH", async () => {
    const owner = await registerOwner("agr-patch-pair");
    const first = await createTarget(owner.accessToken, "First");
    const second = await createTarget(owner.accessToken, "Second");
    const id = await create(
      owner.accessToken,
      body(first, { equipmentId: first.equipmentId }),
    );

    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { customerId: second.customerId },
        "AGREEMENT_EQUIPMENT_CUSTOMER_MISMATCH",
      ],
      [
        { equipmentId: second.equipmentId },
        "AGREEMENT_EQUIPMENT_CUSTOMER_MISMATCH",
      ],
      [{ endDate: "2025-12-31" }, "VALIDATION_FAILED"],
      [{ startDate: "2027-01-01" }, "VALIDATION_FAILED"],
    ];
    for (const [payload, code] of cases) {
      const res = await patch(owner.accessToken, id, payload);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(code);
    }
    expect((await get(owner.accessToken, id)).body.data).toMatchObject({
      customerId: first.customerId,
      equipmentId: first.equipmentId,
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });

    const moved = await patch(owner.accessToken, id, {
      customerId: second.customerId,
      equipmentId: second.equipmentId,
    });
    expect(moved.status).toBe(200);
    expect(moved.body.data.customerName).toBe("Second Customer");
  });

  it("rejects malformed fields and IDs with VALIDATION_FAILED", async () => {
    const owner = await registerOwner("agr-fields");
    const target = await createTarget(owner.accessToken, "Pat");
    const bad = [
      { planName: "   " },
      { planName: "p".repeat(121) },
      { startDate: "2026-02-31" },
      { endDate: "2025-12-31" },
      { visitsIncluded: -1 },
      { visitsIncluded: 1.5 },
      { visitsIncluded: 2_147_483_648 },
      { priceMinor: 19900 },
      { priceMinor: "-1" },
      { priceMinor: "1.50" },
      { priceMinor: "9".repeat(19) },
      { currency: "US" },
      { currency: "U1D" },
      { billingCycle: "WEEKLY" },
      { customerId: "nope" },
      { equipmentId: "nope" },
      { notes: "n".repeat(2001) },
    ];
    for (const override of bad) {
      const res = await post(owner.accessToken, body(target, override));
      expect(res.status, JSON.stringify(override)).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }

    // Boundaries that must be accepted.
    const edge = await post(
      owner.accessToken,
      body(target, {
        endDate: "2026-01-01",
        visitsIncluded: 0,
        priceMinor: "0",
        planName: "p".repeat(120),
      }),
    );
    expect(edge.status).toBe(201);

    expect((await get(owner.accessToken, "nope")).status).toBe(422);
    expect((await patch(owner.accessToken, edge.body.data.id, {})).status).toBe(
      422,
    );
    expect((await list(owner.accessToken, { status: "PAUSED" })).status).toBe(
      422,
    );
    expect(
      (await list(owner.accessToken, { equipmentId: "nope" })).status,
    ).toBe(422);
  });
});

describe("agreement API — update, list and delete", () => {
  it("updates fields, clears equipmentId and notes with null, and can cancel after the customer is archived", async () => {
    const owner = await registerOwner("agr-update");
    const target = await createTarget(owner.accessToken, "Pat");
    const id = await create(
      owner.accessToken,
      body(target, { equipmentId: target.equipmentId, notes: "Call first" }),
    );

    const untouched = await patch(owner.accessToken, id, {
      priceMinor: "25000",
      currency: "cad",
      autoRenew: true,
    });
    expect(untouched.status).toBe(200);
    expect(untouched.body.data).toMatchObject({
      priceMinor: "25000",
      currency: "CAD",
      autoRenew: true,
      equipmentId: target.equipmentId,
      notes: "Call first",
    });

    const cleared = await patch(owner.accessToken, id, {
      equipmentId: null,
      notes: null,
    });
    expect(cleared.body.data).toMatchObject({
      equipmentId: null,
      equipmentMake: null,
      notes: null,
    });

    const archive = await request(app)
      .delete(`/api/v1/customers/${target.customerId}`)
      .set(bearer(owner.accessToken));
    expect(archive.status).toBeLessThan(300);
    const cancelled = await patch(owner.accessToken, id, {
      status: "CANCELLED",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("CANCELLED");
  });

  it("filters, paginates and derives visit counts per row", async () => {
    const owner = await registerOwner("agr-list");
    const first = await createTarget(owner.accessToken, "First");
    const second = await createTarget(owner.accessToken, "Second");
    const gold = await create(
      owner.accessToken,
      body(first, { equipmentId: first.equipmentId }),
    );
    const silver = await create(
      owner.accessToken,
      body(first, { planName: "Silver Plan", visitsIncluded: 1 }),
    );
    const other = await create(owner.accessToken, body(second));
    await patch(owner.accessToken, other, { status: "CANCELLED" });
    await consumeVisits(owner.companyId, first, gold, 1);
    await consumeVisits(owner.companyId, first, silver, 2);

    const all = await list(owner.accessToken);
    const counts = Object.fromEntries(
      all.body.data.items.map(
        (item: { id: string; visitsUsed: number; visitsRemaining: number }) => [
          item.id,
          [item.visitsUsed, item.visitsRemaining],
        ],
      ),
    );
    expect(counts).toEqual({
      [gold]: [1, 1],
      [silver]: [2, -1],
      [other]: [0, 2],
    });
    expect((await get(owner.accessToken, silver)).body.data).toMatchObject({
      visitsUsed: 2,
      visitsRemaining: -1,
    });

    const filters: Array<[Record<string, unknown>, string[]]> = [
      [{ customerId: first.customerId }, [gold, silver]],
      [{ equipmentId: first.equipmentId }, [gold]],
      [{ status: "CANCELLED" }, [other]],
      [{ search: "silver" }, [silver]],
      [{ customerId: first.customerId, search: "gold" }, [gold]],
    ];
    for (const [query, expected] of filters) {
      expect(ids(await list(owner.accessToken, query))).toEqual(
        [...expected].sort(),
      );
    }

    const paged = await list(owner.accessToken, { pageSize: 2, page: 2 });
    expect(paged.body.data.items).toHaveLength(1);
    expect(paged.body.data.meta).toEqual({
      page: 2,
      pageSize: 2,
      total: 3,
      pageCount: 2,
    });
  });

  it("soft-deletes: hidden from reads and writes, row and visits kept", async () => {
    const owner = await registerOwner("agr-delete");
    const target = await createTarget(owner.accessToken, "Pat");
    const id = await create(owner.accessToken, body(target));
    await consumeVisits(owner.companyId, target, id, 1);

    const del = () =>
      request(app)
        .delete(`/api/v1/agreements/${id}`)
        .set(bearer(owner.accessToken));
    expect((await del()).status).toBe(204);
    expect((await del()).status).toBe(404);
    expect((await get(owner.accessToken, id)).status).toBe(404);
    expect((await patch(owner.accessToken, id, { planName: "x" })).status).toBe(
      404,
    );
    const after = await list(owner.accessToken);
    expect(after.body.data.items).toEqual([]);
    expect(after.body.data.meta.total).toBe(0);

    const row = await prisma.serviceAgreement.findUniqueOrThrow({
      where: { id },
      include: { visits: true },
    });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.visits).toHaveLength(1);
  });
});
