/**
 * The latest approved quote revision is the contract: it never makes a second
 * job, the existing job bills only it, and an older revision's deposit neither
 * cancels it nor creates a job on the old terms.
 *
 * Flags must be set BEFORE src imports (env.ts parses once at load).
 */
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

process.env.REQUESTS_ENABLED = "true";
process.env.QUOTE_BEFORE_JOB_ENABLED = "true";
process.env.DEPOSITS_ENABLED = "true";

let app: ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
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
      email: `owner-${id}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: "Revision",
      companyName: `Revision Billing ${id}`,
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
    addressId: address.id,
    requestId: serviceRequest.id,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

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

const withDeposit = { depositType: "FIXED", depositValue: DEPOSIT };

async function sendAndApprove(fx: Fixture, quoteId: string) {
  const sent = await request(app)
    .post(`/api/v1/quotes/${quoteId}/send`)
    .set(bearer(fx.token))
    .send({});
  expect(sent.body.error ?? null).toEqual(null);
  const approved = await request(app)
    .post(`/api/v1/quotes/${quoteId}/respond`)
    .set(bearer(fx.token))
    .send({ action: "APPROVED", reason: "Approved by phone" });
  expect(approved.body.error ?? null).toEqual(null);
}

/** An accepted request cannot be quoted again until cancelled and reopened. */
async function reopenRequest(fx: Fixture) {
  for (const action of ["cancel", "reopen"]) {
    const res = await request(app)
      .post(`/api/v1/service-requests/${fx.requestId}/${action}`)
      .set(bearer(fx.token))
      .send({ reason: "Re-quoting" });
    expect(res.body.error ?? null).toEqual(null);
  }
}

/** A repriced revision of `quoteId`, left as a draft. */
async function revise(
  fx: Fixture,
  quoteId: string,
  totalMinor = NEW_TOTAL,
  deposit = false,
) {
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
      ...(deposit ? withDeposit : {}),
      items: [
        {
          description: "Compressor",
          quantity: "1",
          unitPriceMinor: totalMinor,
        },
      ],
    });
  expect(updated.body.error ?? null).toEqual(null);
  return id;
}

function depositFor(fx: Fixture, quoteId: string) {
  return prisma.invoice.findFirstOrThrow({
    where: { companyId: fx.companyId, quoteId, kind: "DEPOSIT" },
  });
}

async function payDeposit(fx: Fixture, quoteId: string, key?: string) {
  const invoice = await depositFor(fx, quoteId);
  const res = await request(app)
    .post(`/api/v1/invoices/${invoice.id}/payments`)
    .set(bearer(fx.token))
    .set("Idempotency-Key", key ?? `pay-${invoice.id}`)
    .send({ amountMinor: DEPOSIT, method: "CASH", currency: "USD" });
  expect(res.body.error ?? null).toEqual(null);
}

function jobs(fx: Fixture) {
  return prisma.job.findMany({ where: { companyId: fx.companyId } });
}

async function completeAndInvoice(fx: Fixture, jobId: string) {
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
    lines: (res.body.data.items as { description: string }[]).map(
      (item) => item.description,
    ),
  };
}

const revisedBill = {
  total: String(NEW_TOTAL),
  balance: String(NEW_TOTAL - DEPOSIT),
  lines: ["Compressor"],
};

/** Q1 has a paid deposit and therefore a job. */
async function jobWithPaidDeposit() {
  const fx = await setup();
  const q1 = await createQuote(fx, withDeposit);
  await sendAndApprove(fx, q1);
  await payDeposit(fx, q1);
  const [job] = await jobs(fx);
  return { fx, q1, jobId: job.id };
}

describe("revision approved after the quote already has a job", () => {
  it("keeps one job, bills the revision and keeps the deposit credit", async () => {
    const { fx, q1, jobId } = await jobWithPaidDeposit();
    await reopenRequest(fx);
    await sendAndApprove(fx, await revise(fx, q1));

    expect(await jobs(fx)).toHaveLength(1);
    expect(await completeAndInvoice(fx, jobId)).toEqual(revisedBill);
  });

  it("does not ask for a second deposit when the revision keeps the terms", async () => {
    const { fx, q1, jobId } = await jobWithPaidDeposit();
    await reopenRequest(fx);
    await sendAndApprove(fx, await revise(fx, q1, NEW_TOTAL, true));

    expect(await jobs(fx)).toHaveLength(1);
    expect(
      await prisma.invoice.count({
        where: { companyId: fx.companyId, kind: "DEPOSIT" },
      }),
    ).toBe(1);
    expect(await completeAndInvoice(fx, jobId)).toEqual(revisedBill);
  });

  it("links a revision drafted before the job existed", async () => {
    const fx = await setup();
    const q1 = await createQuote(fx, withDeposit);
    await sendAndApprove(fx, q1);
    await reopenRequest(fx);
    const q2 = await revise(fx, q1);
    const sent = await request(app)
      .post(`/api/v1/quotes/${q2}/send`)
      .set(bearer(fx.token))
      .send({});
    expect(sent.body.error ?? null).toEqual(null);
    await payDeposit(fx, q1);
    const [job] = await jobs(fx);
    const approved = await request(app)
      .post(`/api/v1/quotes/${q2}/respond`)
      .set(bearer(fx.token))
      .send({ action: "APPROVED", reason: "Approved by phone" });
    expect(approved.body.error ?? null).toEqual(null);

    expect(await jobs(fx)).toHaveLength(1);
    expect(await completeAndInvoice(fx, job.id)).toEqual(revisedBill);
  });

  it("bills only the last of several revisions", async () => {
    const { fx, q1, jobId } = await jobWithPaidDeposit();
    await reopenRequest(fx);
    const q2 = await revise(fx, q1, 15_000);
    await sendAndApprove(fx, q2);
    await reopenRequest(fx);
    await sendAndApprove(fx, await revise(fx, q2));

    expect(await jobs(fx)).toHaveLength(1);
    expect(await completeAndInvoice(fx, jobId)).toEqual(revisedBill);
  });

  it("still adds a change order on top of the revision", async () => {
    const { fx, q1, jobId } = await jobWithPaidDeposit();
    await reopenRequest(fx);
    await sendAndApprove(fx, await revise(fx, q1));
    await reopenRequest(fx);
    await sendAndApprove(
      fx,
      await createQuote(fx, {
        jobId,
        kind: "CHANGE_ORDER",
        items: [
          { description: "Drain line", quantity: "1", unitPriceMinor: 3_000 },
        ],
      }),
    );

    const bill = await completeAndInvoice(fx, jobId);
    expect(bill.total).toBe(String(NEW_TOTAL + 3_000));
    expect([...bill.lines].sort()).toEqual(["Compressor", "Drain line"]);
  });

  it("still asks for the deposit when no earlier version was approved", async () => {
    const fx = await setup();
    const job = await prisma.job.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        serviceAddressId: fx.addressId,
        jobNumber: 900,
        serviceType: "AC repair",
        problemDescription: "Warm air",
      },
    });
    const q1 = await createQuote(fx, {
      serviceRequestId: undefined,
      jobId: job.id,
      ...withDeposit,
    });
    const sent = await request(app)
      .post(`/api/v1/quotes/${q1}/send`)
      .set(bearer(fx.token))
      .send({});
    expect(sent.body.error ?? null).toEqual(null);
    const q2 = await revise(fx, q1, NEW_TOTAL, true);
    await sendAndApprove(fx, q2);

    expect((await depositFor(fx, q2)).status).toBe("ISSUED");
    expect(await jobs(fx)).toHaveLength(1);
  });
});

describe("cancelling an old revision's deposit", () => {
  async function cancelAndReadRequest(fx: Fixture, quoteId: string) {
    const invoice = await depositFor(fx, quoteId);
    const res = await request(app)
      .post(`/api/v1/invoices/${invoice.id}/cancel-deposit`)
      .set(bearer(fx.token))
      .send({ reason: "Superseded", refund: false });
    expect(res.body.error ?? null).toEqual(null);
    const serviceRequest = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: fx.requestId },
    });
    return serviceRequest.status;
  }

  async function revisedWhileUnpaid(deposit: boolean) {
    const fx = await setup();
    const q1 = await createQuote(fx, withDeposit);
    await sendAndApprove(fx, q1);
    await reopenRequest(fx);
    await sendAndApprove(fx, await revise(fx, q1, NEW_TOTAL, deposit));
    return { fx, q1 };
  }

  it("leaves the request alone when a newer revision has the job", async () => {
    const { fx, q1 } = await revisedWhileUnpaid(false);
    expect(await jobs(fx)).toHaveLength(1);

    expect(await cancelAndReadRequest(fx, q1)).toBe("ACCEPTED");
  });

  it("leaves the request alone when a newer revision is approved and waiting", async () => {
    const { fx, q1 } = await revisedWhileUnpaid(true);
    expect(await jobs(fx)).toHaveLength(0);

    expect(await cancelAndReadRequest(fx, q1)).toBe("ACCEPTED");
  });

  it("still cancels the request when there is no newer version", async () => {
    const fx = await setup();
    const q1 = await createQuote(fx, withDeposit);
    await sendAndApprove(fx, q1);

    expect(await cancelAndReadRequest(fx, q1)).toBe("CANCELLED");
  });
});

describe("old deposit paid while a newer approved revision has no job", () => {
  it("creates one job from the newer revision and bills it", async () => {
    const fx = await setup();
    const q1 = await createQuote(fx, withDeposit);
    await sendAndApprove(fx, q1);
    await reopenRequest(fx);
    const q2 = await revise(fx, q1, NEW_TOTAL, true);
    await sendAndApprove(fx, q2);

    await payDeposit(fx, q1, `old-${q1}`);
    await payDeposit(fx, q1, `old-${q1}`);

    const made = await jobs(fx);
    expect(made.map((job) => job.sourceQuoteId)).toEqual([q2]);
    expect(await completeAndInvoice(fx, made[0].id)).toEqual(revisedBill);
  });

  it("makes one job when the old deposit and the revision's arrive together", async () => {
    const fx = await setup();
    const q1 = await createQuote(fx, withDeposit);
    await sendAndApprove(fx, q1);
    await reopenRequest(fx);
    const q2 = await revise(fx, q1, NEW_TOTAL, true);
    await sendAndApprove(fx, q2);

    await Promise.all([payDeposit(fx, q1), payDeposit(fx, q2)]);

    const made = await jobs(fx);
    expect(made.map((job) => job.sourceQuoteId)).toEqual([q2]);
    expect((await completeAndInvoice(fx, made[0].id)).balance).toBe(
      String(NEW_TOTAL - 2 * DEPOSIT),
    );
  });
});
