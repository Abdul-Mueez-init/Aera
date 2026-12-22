/**
 * B1 batch 2 - a cancelled (read-only) company's payments are held.
 *
 * Retries and ledger commits wait without using up attempts. Verified webhooks
 * are stored unapplied and applied after reopen, even if the checkout expired
 * meanwhile. The sandbox Pay button refuses before any money moves.
 *
 * Env flags are set before src imports because env.ts parses once.
 */
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.ONLINE_PAYMENTS_ENABLED = "true";
process.env.PAYMENT_PROVIDER = "sandbox";
process.env.PAYMENT_WEBHOOK_SECRET = "cancelled-payments-secret";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let app: App;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let sandbox: typeof import("../src/modules/payments/sandbox.provider.js");
let sessions: typeof import("../src/modules/payments/payment-session.service.js");
let operations: typeof import("../src/modules/payments/payment-operation.service.js");

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  sandbox = await import("../src/modules/payments/sandbox.provider.js");
  sessions = await import("../src/modules/payments/payment-session.service.js");
  operations =
    await import("../src/modules/payments/payment-operation.service.js");
}, 60000);

// The payment sweeps take the oldest rows across all companies, so rows left
// behind by other suites would crowd out this file's own.
beforeEach(async () => {
  await prisma.providerWebhookEvent.deleteMany({});
  await prisma.paymentSession.deleteMany({});
  await prisma.paymentOperation.deleteMany({});
});

const PASSWORD = "correct-horse-battery-staple";
const PAST = new Date(Date.now() - 60 * 60 * 1000);

let seq = 0;
function unique() {
  seq += 1;
  return `${Date.now()}-${seq}-${Math.floor(Math.random() * 1_000_000)}`;
}

async function seed() {
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `cp-${unique()}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: "Cp",
      companyName: `Cp ${unique()}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  const auth = { Authorization: `Bearer ${res.body.data.accessToken}` };
  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Casey", lastName: "Customer" },
  });
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      customerId: customer.id,
      invoiceNumber: `INV-${unique()}`,
      status: "ISSUED",
      subtotalMinor: 20_000n,
      totalMinor: 20_000n,
      balanceDueMinor: 20_000n,
      currency: "USD",
      issuedAt: new Date(),
    },
  });
  return { companyId, auth, invoiceId: invoice.id };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

async function cancel(fx: Fixture) {
  const res = await request(app)
    .post("/api/v1/companies/current/cancel")
    .set(fx.auth)
    .send({ password: PASSWORD });
  expect(res.status).toBe(200);
}

async function reopen(fx: Fixture) {
  const res = await request(app)
    .post("/api/v1/companies/current/reactivate")
    .set(fx.auth)
    .send({});
  expect(res.status).toBe(200);
}

function checkout(fx: Fixture) {
  return sessions.createCheckoutSession({
    companyId: fx.companyId,
    invoiceId: fx.invoiceId,
    idempotencyKey: `co-${unique()}`,
  });
}

function webhook(
  type: string,
  data: Record<string, string>,
  eventId = `evt_${unique()}`,
) {
  const body = Buffer.from(JSON.stringify({ eventId, type, data }), "utf8");
  return request(app)
    .post("/api/v1/payments/webhook/sandbox")
    .set(sandbox.sandboxWebhookHeaders(body, "cancelled-payments-secret"))
    .send(body.toString("utf8"));
}

/** Makes stored events old enough for the retry sweep to pick them up. */
async function ageEvents() {
  await prisma.providerWebhookEvent.updateMany({
    data: { receivedAt: PAST },
  });
}

async function expectUnpaid(fx: Fixture) {
  const invoice = await prisma.invoice.findUniqueOrThrow({
    where: { id: fx.invoiceId },
  });
  expect(invoice.status).toBe("ISSUED");
  expect(invoice.amountPaidMinor).toBe(0n);
  expect(
    await prisma.payment.count({ where: { invoiceId: fx.invoiceId } }),
  ).toBe(0);
}

