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
process.env.WORKSPACE_PORTAL_ENABLED = "true";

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

/** The office or the customer picking a time must not skip the deposit. */
describe("confirming a self-serve slot with an unpaid deposit", () => {
  const DEPOSIT = { depositType: "FIXED", depositValue: 5_000 };

  async function waitingQuote() {
    const company = await setupCompany();
    await invite(company, "TECHNICIAN");
    const quote = await approvedQuote(company, DEPOSIT);
    return { company, ...quote };
  }

  async function holdSlot(company: Company, quoteId: string, daysAhead = 5) {
    const windowStart = new Date(Date.now() + daysAhead * 86_400_000);
    windowStart.setUTCHours(18, 0, 0, 0);
    const res = await request(app)
      .post("/api/v1/booking/holds")
      .set(bearer(company.token))
      .send({
        quoteId,
        windowStart,
        windowEnd: new Date(windowStart.getTime() + 60 * 60_000),
      });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  }

  function confirm(token: string, holdId: string) {
    return request(app)
      .post(`/api/v1/booking/holds/${holdId}/confirm`)
      .set(bearer(token));
  }

  function depositInvoices(company: Company, quoteId: string) {
    return prisma.invoice.findMany({
      where: { companyId: company.companyId, quoteId, kind: "DEPOSIT" },
    });
  }

  function holdStatus(holdId: string) {
    return prisma.appointmentHold
      .findUniqueOrThrow({ where: { id: holdId } })
      .then((hold) => hold.status);
  }

  async function portalSession(company: Company) {
    const grant = await prisma.portalAccessGrant.create({
      data: {
        companyId: company.companyId,
        customerId: company.customerId,
        scope: "WORKSPACE",
        linkTokenHash: `link-${suffix()}`,
        linkExpiresAt: new Date(Date.now() + 86_400_000),
        linkConsumedAt: new Date(),
        status: "ACTIVE",
      },
    });
    const token = `session-${suffix()}`;
    const { hashToken } =
      await import("../src/modules/portal/portal.tokens.js");
    await prisma.portalSession.create({
      data: {
        grantId: grant.id,
        companyId: company.companyId,
        customerId: company.customerId,
        scope: "WORKSPACE",
        sessionTokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + 86_400_000),
        lastSeenAt: new Date(),
      },
    });
    return { ...bearer(token), "X-Aera-Portal": "1" };
  }

  it("refuses the customer, issues one deposit invoice, and paying creates the job", async () => {
    const { company, quoteId } = await waitingQuote();
    const holdId = await holdSlot(company, quoteId);
    const portal = await portalSession(company);

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await request(app)
        .post(`/api/v1/portal/booking/holds/${holdId}/confirm`)
        .set(portal);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("QUOTE_DEPOSIT_UNPAID");
    }
    expect(await jobCount(company)).toBe(0);
    expect(await holdStatus(holdId)).toBe("HELD");
    const invoices = await depositInvoices(company, quoteId);
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.status).toBe("ISSUED");

    const paid = await request(app)
      .post(`/api/v1/invoices/${invoices[0]!.id}/payments`)
      .set(bearer(company.token))
      .set("Idempotency-Key", `dep-${suffix()}`)
      .send({ amountMinor: 5_000, currency: "USD", method: "CASH" });
    expect(paid.status).toBe(201);
    expect(await jobCount(company)).toBe(1);

    const booked = await request(app)
      .post(`/api/v1/portal/booking/holds/${holdId}/confirm`)
      .set(portal);
    expect(booked.status).toBe(200);
    expect(await jobCount(company)).toBe(1);
  });

  it("refuses the office confirm the same way", async () => {
    const { company, quoteId } = await waitingQuote();
    const holdId = await holdSlot(company, quoteId);

    const res = await confirm(company.token, holdId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("QUOTE_DEPOSIT_UNPAID");
    expect(await jobCount(company)).toBe(0);
    expect(await depositInvoices(company, quoteId)).toHaveLength(1);
  });

  it("issues one invoice for parallel confirms on different days", async () => {
    const { company, quoteId } = await waitingQuote();
    const holds = [
      await holdSlot(company, quoteId, 5),
      await holdSlot(company, quoteId, 6),
      await holdSlot(company, quoteId, 7),
    ];

    const results = await Promise.all(
      holds.map((holdId) => confirm(company.token, holdId)),
    );
    expect(results.map((res) => res.status)).toEqual([409, 409, 409]);
    expect(await depositInvoices(company, quoteId)).toHaveLength(1);
    expect(await jobCount(company)).toBe(0);
  });

  it("issues nothing for another company, a cancelled company or a cancelled request", async () => {
    const { company, quoteId, requestId } = await waitingQuote();
    const holdId = await holdSlot(company, quoteId);
    const stranger = await setupCompany();

    expect((await confirm(stranger.token, holdId)).status).toBe(409);

    await prisma.company.update({
      where: { id: company.companyId },
      data: { cancelledAt: new Date() },
    });
    expect((await confirm(company.token, holdId)).status).toBe(403);
    await prisma.company.update({
      where: { id: company.companyId },
      data: { cancelledAt: null },
    });

    await prisma.serviceRequest.update({
      where: { id: requestId },
      data: { status: "CANCELLED" },
    });
    expect((await confirm(company.token, holdId)).status).toBe(422);

    expect(await depositInvoices(company, quoteId)).toHaveLength(0);
    expect(await jobCount(company)).toBe(0);
    expect(await holdStatus(holdId)).toBe("HELD");
  });

  async function reviseAndApprove(company: Company, quoteId: string) {
    const revised = await request(app)
      .post(`/api/v1/quotes/${quoteId}/revise`)
      .set(bearer(company.token));
    expect(revised.status).toBe(201);
    const id = revised.body.data.id as string;
    await prisma.quote.update({
      where: { id },
      data: { status: "APPROVED" },
    });
    return id;
  }

  it("keeps one job when a newer revision already has it", async () => {
    const company = await setupCompany();
    await invite(company, "TECHNICIAN");
    const { quoteId } = await approvedQuote(company);
    const holdId = await holdSlot(company, quoteId);
    const revisionId = await reviseAndApprove(company, quoteId);
    const made = await createJob(company.token, revisionId);
    expect(made.status).toBe(201);

    expect((await confirm(company.token, holdId)).status).toBe(200);
    expect(await jobCount(company)).toBe(1);
  });

  it("refuses an old revision's slot when the newer one has no job yet", async () => {
    const company = await setupCompany();
    await invite(company, "TECHNICIAN");
    const { quoteId } = await approvedQuote(company, DEPOSIT);
    const holdId = await holdSlot(company, quoteId);
    await reviseAndApprove(company, quoteId);

    const res = await confirm(company.token, holdId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("QUOTE_SUPERSEDED");
    expect(await jobCount(company)).toBe(0);
    expect(await depositInvoices(company, quoteId)).toHaveLength(0);
    expect(await holdStatus(holdId)).toBe("HELD");
  });
});
