/**
 * Task 1.6b — a completed job consumes one agreement visit.
 *
 * Completion review is switched on to prove consumption does not wait for it.
 * Flags are set before src imports (env.ts parses once at load).
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.COMPLETION_REVIEW_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type PrismaClient = (typeof import("../src/db/prisma.js"))["prisma"];

let app: App;
let prisma: PrismaClient;
const createdCompanyIds: string[] = [];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
}, 60000);

afterAll(async () => {
  // These links are ON DELETE RESTRICT; remove ours, children first.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.serviceAgreementVisit.deleteMany({ where });
  await prisma.serviceAgreement.deleteMany({ where });
  await prisma.equipment.deleteMany({ where });
});

interface Fixture {
  token: string;
  companyId: string;
  customerId: string;
  serviceAddressId: string;
}

let nextJobNumber = 1000;

async function makeFixture(): Promise<Fixture> {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const owner = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `visit-owner-${suffix}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: "Visit",
      companyName: `Visit Co ${suffix}`,
    });
  expect(owner.status).toBe(201);
  const companyId = owner.body.data.company.id as string;
  createdCompanyIds.push(companyId);

  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Pat", lastName: "Customer" },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId,
      customerId: customer.id,
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    },
  });
  return {
    token: owner.body.data.accessToken as string,
    companyId,
    customerId: customer.id,
    serviceAddressId: address.id,
  };
}

function day(offset: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return new Date(date.toISOString().slice(0, 10));
}

async function makeUnit(f: Fixture) {
  const unit = await prisma.equipment.create({
    data: {
      companyId: f.companyId,
      customerId: f.customerId,
      serviceAddressId: f.serviceAddressId,
      type: "AC",
      make: "Carrier",
      model: "24ACC636",
    },
  });
  return unit.id;
}

async function makeAgreement(
  f: Fixture,
  overrides: {
    equipmentId?: string;
    status?: "ACTIVE" | "CANCELLED" | "EXPIRED";
    startDate?: Date;
    endDate?: Date;
    visitsIncluded?: number;
    deletedAt?: Date;
  } = {},
) {
  const agreement = await prisma.serviceAgreement.create({
    data: {
      companyId: f.companyId,
      customerId: f.customerId,
      planName: "Plan",
      startDate: day(-30),
      endDate: day(30),
      visitsIncluded: 2,
      priceMinor: 100n,
      currency: "USD",
      billingCycle: "ANNUAL",
      ...overrides,
    },
  });
  return agreement.id;
}

async function makeActiveJob(f: Fixture) {
  const job = await prisma.job.create({
    data: {
      companyId: f.companyId,
      customerId: f.customerId,
      serviceAddressId: f.serviceAddressId,
      jobNumber: nextJobNumber++,
      type: "MAINTENANCE",
      status: "IN_PROGRESS",
      serviceType: "Maintenance",
      problemDescription: "Tune-up",
    },
  });
  return job.id;
}

function complete(f: Fixture, jobId: string) {
  return request(app)
    .post(`/api/v1/jobs/${jobId}/complete`)
    .set("Authorization", `Bearer ${f.token}`)
    .send({ summary: "Done" });
}

async function completeNewJob(f: Fixture) {
  const jobId = await makeActiveJob(f);
  const res = await complete(f, jobId);
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe("COMPLETED");
  return jobId;
}

/** The agreement each of the job's visits belongs to. */
async function consumedBy(jobId: string) {
  const visits = await prisma.serviceAgreementVisit.findMany({
    where: { jobId },
  });
  return visits.map((visit) => visit.agreementId);
}

