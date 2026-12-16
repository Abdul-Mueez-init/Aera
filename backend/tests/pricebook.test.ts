/**
 * Task 1.15a — Pricebook API and starter seed.
 */
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import { seedStarterPricebook } from "../src/modules/pricebook/pricebook.service.js";

vi.mock("../src/modules/companies/osm-geo.service.js", () => ({
  reverseGeocode: vi.fn(() => Promise.resolve("123 Test St")),
  discoverNeighborhoods: vi.fn(() => Promise.resolve([])),
  locateCustomArea: vi.fn(() =>
    Promise.resolve({ latitude: 40.7128, longitude: -74.006 }),
  ),
  forwardGeocode: vi.fn(() => Promise.resolve([])),
}));

const app = buildApp();
const STARTER_COUNT = 15;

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
  return {
    token: res.body.data.accessToken as string,
    companyId: res.body.data.company.id as string,
  };
}

async function addMember(
  ownerToken: string,
  role: "DISPATCHER" | "TECHNICIAN",
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix("pb")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerToken))
    .send({ email, firstName: "Team", lastName: "Member", role });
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

function completeOnboarding(token: string, defaultCurrency = "USD") {
  return request(app)
    .post("/api/v1/companies/current/onboarding/complete")
    .set(bearer(token))
    .send({
      business: { name: "HVAC Co", phone: "+15551234567", defaultCurrency },
      area: {
        latitude: 40.7128,
        longitude: -74.006,
        radiusKm: 15,
        zonePlaceIds: [],
        customZones: ["Manhattan"],
      },
      services: {
        services: [
          {
            serviceKey: "ac_repair",
            name: "AC Repair",
            iconKey: "air_conditioning",
            isCustom: false,
          },
        ],
      },
    });
}

/** An owner whose company finished onboarding before the pricebook existed. */
async function existingCompany(label: string, defaultCurrency = "USD") {
  const owner = await registerOwner(label);
  await prisma.company.update({
    where: { id: owner.companyId },
    data: { onboardingCompletedAt: new Date(), defaultCurrency },
  });
  return owner;
}

interface Item {
  id: string;
  name: string;
  unitPriceMinor: string;
  currency: string;
  isActive: boolean;
  sortOrder: number;
}

async function list(token: string): Promise<Item[]> {
  const res = await request(app).get("/api/v1/pricebook").set(bearer(token));
  expect(res.status).toBe(200);
  return res.body.data.items as Item[];
}

function create(token: string, body: Record<string, unknown>) {
  return request(app).post("/api/v1/pricebook").set(bearer(token)).send(body);
}

function patch(token: string, id: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`/api/v1/pricebook/${id}`)
    .set(bearer(token))
    .send(body);
}

function remove(token: string, id: string) {
  return request(app).delete(`/api/v1/pricebook/${id}`).set(bearer(token));
}

const countRows = (companyId: string) =>
  prisma.pricebookItem.count({ where: { companyId } });

const reseed = (companyId: string) =>
  prisma.$transaction((tx) => seedStarterPricebook(tx, companyId));

describe("pricebook starter seed", () => {
  it("adds the starter items during onboarding, before any read", async () => {
    const owner = await registerOwner("pb-onboard");
    expect((await completeOnboarding(owner.token)).status).toBe(201);
    expect(await countRows(owner.companyId)).toBe(STARTER_COUNT);

    const items = await list(owner.token);
    expect(items).toHaveLength(STARTER_COUNT);
    expect(items[0]).toMatchObject({
      name: "Diagnostic visit",
      unitPriceMinor: "8900",
      currency: "USD",
    });
  });

  it("keeps edits and deletions when the seed or onboarding runs again", async () => {
    const owner = await registerOwner("pb-reseed");
    expect((await completeOnboarding(owner.token)).status).toBe(201);
    const [first, second] = await list(owner.token);
    const edit = { name: "Service call", unitPriceMinor: "12000" };
    expect((await patch(owner.token, first.id, edit)).status).toBe(200);
    expect((await remove(owner.token, second.id)).status).toBe(204);

    await reseed(owner.companyId);
    expect((await completeOnboarding(owner.token)).status).toBe(409);

    const items = await list(owner.token);
    expect(items).toHaveLength(STARTER_COUNT - 1);
    expect(items.find((item) => item.id === first.id)).toMatchObject(edit);
    expect(await countRows(owner.companyId)).toBe(STARTER_COUNT);
  });

  it("does not bring items back after the owner deletes them all", async () => {
    const owner = await existingCompany("pb-empty");
    await list(owner.token);
    await prisma.pricebookItem.updateMany({
      where: { companyId: owner.companyId },
      data: { deletedAt: new Date() },
    });
    expect(await list(owner.token)).toEqual([]);
    expect(await countRows(owner.companyId)).toBe(STARTER_COUNT);
  });

  it("seeds an existing company once under concurrent first reads", async () => {
    const owner = await existingCompany("pb-concurrent");
    await Promise.all([1, 2, 3, 4, 5].map(() => list(owner.token)));
    expect(await countRows(owner.companyId)).toBe(STARTER_COUNT);
  });

  // Onboarding can currently succeed twice when double-submitted; the
  // pricebook must not be seeded twice when it does.
  it("seeds once when onboarding is double-submitted", async () => {
    const owner = await registerOwner("pb-double-submit");
    await Promise.all([
      completeOnboarding(owner.token),
      completeOnboarding(owner.token),
    ]);
    expect(await countRows(owner.companyId)).toBe(STARTER_COUNT);
  });

  it("waits for onboarding before seeding", async () => {
    const owner = await registerOwner("pb-not-onboarded");
    expect(await list(owner.token)).toEqual([]);
    expect((await completeOnboarding(owner.token)).status).toBe(201);
    expect(await list(owner.token)).toHaveLength(STARTER_COUNT);
  });

  it("does not put US prices into a non-USD company", async () => {
    const owner = await registerOwner("pb-pkr");
    expect((await completeOnboarding(owner.token, "PKR")).status).toBe(201);
    expect(await list(owner.token)).toEqual([]);
    expect(await countRows(owner.companyId)).toBe(0);
  });
});

