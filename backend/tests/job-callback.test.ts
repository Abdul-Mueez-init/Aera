/**
 * Task 1.14b — linking a callback job to the earlier job (callbackOfJobId).
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

afterAll(async () => {
  await prisma.job.deleteMany({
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
  const companyId = res.body.data.company.id as string;
  createdCompanyIds.push(companyId);
  return { token: res.body.data.accessToken as string, companyId };
}

async function createTarget(token: string) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(token))
    .send({ firstName: "Casey", lastName: "Customer" });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;
  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(token))
    .send({
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  return { customerId, serviceAddressId: address.body.data.id as string };
}

type Target = Awaited<ReturnType<typeof createTarget>>;

function postJob(token: string, target: Target, callbackOfJobId?: unknown) {
  return request(app)
    .post("/api/v1/jobs")
    .set(bearer(token))
    .send({
      ...target,
      serviceType: "AC repair",
      problemDescription: "No cooling",
      callbackOfJobId,
    });
}

function patchJob(token: string, jobId: string, body: object) {
  return request(app)
    .patch(`/api/v1/jobs/${jobId}`)
    .set(bearer(token))
    .send(body);
}

async function newJobId(token: string, target: Target) {
  const res = await postJob(token, target);
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

async function completedJobId(token: string, target: Target) {
  const id = await newJobId(token, target);
  await prisma.job.update({
    where: { id },
    data: { status: "COMPLETED", completedAt: new Date() },
  });
  return id;
}

describe("job callback link", () => {
  it("is set on create, returned, cleared and set again", async () => {
    const { token } = await registerOwner("link");
    const target = await createTarget(token);
    const originalId = await completedJobId(token, target);

    const created = await postJob(token, target, originalId);
    expect(created.status).toBe(201);
    expect(created.body.data.callbackOfJobId).toBe(originalId);
    const jobId = created.body.data.id as string;

    // Omitting the field leaves the link alone.
    const edited = await patchJob(token, jobId, { priority: "HIGH" });
    expect(edited.body.data.callbackOfJobId).toBe(originalId);

    const cleared = await patchJob(token, jobId, { callbackOfJobId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.callbackOfJobId).toBeNull();

    const relinked = await patchJob(token, jobId, {
      callbackOfJobId: originalId,
    });
    expect(relinked.body.data.callbackOfJobId).toBe(originalId);
  });

  it("rejects bad originals with a specific code", async () => {
    const owner = await registerOwner("bad");
    const target = await createTarget(owner.token);
    const otherCustomer = await createTarget(owner.token);
    const otherCompany = await registerOwner("foreign");
    const foreignId = await completedJobId(
      otherCompany.token,
      await createTarget(otherCompany.token),
    );
    const jobId = await newJobId(owner.token, target);
    const cases = [
      [foreignId, "JOB_CALLBACK_NOT_FOUND"],
      [
        await completedJobId(owner.token, otherCustomer),
        "JOB_CALLBACK_CUSTOMER_MISMATCH",
      ],
      [await newJobId(owner.token, target), "JOB_CALLBACK_NOT_COMPLETED"],
    ];
    for (const [originalId, code] of cases) {
      for (const res of [
        await postJob(owner.token, target, originalId),
        await patchJob(owner.token, jobId, { callbackOfJobId: originalId }),
      ]) {
        expect(res.status, code).toBe(422);
        expect(res.body.error.code).toBe(code);
      }
    }

    const self = await patchJob(owner.token, jobId, {
      callbackOfJobId: jobId,
    });
    expect(self.status).toBe(422);
    expect(self.body.error.code).toBe("JOB_CALLBACK_SELF");
  });

  it("does not let a linked job move to another customer", async () => {
    const { token } = await registerOwner("move");
    const target = await createTarget(token);
    const other = await createTarget(token);
    const originalId = await completedJobId(token, target);
    const created = await postJob(token, target, originalId);
    const jobId = created.body.data.id as string;

    const moved = await patchJob(token, jobId, other);
    expect(moved.status).toBe(422);
    expect(moved.body.error.code).toBe("JOB_CALLBACK_CUSTOMER_MISMATCH");

    const movedAndCleared = await patchJob(token, jobId, {
      ...other,
      callbackOfJobId: null,
    });
    expect(movedAndCleared.status).toBe(200);
  });

  it("cannot be set by a technician", async () => {
    const { token } = await registerOwner("tech");
    const target = await createTarget(token);
    const originalId = await completedJobId(token, target);
    const email = `tech-${uniqueSuffix("cb")}@example.com`;
    const invite = await request(app)
      .post("/api/v1/companies/current/invitations")
      .set(bearer(token))
      .send({ email, firstName: "Team", lastName: "Tech", role: "TECHNICIAN" });
    const accept = await request(app)
      .post("/api/v1/auth/accept-invitation")
      .send({
        token: invite.body.data.invitationToken,
        email,
        password: "TestPassword123!",
      });
    const techToken = accept.body.data.accessToken as string;

    expect((await postJob(techToken, target, originalId)).status).toBe(403);
    const patched = await patchJob(techToken, originalId, {
      callbackOfJobId: null,
    });
    expect(patched.status).toBe(403);
  });

  it("is enforced by the database", async () => {
    const owner = await registerOwner("db");
    const target = await createTarget(owner.token);
    const originalId = await completedJobId(owner.token, target);
    const callback = await postJob(owner.token, target, originalId);
    const callbackId = callback.body.data.id as string;
    const other = await registerOwner("db-other");
    const foreignId = await completedJobId(
      other.token,
      await createTarget(other.token),
    );
    const link = (callbackOfJobId: string) =>
      prisma.job.update({
        where: { id: callbackId },
        data: { callbackOfJobId },
      });

    await expect(link(foreignId)).rejects.toThrow();
    await expect(link(callbackId)).rejects.toThrow();
    // A lone original cannot be deleted; deleting both together works.
    await expect(
      prisma.job.delete({ where: { id: originalId } }),
    ).rejects.toThrow();
    await prisma.jobStatusHistory.deleteMany({
      where: { companyId: owner.companyId },
    });
    const removed = await prisma.job.deleteMany({
      where: { companyId: owner.companyId },
    });
    expect(removed.count).toBe(2);
  });
});
