/**
 * Task 1.14a — GET /api/v1/reports/owner-summary.
 *
 * Fixtures are written directly with Prisma so every timestamp is exact.
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const createdCompanyIds: string[] = [];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

afterAll(async () => {
  // Children first: these links are ON DELETE RESTRICT.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.refund.deleteMany({ where });
  await prisma.payment.deleteMany({ where });
  await prisma.invoice.deleteMany({ where });
  await prisma.job.deleteMany({ where });
  await prisma.quote.deleteMany({ where });
  await prisma.serviceAgreement.deleteMany({ where });
});

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function registerOwner(label: string, timezone = "UTC") {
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
  await prisma.company.update({
    where: { id: companyId },
    data: { timezone, defaultCurrency: "USD" },
  });
  return { token: res.body.data.accessToken as string, companyId };
}

async function inviteAndAccept(
  ownerToken: string,
  role: "DISPATCHER" | "TECHNICIAN",
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix("rep")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerToken))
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

async function createTechnician(firstName: string) {
  const user = await prisma.user.create({
    data: {
      email: `${uniqueSuffix(firstName)}@example.com`,
      firstName,
      lastName: "Tech",
    },
  });
  return user.id;
}

async function createCustomer(companyId: string) {
  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Casey", lastName: "Customer" },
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
  return { customerId: customer.id, serviceAddressId: address.id };
}

let sequence = 1;

type Target = Awaited<ReturnType<typeof createCustomer>>;

function createJob(
  companyId: string,
  target: Target,
  data: {
    technicianId?: string;
    completedAt?: Date;
    sourceQuoteId?: string;
    callbackOfJobId?: string;
  },
) {
  return prisma.job.create({
    data: {
      companyId,
      ...target,
      jobNumber: sequence++,
      serviceType: "AC repair",
      problemDescription: "No cooling",
      status: data.completedAt ? "COMPLETED" : "IN_PROGRESS",
      completedAt: data.completedAt,
      assignedTechnicianId: data.technicianId,
      sourceQuoteId: data.sourceQuoteId,
      callbackOfJobId: data.callbackOfJobId,
    },
  });
}

/** An invoice with one payment of `amountMinor`. Returns the payment id. */
async function pay(
  companyId: string,
  target: Target,
  amountMinor: bigint,
  receivedAt: Date,
  link: {
    jobId?: string;
    quoteId?: string;
    currency?: string;
    kind?: "DEPOSIT";
  } = {},
) {
  const currency = link.currency ?? "USD";
  const number = sequence++;
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      customerId: target.customerId,
      jobId: link.jobId,
      quoteId: link.quoteId,
      kind: link.kind ?? "STANDARD",
      invoiceNumber: `INV-${number}`,
      status: "PAID",
      subtotalMinor: amountMinor,
      totalMinor: amountMinor,
      amountPaidMinor: amountMinor,
      balanceDueMinor: 0n,
      currency,
    },
  });
  const payment = await prisma.payment.create({
    data: {
      companyId,
      invoiceId: invoice.id,
      amountMinor,
      currency,
      method: "CASH",
      idempotencyKey: uniqueSuffix("pay"),
      receivedAt,
    },
  });
  return { paymentId: payment.id, invoiceId: invoice.id };
}

function refund(
  companyId: string,
  paid: { paymentId: string; invoiceId: string },
  amountMinor: bigint,
  status: "PENDING" | "COMPLETED" | "FAILED",
  createdAt: Date,
) {
  return prisma.refund.create({
    data: {
      companyId,
      ...paid,
      amountMinor,
      status,
      createdAt,
      reason: "test",
    },
  });
}

function createQuote(
  companyId: string,
  customerId: string,
  totalMinor: bigint,
  data: {
    status?: "DRAFT" | "SENT" | "APPROVED" | "DECLINED" | "EXPIRED";
    currency?: string;
    expiresAt?: Date;
  } = {},
) {
  return prisma.quote.create({
    data: {
      companyId,
      customerId,
      status: data.status ?? "SENT",
      currency: data.currency ?? "USD",
      expiresAt: data.expiresAt,
      subtotalMinor: totalMinor,
      totalMinor,
    },
  });
}

function summary(token: string, query = "") {
  return request(app)
    .get(`/api/v1/reports/owner-summary${query}`)
    .set(bearer(token));
}

/** UTC midnight `daysAgo` calendar days before today. */
function utcDayStart(daysAgo: number) {
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  return new Date(today - daysAgo * MS_PER_DAY);
}

