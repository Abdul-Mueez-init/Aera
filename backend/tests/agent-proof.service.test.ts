/**
 * Phase 3.4, Batch A - getAgentProof: the owner's proof numbers for the AI
 * voice agent, from the shop's own rows only.
 *
 * Proves: an empty shop gets zeros (and hasEverTakenRequest=false); requests
 * are counted per triage level, with pre-3.3 / unreadable metadata reported as
 * notRecorded, never guessed; a request is "converted" only by a job that is
 * not cancelled (direct link or via the source quote); collected money is the
 * net of payments and COMPLETED refunds on invoices linked to those requests
 * (by request, job or quote), counted "so far" even when paid after the
 * period, with other-currency payments counted but not added; requests and
 * money the agent did not take are never included; the period window decides
 * which requests are in; one company never sees another's numbers; and a
 * cancelled company still reads.
 *
 * Route/role enforcement (OWNER only, 401/403, 422 on a bad `days`) is NOT in
 * this file - see the batch notes: it needs the repo's staff-token test helper.
 *
 * Needs the test database (.env.test with DIRECT_URL), like every backend test.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Proof = typeof import("../src/modules/reports/agent-proof.service.js");

let prisma: Prisma;
let credentials: Credentials;
let proof: Proof;

beforeAll(async () => {
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  proof = await import("../src/modules/reports/agent-proof.service.js");
}, 120_000);

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

interface Shop {
  companyId: string;
  credentialId: string;
  customerId: string;
  addressId: string;
  next: () => number;
}

async function createShop(options: {
  label: string;
  cancelled?: boolean;
}): Promise<Shop> {
  const id = suffix(options.label);
  const company = await prisma.company.create({
    data: {
      name: `Shop ${id}`,
      slug: `shop-${id}`,
      timezone: "UTC",
      defaultCurrency: "USD",
      cancelledAt: options.cancelled ? new Date() : null,
    },
    select: { id: true },
  });
  const credential = await credentials.issueAgentCredential({
    companyId: company.id,
    label: options.label,
  });
  const customer = await prisma.customer.create({
    data: { companyId: company.id, firstName: "Maria", lastName: "Lopez" },
    select: { id: true },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId: company.id,
      customerId: customer.id,
      label: "Home",
      line1: "12 Elm St",
      city: "Austin",
      countryCode: "US",
    },
    select: { id: true },
  });
  let counter = 0;
  return {
    companyId: company.id,
    credentialId: credential.id,
    customerId: customer.id,
    addressId: address.id,
    next: () => (counter += 1),
  };
}

/** A phone request. `agent` also writes the AgentAction audit row. */
async function seedRequest(
  shop: Shop,
  options: {
    agent: boolean;
    metadata?: Record<string, string>;
    actionAt?: Date;
  },
) {
  const number = shop.next();
  const created = await prisma.serviceRequest.create({
    data: {
      companyId: shop.companyId,
      customerId: shop.customerId,
      serviceAddressId: shop.addressId,
      requestNumber: number,
      title: `No cooling ${number}`,
      description: "AC blows warm air",
      serviceCategory: "AC repair",
      source: "PHONE",
    },
    select: { id: true },
  });
  if (options.agent) {
    await prisma.agentAction.create({
      data: {
        companyId: shop.companyId,
        credentialId: shop.credentialId,
        action: "CREATE_REQUEST",
        callId: suffix("call"),
        customerId: shop.customerId,
        requestId: created.id,
        bodyFingerprint: suffix("fp"),
        metadata: options.metadata,
        createdAt: options.actionAt ?? daysAgo(1),
      },
    });
  }
  return created.id;
}

async function seedJob(
  shop: Shop,
  options: {
    requestId?: string;
    sourceQuoteId?: string;
    status: "NEW" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
  },
) {
  const job = await prisma.job.create({
    data: {
      companyId: shop.companyId,
      customerId: shop.customerId,
      serviceAddressId: shop.addressId,
      serviceRequestId: options.requestId,
      sourceQuoteId: options.sourceQuoteId,
      jobNumber: shop.next(),
      serviceType: "AC repair",
      problemDescription: "No cooling",
      status: options.status,
    },
    select: { id: true },
  });
  return job.id;
}

async function seedQuote(shop: Shop, requestId: string) {
  const quote = await prisma.quote.create({
    data: {
      companyId: shop.companyId,
      customerId: shop.customerId,
      serviceRequestId: requestId,
      subtotalMinor: 5000n,
      totalMinor: 5000n,
      currency: "USD",
    },
    select: { id: true },
  });
  return quote.id;
}

async function seedInvoice(
  shop: Shop,
  link: { jobId?: string; quoteId?: string; requestId?: string },
) {
  const invoice = await prisma.invoice.create({
    data: {
      companyId: shop.companyId,
      customerId: shop.customerId,
      jobId: link.jobId,
      quoteId: link.quoteId,
      serviceRequestId: link.requestId,
      invoiceNumber: `INV-${shop.next()}-${suffix("n")}`,
      subtotalMinor: 100_00n,
      totalMinor: 100_00n,
      balanceDueMinor: 100_00n,
      currency: "USD",
    },
    select: { id: true },
  });
  return invoice.id;
}