async function expectPaid(fx: Fixture) {
  const invoice = await prisma.invoice.findUniqueOrThrow({
    where: { id: fx.invoiceId },
  });
  expect(invoice.status).toBe("PAID");
  expect(invoice.amountPaidMinor).toBe(20_000n);
  expect(
    await prisma.payment.count({ where: { invoiceId: fx.invoiceId } }),
  ).toBe(1);
}

function operation(fx: Fixture, data: Record<string, unknown> = {}) {
  return prisma.paymentOperation.create({
    data: {
      companyId: fx.companyId,
      invoiceId: fx.invoiceId,
      amountMinor: 1_000n,
      currency: "USD",
      method: "CASH",
      provider: "manual",
      idempotencyKey: `op-${unique()}`,
      ...data,
    },
  });
}

function spyProvider() {
  const recordPayment = vi.fn(async () => ({
    providerPaymentId: `pi_${unique()}`,
  }));
  return { name: "manual", recordPayment };
}

describe("cancelled company: payment operations", () => {
  it("holds retries and ledger commits without using attempts, then resumes", async () => {
    const fx = await seed();
    await operation(fx);
    await operation(fx, { status: "FAILED", retryCount: 2 });
    await operation(fx, {
      status: "PROVIDER_ACCEPTED",
      providerPaymentId: `pi_${unique()}`,
    });
    const read = () =>
      prisma.paymentOperation.findMany({
        where: { companyId: fx.companyId },
        orderBy: { createdAt: "asc" },
      });
    const before = await read();
    await cancel(fx);

    const provider = spyProvider();
    await operations.processPendingPaymentOperations(provider);
    await operations.processPaymentOperation(before[0].id, provider);
    await operations.processProviderAcceptedOperations();

    expect(provider.recordPayment).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
    await expectUnpaid(fx);

    await reopen(fx);
    await operations.processPendingPaymentOperations(provider);
    await operations.processProviderAcceptedOperations();

    expect(provider.recordPayment).toHaveBeenCalledTimes(2);
    expect((await read()).map((row) => row.status)).toEqual([
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
    ]);
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: fx.invoiceId },
    });
    expect(invoice.amountPaidMinor).toBe(3_000n);
  });
});

describe("cancelled company: provider webhooks", () => {
  it("holds a payment and settles it after reopen even though the checkout expired", async () => {
    const fx = await seed();
    const session = await checkout(fx);
    await cancel(fx);

    const data = { providerSessionId: session.providerSessionId };
    const eventId = `evt_${unique()}`;
    const first = await webhook("checkout.completed", data, eventId);
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("held:company-cancelled");

    await ageEvents();
    expect((await sessions.sweepUnprocessedWebhookEvents()).retried).toBe(0);
    const replay = await webhook("checkout.completed", data, eventId);
    expect(replay.body.outcome).toBe("held:company-cancelled");
    const held = await prisma.providerWebhookEvent.findFirstOrThrow({
      where: { eventId },
    });
    expect(held).toMatchObject({
      companyId: fx.companyId,
      attempts: 0,
      processedAt: null,
    });

    await prisma.paymentSession.update({
      where: { id: session.id },
      data: { expiresAt: PAST, createdAt: PAST },
    });
    // A provider that has forgotten the checkout, as after a restart.
    const forgetful = {
      ...sandbox.sandboxPaymentProvider,
      retrieveCheckout: async () => ({ status: "EXPIRED" as const }),
    };
    expect((await sessions.sweepStalePaymentSessions(forgetful)).checked).toBe(
      0,
    );
    await expectUnpaid(fx);

    await reopen(fx);
    expect((await sessions.sweepStalePaymentSessions(forgetful)).expired).toBe(
      1,
    );
    expect(await sessions.sweepUnprocessedWebhookEvents()).toEqual({
      retried: 1,
      succeeded: 1,
    });
    await expectPaid(fx);
  });

  it("keeps a held payment settleable after a failed retry", async () => {
    const fx = await seed();
    const session = await checkout(fx);
    await cancel(fx);
    await webhook("checkout.completed", {
      providerSessionId: session.providerSessionId,
    });
    await expectUnpaid(fx);
    await reopen(fx);
    await prisma.paymentSession.update({
      where: { id: session.id },
      data: { status: "EXPIRED" },
    });
    await prisma.providerWebhookEvent.updateMany({
      data: { outcome: "held:error:connection lost", attempts: 1 },
    });

    await ageEvents();
    await sessions.sweepUnprocessedWebhookEvents();
    await expectPaid(fx);
  });

  it("holds expiry and refund events too", async () => {
    const fx = await seed();
    const session = await checkout(fx);
    const payment = await prisma.payment.create({
      data: {
        companyId: fx.companyId,
        invoiceId: fx.invoiceId,
        amountMinor: 500n,
        currency: "USD",
        method: "CARD",
        idempotencyKey: `pay-${unique()}`,
      },
    });
    const refund = await prisma.refund.create({
      data: {
        companyId: fx.companyId,
        paymentId: payment.id,
        invoiceId: fx.invoiceId,
        amountMinor: 500n,
        reason: "Goodwill",
        providerRefundId: `re_${unique()}`,
      },
    });
    const state = async () => [
      (
        await prisma.paymentSession.findUniqueOrThrow({
          where: { id: session.id },
        })
      ).status,
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } }))
        .status,
    ];
    await cancel(fx);

    await webhook("checkout.expired", {
      providerSessionId: session.providerSessionId,
    });
    await webhook("refund.succeeded", { refundId: refund.providerRefundId! });
    expect(await state()).toEqual(["OPEN", "PENDING"]);

    await reopen(fx);
    await ageEvents();
    await sessions.sweepUnprocessedWebhookEvents();
    expect(await state()).toEqual(["EXPIRED", "COMPLETED"]);
  });
});