describe("GET /api/v1/reports/owner-summary", () => {
  it("returns exact numbers, net of refunds, and isolates companies", async () => {
    const owner = await registerOwner("numbers");
    const { companyId } = owner;
    const target = await createCustomer(companyId);
    const alice = await createTechnician("Alice");
    const bob = await createTechnician("Bob");
    const recent = utcDayStart(1);
    const old = utcDayStart(40);

    const aliceJob = await createJob(companyId, target, {
      technicianId: alice,
      completedAt: recent,
    });
    const bobJob = await createJob(companyId, target, {
      technicianId: bob,
      completedAt: recent,
    });
    const noTechJob = await createJob(companyId, target, {
      completedAt: recent,
    });
    const openJob = await createJob(companyId, target, { technicianId: bob });
    // Finished before the period: its money still belongs to Bob.
    const oldJob = await createJob(companyId, target, {
      technicianId: bob,
      completedAt: old,
    });

    const alicePaid = await pay(companyId, target, 10_000n, recent, {
      jobId: aliceJob.id,
    });
    await pay(companyId, target, 30_000n, recent, { jobId: bobJob.id });
    await pay(companyId, target, 700n, recent, { jobId: noTechJob.id });
    await pay(companyId, target, 200n, recent, { jobId: openJob.id });
    await pay(companyId, target, 50n, recent); // no job at all
    const oldPaid = await pay(companyId, target, 5_000n, old, {
      jobId: oldJob.id,
    });

    // A deposit reaches Alice through quote -> Job.sourceQuoteId.
    const depositQuote = await createQuote(companyId, target.customerId, 9n, {
      status: "APPROVED",
    });
    const depositJob = await createJob(companyId, target, {
      technicianId: alice,
      completedAt: recent,
      sourceQuoteId: depositQuote.id,
    });
    expect(depositJob.sourceQuoteId).toBe(depositQuote.id);
    await pay(companyId, target, 2_000n, recent, {
      quoteId: depositQuote.id,
      kind: "DEPOSIT",
    });

    await refund(companyId, alicePaid, 1_000n, "COMPLETED", recent);
    await refund(companyId, alicePaid, 400n, "PENDING", recent);
    await refund(companyId, alicePaid, 300n, "FAILED", recent);
    // Refunded in the period, paid before it.
    await refund(companyId, oldPaid, 500n, "COMPLETED", recent);

    await createQuote(companyId, target.customerId, 1_100n);
    await createQuote(companyId, target.customerId, 2_200n, {
      expiresAt: new Date(Date.now() + MS_PER_DAY),
    });
    await createQuote(companyId, target.customerId, 4_000n, {
      expiresAt: new Date(Date.now() - 1000),
    });
    await createQuote(companyId, target.customerId, 4_000n, {
      status: "DRAFT",
    });
    await createQuote(companyId, target.customerId, 4_000n, {
      status: "DECLINED",
    });
    await createQuote(companyId, target.customerId, 4_000n, {
      currency: "CAD",
    });
    await pay(companyId, target, 8_888n, recent, { currency: "CAD" });

    const agreement = {
      companyId,
      customerId: target.customerId,
      planName: "Plan",
      startDate: utcDayStart(365),
      visitsIncluded: 2,
      priceMinor: 100n,
      currency: "USD",
      billingCycle: "ANNUAL" as const,
    };
    await prisma.serviceAgreement.createMany({
      data: [
        { ...agreement, endDate: utcDayStart(3) }, // overdue
        { ...agreement, endDate: utcDayStart(-30) }, // last day in window
        { ...agreement, endDate: utcDayStart(-31) },
        { ...agreement, endDate: utcDayStart(-1), status: "CANCELLED" },
      ],
    });

    // Another company's data must not appear.
    const other = await registerOwner("other");
    const otherTarget = await createCustomer(other.companyId);
    await pay(other.companyId, otherTarget, 99_999n, recent);
    await createQuote(other.companyId, otherTarget.customerId, 99_999n);

    const res = await summary(owner.token, "?days=7");
    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.currency).toBe("USD");
    expect(data.period.days).toBe(7);
    expect(data.period.from).toBe(utcDayStart(6).toISOString());
    expect(data.revenuePerTech.technicians).toEqual([
      {
        technicianId: bob,
        technicianName: "Bob Tech",
        collectedMinor: "29500",
        jobsCompleted: 1,
        callbacksAttributed: 0,
      },
      {
        technicianId: alice,
        technicianName: "Alice Tech",
        collectedMinor: "11000",
        jobsCompleted: 2,
        callbacksAttributed: 0,
      },
    ]);
    expect(data.revenuePerTech.unassigned).toEqual({
      collectedMinor: "950",
      jobsCompleted: 1,
      callbacksAttributed: 0,
    });
    expect(data.callbackRate).toBe(0);
    expect(data.renewalsDue).toBe(2);
    // 41450 / 4 = 10362.5, rounded away from zero.
    expect(data.averageTicketBasis).toEqual({
      collectedMinor: "41450",
      completedJobs: 4,
    });
    expect(data.averageTicketMinor).toBe("10363");
    expect(data.unsoldQuotes).toEqual({ count: 2, totalValueMinor: "3300" });
    expect(data.excludedOtherCurrencyCount).toBe(2);
  });

  it("charges callbacks to the original job's technician", async () => {
    const owner = await registerOwner("callbacks");
    const { companyId } = owner;
    const target = await createCustomer(companyId);
    const alice = await createTechnician("Alice");
    const bob = await createTechnician("Bob");
    const recent = utcDayStart(1);
    const old = utcDayStart(40);

    // Alice's original is older than the period; she has nothing else in it.
    const aliceOriginal = await createJob(companyId, target, {
      technicianId: alice,
      completedAt: old,
    });
    const noTechOriginal = await createJob(companyId, target, {
      completedAt: old,
    });
    for (const original of [aliceOriginal, noTechOriginal]) {
      await createJob(companyId, target, {
        technicianId: bob,
        completedAt: recent,
        callbackOfJobId: original.id,
      });
    }
    await createJob(companyId, target, {
      technicianId: bob,
      completedAt: recent,
    });
    // Neither an unfinished callback nor one finished before the period counts.
    await createJob(companyId, target, {
      technicianId: bob,
      callbackOfJobId: aliceOriginal.id,
    });
    await createJob(companyId, target, {
      technicianId: bob,
      completedAt: old,
      callbackOfJobId: aliceOriginal.id,
    });

    const { data } = (await summary(owner.token, "?days=7")).body;
    expect(data.callbackCounts).toEqual({ callbacks: 2, completedJobs: 3 });
    expect(data.callbackRate).toBe(2 / 3);
    expect(data.revenuePerTech.technicians).toMatchObject([
      { technicianId: alice, jobsCompleted: 0, callbacksAttributed: 1 },
      { technicianId: bob, jobsCompleted: 3, callbacksAttributed: 0 },
    ]);
    expect(data.revenuePerTech.unassigned.callbacksAttributed).toBe(1);
  });

  it("includes the first instant of the period and excludes the one before", async () => {
    const owner = await registerOwner("boundary", "Asia/Karachi");
    const target = await createCustomer(owner.companyId);
    const before = await summary(owner.token, "?days=3");
    const from = new Date(before.body.data.period.from);
    // Karachi is UTC+5 all year: local midnight is 19:00 UTC the day before.
    expect(from.toISOString()).toMatch(/T19:00:00\.000Z$/);

    await pay(owner.companyId, target, 100n, from);
    await pay(owner.companyId, target, 7n, new Date(from.getTime() - 1));

    const res = await summary(owner.token, "?days=3");
    expect(res.body.data.revenuePerTech.unassigned.collectedMinor).toBe("100");
  });

  it("returns zeros and nulls for a company with no data", async () => {
    const owner = await registerOwner("empty");
    const res = await summary(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      period: { days: 30 },
      revenuePerTech: {
        technicians: [],
        unassigned: {
          collectedMinor: "0",
          jobsCompleted: 0,
          callbacksAttributed: 0,
        },
      },
      callbackRate: null,
      callbackCounts: { callbacks: 0, completedJobs: 0 },
      renewalsDue: 0,
      averageTicketMinor: null,
      unsoldQuotes: { count: 0, totalValueMinor: "0" },
      excludedOtherCurrencyCount: 0,
    });
  });

  it("accepts only the listed days values", async () => {
    const owner = await registerOwner("days");
    for (const days of ["1", "3", "7", "30", "60", "90", "180", "365"]) {
      const res = await summary(owner.token, `?days=${days}`);
      expect(res.status, days).toBe(200);
      expect(res.body.data.period.days).toBe(Number(days));
    }
    for (const query of [
      "days=",
      "days=0",
      "days=2",
      "days=07",
      "days=3e1",
      "days=abc",
      "days=7&days=30",
    ]) {
      const res = await summary(owner.token, `?${query}`);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("is OWNER only", async () => {
    const owner = await registerOwner("roles");
    for (const role of ["DISPATCHER", "TECHNICIAN"] as const) {
      const token = await inviteAndAccept(owner.token, role);
      expect((await summary(token)).status, role).toBe(403);
    }
    const anonymous = await request(app).get("/api/v1/reports/owner-summary");
    expect(anonymous.status).toBe(401);
  });
});