// Test seeding only: product code never writes a Payment outside the
// PaymentOperation pipeline (rules.md section 8).
async function seedPayment(
  shop: Shop,
  invoiceId: string,
  amountMinor: bigint,
  options: { currency?: string; receivedAt?: Date } = {},
) {
  const payment = await prisma.payment.create({
    data: {
      companyId: shop.companyId,
      invoiceId,
      amountMinor,
      currency: options.currency ?? "USD",
      method: "CASH",
      idempotencyKey: suffix("pay"),
      receivedAt: options.receivedAt,
    },
    select: { id: true },
  });
  return payment.id;
}

async function seedRefund(
  shop: Shop,
  paymentId: string,
  invoiceId: string,
  amountMinor: bigint,
  status: "COMPLETED" | "PENDING",
) {
  await prisma.refund.create({
    data: {
      companyId: shop.companyId,
      paymentId,
      invoiceId,
      amountMinor,
      reason: "test",
      status,
    },
  });
}

describe("getAgentProof", () => {
  it("returns zeros for a shop the agent has never worked for", async () => {
    const shop = await createShop({ label: "proof-empty" });
    const result = await proof.getAgentProof(shop.companyId, 30);
    expect(result.hasEverTakenRequest).toBe(false);
    expect(result.requestsTakenByAi).toBe(0);
    expect(result.byTriage).toEqual({
      safety: 0,
      urgent: 0,
      normal: 0,
      notRecorded: 0,
    });
    expect(result.requestsConverted).toBe(0);
    expect(result.jobsCompleted).toBe(0);
    expect(result.collected.amountMinor).toBe("0");
    expect(result.currency).toBe("USD");
    // The response holds only counts and money: no call totals, no estimates.
    expect(Object.keys(result).sort()).toEqual(
      [
        "byTriage",
        "collected",
        "currency",
        "hasEverTakenRequest",
        "jobsCompleted",
        "period",
        "requestsConverted",
        "requestsTakenByAi",
      ].sort(),
    );
  });

  it("counts requests by triage and never guesses a missing level", async () => {
    const shop = await createShop({ label: "proof-triage" });
    await seedRequest(shop, { agent: true, metadata: { triage: "SAFETY" } });
    await seedRequest(shop, { agent: true, metadata: { triage: "URGENT" } });
    await seedRequest(shop, { agent: true, metadata: { triage: "URGENT" } });
    await seedRequest(shop, { agent: true, metadata: { triage: "NORMAL" } });
    await seedRequest(shop, { agent: true }); // pre-3.3 row: no metadata
    await seedRequest(shop, { agent: true, metadata: { triage: "PANIC" } });
    await seedRequest(shop, { agent: false }); // a human typed this one in

    const result = await proof.getAgentProof(shop.companyId, 30);
    expect(result.hasEverTakenRequest).toBe(true);
    expect(result.requestsTakenByAi).toBe(6);
    expect(result.byTriage).toEqual({
      safety: 1,
      urgent: 2,
      normal: 1,
      notRecorded: 2,
    });
  });

  it("converts only through a live job and nets money from the right invoices", async () => {
    const shop = await createShop({ label: "proof-money" });

    // A: direct job, completed, invoice by job; paid 100.00, 25.00 refunded,
    // a PENDING refund ignored, plus a EUR payment that is counted not added.
    const a = await seedRequest(shop, { agent: true });
    const jobA = await seedJob(shop, { requestId: a, status: "COMPLETED" });
    const invoiceA = await seedInvoice(shop, { jobId: jobA });
    const paymentA = await seedPayment(shop, invoiceA, 100_00n);
    await seedRefund(shop, paymentA, invoiceA, 25_00n, "COMPLETED");
    await seedRefund(shop, paymentA, invoiceA, 9_99n, "PENDING");
    await seedPayment(shop, invoiceA, 7_00n, { currency: "EUR" });

    // B: job spawned by a quote (no direct request link), still in progress;
    // a deposit invoice linked only by the quote, paid long ago.
    const b = await seedRequest(shop, { agent: true });
    const quoteB = await seedQuote(shop, b);
    await seedJob(shop, { sourceQuoteId: quoteB, status: "IN_PROGRESS" });
    const depositB = await seedInvoice(shop, { quoteId: quoteB });
    await seedPayment(shop, depositB, 30_00n, { receivedAt: daysAgo(200) });

    // C: only a cancelled job - not a conversion. D: nothing happened yet.
    const c = await seedRequest(shop, { agent: true });
    await seedJob(shop, { requestId: c, status: "CANCELLED" });
    await seedRequest(shop, { agent: true });

    // E: a human-entered request with a completed job and a paid invoice.
    // None of it may be credited to the agent.
    const e = await seedRequest(shop, { agent: false });
    const jobE = await seedJob(shop, { requestId: e, status: "COMPLETED" });
    const invoiceE = await seedInvoice(shop, { jobId: jobE });
    await seedPayment(shop, invoiceE, 500_00n);

    const result = await proof.getAgentProof(shop.companyId, 30);
    expect(result.requestsTakenByAi).toBe(4);
    expect(result.requestsConverted).toBe(2); // A and B
    expect(result.jobsCompleted).toBe(1); // A only
    // 100.00 - 25.00 + 30.00 = 105.00; E's 500.00 and the 7.00 EUR are out.
    expect(result.collected.amountMinor).toBe("10500");
    expect(result.collected.paymentsCount).toBe(2);
    expect(result.collected.excludedOtherCurrencyCount).toBe(1);
  });

  it("credits an invoice linked only by its service request", async () => {
    const shop = await createShop({ label: "proof-request-link" });
    const request = await seedRequest(shop, { agent: true });
    const invoice = await seedInvoice(shop, { requestId: request });
    await seedPayment(shop, invoice, 42_00n);

    const result = await proof.getAgentProof(shop.companyId, 30);
    expect(result.collected.amountMinor).toBe("4200");
    expect(result.requestsConverted).toBe(0); // paid, but no job was made
  });

  it("uses the period to choose which requests are in", async () => {
    const shop = await createShop({ label: "proof-period" });
    const recent = await seedRequest(shop, {
      agent: true,
      actionAt: daysAgo(3),
    });
    const old = await seedRequest(shop, { agent: true, actionAt: daysAgo(40) });
    await seedRequest(shop, { agent: true, actionAt: daysAgo(120) });
    const recentJob = await seedJob(shop, {
      requestId: recent,
      status: "COMPLETED",
    });
    const oldJob = await seedJob(shop, { requestId: old, status: "COMPLETED" });
    const recentInvoice = await seedInvoice(shop, { jobId: recentJob });
    const oldInvoice = await seedInvoice(shop, { jobId: oldJob });
    await seedPayment(shop, recentInvoice, 10_00n);
    await seedPayment(shop, oldInvoice, 20_00n);

    const week = await proof.getAgentProof(shop.companyId, 7);
    expect(week.period.days).toBe(7);
    expect(week.requestsTakenByAi).toBe(1);
    expect(week.collected.amountMinor).toBe("1000");

    const quarter = await proof.getAgentProof(shop.companyId, 90);
    expect(quarter.requestsTakenByAi).toBe(2);
    expect(quarter.requestsConverted).toBe(2);
    expect(quarter.collected.amountMinor).toBe("3000");

    // A quiet period is not "never used".
    const quiet = await createShop({ label: "proof-quiet" });
    await seedRequest(quiet, { agent: true, actionAt: daysAgo(200) });
    const none = await proof.getAgentProof(quiet.companyId, 30);
    expect(none.requestsTakenByAi).toBe(0);
    expect(none.hasEverTakenRequest).toBe(true);
  });

  it("never mixes two companies' numbers", async () => {
    const mine = await createShop({ label: "proof-tenant-a" });
    const theirs = await createShop({ label: "proof-tenant-b" });

    const mineRequest = await seedRequest(mine, { agent: true });
    const mineJob = await seedJob(mine, {
      requestId: mineRequest,
      status: "COMPLETED",
    });
    const mineInvoice = await seedInvoice(mine, { jobId: mineJob });
    await seedPayment(mine, mineInvoice, 11_00n);

    for (let index = 0; index < 3; index += 1) {
      const request = await seedRequest(theirs, {
        agent: true,
        metadata: { triage: "SAFETY" },
      });
      const job = await seedJob(theirs, {
        requestId: request,
        status: "COMPLETED",
      });
      const invoice = await seedInvoice(theirs, { jobId: job });
      await seedPayment(theirs, invoice, 99_00n);
    }

    const result = await proof.getAgentProof(mine.companyId, 30);
    expect(result.requestsTakenByAi).toBe(1);
    expect(result.byTriage.safety).toBe(0);
    expect(result.requestsConverted).toBe(1);
    expect(result.collected.amountMinor).toBe("1100");

    const other = await proof.getAgentProof(theirs.companyId, 30);
    expect(other.requestsTakenByAi).toBe(3);
    expect(other.byTriage.safety).toBe(3);
    expect(other.collected.amountMinor).toBe("29700");
  });

  it("still reads for a cancelled company", async () => {
    const shop = await createShop({
      label: "proof-cancelled",
      cancelled: true,
    });
    const request = await seedRequest(shop, { agent: true });
    const job = await seedJob(shop, {
      requestId: request,
      status: "COMPLETED",
    });
    const invoice = await seedInvoice(shop, { jobId: job });
    await seedPayment(shop, invoice, 5_00n);

    const result = await proof.getAgentProof(shop.companyId, 30);
    expect(result.requestsTakenByAi).toBe(1);
    expect(result.collected.amountMinor).toBe("500");
  });
});