describe("pricebook CRUD", () => {
  it("creates, updates and soft-deletes an item", async () => {
    const owner = await registerOwner("pb-crud");
    const created = await create(owner.token, {
      name: "  UV light  ",
      description: "Duct mounted",
      unitPriceMinor: "45000",
      category: "Parts",
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      name: "UV light",
      description: "Duct mounted",
      unitPriceMinor: "45000",
      currency: "USD",
      isActive: true,
      sortOrder: 10,
    });
    expect(created.body.data).not.toHaveProperty("companyId");
    expect(created.body.data).not.toHaveProperty("deletedAt");
    const id = created.body.data.id as string;

    const updated = await patch(owner.token, id, {
      unitPriceMinor: "0",
      description: null,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      name: "UV light",
      unitPriceMinor: "0",
      description: null,
      category: "Parts",
    });

    expect((await remove(owner.token, id)).status).toBe(204);
    expect(await list(owner.token)).toEqual([]);
    expect((await patch(owner.token, id, { name: "x" })).status).toBe(404);
    expect((await remove(owner.token, id)).status).toBe(404);
    expect(await countRows(owner.companyId)).toBe(1);
  });

  it("lists active items first, then by sortOrder", async () => {
    const owner = await registerOwner("pb-order");
    const base = { unitPriceMinor: "100" };
    await create(owner.token, {
      ...base,
      name: "off",
      sortOrder: 1,
      isActive: false,
    });
    await create(owner.token, { ...base, name: "later", sortOrder: 20 });
    await create(owner.token, { ...base, name: "sooner", sortOrder: 10 });

    const names = (await list(owner.token)).map((item) => item.name);
    expect(names).toEqual(["sooner", "later", "off"]);
  });

  it("rejects invalid input with 422 and writes nothing", async () => {
    const owner = await registerOwner("pb-invalid");
    const valid = { name: "Item", unitPriceMinor: "100" };
    const invalid: Record<string, unknown>[] = [
      { unitPriceMinor: "100" },
      { ...valid, name: "   " },
      { name: "Item" },
      { ...valid, unitPriceMinor: 100 },
      { ...valid, unitPriceMinor: "-1" },
      { ...valid, unitPriceMinor: "1.5" },
      { ...valid, unitPriceMinor: "100000001" },
      { ...valid, sortOrder: -1 },
      { ...valid, currency: "PKR" },
    ];
    for (const body of invalid) {
      const res = await create(owner.token, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect(await countRows(owner.companyId)).toBe(0);

    expect(
      (await create(owner.token, { ...valid, unitPriceMinor: "100000000" }))
        .status,
    ).toBe(201);
    expect((await patch(owner.token, "not-a-uuid", valid)).status).toBe(422);
    const [item] = await list(owner.token);
    expect((await patch(owner.token, item.id, {})).status).toBe(422);
  });
});

describe("pricebook access", () => {
  it("rejects unauthenticated requests", async () => {
    const res = await request(app).get("/api/v1/pricebook");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_SESSION_EXPIRED");
  });

  it("lets a dispatcher read only, and a technician do nothing", async () => {
    const owner = await existingCompany("pb-roles");
    const dispatcher = await addMember(owner.token, "DISPATCHER");
    const technician = await addMember(owner.token, "TECHNICIAN");
    const [item] = await list(dispatcher);
    const body = { name: "Nope", unitPriceMinor: "1" };

    const denied = [
      await create(dispatcher, body),
      await patch(dispatcher, item.id, body),
      await remove(dispatcher, item.id),
      await request(app).get("/api/v1/pricebook").set(bearer(technician)),
      await create(technician, body),
      await patch(technician, item.id, body),
      await remove(technician, item.id),
    ];
    for (const res of denied) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("AUTH_FORBIDDEN");
    }
    expect((await list(owner.token))[0]).toEqual(item);
  });

  it("hides another company's items behind 404", async () => {
    const owner = await existingCompany("pb-tenant-a");
    const other = await registerOwner("pb-tenant-b");
    const [item] = await list(owner.token);

    const update = await patch(other.token, item.id, { name: "Hijacked" });
    const del = await remove(other.token, item.id);
    for (const res of [update, del]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("RESOURCE_NOT_FOUND");
    }
    expect(await list(other.token)).toEqual([]);
    expect((await list(owner.token))[0]).toEqual(item);
  });
});
