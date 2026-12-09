/**
 * Task 1.2 — Equipment CRUD API.
 *
 * Covers role gates, tenant isolation (404, never 403/data), the
 * customer/address integrity rule the database FKs cannot express,
 * nameplatePhotoKey validation and soft delete.
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

afterAll(async () => {
  // Equipment -> customer/address links are ON DELETE RESTRICT. Remove our
  // rows so other suites' company clean-up is never blocked by them.
  await prisma.equipment.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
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
  label: string,
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix(label)}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set("Authorization", `Bearer ${ownerAccessToken}`)
    .send({ email, firstName: label, lastName: "User", role });
  expect(invite.status).toBe(201);

  const accept = await request(app)
    .post("/api/v1/auth/accept-invitation")
    .send({
      token: invite.body.data.invitationToken,
      email,
      password: "TestPassword123!",
    });
  expect(accept.status).toBe(200);
  return { accessToken: accept.body.data.accessToken as string };
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function createCustomerWithAddress(
  accessToken: string,
  firstName: string,
  label = "Home",
) {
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
      label,
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  return { customerId, serviceAddressId: address.body.data.id as string };
}

function unit(
  target: { customerId: string; serviceAddressId: string },
  overrides: Record<string, unknown> = {},
) {
  return {
    ...target,
    type: "AC",
    make: "Carrier",
    model: "24ACC636",
    ...overrides,
  };
}

async function createUnit(
  accessToken: string,
  body: Record<string, unknown>,
): Promise<string> {
  const res = await request(app)
    .post("/api/v1/equipment")
    .set(bearer(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

describe("equipment API — authentication and roles", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const list = await request(app).get("/api/v1/equipment");
    expect(list.status).toBe(401);
    expect(list.body.error.code).toBe("AUTH_SESSION_EXPIRED");

    const create = await request(app).post("/api/v1/equipment").send({});
    expect(create.status).toBe(401);
  });

  it("lets an OWNER create equipment and returns a clean response", async () => {
    const owner = await registerOwner("eq-owner");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");

    const res = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(owner.accessToken))
      .send(
        unit(target, {
          type: "  AC  ",
          serialNumber: "SN-1001",
          installDate: "2019-06-15",
          nameplatePhotoKey: "equipment/nameplates/abc.jpg",
          notes: "Rooftop unit",
        }),
      );

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      ...target,
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
      serialNumber: "SN-1001",
      installDate: "2019-06-15",
      nameplatePhotoKey: "equipment/nameplates/abc.jpg",
      notes: "Rooftop unit",
    });
    expect(res.body.data).not.toHaveProperty("companyId");
    expect(res.body.data).not.toHaveProperty("deletedAt");
  });

  it("lets a DISPATCHER create equipment", async () => {
    const owner = await registerOwner("eq-dispatcher");
    const dispatcher = await inviteAndAccept(
      owner.accessToken,
      "DISPATCHER",
      "Dana",
    );
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");

    const res = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(dispatcher.accessToken))
      .send(unit(target));

    expect(res.status).toBe(201);
  });

  it("forbids a TECHNICIAN from writing but lets them read", async () => {
    const owner = await registerOwner("eq-tech");
    const tech = await inviteAndAccept(owner.accessToken, "TECHNICIAN", "Tia");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");
    const equipmentId = await createUnit(owner.accessToken, unit(target));

    const create = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(tech.accessToken))
      .send(unit(target));
    expect(create.status).toBe(403);
    expect(create.body.error.code).toBe("AUTH_FORBIDDEN");

    const patch = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(tech.accessToken))
      .send({ notes: "tech edit" });
    expect(patch.status).toBe(403);

    const del = await request(app)
      .delete(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(tech.accessToken));
    expect(del.status).toBe(403);

    // Nothing was created, changed or deleted by the forbidden calls.
    const ownerList = await request(app)
      .get("/api/v1/equipment")
      .set(bearer(owner.accessToken));
    expect(ownerList.body.data.meta.total).toBe(1);
    expect(ownerList.body.data.items[0].notes).toBeNull();

    const read = await request(app)
      .get(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(tech.accessToken));
    expect(read.status).toBe(200);
    const list = await request(app)
      .get("/api/v1/equipment")
      .set(bearer(tech.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.data.meta.total).toBe(1);
  });
});

describe("equipment API — tenant isolation", () => {
  it("returns 404 for another company's unit on read, update and delete", async () => {
    const ownerA = await registerOwner("eq-tenant-a");
    const ownerB = await registerOwner("eq-tenant-b");
    const targetA = await createCustomerWithAddress(ownerA.accessToken, "Ann");
    const equipmentId = await createUnit(ownerA.accessToken, unit(targetA));

    const get = await request(app)
      .get(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(ownerB.accessToken));
    expect(get.status).toBe(404);
    expect(get.body.error.code).toBe("RESOURCE_NOT_FOUND");
    expect(get.body).not.toHaveProperty("data");

    const patch = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(ownerB.accessToken))
      .send({ notes: "hijack" });
    expect(patch.status).toBe(404);

    const del = await request(app)
      .delete(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(ownerB.accessToken));
    expect(del.status).toBe(404);

    const listB = await request(app)
      .get("/api/v1/equipment")
      .set(bearer(ownerB.accessToken));
    expect(listB.body.data.items).toEqual([]);

    // Company A's unit is untouched.
    const stillThere = await request(app)
      .get(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(ownerA.accessToken));
    expect(stillThere.status).toBe(200);
    expect(stillThere.body.data.notes).toBeNull();
  });

  it("rejects another company's customer or address with 422 and never creates a row", async () => {
    const ownerA = await registerOwner("eq-xref-a");
    const ownerB = await registerOwner("eq-xref-b");
    const targetA = await createCustomerWithAddress(ownerA.accessToken, "Ann");
    const targetB = await createCustomerWithAddress(ownerB.accessToken, "Bob");

    const foreignCustomer = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(ownerA.accessToken))
      .send(unit({ ...targetA, customerId: targetB.customerId }));
    expect(foreignCustomer.status).toBe(422);
    expect(foreignCustomer.body.error.code).toBe("EQUIPMENT_INVALID_CUSTOMER");

    const foreignAddress = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(ownerA.accessToken))
      .send(unit({ ...targetA, serviceAddressId: targetB.serviceAddressId }));
    expect(foreignAddress.status).toBe(422);
    expect(foreignAddress.body.error.code).toBe("EQUIPMENT_INVALID_ADDRESS");

    expect(
      await prisma.equipment.count({
        where: {
          companyId: { in: [ownerA.companyId, ownerB.companyId] },
        },
      }),
    ).toBe(0);
  });
});

describe("equipment API — customer/address integrity", () => {
  it("rejects an address that belongs to another customer in the same company (create and update)", async () => {
    const owner = await registerOwner("eq-mismatch");
    const first = await createCustomerWithAddress(owner.accessToken, "First");
    const second = await createCustomerWithAddress(owner.accessToken, "Second");

    const create = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(owner.accessToken))
      .send(unit({ ...first, serviceAddressId: second.serviceAddressId }));
    expect(create.status).toBe(422);
    expect(create.body.error.code).toBe("EQUIPMENT_ADDRESS_CUSTOMER_MISMATCH");

    const equipmentId = await createUnit(owner.accessToken, unit(first));

    // Moving the unit to the other customer's address without moving the
    // customer would break the pairing.
    const mismatchedPatch = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken))
      .send({ serviceAddressId: second.serviceAddressId });
    expect(mismatchedPatch.status).toBe(422);
    expect(mismatchedPatch.body.error.code).toBe(
      "EQUIPMENT_ADDRESS_CUSTOMER_MISMATCH",
    );

    const stored = await request(app)
      .get(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken));
    expect(stored.body.data.serviceAddressId).toBe(first.serviceAddressId);

    // Moving both together is a valid pair.
    const validMove = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken))
      .send(second);
    expect(validMove.status).toBe(200);
    expect(validMove.body.data).toMatchObject(second);
  });
});

describe("equipment API — validation", () => {
  it("rejects a nameplatePhotoKey that is a URL", async () => {
    const owner = await registerOwner("eq-key");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");

    for (const key of [
      "https://example.com/nameplate.jpg",
      "http://example.com/nameplate.jpg",
      "HTTPS://example.com/nameplate.jpg",
    ]) {
      const res = await request(app)
        .post("/api/v1/equipment")
        .set(bearer(owner.accessToken))
        .send(unit(target, { nameplatePhotoKey: key }));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }

    const patchTarget = await createUnit(owner.accessToken, unit(target));
    const patch = await request(app)
      .patch(`/api/v1/equipment/${patchTarget}`)
      .set(bearer(owner.accessToken))
      .send({ nameplatePhotoKey: "https://example.com/x.jpg" });
    expect(patch.status).toBe(422);

    const ok = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(owner.accessToken))
      .send(unit(target, { nameplatePhotoKey: "equipment/abc/nameplate.jpg" }));
    expect(ok.status).toBe(201);
  });

  it("rejects missing, blank, oversized and malformed fields with 422", async () => {
    const owner = await registerOwner("eq-validation");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");

    const bad: Array<Record<string, unknown>> = [
      { ...target, type: "AC", model: "X" }, // make missing
      unit(target, { make: "   " }),
      unit(target, { model: "m".repeat(81) }),
      unit(target, { installDate: "2019-02-31" }),
      unit(target, { installDate: "not-a-date" }),
      unit(target, { notes: "n".repeat(2001) }),
      unit(target, { customerId: "not-a-uuid" }),
    ];
    for (const body of bad) {
      const res = await request(app)
        .post("/api/v1/equipment")
        .set(bearer(owner.accessToken))
        .send(body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }

    const badId = await request(app)
      .get("/api/v1/equipment/not-a-uuid")
      .set(bearer(owner.accessToken));
    expect(badId.status).toBe(422);
  });

  it("ignores a client-supplied companyId", async () => {
    const owner = await registerOwner("eq-company-ignored");
    const other = await registerOwner("eq-company-other");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");

    const id = await createUnit(
      owner.accessToken,
      unit(target, { companyId: other.companyId }),
    );

    const row = await prisma.equipment.findUniqueOrThrow({ where: { id } });
    expect(row.companyId).toBe(owner.companyId);
  });
});

describe("equipment API — customer name and address label", () => {
  it("returns each unit's own customerName and serviceAddressLabel on list and get", async () => {
    const owner = await registerOwner("eq-labels");
    const ann = await createCustomerWithAddress(owner.accessToken, "Ann");
    const bo = await createCustomerWithAddress(
      owner.accessToken,
      "Bo",
      "Lake cabin",
    );
    const annUnit = await createUnit(owner.accessToken, unit(ann));
    const boUnit = await createUnit(owner.accessToken, unit(bo));

    const list = await request(app)
      .get("/api/v1/equipment")
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    const byId = new Map(
      list.body.data.items.map((item: { id: string }) => [item.id, item]),
    );
    expect(byId.get(annUnit)).toMatchObject({
      customerName: "Ann Customer",
      serviceAddressLabel: "Home",
    });
    expect(byId.get(boUnit)).toMatchObject({
      customerName: "Bo Customer",
      serviceAddressLabel: "Lake cabin",
    });

    const single = await request(app)
      .get(`/api/v1/equipment/${boUnit}`)
      .set(bearer(owner.accessToken));
    expect(single.body.data).toMatchObject({
      customerName: "Bo Customer",
      serviceAddressLabel: "Lake cabin",
    });
    // The joined rows are flattened, never passed through.
    expect(single.body.data).not.toHaveProperty("customer");
    expect(single.body.data).not.toHaveProperty("serviceAddress");
  });

  it("omits customerName for a TECHNICIAN on list and get, keeping the label", async () => {
    const owner = await registerOwner("eq-labels-tech");
    const dispatcher = await inviteAndAccept(
      owner.accessToken,
      "DISPATCHER",
      "Dana",
    );
    const tech = await inviteAndAccept(owner.accessToken, "TECHNICIAN", "Tia");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");
    const equipmentId = await createUnit(owner.accessToken, unit(target));

    const read = async (accessToken: string) => {
      const list = await request(app)
        .get("/api/v1/equipment")
        .set(bearer(accessToken));
      const single = await request(app)
        .get(`/api/v1/equipment/${equipmentId}`)
        .set(bearer(accessToken));
      expect(list.status).toBe(200);
      expect(single.status).toBe(200);
      expect(list.body.data.items).toHaveLength(1);
      return [list.body.data.items[0], single.body.data];
    };

    for (const body of await read(tech.accessToken)) {
      expect(body).not.toHaveProperty("customerName");
      expect(body.serviceAddressLabel).toBe("Home");
    }
    for (const token of [owner.accessToken, dispatcher.accessToken]) {
      for (const body of await read(token)) {
        expect(body.customerName).toBe("Pat Customer");
      }
    }
  });

  it("never exposes another company's customer name or address label", async () => {
    const ownerA = await registerOwner("eq-labels-a");
    const ownerB = await registerOwner("eq-labels-b");
    const targetA = await createCustomerWithAddress(
      ownerA.accessToken,
      "Secret",
      "Private villa",
    );
    const targetB = await createCustomerWithAddress(ownerB.accessToken, "Bob");
    const unitA = await createUnit(ownerA.accessToken, unit(targetA));
    await createUnit(ownerB.accessToken, unit(targetB));

    const list = await request(app)
      .get("/api/v1/equipment")
      .set(bearer(ownerB.accessToken));
    const get = await request(app)
      .get(`/api/v1/equipment/${unitA}`)
      .set(bearer(ownerB.accessToken));

    expect(list.body.data.items).toHaveLength(1);
    expect(get.status).toBe(404);
    for (const body of [list.body, get.body]) {
      expect(JSON.stringify(body)).not.toContain("Secret");
      expect(JSON.stringify(body)).not.toContain("Private villa");
    }
  });
});

describe("equipment API — list, update and soft delete", () => {
  it("filters the list by customer, address and search, with pagination meta", async () => {
    const owner = await registerOwner("eq-list");
    const first = await createCustomerWithAddress(owner.accessToken, "First");
    const second = await createCustomerWithAddress(owner.accessToken, "Second");

    const firstAc = await createUnit(owner.accessToken, unit(first));
    const firstFurnace = await createUnit(
      owner.accessToken,
      unit(first, {
        type: "Furnace",
        make: "Trane",
        model: "S9V2",
        serialNumber: "ZX-9000",
      }),
    );
    const secondAc = await createUnit(owner.accessToken, unit(second));

    const byCustomer = await request(app)
      .get("/api/v1/equipment")
      .query({ customerId: first.customerId })
      .set(bearer(owner.accessToken));
    expect(byCustomer.status).toBe(200);
    expect(
      byCustomer.body.data.items.map((item: { id: string }) => item.id).sort(),
    ).toEqual([firstAc, firstFurnace].sort());
    expect(byCustomer.body.data.meta).toMatchObject({
      page: 1,
      pageSize: 20,
      total: 2,
      pageCount: 1,
    });

    const byAddress = await request(app)
      .get("/api/v1/equipment")
      .query({ serviceAddressId: second.serviceAddressId })
      .set(bearer(owner.accessToken));
    expect(
      byAddress.body.data.items.map((item: { id: string }) => item.id),
    ).toEqual([secondAc]);

    for (const term of ["trane", "s9v2", "zx-9000", "furnace"]) {
      const bySearch = await request(app)
        .get("/api/v1/equipment")
        .query({ search: term })
        .set(bearer(owner.accessToken));
      expect(
        bySearch.body.data.items.map((item: { id: string }) => item.id),
      ).toEqual([firstFurnace]);
    }

    const paged = await request(app)
      .get("/api/v1/equipment")
      .query({ pageSize: 2, page: 2 })
      .set(bearer(owner.accessToken));
    expect(paged.body.data.items).toHaveLength(1);
    expect(paged.body.data.meta).toMatchObject({
      page: 2,
      pageSize: 2,
      total: 3,
      pageCount: 2,
    });

    const badFilter = await request(app)
      .get("/api/v1/equipment")
      .query({ customerId: "nope" })
      .set(bearer(owner.accessToken));
    expect(badFilter.status).toBe(422);
  });

  it("lets an OWNER update a field and leaves the others unchanged", async () => {
    const owner = await registerOwner("eq-update");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");
    const equipmentId = await createUnit(
      owner.accessToken,
      unit(target, { serialNumber: "SN-1" }),
    );

    const res = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken))
      .send({ model: "  NEW-MODEL  ", installDate: "2021-03-01" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: equipmentId,
      model: "NEW-MODEL",
      installDate: "2021-03-01",
      make: "Carrier",
      serialNumber: "SN-1",
    });

    const empty = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken))
      .send({});
    expect(empty.status).toBe(422);
  });

  it("soft-deletes: the unit disappears from reads but the row is kept", async () => {
    const owner = await registerOwner("eq-delete");
    const target = await createCustomerWithAddress(owner.accessToken, "Pat");
    const equipmentId = await createUnit(owner.accessToken, unit(target));
    const keptId = await createUnit(owner.accessToken, unit(target));

    const del = await request(app)
      .delete(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken));
    expect(del.status).toBe(204);

    const get = await request(app)
      .get(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken));
    expect(get.status).toBe(404);

    const list = await request(app)
      .get("/api/v1/equipment")
      .query({ customerId: target.customerId })
      .set(bearer(owner.accessToken));
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual(
      [keptId],
    );
    expect(list.body.data.meta.total).toBe(1);

    const patch = await request(app)
      .patch(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken))
      .send({ notes: "edit after delete" });
    expect(patch.status).toBe(404);

    const deleteAgain = await request(app)
      .delete(`/api/v1/equipment/${equipmentId}`)
      .set(bearer(owner.accessToken));
    expect(deleteAgain.status).toBe(404);

    // Soft delete only: the row still exists with deletedAt set, unedited.
    const row = await prisma.equipment.findUniqueOrThrow({
      where: { id: equipmentId },
    });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.notes).toBeNull();
  });
});
