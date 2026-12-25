/**
 * A revision of an accepted quote can be sent without cancel/reopen, and a
 * deposit paid while the request is not open for a job is still recorded.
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

const DEPOSIT = 5_000;
const OLD_TOTAL = 12_500;
const NEW_TOTAL = 20_000;

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

let sequence = 0;

async function setup() {
  const id = `${Date.now()}-${++sequence}`;
  const registered = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `accepted-${id}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: "Accepted",
      companyName: `Accepted Revision ${id}`,
    });
  expect(registered.status).toBe(201);
  const token = registered.body.data.accessToken as string;
  const companyId = registered.body.data.company.id as string;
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
  return {
    token,
    companyId,
    customerId: customer.id,
    requestId: serviceRequest.id,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

const withDeposit = { depositType: "FIXED", depositValue: DEPOSIT };

async function createQuote(fx: Fixture, extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post("/api/v1/quotes")
    .set(bearer(fx.token))
    .send({
      customerId: fx.customerId,
      serviceRequestId: fx.requestId,
      kind: "REPAIR",
      currency: "USD",
      items: [
        { description: "Capacitor", quantity: "1", unitPriceMinor: OLD_TOTAL },
      ],
      ...extra,
    });
  expect(res.body.error ?? null).toEqual(null);
  return res.body.data.id as string;
}

function send(token: string, quoteId: string) {
  return request(app)
    .post(`/api/v1/quotes/${quoteId}/send`)
    .set(bearer(token))
    .send({});
}

async function sendOk(fx: Fixture, quoteId: string) {
  const res = await send(fx.token, quoteId);
  expect(res.body.error ?? null).toEqual(null);
}

async function respond(
  fx: Fixture,
  quoteId: string,
  action: "APPROVED" | "DECLINED" = "APPROVED",
) {
  const res = await request(app)
    .post(`/api/v1/quotes/${quoteId}/respond`)
    .set(bearer(fx.token))
    .send({ action, reason: "By phone" });
  expect(res.body.error ?? null).toEqual(null);
}

async function revise(fx: Fixture, quoteId: string) {
  const res = await request(app)
    .post(`/api/v1/quotes/${quoteId}/revise`)
    .set(bearer(fx.token));
  expect(res.status).toBe(201);
  const id = res.body.data.id as string;
  const updated = await request(app)
    .patch(`/api/v1/quotes/${id}`)
    .set(bearer(fx.token))
    .send({
      kind: res.body.data.kind,
      currency: "USD",
      ...withDeposit,
      items: [
        { description: "Compressor", quantity: "1", unitPriceMinor: NEW_TOTAL },
      ],
    });
  expect(updated.body.error ?? null).toEqual(null);
  return id;
}

async function approvedQuote() {
  const fx = await setup();
  const q1 = await createQuote(fx, withDeposit);
  await sendOk(fx, q1);
  await respond(fx, q1);
  return { fx, q1 };
}

async function cancelRequest(fx: Fixture, actions = ["cancel", "reopen"]) {
  for (const action of actions) {
    const res = await request(app)
      .post(`/api/v1/service-requests/${fx.requestId}/${action}`)
      .set(bearer(fx.token))
      .send({ reason: "Re-quoting" });
    expect(res.body.error ?? null).toEqual(null);
  }
}

function depositFor(fx: Fixture, quoteId: string) {
  return prisma.invoice.findFirstOrThrow({
    where: { companyId: fx.companyId, quoteId, kind: "DEPOSIT" },
  });
}

async function payDeposit(fx: Fixture, quoteId: string) {
  const invoice = await depositFor(fx, quoteId);
  const res = await request(app)
    .post(`/api/v1/invoices/${invoice.id}/payments`)
    .set(bearer(fx.token))
    .set("Idempotency-Key", `pay-${invoice.id}`)
    .send({ amountMinor: DEPOSIT, method: "CASH", currency: "USD" });
  expect(res.body.error ?? null).toEqual(null);
}

async function state(fx: Fixture) {
  const where = { companyId: fx.companyId };
  const [serviceRequest, jobs, payments, deposits] = await Promise.all([
    prisma.serviceRequest.findUniqueOrThrow({ where: { id: fx.requestId } }),
    prisma.job.findMany({ where }),
    prisma.payment.count({ where }),
    prisma.invoice.findMany({ where: { ...where, kind: "DEPOSIT" } }),
  ]);
  return {
    request: serviceRequest.status,
    jobs,
    payments,
    deposits: deposits.map((invoice) => invoice.status),
  };
}

async function bill(fx: Fixture, jobId: string) {
  await prisma.job.update({
    where: { id: jobId },
    data: { status: "COMPLETED", completedAt: new Date() },
  });
  const res = await request(app)
    .post(`/api/v1/invoices/from-job/${jobId}`)
    .set(bearer(fx.token))
    .send({});
  expect(res.body.error ?? null).toEqual(null);
  return {
    total: res.body.data.totalMinor as string,
    balance: res.body.data.balanceDueMinor as string,
  };
}

const revisedBill = {
  total: String(NEW_TOTAL),
  balance: String(NEW_TOTAL - DEPOSIT),
};

describe("sending a revision on an accepted request", () => {
  it("sends without reopening, keeps one job and one deposit, bills the revision", async () => {
    const { fx, q1 } = await approvedQuote();
    await payDeposit(fx, q1);
    const q2 = await revise(fx, q1);

    await sendOk(fx, q2);
    expect((await state(fx)).request).toBe("ACCEPTED");
    await respond(fx, q2);

    const after = await state(fx);
    expect(after.jobs).toHaveLength(1);
    expect(after.deposits).toEqual(["PAID"]);
    expect(await bill(fx, after.jobs[0].id)).toEqual(revisedBill);
  });

  it("links the revision to the job made by the old deposit", async () => {
    const { fx, q1 } = await approvedQuote();
    const q2 = await revise(fx, q1);
    await sendOk(fx, q2);
    await payDeposit(fx, q1);
    await respond(fx, q2);

    const after = await state(fx);
    expect(after.jobs).toHaveLength(1);
    expect(after.deposits).toEqual(["PAID"]);
    expect(await bill(fx, after.jobs[0].id)).toEqual(revisedBill);
  });

  it("leaves the request accepted when the revision is declined", async () => {
    const { fx, q1 } = await approvedQuote();
    await payDeposit(fx, q1);
    const q2 = await revise(fx, q1);
    await sendOk(fx, q2);
    await respond(fx, q2, "DECLINED");

    const after = await state(fx);
    expect(after.request).toBe("ACCEPTED");
    expect((await bill(fx, after.jobs[0].id)).total).toBe(String(OLD_TOTAL));
  });

  it("sends a revision of an unapproved revision, once only", async () => {
    const { fx, q1 } = await approvedQuote();
    const q2 = await revise(fx, q1);
    await sendOk(fx, q2);
    const q3 = await revise(fx, q2);
    await sendOk(fx, q3);

    const again = await send(fx.token, q3);
    expect(again.body.error?.code).toBe("QUOTE_NOT_SENDABLE");
    expect((await state(fx)).request).toBe("ACCEPTED");
  });

  it("still refuses quotes that do not revise the accepted one", async () => {
    const fx = await setup();
    const q1 = await createQuote(fx);
    const other = await createQuote(fx);
    await sendOk(fx, q1);
    await sendOk(fx, other);
    await respond(fx, other, "DECLINED");
    await respond(fx, q1);

    for (const quoteId of [await revise(fx, other), await createQuote(fx)]) {
      const res = await send(fx.token, quoteId);
      expect(res.body.error?.code).toBe("REQUEST_INVALID_TRANSITION");
    }
    expect((await state(fx)).jobs).toHaveLength(1);
  });

  it("refuses another company and a cancelled company", async () => {
    const { fx, q1 } = await approvedQuote();
    const q2 = await revise(fx, q1);
    const stranger = await setup();
    expect((await send(stranger.token, q2)).status).toBe(404);

    await prisma.company.update({
      where: { id: fx.companyId },
      data: { cancelledAt: new Date() },
    });
    expect((await send(fx.token, q2)).body.error?.code).toBe(
      "COMPANY_CANCELLED",
    );
    const draft = await prisma.quote.findUniqueOrThrow({ where: { id: q2 } });
    expect(draft.status).toBe("DRAFT");
  });
});

describe("old deposit paid while the request is not open for a job", () => {
  it("records the payment once and holds it for the revision", async () => {
    const { fx, q1 } = await approvedQuote();
    await cancelRequest(fx);

    await payDeposit(fx, q1);
    await payDeposit(fx, q1);

    const held = await state(fx);
    expect(held.request).toBe("SUBMITTED");
    expect(held.jobs).toHaveLength(0);
    expect(held.payments).toBe(1);
    expect(held.deposits).toEqual(["PAID"]);

    const q2 = await revise(fx, q1);
    await sendOk(fx, q2);
    await respond(fx, q2);

    const after = await state(fx);
    expect(after.jobs.map((job) => job.sourceQuoteId)).toEqual([q2]);
    // The revision carries deposit terms, but no second deposit is asked for.
    expect(after.deposits).toEqual(["PAID"]);
    expect(await bill(fx, after.jobs[0].id)).toEqual(revisedBill);
  });

  it("settles an online checkout the same way and replays safely", async () => {
    const { fx, q1 } = await approvedQuote();
    const invoice = await depositFor(fx, q1);
    const session = await sessions.createCheckoutSession({
      companyId: fx.companyId,
      invoiceId: invoice.id,
      idempotencyKey: `checkout-${invoice.id}`,
    });
    await cancelRequest(fx);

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
    const held = await state(fx);
    expect(held.payments).toBe(1);
    expect(held.jobs).toHaveLength(0);
    expect(held.deposits).toEqual(["PAID"]);
  });

  it("records the payment on a request left cancelled", async () => {
    const { fx, q1 } = await approvedQuote();
    await cancelRequest(fx, ["cancel"]);

    await payDeposit(fx, q1);

    const after = await state(fx);
    expect(after.request).toBe("CANCELLED");
    expect(after.jobs).toHaveLength(0);
    expect(after.payments).toBe(1);
    expect(after.deposits).toEqual(["PAID"]);
  });
});