describe("cancelled company: sandbox Pay", () => {
  it("refuses before the checkout is marked paid, and works after reopen", async () => {
    const fx = await seed();
    const session = await checkout(fx);
    const pay = () =>
      request(app).post(
        `/api/v1/payments/sandbox/checkout/${session.providerSessionId}/pay`,
      );
    await cancel(fx);

    const refused = await pay();
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("COMPANY_CANCELLED");
    const remote = await sandbox.sandboxPaymentProvider.retrieveCheckout!(
      session.providerSessionId,
    );
    expect(remote.status).toBe("OPEN");
    await expectUnpaid(fx);

    await reopen(fx);
    expect((await pay()).status).toBe(200);
    await expectPaid(fx);
  });
});

describe("tenant isolation and active companies", () => {
  it("keeps an active company settling while another is cancelled", async () => {
    const cancelled = await seed();
    const active = await seed();
    const heldSession = await checkout(cancelled);
    const liveSession = await checkout(active);
    const heldOp = await operation(cancelled);
    const liveOp = await operation(active);
    await cancel(cancelled);

    await webhook("checkout.completed", {
      providerSessionId: heldSession.providerSessionId,
    });
    const live = await webhook("checkout.completed", {
      providerSessionId: liveSession.providerSessionId,
    });
    expect(live.body.outcome).toBe("settled");
    await expectPaid(active);
    await expectUnpaid(cancelled);

    await operations.processPendingPaymentOperations(spyProvider(), 1);
    const status = async (id: string) =>
      (await prisma.paymentOperation.findUniqueOrThrow({ where: { id } }))
        .status;
    // The held row is older; it must not occupy the sweep's only slot.
    expect(await status(liveOp.id)).toBe("PROVIDER_ACCEPTED");
    expect(await status(heldOp.id)).toBe("PENDING");
  });

  it("still rejects a payment for an expired checkout that was never held", async () => {
    const fx = await seed();
    const session = await checkout(fx);
    await prisma.paymentSession.update({
      where: { id: session.id },
      data: { status: "EXPIRED" },
    });

    const res = await webhook("checkout.completed", {
      providerSessionId: session.providerSessionId,
    });
    expect(res.body.outcome).toContain("error:");
    await expectUnpaid(fx);
  });
});
