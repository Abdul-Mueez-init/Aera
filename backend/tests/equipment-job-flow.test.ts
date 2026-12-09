/**
 * Task 1.3 — job-scoped equipment (field flow) and PATCH clearing.
 *
 * Covers: GET/POST /api/v1/jobs/:jobId/equipment role and assignment gates
 * (an unassigned or foreign technician gets 404, never data), customer and
 * address taken from the job (a tampered body is rejected), the nameplate
 * photo key must be a photo confirmed on THIS job, the created unit shows up
 * in both the job list and the office list, and PATCH /api/v1/equipment/:id
 * accepting explicit null to clear the four optional columns.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  label: string,
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix(label)}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerAccessToken))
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

  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return {
    accessToken: accept.body.data.accessToken as string,
    userId: user.id,
  };
}

async function createCustomerWithAddress(
  accessToken: string,
  firstName: string,
) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(accessToken))
    .send({ firstName, lastName: "Customer" });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;

  const serviceAddressId = await addAddress(accessToken, customerId, "Home");
  return { customerId, serviceAddressId };
}

async function addAddress(
  accessToken: string,
  customerId: string,
  label: string,
) {
  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(accessToken))
    .send({ label, line1: "1 Main St", city: "Austin", countryCode: "US" });
  expect(address.status).toBe(201);
  return address.body.data.id as string;
}

async function createJob(
  ownerAccessToken: string,
  target: { customerId: string; serviceAddressId: string },
  technicianId?: string,
) {
  const res = await request(app)
    .post("/api/v1/jobs")
    .set(bearer(ownerAccessToken))
    .send({
      ...target,
      serviceType: "AC repair",
      problemDescription: "No cooling",
    });
  expect(res.status).toBe(201);
  const jobId = res.body.data.id as string;
  if (technicianId) {
    await prisma.job.update({
      where: { id: jobId },
      data: { assignedTechnicianId: technicianId },
    });
  }
  return jobId;
}

async function addJobPhoto(
  companyId: string,
  jobId: string,
  uploadedBy: string,
) {
  const objectKey = `companies/${companyId}/jobs/${jobId}/${randomUUID()}.jpg`;
  await prisma.jobPhoto.create({
    data: {
      companyId,
      jobId,
      uploadedBy,
      objectKey,
      mimeType: "image/jpeg",
      sizeBytes: BigInt(1234),
      kind: "OTHER",
    },
  });
  return objectKey;
}

const unitBody = { type: "AC", make: "Carrier", model: "24ACC636" };

function postJobUnit(
  token: string,
  jobId: string,
  body: Record<string, unknown> = unitBody,
) {
  return request(app)
    .post(`/api/v1/jobs/${jobId}/equipment`)
    .set(bearer(token))
    .send(body);
}

function getJobUnits(token: string, jobId: string) {
  return request(app).get(`/api/v1/jobs/${jobId}/equipment`).set(bearer(token));
}

describe("job equipment — field flow", () => {
  let ownerA: Awaited<ReturnType<typeof registerOwner>>;
  let dispatcherA: Awaited<ReturnType<typeof inviteAndAccept>>;
  let techA: Awaited<ReturnType<typeof inviteAndAccept>>;
  let otherTechA: Awaited<ReturnType<typeof inviteAndAccept>>;
  let ownerB: Awaited<ReturnType<typeof registerOwner>>;
  let techB: Awaited<ReturnType<typeof inviteAndAccept>>;
  let target: { customerId: string; serviceAddressId: string };
  let jobId: string;

  beforeAll(async () => {
    ownerA = await registerOwner("job-eq-a");
    dispatcherA = await inviteAndAccept(
      ownerA.accessToken,
      "DISPATCHER",
      "dispatchera",
    );
    techA = await inviteAndAccept(ownerA.accessToken, "TECHNICIAN", "techa");
    otherTechA = await inviteAndAccept(
      ownerA.accessToken,
      "TECHNICIAN",
      "othertecha",
    );
    ownerB = await registerOwner("job-eq-b");
    techB = await inviteAndAccept(ownerB.accessToken, "TECHNICIAN", "techb");

    target = await createCustomerWithAddress(ownerA.accessToken, "Pat");
    jobId = await createJob(ownerA.accessToken, target, techA.userId);
  });

  it("requires authentication", async () => {
    const list = await request(app).get(`/api/v1/jobs/${jobId}/equipment`);
    expect(list.status).toBe(401);
    const create = await request(app)
      .post(`/api/v1/jobs/${jobId}/equipment`)
      .send(unitBody);
    expect(create.status).toBe(401);
  });

  it("lets the assigned technician create a unit; customer and address come from the job", async () => {
    const res = await postJobUnit(techA.accessToken, jobId, {
      ...unitBody,
      serialNumber: "SN-100",
      notes: "Rooftop unit",
    });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      customerId: target.customerId,
      serviceAddressId: target.serviceAddressId,
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
      serialNumber: "SN-100",
      notes: "Rooftop unit",
      nameplatePhotoKey: null,
      installDate: null,
    });
    expect(res.body.data.companyId).toBeUndefined();
  });

  it("accepts a nameplate photo key that is a photo confirmed on this job", async () => {
    const key = await addJobPhoto(ownerA.companyId, jobId, techA.userId);

    const res = await postJobUnit(techA.accessToken, jobId, {
      ...unitBody,
      nameplatePhotoKey: key,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.nameplatePhotoKey).toBe(key);
  });

  it("rejects a nameplate key that is not a photo of this job", async () => {
    const otherJobId = await createJob(
      ownerA.accessToken,
      target,
      techA.userId,
    );
    const otherJobKey = await addJobPhoto(
      ownerA.companyId,
      otherJobId,
      techA.userId,
    );

    for (const key of [
      `companies/${ownerA.companyId}/jobs/${jobId}/${randomUUID()}.jpg`, // never uploaded
      otherJobKey, // a real photo, but on another job
      "https://example.com/nameplate.jpg", // URL (1.2 rule still applies)
    ]) {
      const res = await postJobUnit(techA.accessToken, jobId, {
        ...unitBody,
        nameplatePhotoKey: key,
      });
      expect(res.status).toBe(422);
    }

    const bad = await postJobUnit(techA.accessToken, jobId, {
      ...unitBody,
      nameplatePhotoKey: otherJobKey,
    });
    expect(bad.body.error.code).toBe("EQUIPMENT_INVALID_PHOTO");
  });

  it("rejects a photo key from another company's job", async () => {
    const jobBTarget = await createCustomerWithAddress(
      ownerB.accessToken,
      "Bo",
    );
    const jobBId = await createJob(
      ownerB.accessToken,
      jobBTarget,
      techB.userId,
    );
    const keyOfCompanyA = await addJobPhoto(
      ownerA.companyId,
      jobId,
      techA.userId,
    );

    const res = await postJobUnit(techB.accessToken, jobBId, {
      ...unitBody,
      nameplatePhotoKey: keyOfCompanyA,
    });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("EQUIPMENT_INVALID_PHOTO");
  });

  it("rejects customerId / serviceAddressId in the body and creates nothing", async () => {
    const before = await prisma.equipment.count({
      where: { companyId: ownerA.companyId },
    });
    const otherAddressId = await addAddress(
      ownerA.accessToken,
      target.customerId,
      "Cabin",
    );

    const res = await postJobUnit(techA.accessToken, jobId, {
      ...unitBody,
      customerId: target.customerId,
      serviceAddressId: otherAddressId,
    });

    expect(res.status).toBe(422);
    expect(
      await prisma.equipment.count({ where: { companyId: ownerA.companyId } }),
    ).toBe(before);
  });

  it("requires type, make and model", async () => {
    for (const missing of ["type", "make", "model"]) {
      const body: Record<string, unknown> = { ...unitBody };
      delete body[missing];
      const res = await postJobUnit(techA.accessToken, jobId, body);
      expect(res.status).toBe(422);
    }
  });

  it("returns 404 for a technician who is not assigned to the job", async () => {
    const before = await prisma.equipment.count({
      where: { companyId: ownerA.companyId },
    });

    const create = await postJobUnit(otherTechA.accessToken, jobId);
    expect(create.status).toBe(404);
    expect(create.body.error.code).toBe("RESOURCE_NOT_FOUND");

    const list = await getJobUnits(otherTechA.accessToken, jobId);
    expect(list.status).toBe(404);

    expect(
      await prisma.equipment.count({ where: { companyId: ownerA.companyId } }),
    ).toBe(before);
  });

  it("returns 404 for a technician from another company", async () => {
    const create = await postJobUnit(techB.accessToken, jobId);
    expect(create.status).toBe(404);
    expect(create.body.error.code).toBe("RESOURCE_NOT_FOUND");

    const list = await getJobUnits(techB.accessToken, jobId);
    expect(list.status).toBe(404);
  });

  it("returns 404 for an owner of another company", async () => {
    expect((await getJobUnits(ownerB.accessToken, jobId)).status).toBe(404);
    expect((await postJobUnit(ownerB.accessToken, jobId)).status).toBe(404);
  });

  it("returns 404 for an unknown job and 422 for a malformed job id", async () => {
    expect((await getJobUnits(ownerA.accessToken, randomUUID())).status).toBe(
      404,
    );
    expect((await postJobUnit(ownerA.accessToken, randomUUID())).status).toBe(
      404,
    );
    expect((await getJobUnits(ownerA.accessToken, "not-a-uuid")).status).toBe(
      422,
    );
  });

  it("lets OWNER and DISPATCHER create units on a job, assigned or not", async () => {
    const unassignedJobId = await createJob(ownerA.accessToken, target);

    const byOwner = await postJobUnit(ownerA.accessToken, unassignedJobId, {
      ...unitBody,
      make: "Trane",
    });
    expect(byOwner.status).toBe(201);

    const byDispatcher = await postJobUnit(dispatcherA.accessToken, jobId, {
      ...unitBody,
      make: "Lennox",
    });
    expect(byDispatcher.status).toBe(201);
    expect(byDispatcher.body.data.serviceAddressId).toBe(
      target.serviceAddressId,
    );
  });

  it("shows created units in the job list and the office list for that address", async () => {
    const isolated = await createCustomerWithAddress(
      ownerA.accessToken,
      "Isolated",
    );
    const isolatedJobId = await createJob(
      ownerA.accessToken,
      isolated,
      techA.userId,
    );

    const created = await postJobUnit(techA.accessToken, isolatedJobId, {
      ...unitBody,
      serialNumber: "SN-LIST",
    });
    expect(created.status).toBe(201);
    const unitId = created.body.data.id as string;

    const jobList = await getJobUnits(techA.accessToken, isolatedJobId);
    expect(jobList.status).toBe(200);
    expect(
      jobList.body.data.items.map((item: { id: string }) => item.id),
    ).toEqual([unitId]);

    const officeList = await request(app)
      .get("/api/v1/equipment")
      .query({ serviceAddressId: isolated.serviceAddressId })
      .set(bearer(ownerA.accessToken));
    expect(officeList.status).toBe(200);
    expect(
      officeList.body.data.items.map((item: { id: string }) => item.id),
    ).toEqual([unitId]);
  });

  it("lists only units at the job's address — not other addresses, other companies, or deleted units", async () => {
    const scoped = await createCustomerWithAddress(
      ownerA.accessToken,
      "Scoped",
    );
    const secondAddressId = await addAddress(
      ownerA.accessToken,
      scoped.customerId,
      "Cabin",
    );
    const scopedJobId = await createJob(
      ownerA.accessToken,
      scoped,
      techA.userId,
    );
    const cabinJobId = await createJob(ownerA.accessToken, {
      customerId: scoped.customerId,
      serviceAddressId: secondAddressId,
    });

    const atHome = await postJobUnit(techA.accessToken, scopedJobId, {
      ...unitBody,
      make: "HomeUnit",
    });
    const atCabin = await postJobUnit(ownerA.accessToken, cabinJobId, {
      ...unitBody,
      make: "CabinUnit",
    });
    const deleted = await postJobUnit(techA.accessToken, scopedJobId, {
      ...unitBody,
      make: "DeletedUnit",
    });
    expect(atHome.status).toBe(201);
    expect(atCabin.status).toBe(201);
    expect(deleted.status).toBe(201);
    const del = await request(app)
      .delete(`/api/v1/equipment/${deleted.body.data.id}`)
      .set(bearer(ownerA.accessToken));
    expect(del.status).toBe(204);

    // Company B owns a unit too; it must never appear for company A.
    const bTarget = await createCustomerWithAddress(ownerB.accessToken, "Cee");
    const bJobId = await createJob(ownerB.accessToken, bTarget);
    expect((await postJobUnit(ownerB.accessToken, bJobId)).status).toBe(201);

    const home = await getJobUnits(techA.accessToken, scopedJobId);
    expect(home.status).toBe(200);
    expect(
      home.body.data.items.map((item: { make: string }) => item.make),
    ).toEqual(["HomeUnit"]);

    const cabin = await getJobUnits(ownerA.accessToken, cabinJobId);
    expect(
      cabin.body.data.items.map((item: { make: string }) => item.make),
    ).toEqual(["CabinUnit"]);
  });

  it("does not widen the office /equipment write roles", async () => {
    const create = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(techA.accessToken))
      .send({ ...target, ...unitBody });
    expect(create.status).toBe(403);

    const unit = await postJobUnit(techA.accessToken, jobId);
    const patch = await request(app)
      .patch(`/api/v1/equipment/${unit.body.data.id}`)
      .set(bearer(techA.accessToken))
      .send({ make: "Hacked" });
    expect(patch.status).toBe(403);
  });

  it("returns customerName on job equipment to office roles, never to technicians", async () => {
    const created = await postJobUnit(techA.accessToken, jobId);
    expect(created.status).toBe(201);
    expect(created.body.data).not.toHaveProperty("customerName");
    expect(created.body.data.serviceAddressLabel).toBe("Home");

    const techList = await getJobUnits(techA.accessToken, jobId);
    expect(techList.body.data.items.length).toBeGreaterThan(0);
    for (const item of techList.body.data.items) {
      expect(item).not.toHaveProperty("customerName");
      expect(item.serviceAddressLabel).toBe("Home");
    }

    for (const staff of [ownerA, dispatcherA]) {
      const list = await getJobUnits(staff.accessToken, jobId);
      expect(list.body.data.items.length).toBeGreaterThan(0);
      for (const item of list.body.data.items) {
        expect(item.customerName).toBe("Pat Customer");
      }
    }
  });
});

describe("PATCH /equipment/:id — clearing optional fields with null", () => {
  let owner: Awaited<ReturnType<typeof registerOwner>>;
  let target: { customerId: string; serviceAddressId: string };

  beforeAll(async () => {
    owner = await registerOwner("clear-eq");
    target = await createCustomerWithAddress(owner.accessToken, "Clear");
  });

  async function createFullUnit() {
    const res = await request(app)
      .post("/api/v1/equipment")
      .set(bearer(owner.accessToken))
      .send({
        ...target,
        ...unitBody,
        serialNumber: "SN-1",
        installDate: "2019-06-15",
        nameplatePhotoKey: "equipment/nameplates/abc.jpg",
        notes: "Original note",
      });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  }

  function patch(id: string, body: Record<string, unknown>) {
    return request(app)
      .patch(`/api/v1/equipment/${id}`)
      .set(bearer(owner.accessToken))
      .send(body);
  }

  it.each([
    ["serialNumber"],
    ["installDate"],
    ["nameplatePhotoKey"],
    ["notes"],
  ])("clears %s with null and leaves the other fields alone", async (field) => {
    const id = await createFullUnit();

    const res = await patch(id, { [field]: null });

    expect(res.status).toBe(200);
    expect(res.body.data[field]).toBeNull();
    const expected: Record<string, unknown> = {
      serialNumber: "SN-1",
      installDate: "2019-06-15",
      nameplatePhotoKey: "equipment/nameplates/abc.jpg",
      notes: "Original note",
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
    };
    delete expected[field];
    expect(res.body.data).toMatchObject(expected);

    // The clear is persisted, not just echoed.
    const reread = await request(app)
      .get(`/api/v1/equipment/${id}`)
      .set(bearer(owner.accessToken));
    expect(reread.body.data[field]).toBeNull();
  });

  it("clears all four optional fields in one request", async () => {
    const id = await createFullUnit();

    const res = await patch(id, {
      serialNumber: null,
      installDate: null,
      nameplatePhotoKey: null,
      notes: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      serialNumber: null,
      installDate: null,
      nameplatePhotoKey: null,
      notes: null,
      make: "Carrier",
    });
  });

  it("can clear one field while setting another", async () => {
    const id = await createFullUnit();

    const res = await patch(id, { notes: null, serialNumber: "SN-2" });

    expect(res.status).toBe(200);
    expect(res.body.data.notes).toBeNull();
    expect(res.body.data.serialNumber).toBe("SN-2");
  });

  it("leaves omitted fields untouched", async () => {
    const id = await createFullUnit();

    const res = await patch(id, { make: "Trane" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      make: "Trane",
      serialNumber: "SN-1",
      installDate: "2019-06-15",
      nameplatePhotoKey: "equipment/nameplates/abc.jpg",
      notes: "Original note",
    });
  });

  it("treats a blank string as 'not provided', not as a clear", async () => {
    const id = await createFullUnit();

    const res = await patch(id, { serialNumber: "   ", make: "Trane" });

    expect(res.status).toBe(200);
    expect(res.body.data.serialNumber).toBe("SN-1");
  });

  it("rejects null on the required fields", async () => {
    const id = await createFullUnit();

    for (const field of ["type", "make", "model"]) {
      const res = await patch(id, { [field]: null });
      expect(res.status).toBe(422);
    }
  });

  it("still rejects an empty body", async () => {
    const id = await createFullUnit();

    expect((await patch(id, {})).status).toBe(422);
  });

  it("still rejects a URL as nameplatePhotoKey", async () => {
    const id = await createFullUnit();

    const res = await patch(id, {
      nameplatePhotoKey: "https://example.com/x.jpg",
    });

    expect(res.status).toBe(422);
  });
});
