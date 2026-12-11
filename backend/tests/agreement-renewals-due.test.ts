/**
 * Task 1.7 — Renewals-due list: GET /api/v1/agreements/renewals-due.
 *
 * Covers the role gate, the window and its boundaries, overdue agreements
 * (negative daysUntilRenewal, listed first), exclusions (status, soft delete,
 * archived customer, other company), `withinDays` validation, the company
 * timezone, and that rows carry the same shape and derived visit counts as
 * the agreements list.
 *
 * Dates are built relative to the company's local "today" at test time. The
 * only wall-clock dependence is a local-midnight rollover during one test.
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const createdCompanyIds: string[] = [];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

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

/** `YYYY-MM-DD` of the given IANA zone's current calendar date. */
function localToday(timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format();
}

/** Calendar-date arithmetic on `YYYY-MM-DD` strings (UTC, so no DST). */
function addDays(isoDate: string, days: number) {
  return new Date(Date.parse(isoDate) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string) {
  return (Date.parse(toIso) - Date.parse(fromIso)) / MS_PER_DAY;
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
  // Pinned so "today" below does not lean on the schema default.
  await prisma.company.update({
    where: { id: companyId },
    data: { timezone: "UTC" },
  });
  return { accessToken: res.body.data.accessToken as string, companyId };
}

async function inviteAndAccept(
  ownerAccessToken: string,
  role: "DISPATCHER" | "TECHNICIAN",
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix("ren")}@example.com`;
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

async function createCustomer(accessToken: string, firstName: string) {
  const res = await request(app)
    .post("/api/v1/customers")
    .set(bearer(accessToken))
    .send({ firstName, lastName: "Customer" });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

/** A customer with one address and one unit. */
async function createTarget(accessToken: string, firstName: string) {
  const customerId = await createCustomer(accessToken, firstName);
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

/** Creates an agreement whose term ends on `endDate`. Returns its id. */
async function createAgreement(
  token: string,
  customerId: string,
  endDate: string,
  overrides: Record<string, unknown> = {},
) {
  const res = await request(app)
    .post("/api/v1/agreements")
    .set(bearer(token))
    .send({
      customerId,
      planName: `Plan ending ${endDate}`,
      startDate: addDays(endDate, -365),
      endDate,
      visitsIncluded: 2,
      priceMinor: "19900",
      currency: "usd",
      billingCycle: "ANNUAL",
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

function setStatus(token: string, id: string, status: string) {
  return request(app)
    .patch(`/api/v1/agreements/${id}`)
    .set(bearer(token))
    .send({ status });
}

function renewalsDue(token: string, query: Record<string, unknown> = {}) {
  return request(app)
    .get("/api/v1/agreements/renewals-due")
    .query(query)
    .set(bearer(token));
}

function itemIds(res: { body: { data: { items: Array<{ id: string }> } } }) {
  return res.body.data.items.map((item) => item.id);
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

describe("renewals-due — roles", () => {
  it("returns 401 without a token, 403 to a TECHNICIAN, and 200 to OWNER and DISPATCHER", async () => {
    const owner = await registerOwner("ren-roles");
    const customerId = await createCustomer(owner.accessToken, "Pat");
    const id = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(localToday("UTC"), 5),
    );
    const dispatcher = await inviteAndAccept(owner.accessToken, "DISPATCHER");
    const technician = await inviteAndAccept(owner.accessToken, "TECHNICIAN");

    const anonymous = await request(app).get("/api/v1/agreements/renewals-due");
    expect(anonymous.status).toBe(401);

    const denied = await renewalsDue(technician);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("AUTH_FORBIDDEN");
    // The role gate runs before validation: no 422 hint to a technician.
    expect((await renewalsDue(technician, { withinDays: "abc" })).status).toBe(
      403,
    );

    for (const token of [owner.accessToken, dispatcher]) {
      const res = await renewalsDue(token);
      expect(res.status).toBe(200);
      expect(itemIds(res)).toEqual([id]);
    }
  });
});

describe("renewals-due — window, overdue and ordering", () => {
  it("includes the window and overdue agreements, excludes the rest, most overdue first", async () => {
    const owner = await registerOwner("ren-window");
    const customerId = await createCustomer(owner.accessToken, "Pat");
    const today = localToday("UTC");
    const make = (offset: number) =>
      createAgreement(owner.accessToken, customerId, addDays(today, offset));

    // Created out of order on purpose: ordering must come from endDate.
    const in31 = await make(31);
    const in200 = await make(200);
    const in30 = await make(30);
    const todayId = await make(0);
    const overdue1 = await make(-1);
    const overdue10 = await make(-10);
    // Same endDate: the earlier-created one comes first.
    const tieFirst = await make(5);
    const tieSecond = await make(5);

    const standard = await renewalsDue(owner.accessToken);
    expect(standard.status).toBe(200);
    // Default window is 30 days: day 30 is in, day 31 is out.
    expect(itemIds(standard)).toEqual([
      overdue10,
      overdue1,
      todayId,
      tieFirst,
      tieSecond,
      in30,
    ]);
    expect(
      standard.body.data.items.map(
        (item: { daysUntilRenewal: number }) => item.daysUntilRenewal,
      ),
    ).toEqual([-10, -1, 0, 5, 5, 30]);
    expect(standard.body.data.meta).toEqual({
      page: 1,
      pageSize: 20,
      total: 6,
      pageCount: 1,
    });

    expect(
      itemIds(await renewalsDue(owner.accessToken, { withinDays: 0 })),
    ).toEqual([overdue10, overdue1, todayId]);
    expect(
      itemIds(await renewalsDue(owner.accessToken, { withinDays: 31 })),
    ).toEqual([overdue10, overdue1, todayId, tieFirst, tieSecond, in30, in31]);
    expect(
      itemIds(await renewalsDue(owner.accessToken, { withinDays: 365 })),
    ).toEqual([
      overdue10,
      overdue1,
      todayId,
      tieFirst,
      tieSecond,
      in30,
      in31,
      in200,
    ]);

    // Pages follow the same order, and meta counts the whole result.
    const pageTwo = await renewalsDue(owner.accessToken, {
      pageSize: 2,
      page: 2,
    });
    expect(itemIds(pageTwo)).toEqual([todayId, tieFirst]);
    expect(pageTwo.body.data.meta).toEqual({
      page: 2,
      pageSize: 2,
      total: 6,
      pageCount: 3,
    });
    const pastEnd = await renewalsDue(owner.accessToken, {
      pageSize: 2,
      page: 4,
    });
    expect(pastEnd.body.data.items).toEqual([]);
    expect(pastEnd.body.data.meta.total).toBe(6);
  });

  it("only surfaces: an overdue ACTIVE agreement is not flipped to EXPIRED", async () => {
    const owner = await registerOwner("ren-noflip");
    const customerId = await createCustomer(owner.accessToken, "Pat");
    const id = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(localToday("UTC"), -40),
    );

    const res = await renewalsDue(owner.accessToken);
    expect(res.body.data.items[0]).toMatchObject({
      id,
      status: "ACTIVE",
      daysUntilRenewal: -40,
    });
    const row = await prisma.serviceAgreement.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe("ACTIVE");
  });
});

describe("renewals-due — exclusions", () => {
  it("excludes CANCELLED, EXPIRED, soft-deleted and archived-customer agreements", async () => {
    const owner = await registerOwner("ren-exclude");
    const active = await createCustomer(owner.accessToken, "Active");
    const archived = await createCustomer(owner.accessToken, "Archived");
    // All overdue, so only the exclusion rule can keep them out.
    const endDate = addDays(localToday("UTC"), -3);
    const keep = await createAgreement(owner.accessToken, active, endDate);
    const cancelled = await createAgreement(owner.accessToken, active, endDate);
    const expired = await createAgreement(owner.accessToken, active, endDate);
    const deleted = await createAgreement(owner.accessToken, active, endDate);
    const ofArchived = await createAgreement(
      owner.accessToken,
      archived,
      endDate,
    );

    expect(
      (await setStatus(owner.accessToken, cancelled, "CANCELLED")).status,
    ).toBe(200);
    expect(
      (await setStatus(owner.accessToken, expired, "EXPIRED")).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .delete(`/api/v1/agreements/${deleted}`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(204);
    const archive = await request(app)
      .delete(`/api/v1/customers/${archived}`)
      .set(bearer(owner.accessToken));
    expect(archive.status).toBeLessThan(300);

    const res = await renewalsDue(owner.accessToken);
    expect(itemIds(res)).toEqual([keep]);
    expect(res.body.data.meta.total).toBe(1);
    // The archived customer's agreement still exists; it is only hidden.
    const row = await prisma.serviceAgreement.findUniqueOrThrow({
      where: { id: ofArchived },
    });
    expect(row.status).toBe("ACTIVE");
    expect(row.deletedAt).toBeNull();
  });

  it("never returns or counts another company's agreements", async () => {
    const ownerA = await registerOwner("ren-tenant-a");
    const ownerB = await registerOwner("ren-tenant-b");
    const endDate = addDays(localToday("UTC"), -2);
    const forA = await createAgreement(
      ownerA.accessToken,
      await createCustomer(ownerA.accessToken, "Pat"),
      endDate,
    );
    const forB = await createAgreement(
      ownerB.accessToken,
      await createCustomer(ownerB.accessToken, "Sam"),
      endDate,
    );

    const resA = await renewalsDue(ownerA.accessToken);
    expect(itemIds(resA)).toEqual([forA]);
    expect(resA.body.data.meta.total).toBe(1);
    const resB = await renewalsDue(ownerB.accessToken);
    expect(itemIds(resB)).toEqual([forB]);
    expect(resB.body.data.meta.total).toBe(1);
  });
});

describe("renewals-due — withinDays validation", () => {
  it("defaults to 30 when omitted and accepts the bounds 0 and 365", async () => {
    const owner = await registerOwner("ren-bounds");
    const customerId = await createCustomer(owner.accessToken, "Pat");
    const today = localToday("UTC");
    const in30 = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(today, 30),
    );
    const in31 = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(today, 31),
    );
    const in365 = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(today, 365),
    );
    const in366 = await createAgreement(
      owner.accessToken,
      customerId,
      addDays(today, 366),
    );

    expect(itemIds(await renewalsDue(owner.accessToken))).toEqual([in30]);
    const zero = await renewalsDue(owner.accessToken, { withinDays: 0 });
    expect(zero.status).toBe(200);
    expect(itemIds(zero)).toEqual([]);
    const max = await renewalsDue(owner.accessToken, { withinDays: 365 });
    expect(max.status).toBe(200);
    expect(itemIds(max)).toEqual([in30, in31, in365]);
    expect(itemIds(max)).not.toContain(in366);
  });

  it("rejects out-of-range, non-integer and malformed values with 422", async () => {
    const owner = await registerOwner("ren-invalid");
    const invalid = [
      "366",
      "-1",
      "1.5",
      "abc",
      "",
      " ",
      "1e2",
      "0x10",
      "+5",
      "1000",
      "30abc",
    ];
    for (const withinDays of invalid) {
      const res = await renewalsDue(owner.accessToken, { withinDays });
      expect(res.status, `withinDays=${JSON.stringify(withinDays)}`).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    // A repeated key arrives as an array, which is not a number either.
    const repeated = await request(app)
      .get("/api/v1/agreements/renewals-due?withinDays=1&withinDays=2")
      .set(bearer(owner.accessToken));
    expect(repeated.status).toBe(422);

    // Paging is validated the same way as the agreements list.
    expect((await renewalsDue(owner.accessToken, { page: 0 })).status).toBe(
      422,
    );
    expect(
      (await renewalsDue(owner.accessToken, { pageSize: 101 })).status,
    ).toBe(422);
  });
});

describe("renewals-due — row shape and timezone", () => {
  it("returns the agreements-list shape plus daysUntilRenewal, with derived visit counts", async () => {
    const owner = await registerOwner("ren-shape");
    const target = await createTarget(owner.accessToken, "Pat");
    const id = await createAgreement(
      owner.accessToken,
      target.customerId,
      addDays(localToday("UTC"), -4),
      {
        equipmentId: target.equipmentId,
        autoRenew: true,
        notes: "Gate code 1",
      },
    );
    await consumeVisits(owner.companyId, target, id, 3);

    const res = await renewalsDue(owner.accessToken);
    expect(res.status).toBe(200);
    const [item] = res.body.data.items;
    expect(item).toMatchObject({
      id,
      customerName: "Pat Customer",
      priceMinor: "19900",
      currency: "USD",
      autoRenew: true,
      equipmentMake: "Carrier",
      equipmentModel: "24ACC636",
      visitsIncluded: 2,
      visitsUsed: 3,
      // Over-consumption stays visible as a negative count.
      visitsRemaining: -1,
      daysUntilRenewal: -4,
    });
    expect(Number.isInteger(item.daysUntilRenewal)).toBe(true);

    // Same fields as the agreements list, nothing more than the new one.
    const listed = await request(app)
      .get("/api/v1/agreements")
      .set(bearer(owner.accessToken));
    const { daysUntilRenewal, ...rest } = item;
    expect(daysUntilRenewal).toBe(-4);
    expect(rest).toEqual(listed.body.data.items[0]);
    // Tenant columns are never selected.
    expect(item).not.toHaveProperty("companyId");
    expect(item).not.toHaveProperty("deletedAt");
  });

  it("measures today in the company's timezone", async () => {
    const owner = await registerOwner("ren-timezone");
    const customerId = await createCustomer(owner.accessToken, "Pat");
    // The two zones are 25 hours apart, so their local dates always differ
    // and a UTC-based "today" cannot satisfy both expectations.
    const endDate = localToday("Pacific/Kiritimati");
    await createAgreement(owner.accessToken, customerId, endDate);

    for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await prisma.company.update({
        where: { id: owner.companyId },
        data: { timezone },
      });
      const res = await renewalsDue(owner.accessToken, { withinDays: 5 });
      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0].daysUntilRenewal).toBe(
        daysBetween(localToday(timezone), endDate),
      );
    }
  });
});
