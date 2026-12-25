/**
 * A deposit for an older quote revision, paid after a newer revision already
 * has the job: the money carries to that job. Never a second job, never an
 * automatic refund.
 *
 * Flags must be set BEFORE src imports (env.ts parses once at load).
 */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

process.env.REQUESTS_ENABLED = "true";
process.env.QUOTE_BEFORE_JOB_ENABLED = "true";
process.env.DEPOSITS_ENABLED = "true";
process.env.ONLINE_PAYMENTS_ENABLED = "true";
process.env.PAYMENT_PROVIDER = "sandbox";

let app: ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let sessions: typeof import("../src/modules/payments/payment-session.service.js");

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  sessions = await import("../src/modules/payments/payment-session.service.js");
}, 180_000);

const DEPOSIT_MINOR = 5_000;
const TOTAL_MINOR = 12_500;

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

let sequence = 0;

/** A company with an approved quote (Q1) whose deposit invoice is unpaid. */
async function setupWaitingDeposit() {
  const id = `${Date.now()}-${++sequence}`;
  const registered = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${id}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: "Deposit",
      companyName: `Deposit Revision ${id}`,
    });
  expect(registered.status).toBe(201);
  const token = registered.body.data.accessToken as string;
  const companyId = registered.body.data.company.id as string;
  const userId = registered.body.data.user.id as string;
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
  const serviceRequest = await prisma.serviceRequest.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      requestNumber: 1,
      title: "No cooling",
      description: "AC blows warm air",
      serviceCategory: "AC repair",
      status: "QUOTING",
      source: "PHONE",
    },
  });
  const created = await request(app)
    .post("/api/v1/quotes")
    .set(bearer(token))
    .send({
      customerId: customer.id,
      serviceRequestId: serviceRequest.id,
      kind: "REPAIR",
      currency: "USD",
      depositType: "FIXED",
      depositValue: DEPOSIT_MINOR,
      items: [
        {
          description: "Capacitor",
          quantity: "1",
          unitPriceMinor: TOTAL_MINOR,
        },
      ],
    });
  expect(created.status).toBe(201);
  const quoteId = created.body.data.id as string;
  await sendAndApprove(token, quoteId);
  const deposit = await prisma.invoice.findFirstOrThrow({
    where: { companyId, quoteId, kind: "DEPOSIT" },
  });
  return {
    token,
    companyId,
    userId,
    customerId: customer.id,
    requestId: serviceRequest.id,
    quoteId,
    deposit,
  };
}

type Waiting = Awaited<ReturnType<typeof setupWaitingDeposit>>;

async function sendAndApprove(token: string, quoteId: string) {
  const sent = await request(app)
    .post(`/api/v1/quotes/${quoteId}/send`)
    .set(bearer(token))
    .send({});
  expect(sent.body.error ?? null).toEqual(null);
  expect(sent.status).toBe(200);
  const approved = await request(app)
    .post(`/api/v1/quotes/${quoteId}/respond`)
    .set(bearer(token))
    .send({ action: "APPROVED", reason: "Approved by phone" });
  expect(approved.body.error ?? null).toEqual(null);
  expect(approved.status).toBe(200);
}

/**
 * Q2 revises Q1 with no deposit, so approving it creates the job at once. An
 * accepted request cannot be quoted again until it is cancelled and reopened.
 */
async function jobFromRevision(fx: Waiting) {
  for (const action of ["cancel", "reopen"]) {
    const res = await request(app)
      .post(`/api/v1/service-requests/${fx.requestId}/${action}`)
      .set(bearer(fx.token))
      .send({ reason: "Re-quoting" });
    expect(res.body.error ?? null).toEqual(null);
  }
  const revised = await request(app)
    .post(`/api/v1/quotes/${fx.quoteId}/revise`)
    .set(bearer(fx.token));
  expect(revised.status).toBe(201);
  const revisionId = revised.body.data.id as string;
  await prisma.quote.update({
    where: { id: revisionId },
    data: { depositType: "NONE", depositValue: 0n },
  });
  await sendAndApprove(fx.token, revisionId);
  return prisma.job.findFirstOrThrow({
    where: { companyId: fx.companyId, sourceQuoteId: revisionId },
  });
}

function payByStaff(fx: Waiting, key: string) {
  return request(app)
    .post(`/api/v1/invoices/${fx.deposit.id}/payments`)
    .set(bearer(fx.token))
    .set("Idempotency-Key", key)
    .send({
      amountMinor: DEPOSIT_MINOR,
      method: "CASH",
      currency: "USD",
    });
}

async function finalInvoice(
  fx: Waiting,
  jobId: string,
  status: "DRAFT" | "ISSUED",
) {
  return prisma.invoice.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      jobId,
      serviceRequestId: fx.requestId,
      invoiceNumber: `FINAL-${++sequence}`,
      status,
      subtotalMinor: BigInt(TOTAL_MINOR),
      totalMinor: BigInt(TOTAL_MINOR),
      balanceDueMinor: BigInt(TOTAL_MINOR),
      currency: "USD",
    },
  });
}

async function outcome(fx: Waiting) {
  const where = { companyId: fx.companyId };
  return {
    jobs: await prisma.job.count({ where }),
    payments: await prisma.payment.count({ where }),
    refunds: await prisma.refund.count({ where }),
    credits: await prisma.invoiceCreditApplication.count({ where }),
    notes: await prisma.jobNote.count({ where }),
  };
}

