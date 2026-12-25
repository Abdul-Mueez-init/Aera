/**
 * POST /api/v1/quotes/:quoteId/job - the office creates the job for an
 * approved quote that has none.
 *
 * Flags must be set BEFORE src imports (env.ts parses once at load).
 */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

process.env.REQUESTS_ENABLED = "true";
process.env.QUOTE_BEFORE_JOB_ENABLED = "true";
process.env.BOOKING_ENABLED = "true";
process.env.DEPOSITS_ENABLED = "true";

let app: ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
}, 120_000);

const PASSWORD = "correct-horse-battery-staple";

function suffix() {
  return `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

/** Self-serve booking makes an approved quote wait, so it has no job. */
async function setupCompany() {
  const id = suffix();
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${id}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: "Quote",
      companyName: `Company ${id}`,
    });
  expect(res.status).toBe(201);
  const token = res.body.data.accessToken as string;
  const companyId = res.body.data.company.id as string;
  await prisma.company.update({
    where: { id: companyId },
    data: { bookingMode: "SELF_SERVE_WINDOWS" },
  });
  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Sarah", lastName: "Khan" },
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
  return { token, companyId, customerId: customer.id, addressId: address.id };
}

type Company = Awaited<ReturnType<typeof setupCompany>>;

let requestNumber = 0;

async function approvedQuote(
  company: Company,
  extra: Record<string, unknown> = {},
) {
  const serviceRequest = await prisma.serviceRequest.create({
    data: {
      companyId: company.companyId,
      customerId: company.customerId,
      serviceAddressId: company.addressId,
      requestNumber: ++requestNumber,
      title: "No cooling",
      description: "AC blows warm air",
      serviceCategory: "AC repair",
      priority: "URGENT",
      status: "QUOTING",
      source: "PHONE",
    },
  });
  const created = await request(app)
    .post("/api/v1/quotes")
    .set(bearer(company.token))
    .send({
      customerId: company.customerId,
      serviceRequestId: serviceRequest.id,
      kind: "REPAIR",
      currency: "USD",
      items: [
        { description: "Capacitor", quantity: "1", unitPriceMinor: 12_500 },
      ],
      ...extra,
    });
  expect(created.status).toBe(201);
  const quoteId = created.body.data.id as string;
  const sent = await request(app)
    .post(`/api/v1/quotes/${quoteId}/send`)
    .set(bearer(company.token))
    .send({});
  expect(sent.status).toBe(200);
  const approved = await request(app)
    .post(`/api/v1/quotes/${quoteId}/respond`)
    .set(bearer(company.token))
    .send({ action: "APPROVED", reason: "Approved by phone" });
  expect(approved.status).toBe(200);
  expect(approved.body.data.jobId).toBeNull();
  return { quoteId, requestId: serviceRequest.id };
}

function createJob(token: string, quoteId: string) {
  return request(app).post(`/api/v1/quotes/${quoteId}/job`).set(bearer(token));
}

function jobCount(company: Company) {
  return prisma.job.count({ where: { companyId: company.companyId } });
}

async function invite(company: Company, role: "DISPATCHER" | "TECHNICIAN") {
  const email = `${role.toLowerCase()}-${suffix()}@example.com`;
  const invited = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(company.token))
    .send({ email, firstName: role, lastName: "User", role });
  expect(invited.status).toBe(201);
  const accepted = await request(app)
    .post("/api/v1/auth/accept-invitation")
    .send({
      token: invited.body.data.invitationToken,
      email,
      password: PASSWORD,
    });
  expect(accepted.status).toBe(200);
  return accepted.body.data.accessToken as string;
}

describe("create a job from an approved quote", () => {
  it("carries customer, address and quote lines, and repeats safely", async () => {
    const company = await setupCompany();
    const { quoteId, requestId } = await approvedQuote(company);

    const first = await createJob(company.token, quoteId);
    expect(first.status).toBe(201);
    expect(first.body.data.created).toBe(true);
    const jobId = first.body.data.job.id as string;

    const job = await prisma.job.findUniqueOrThrow({
      where: { id: jobId },
      include: {
        quotes: { include: { items: true } },
        statusHistory: true,
      },
    });
    expect(job).toMatchObject({
      customerId: company.customerId,
      serviceAddressId: company.addressId,
      serviceRequestId: requestId,
      sourceQuoteId: quoteId,
      type: "REPAIR",
      priority: "URGENT",
      status: "NEW",
    });
    expect(job.quotes[0].items[0].description).toBe("Capacitor");
    expect(job.statusHistory).toHaveLength(1);

    const second = await createJob(company.token, quoteId);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({
      created: false,
      job: { id: jobId },
    });
    expect(await jobCount(company)).toBe(1);
  });

  it("makes one job from parallel calls", async () => {
    const company = await setupCompany();
    const { quoteId } = await approvedQuote(company);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => createJob(company.token, quoteId)),
    );

    expect(results.map((r) => r.status).sort()).toEqual([
      200, 200, 200, 200, 201,
    ]);
    expect(await jobCount(company)).toBe(1);
  });

  it("lets a dispatcher, refuses a technician and a signed-out caller", async () => {
    const company = await setupCompany();
    const { quoteId } = await approvedQuote(company);
    const technician = await invite(company, "TECHNICIAN");
    const dispatcher = await invite(company, "DISPATCHER");

    expect((await createJob(technician, quoteId)).status).toBe(403);
    expect(
      (await request(app).post(`/api/v1/quotes/${quoteId}/job`)).status,
    ).toBe(401);
    expect(await jobCount(company)).toBe(0);
    expect((await createJob(dispatcher, quoteId)).status).toBe(201);
  });

  it("hides another company's quote", async () => {
    const company = await setupCompany();
    const other = await setupCompany();
    const { quoteId } = await approvedQuote(company);

    expect((await createJob(other.token, quoteId)).status).toBe(404);
    expect(await jobCount(company)).toBe(0);
    expect(await jobCount(other)).toBe(0);
  });

  it("is blocked for a cancelled company", async () => {
    const company = await setupCompany();
    const { quoteId } = await approvedQuote(company);
    await prisma.company.update({
      where: { id: company.companyId },
      data: { cancelledAt: new Date() },
    });

    const res = await createJob(company.token, quoteId);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("COMPANY_CANCELLED");
    expect(await jobCount(company)).toBe(0);
  });

  it("refuses an unapproved quote and a cancelled request", async () => {
    const company = await setupCompany();
    const unapproved = await approvedQuote(company);
    await prisma.quote.update({
      where: { id: unapproved.quoteId },
      data: { status: "SENT" },
    });
    const closed = await approvedQuote(company);
    await prisma.serviceRequest.update({
      where: { id: closed.requestId },
      data: { status: "CANCELLED" },
    });

    const first = await createJob(company.token, unapproved.quoteId);
    const second = await createJob(company.token, closed.quoteId);

    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe("QUOTE_NOT_ACCEPTED");
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("QUOTE_REQUEST_NOT_OPEN");
    expect(await jobCount(company)).toBe(0);
  });

  it("waits for the deposit to be paid", async () => {
    const company = await setupCompany();
    const { quoteId } = await approvedQuote(company, {
      depositType: "FIXED",
      depositValue: 5_000,
    });

    const deposits = {
      where: {
        companyId: company.companyId,
        quoteId,
        kind: "DEPOSIT" as const,
      },
    };
    // The booking gate waited first, so no deposit invoice exists yet.
    expect(await prisma.invoice.count(deposits)).toBe(0);

    for (let attempt = 0; attempt < 2; attempt++) {
      const unpaid = await createJob(company.token, quoteId);
      expect(unpaid.status).toBe(409);
      expect(unpaid.body.error.code).toBe("QUOTE_DEPOSIT_UNPAID");
    }
    expect(await prisma.invoice.count(deposits)).toBe(1);
    expect(await jobCount(company)).toBe(0);

    // Stands in for settlement, which has its own tests.
    await prisma.invoice.updateMany({ ...deposits, data: { status: "PAID" } });
    expect((await createJob(company.token, quoteId)).status).toBe(201);
  });

  it("refuses a change order and a quote with no request", async () => {
    const company = await setupCompany();
    const changeOrder = await approvedQuote(company);
    await prisma.quote.update({
      where: { id: changeOrder.quoteId },
      data: { kind: "CHANGE_ORDER" },
    });
    const loose = await approvedQuote(company);
    await prisma.quote.update({
      where: { id: loose.quoteId },
      data: { serviceRequestId: null },
    });

    for (const quoteId of [changeOrder.quoteId, loose.quoteId]) {
      const res = await createJob(company.token, quoteId);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("QUOTE_JOB_NOT_SUPPORTED");
    }
    expect(await jobCount(company)).toBe(0);
  });

  it("treats revisions of one quote as one job", async () => {
    const company = await setupCompany();
    const original = await approvedQuote(company);
    const revised = await request(app)
      .post(`/api/v1/quotes/${original.quoteId}/revise`)
      .set(bearer(company.token));
    expect(revised.status).toBe(201);
    const revisionId = revised.body.data.id as string;
    await prisma.quote.update({
      where: { id: revisionId },
      data: { status: "APPROVED" },
    });

    const stale = await createJob(company.token, original.quoteId);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("QUOTE_SUPERSEDED");

    const made = await createJob(company.token, revisionId);
    expect(made.status).toBe(201);
    const again = await createJob(company.token, original.quoteId);
    expect(again.status).toBe(200);
    expect(again.body.data.job.id).toBe(made.body.data.job.id);
    expect(await jobCount(company)).toBe(1);
  });
});
