/**
 * Task 1.16a — GET /api/v1/quotes/follow-up-queue.
 *
 * Fixtures are written directly with Prisma so every status, timestamp and
 * link is exact.
 */
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import type { AgentContext } from "../src/modules/agent/agent.auth.js";
import { getFollowUpCallList } from "../src/modules/agent/agent.follow-up.service.js";
import { getOwnerSummary } from "../src/modules/reports/owner-summary.service.js";

const app = buildApp();
const createdCompanyIds: string[] = [];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

afterAll(async () => {
  // Children first: these links are ON DELETE RESTRICT.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.invoice.deleteMany({ where });
  await prisma.job.deleteMany({ where });
  await prisma.quote.updateMany({
    where,
    data: { supersededByQuoteId: null },
  });
  await prisma.quote.deleteMany({ where });
});

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

/** `days` whole days (plus an hour of slack) before now. */
function ago(days: number) {
  return new Date(Date.now() - days * MS_PER_DAY - 60 * 60 * 1000);
}

function inFuture(days: number) {
  return new Date(Date.now() + days * MS_PER_DAY);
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

async function createCustomer(companyId: string, firstName = "Casey") {
  const customer = await prisma.customer.create({
    data: { companyId, firstName, lastName: "Customer" },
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

type Target = Awaited<ReturnType<typeof createCustomer>>;
type QuoteStatus = "DRAFT" | "SENT" | "APPROVED" | "DECLINED" | "EXPIRED";

let sequence = 1;

function createQuote(
  companyId: string,
  target: Target,
  totalMinor: bigint,
  data: {
    status: QuoteStatus;
    currency?: string;
    kind?: "GENERAL" | "CHANGE_ORDER";
    sentAt?: Date;
    approvedAt?: Date;
    expiresAt?: Date;
    jobId?: string;
  },
) {
  return prisma.quote.create({
    data: {
      companyId,
      customerId: target.customerId,
      status: data.status,
      kind: data.kind ?? "GENERAL",
      currency: data.currency ?? "USD",
      subtotalMinor: totalMinor,
      totalMinor,
      sentAt: data.sentAt,
      approvedAt: data.approvedAt,
      expiresAt: data.expiresAt,
      jobId: data.jobId,
    },
  });
}

function createJob(
  companyId: string,
  target: Target,
  data: {
    status: "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
    sourceQuoteId?: string;
  },
) {
  return prisma.job.create({
    data: {
      companyId,
      ...target,
      jobNumber: sequence++,
      serviceType: "AC repair",
      problemDescription: "No cooling",
      status: data.status,
      completedAt: data.status === "COMPLETED" ? new Date() : undefined,
      sourceQuoteId: data.sourceQuoteId,
    },
  });
}

function createInvoice(
  companyId: string,
  target: Target,
  link: { jobId?: string; quoteId?: string; kind?: "STANDARD" | "DEPOSIT" },
) {
  const number = sequence++;
  return prisma.invoice.create({
    data: {
      companyId,
      customerId: target.customerId,
      jobId: link.jobId,
      quoteId: link.quoteId,
      kind: link.kind ?? "STANDARD",
      invoiceNumber: `INV-${number}`,
      subtotalMinor: 100n,
      totalMinor: 100n,
      balanceDueMinor: 100n,
      currency: "USD",
    },
  });
}

function queue(token: string, query = "") {
  return request(app)
    .get(`/api/v1/quotes/follow-up-queue${query}`)
    .set(bearer(token));
}

interface Seeded {
  token: string;
  companyId: string;
  target: Target;
  ids: Record<string, string>;
}

/**
 * One company holding a quote in every state the queue must include or
 * exclude. Included quotes are named w* (waiting) and s* (stuck approvals).
 */
async function seedCompany(label: string): Promise<Seeded> {
  const owner = await registerOwner(label);
  const { companyId } = owner;
  const target = await createCustomer(companyId);
  const ids: Record<string, string> = {};

  // ── Waiting for an answer ────────────────────────────────────────────
  ids.w1 = (
    await createQuote(companyId, target, 10_000n, {
      status: "SENT",
      sentAt: ago(10),
      expiresAt: inFuture(5),
    })
  ).id;
  ids.w2 = (
    await createQuote(companyId, target, 2_500n, {
      status: "SENT",
      sentAt: ago(3),
    })
  ).id;
  ids.w4 = (
    await createQuote(companyId, target, 7_000n, {
      status: "SENT",
      sentAt: ago(5),
      currency: "EUR",
    })
  ).id;
  // Excluded: SENT but past its expiry date (the status flip is lazy).
  ids.xPastExpiry = (
    await createQuote(companyId, target, 1_111n, {
      status: "SENT",
      sentAt: ago(20),
      expiresAt: ago(1),
    })
  ).id;
  for (const status of ["DRAFT", "DECLINED", "EXPIRED"] as const) {
    ids[`x${status}`] = (
      await createQuote(companyId, target, 1_000n, {
        status,
        sentAt: ago(15),
      })
    ).id;
  }

  // ── Approved, nothing invoiced ───────────────────────────────────────
  // s1: approved, no job yet.
  ids.s1 = (
    await createQuote(companyId, target, 3_000n, {
      status: "APPROVED",
      approvedAt: ago(8),
    })
  ).id;
  // s2: job completed (linked from the quote side), no invoice.
  const s2 = await createQuote(companyId, target, 40_000n, {
    status: "APPROVED",
    approvedAt: ago(12),
  });
  const s2Job = await createJob(companyId, target, {
    status: "COMPLETED",
    sourceQuoteId: s2.id,
  });
  await prisma.quote.update({
    where: { id: s2.id },
    data: { jobId: s2Job.id },
  });
  ids.s2 = s2.id;
  ids.s2Job = s2Job.id;
  // s6: job completed, only a DEPOSIT invoice — still not invoiced.
  const s6 = await createQuote(companyId, target, 5_000n, {
    status: "APPROVED",
    approvedAt: ago(9),
  });
  const s6Job = await createJob(companyId, target, {
    status: "COMPLETED",
    sourceQuoteId: s6.id,
  });
  await prisma.quote.update({
    where: { id: s6.id },
    data: { jobId: s6Job.id },
  });
  await createInvoice(companyId, target, { quoteId: s6.id, kind: "DEPOSIT" });
  ids.s6 = s6.id;
  // s9: linked only through Job.sourceQuoteId (Quote.jobId stays null).
  const s9 = await createQuote(companyId, target, 600n, {
    status: "APPROVED",
    approvedAt: ago(7),
  });
  const s9Job = await createJob(companyId, target, {
    status: "COMPLETED",
    sourceQuoteId: s9.id,
  });
  ids.s9 = s9.id;
  ids.s9Job = s9Job.id;
  // s11: a second currency, kept apart in every total.
  ids.s11 = (
    await createQuote(companyId, target, 900n, {
      status: "APPROVED",
      approvedAt: ago(2),
      currency: "EUR",
    })
  ).id;

  // ── Excluded approvals ───────────────────────────────────────────────
  // Job still in progress: normal work, not a stall.
  const s3 = await createQuote(companyId, target, 1_200n, {
    status: "APPROVED",
    approvedAt: ago(30),
  });
  const s3Job = await createJob(companyId, target, {
    status: "IN_PROGRESS",
    sourceQuoteId: s3.id,
  });
  await prisma.quote.update({
    where: { id: s3.id },
    data: { jobId: s3Job.id },
  });
  ids.xInProgress = s3.id;
  // Converted: STANDARD invoice on the job.
  const s4 = await createQuote(companyId, target, 1_300n, {
    status: "APPROVED",
    approvedAt: ago(30),
  });
  const s4Job = await createJob(companyId, target, {
    status: "COMPLETED",
    sourceQuoteId: s4.id,
  });
  await prisma.quote.update({
    where: { id: s4.id },
    data: { jobId: s4Job.id },
  });
  await createInvoice(companyId, target, { jobId: s4Job.id, quoteId: s4.id });
  ids.xInvoicedViaJob = s4.id;
  // Converted: STANDARD invoice that points only at the quote.
  const s5 = await createQuote(companyId, target, 1_400n, {
    status: "APPROVED",
    approvedAt: ago(30),
  });
  await createInvoice(companyId, target, { quoteId: s5.id });
  ids.xInvoicedViaQuote = s5.id;
  // Change orders fold into the job's invoice.
  ids.xChangeOrder = (
    await createQuote(companyId, target, 1_500n, {
      status: "APPROVED",
      kind: "CHANGE_ORDER",
      approvedAt: ago(30),
    })
  ).id;
  // Superseded by a revision.
  const s8 = await createQuote(companyId, target, 1_600n, {
    status: "APPROVED",
    approvedAt: ago(30),
  });
  const revision = await createQuote(companyId, target, 1_650n, {
    status: "DRAFT",
  });
  await prisma.quote.update({
    where: { id: s8.id },
    data: { supersededByQuoteId: revision.id },
  });
  ids.xSuperseded = s8.id;
  // Job cancelled: neither "no job yet" nor "completed".
  const s10 = await createQuote(companyId, target, 1_700n, {
    status: "APPROVED",
    approvedAt: ago(30),
  });
  const s10Job = await createJob(companyId, target, {
    status: "CANCELLED",
    sourceQuoteId: s10.id,
  });
  await prisma.quote.update({
    where: { id: s10.id },
    data: { jobId: s10Job.id },
  });
  ids.xCancelledJob = s10.id;

  return { ...owner, target, ids };
}

describe("GET /api/v1/quotes/follow-up-queue", () => {
  it("lists exactly the right quotes, oldest first, with exact fields", async () => {
    const { token, ids } = await seedCompany("membership");
    const res = await queue(token);
    expect(res.status).toBe(200);
    const data = res.body.data;

    // Oldest sentAt first: w1 (10d), w4 (5d), w2 (3d).
    expect(
      data.waiting.items.map((row: { quoteId: string }) => row.quoteId),
    ).toEqual([ids.w1, ids.w4, ids.w2]);
    // Oldest approvedAt first: s2 (12d), s6 (9d), s1 (8d), s9 (7d), s11 (2d).
    expect(
      data.approvedUninvoiced.items.map(
        (row: { quoteId: string }) => row.quoteId,
      ),
    ).toEqual([ids.s2, ids.s6, ids.s1, ids.s9, ids.s11]);

    const first = data.waiting.items[0];
    expect(first).toMatchObject({
      quoteId: ids.w1,
      kind: "GENERAL",
      status: "SENT",
      customerName: "Casey Customer",
      jobId: null,
      jobNumber: null,
      requestNumber: null,
      totalMinor: "10000",
      currency: "USD",
      daysWaiting: 10,
    });
    expect(first.customerId).toEqual(expect.any(String));
    expect(first.sentAt).toEqual(expect.any(String));
    expect(first.expiresAt).toEqual(expect.any(String));
    expect(
      data.waiting.items.map((r: { daysWaiting: number }) => r.daysWaiting),
    ).toEqual([10, 5, 3]);

    const stuck = data.approvedUninvoiced.items;
    expect(stuck[0]).toMatchObject({
      quoteId: ids.s2,
      status: "APPROVED",
      jobId: ids.s2Job,
      jobNumber: expect.any(Number),
      totalMinor: "40000",
      daysWaiting: 12,
    });
    expect(stuck[0].approvedAt).toEqual(expect.any(String));
    // Linked only through Job.sourceQuoteId — the row still carries the job.
    expect(stuck[3]).toMatchObject({ quoteId: ids.s9, jobId: ids.s9Job });
    expect(stuck.map((r: { daysWaiting: number }) => r.daysWaiting)).toEqual([
      12, 9, 8, 7, 2,
    ]);
  });

  it("excludes expired, declined, draft, in-progress, invoiced, change-order, superseded and cancelled", async () => {
    const { token, ids } = await seedCompany("exclusions");
    const data = (await queue(token)).body.data;
    const listed = new Set([
      ...data.waiting.items.map((row: { quoteId: string }) => row.quoteId),
      ...data.approvedUninvoiced.items.map(
        (row: { quoteId: string }) => row.quoteId,
      ),
    ]);
    for (const key of [
      "xPastExpiry",
      "xDRAFT",
      "xDECLINED",
      "xEXPIRED",
      "xInProgress",
      "xInvoicedViaJob",
      "xInvoicedViaQuote",
      "xChangeOrder",
      "xSuperseded",
      "xCancelledJob",
    ]) {
      expect(listed.has(ids[key]), key).toBe(false);
    }
    expect(listed.size).toBe(8);
  });

  it("returns exact bucket counts and per-currency totals, never mixing currencies", async () => {
    const { token } = await seedCompany("summary");
    const { summary } = (await queue(token)).body.data;
    expect(summary).toEqual({
      waiting: {
        count: 3,
        byCurrency: [
          { currency: "EUR", count: 1, totalValueMinor: "7000" },
          { currency: "USD", count: 2, totalValueMinor: "12500" },
        ],
      },
      approvedUninvoiced: {
        count: 5,
        byCurrency: [
          { currency: "EUR", count: 1, totalValueMinor: "900" },
          { currency: "USD", count: 4, totalValueMinor: "48600" },
        ],
      },
      totalCount: 8,
      byCurrency: [
        { currency: "EUR", count: 2, totalValueMinor: "7900" },
        { currency: "USD", count: 6, totalValueMinor: "61100" },
      ],
    });
  });

  it("agrees with the owner summary's unsold-quote count", async () => {
    const { token } = await seedCompany("agree");
    const [{ body: q }, { body: s }] = await Promise.all([
      queue(token),
      request(app).get("/api/v1/reports/owner-summary").set(bearer(token)),
    ]);
    // Owner summary counts the company's default currency (USD) only.
    const usdWaiting = q.data.summary.waiting.byCurrency.find(
      (row: { currency: string }) => row.currency === "USD",
    );
    expect(s.data.unsoldQuotes.count).toBe(usdWaiting.count);
    expect(s.data.unsoldQuotes.totalValueMinor).toBe(
      usdWaiting.totalValueMinor,
    );
  });

  it("drops a quote when it is answered or converted", async () => {
    const { token, companyId, target, ids } = await seedCompany("clears");
    const before = (await queue(token)).body.data.summary;

    // Answered: a waiting quote that is declined leaves the queue.
    await prisma.quote.update({
      where: { id: ids.w1 },
      data: { status: "DECLINED", declinedAt: new Date() },
    });
    // Converted: a STANDARD invoice on a stuck approval clears it.
    await createInvoice(companyId, target, {
      jobId: ids.s2Job,
      quoteId: ids.s2,
    });

    const after = (await queue(token)).body.data;
    expect(before.totalCount).toBe(8);
    expect(after.summary.waiting.count).toBe(2);
    expect(after.summary.approvedUninvoiced.count).toBe(4);
    const listed = [
      ...after.waiting.items,
      ...after.approvedUninvoiced.items,
    ].map((row: { quoteId: string }) => row.quoteId);
    expect(listed).not.toContain(ids.w1);
    expect(listed).not.toContain(ids.s2);
  });

  it("paginates each bucket independently", async () => {
    const { token, ids } = await seedCompany("paging");
    const page1 = (await queue(token, "?page=1&pageSize=2")).body.data;
    expect(page1.waiting.items).toHaveLength(2);
    expect(page1.waiting.meta).toEqual({
      page: 1,
      pageSize: 2,
      total: 3,
      pageCount: 2,
    });
    expect(page1.approvedUninvoiced.meta).toEqual({
      page: 1,
      pageSize: 2,
      total: 5,
      pageCount: 3,
    });
    // Summary counts are not page-limited.
    expect(page1.summary.totalCount).toBe(8);

    const page2 = (await queue(token, "?page=2&pageSize=2")).body.data;
    expect(
      page2.waiting.items.map((r: { quoteId: string }) => r.quoteId),
    ).toEqual([ids.w2]);
    expect(
      page2.approvedUninvoiced.items.map((r: { quoteId: string }) => r.quoteId),
    ).toEqual([ids.s1, ids.s9]);

    const beyond = (await queue(token, "?page=9&pageSize=2")).body.data;
    expect(beyond.waiting.items).toEqual([]);
    expect(beyond.waiting.meta.total).toBe(3);
  });

  it("rejects invalid paging", async () => {
    const owner = await registerOwner("validation");
    for (const query of [
      "?page=0",
      "?pageSize=0",
      "?pageSize=101",
      "?page=x",
    ]) {
      const res = await queue(owner.token, query);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("is not captured by /:quoteId", async () => {
    const owner = await registerOwner("route-order");
    const res = await queue(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data.summary.totalCount).toBe(0);
  });

  it("allows OWNER and DISPATCHER, denies TECHNICIAN and anonymous callers", async () => {
    const owner = await registerOwner("roles");
    const dispatcher = await inviteAndAccept(owner.token, "DISPATCHER");
    const technician = await inviteAndAccept(owner.token, "TECHNICIAN");

    expect((await queue(owner.token)).status).toBe(200);
    expect((await queue(dispatcher)).status).toBe(200);
    const denied = await queue(technician);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("AUTH_FORBIDDEN");
    expect(
      (await request(app).get("/api/v1/quotes/follow-up-queue")).status,
    ).toBe(401);
  });

  it("never shows another company's quotes", async () => {
    const a = await seedCompany("tenant-a");
    const b = await seedCompany("tenant-b");
    const own = (await queue(a.token)).body.data;
    const listed = [...own.waiting.items, ...own.approvedUninvoiced.items].map(
      (row: { quoteId: string }) => row.quoteId,
    );

    expect(own.summary.totalCount).toBe(8);
    for (const id of Object.values(b.ids)) {
      expect(listed).not.toContain(id);
    }
    // A brand-new company sees an empty queue, not its neighbours' work.
    const empty = await registerOwner("tenant-empty");
    expect((await queue(empty.token)).body.data).toEqual({
      summary: {
        waiting: { count: 0, byCurrency: [] },
        approvedUninvoiced: { count: 0, byCurrency: [] },
        totalCount: 0,
        byCurrency: [],
      },
      waiting: {
        items: [],
        meta: { page: 1, pageSize: 20, total: 0, pageCount: 0 },
      },
      approvedUninvoiced: {
        items: [],
        meta: { page: 1, pageSize: 20, total: 0, pageCount: 0 },
      },
    });
  });
});

describe("quotes on cancelled work", () => {
  it("are left out of the office queue, the owner's unsold count and the agent's list", async () => {
    const owner = await registerOwner("cancelledwork");
    const { companyId } = owner;
    let phones = 0;
    // One customer per quote: the agent lists one quote per phone number.
    const seed = async (
      totalMinor: bigint,
      status: "SENT" | "APPROVED" = "SENT",
    ) => {
      const target = await createCustomer(companyId);
      phones += 1;
      await prisma.customer.update({
        where: { id: target.customerId },
        data: { phone: `+1512555010${phones}` },
      });
      const quote = await createQuote(companyId, target, totalMinor, {
        status,
        sentAt: ago(10),
        approvedAt: status === "APPROVED" ? ago(9) : undefined,
      });
      return { target, quote };
    };
    const linkRequest = async (
      seeded: Awaited<ReturnType<typeof seed>>,
      status: "QUOTED" | "CANCELLED",
    ) => {
      const serviceRequest = await prisma.serviceRequest.create({
        data: {
          companyId,
          ...seeded.target,
          requestNumber: sequence++,
          title: "No cooling",
          description: "AC is warm",
          serviceCategory: "HVAC",
          source: "PHONE",
          status,
        },
      });
      await prisma.quote.update({
        where: { id: seeded.quote.id },
        data: { serviceRequestId: serviceRequest.id },
      });
    };

    const live = await seed(100n);
    await linkRequest(live, "QUOTED");

    const onCancelledJob = await seed(200n);
    const job = await createJob(companyId, onCancelledJob.target, {
      status: "CANCELLED",
    });
    await prisma.quote.update({
      where: { id: onCancelledJob.quote.id },
      data: { jobId: job.id },
    });

    const spawnedCancelledJob = await seed(400n);
    await createJob(companyId, spawnedCancelledJob.target, {
      status: "CANCELLED",
      sourceQuoteId: spawnedCancelledJob.quote.id,
    });

    await linkRequest(await seed(800n), "CANCELLED");
    await linkRequest(await seed(1600n, "APPROVED"), "CANCELLED");

    const res = await queue(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data.waiting.items).toMatchObject([
      { quoteId: live.quote.id },
    ]);
    expect(res.body.data.approvedUninvoiced.items).toEqual([]);
    expect(res.body.data.summary.totalCount).toBe(1);

    const summary = await getOwnerSummary(companyId, 30);
    expect(summary.unsoldQuotes).toEqual({
      count: 1,
      totalValueMinor: "100",
    });

    const calls = await getFollowUpCallList({
      companyId,
      companyCancelledAt: null,
    } as AgentContext);
    expect(calls.quotes.map((call) => call.quoteId)).toEqual([live.quote.id]);
  });
});