describe("older revision's deposit paid after a newer revision has the job", () => {
  it("staff payment records on the existing job, once, with no second job", async () => {
    const fx = await setupWaitingDeposit();
    const job = await jobFromRevision(fx);

    expect((await payByStaff(fx, `staff-${fx.deposit.id}`)).status).toBe(201);
    expect((await payByStaff(fx, `staff-${fx.deposit.id}`)).status).toBe(201);

    expect(await outcome(fx)).toEqual({
      jobs: 1,
      payments: 1,
      refunds: 0,
      credits: 0,
      notes: 1,
    });
    const note = await prisma.jobNote.findFirstOrThrow({
      where: { companyId: fx.companyId, jobId: job.id },
    });
    expect(note.visibility).toBe("INTERNAL");
    expect(note.body).toContain(fx.deposit.invoiceNumber);
  });

  it("online checkout settlement does the same and replays safely", async () => {
    const fx = await setupWaitingDeposit();
    await jobFromRevision(fx);
    const session = await sessions.createCheckoutSession({
      companyId: fx.companyId,
      invoiceId: fx.deposit.id,
      idempotencyKey: `checkout-${fx.deposit.id}`,
    });

    const first = await sessions.settlePaymentSession(
      session.providerSessionId,
      {},
    );
    const replay = await sessions.settlePaymentSession(
      session.providerSessionId,
      {},
    );

    expect(first.settled).toBe(true);
    expect(replay.alreadySettled).toBe(true);
    expect(await outcome(fx)).toEqual({
      jobs: 1,
      payments: 1,
      refunds: 0,
      credits: 0,
      notes: 1,
    });
  });

  it("is credited when the job's invoice is generated later", async () => {
    const fx = await setupWaitingDeposit();
    const job = await jobFromRevision(fx);
    expect((await payByStaff(fx, `later-${fx.deposit.id}`)).status).toBe(201);
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });

    const generated = await request(app)
      .post(`/api/v1/invoices/from-job/${job.id}`)
      .set(bearer(fx.token))
      .send({});

    expect(generated.status).toBeLessThan(300);
    expect(generated.body.data.balanceDueMinor).toBe(
      String(TOTAL_MINOR - DEPOSIT_MINOR),
    );
  });

  it.each(["DRAFT", "ISSUED"] as const)(
    "credits a %s invoice the job already has",
    async (status) => {
      const fx = await setupWaitingDeposit();
      const job = await jobFromRevision(fx);
      const invoice = await finalInvoice(fx, job.id, status);

      expect((await payByStaff(fx, `final-${invoice.id}`)).status).toBe(201);

      const after = await prisma.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
      });
      expect(after.balanceDueMinor).toBe(BigInt(TOTAL_MINOR - DEPOSIT_MINOR));
      expect(after.status).toBe(
        status === "DRAFT" ? "DRAFT" : "PARTIALLY_PAID",
      );
      expect(await outcome(fx)).toMatchObject({ jobs: 1, credits: 1 });
    },
  );

  it("keeps the money unapplied and unrefunded when the job is cancelled", async () => {
    const fx = await setupWaitingDeposit();
    const job = await jobFromRevision(fx);
    const invoice = await finalInvoice(fx, job.id, "ISSUED");
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "CANCELLED" },
    });

    expect((await payByStaff(fx, `cancel-${invoice.id}`)).status).toBe(201);

    expect(await outcome(fx)).toEqual({
      jobs: 1,
      payments: 1,
      refunds: 0,
      credits: 0,
      notes: 1,
    });
    const note = await prisma.jobNote.findFirstOrThrow({
      where: { companyId: fx.companyId, jobId: job.id },
    });
    expect(note.body).toContain("cancelled");
  });

  it("writes nothing for a cancelled company's checkout", async () => {
    const fx = await setupWaitingDeposit();
    await jobFromRevision(fx);
    const session = await sessions.createCheckoutSession({
      companyId: fx.companyId,
      invoiceId: fx.deposit.id,
      idempotencyKey: `held-${fx.deposit.id}`,
    });
    await prisma.company.update({
      where: { id: fx.companyId },
      data: { cancelledAt: new Date() },
    });

    const result = await sessions.settlePaymentSession(
      session.providerSessionId,
      {},
    );

    expect(result.held).toBe(true);
    expect(await outcome(fx)).toEqual({
      jobs: 1,
      payments: 0,
      refunds: 0,
      credits: 0,
      notes: 0,
    });
  });

  it("touches only the paying company's job", async () => {
    const other = await setupWaitingDeposit();
    await jobFromRevision(other);
    const fx = await setupWaitingDeposit();
    await jobFromRevision(fx);

    expect((await payByStaff(fx, `tenant-${fx.deposit.id}`)).status).toBe(201);

    expect(await outcome(other)).toMatchObject({ payments: 0, notes: 0 });
    expect((await payByStaff(other, `foreign-${fx.deposit.id}`)).status).toBe(
      201,
    );
    const foreign = await request(app)
      .post(`/api/v1/invoices/${fx.deposit.id}/payments`)
      .set(bearer(other.token))
      .set("Idempotency-Key", `intruder-${fx.deposit.id}`)
      .send({
        amountMinor: DEPOSIT_MINOR,
        method: "CASH",
        currency: "USD",
      });
    expect(foreign.status).toBe(404);
  });

  it("records one payment and one note from parallel retries", async () => {
    const fx = await setupWaitingDeposit();
    await jobFromRevision(fx);

    await Promise.all(
      Array.from({ length: 4 }, () => payByStaff(fx, `race-${fx.deposit.id}`)),
    );

    expect(await outcome(fx)).toMatchObject({
      jobs: 1,
      payments: 1,
      notes: 1,
    });
  });

  it("still creates the job when no revision has one", async () => {
    const fx = await setupWaitingDeposit();

    expect((await payByStaff(fx, `normal-${fx.deposit.id}`)).status).toBe(201);

    expect(await outcome(fx)).toMatchObject({ jobs: 1, notes: 0 });
  });
});