describe("visit consumption on job completion", () => {
  it("consumes one visit and does not double count on a completion retry", async () => {
    const f = await makeFixture();
    const agreementId = await makeAgreement(f);

    const jobId = await completeNewJob(f);
    expect(await consumedBy(jobId)).toEqual([agreementId]);

    expect((await complete(f, jobId)).status).toBe(200);
    expect(await consumedBy(jobId)).toEqual([agreementId]);

    const read = await request(app)
      .get(`/api/v1/agreements/${agreementId}`)
      .set("Authorization", `Bearer ${f.token}`);
    expect(read.body.data).toMatchObject({
      visitsUsed: 1,
      visitsRemaining: 1,
    });
  });

  it("completes normally when there is no agreement", async () => {
    const f = await makeFixture();
    expect(await consumedBy(await completeNewJob(f))).toEqual([]);
  });

  it.each([
    ["expired term", { startDate: day(-60), endDate: day(-2) }],
    ["term not started", { startDate: day(2), endDate: day(60) }],
    ["CANCELLED", { status: "CANCELLED" as const }],
    ["EXPIRED", { status: "EXPIRED" as const }],
    ["soft-deleted", { deletedAt: new Date() }],
  ])("consumes nothing for a %s agreement", async (_label, overrides) => {
    const f = await makeFixture();
    await makeAgreement(f, overrides);
    expect(await consumedBy(await completeNewJob(f))).toEqual([]);
  });

  it("includes both ends of the term", async () => {
    // New companies are on UTC, so day(0) is the completion date.
    for (const overrides of [{ startDate: day(0) }, { endDate: day(0) }]) {
      const f = await makeFixture();
      const agreementId = await makeAgreement(f, overrides);
      expect(await consumedBy(await completeNewJob(f))).toEqual([agreementId]);
    }
  });

  it("compares the completion date in the company's timezone", async () => {
    const f = await makeFixture();
    // UTC+14 / UTC-11: always 25 hours apart, so at least one local date
    // differs from the UTC date whenever the test runs.
    for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await prisma.company.update({
        where: { id: f.companyId },
        data: { timezone },
      });
      const localDate = new Date(
        new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(),
      );
      const agreementId = await makeAgreement(f, {
        startDate: localDate,
        endDate: localDate,
      });
      expect(await consumedBy(await completeNewJob(f))).toEqual([agreementId]);
      await prisma.serviceAgreement.update({
        where: { id: agreementId },
        data: { status: "CANCELLED" },
      });
    }
  });

  it("prefers the whole-customer agreement that ends first", async () => {
    const f = await makeFixture();
    await makeAgreement(f, {
      equipmentId: await makeUnit(f),
      endDate: day(5),
    });
    await makeAgreement(f, { endDate: day(60) });
    const soonest = await makeAgreement(f, { endDate: day(10) });

    expect(await consumedBy(await completeNewJob(f))).toEqual([soonest]);
  });

  it("consumes the only unit-specific agreement", async () => {
    const f = await makeFixture();
    const agreementId = await makeAgreement(f, {
      equipmentId: await makeUnit(f),
    });
    expect(await consumedBy(await completeNewJob(f))).toEqual([agreementId]);
  });

  it("consumes none when several unit-specific agreements apply", async () => {
    const f = await makeFixture();
    await makeAgreement(f, { equipmentId: await makeUnit(f) });
    await makeAgreement(f, { equipmentId: await makeUnit(f) });
    expect(await consumedBy(await completeNewJob(f))).toEqual([]);
  });

  it("records a visit beyond the included count, leaving -1 remaining", async () => {
    const f = await makeFixture();
    const agreementId = await makeAgreement(f, { visitsIncluded: 1 });
    await completeNewJob(f);
    await completeNewJob(f);

    const read = await request(app)
      .get(`/api/v1/agreements/${agreementId}`)
      .set("Authorization", `Bearer ${f.token}`);
    expect(read.body.data).toMatchObject({
      visitsUsed: 2,
      visitsRemaining: -1,
    });
  });

  it("never consumes another company's agreement", async () => {
    const mine = await makeFixture();
    const theirs = await makeFixture();
    const theirAgreement = await makeAgreement(theirs);

    expect(await consumedBy(await completeNewJob(mine))).toEqual([]);
    expect(
      await prisma.serviceAgreementVisit.count({
        where: { agreementId: theirAgreement },
      }),
    ).toBe(0);
  });

  it("consumes at completion even while review is pending, and keeps it on changes requested", async () => {
    const f = await makeFixture();
    await prisma.company.update({
      where: { id: f.companyId },
      data: { requireCompletionReview: true },
    });
    const agreementId = await makeAgreement(f);

    const jobId = await completeNewJob(f);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.reviewState).toBe("PENDING");
    expect(await consumedBy(jobId)).toEqual([agreementId]);

    const review = await request(app)
      .post(`/api/v1/jobs/${jobId}/review`)
      .set("Authorization", `Bearer ${f.token}`)
      .send({ decision: "CHANGES_REQUESTED", note: "Redo the photos" });
    expect(review.status).toBe(200);
    expect(await consumedBy(jobId)).toEqual([agreementId]);
  });

  it("still completes when consumption fails, and a retry records the visit", async () => {
    const f = await makeFixture();
    const agreementId = await makeAgreement(f);
    const failure = vi
      .spyOn(prisma.serviceAgreement, "findMany")
      .mockRejectedValueOnce(new Error("database unavailable"));

    const jobId = await completeNewJob(f);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(await consumedBy(jobId)).toEqual([]);
    failure.mockRestore();

    expect((await complete(f, jobId)).status).toBe(200);
    expect(await consumedBy(jobId)).toEqual([agreementId]);
  });
});
