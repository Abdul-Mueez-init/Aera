/**
 * Technician pricing rulings, Patch A2 Slice 2.
 *
 * - Technician-supplied prices on Log Part / Request Change are accepted
 *   and discarded (stored null) so queued offline writes still sync; price
 *   fields are optional. Office-supplied prices are stored.
 * - Currency falls back to the company's default currency.
 * - The office prices afterwards: PATCH /jobs/:jobId/parts/:partId (409
 *   once invoiced) and PATCH /jobs/:jobId/change-requests/:id (OPEN only),
 *   OWNER/DISPATCHER only.
 *
 * Flags are set before src imports (env.ts parses once at load).
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.COMPLETION_REVIEW_ENABLED = "true";
process.env.INVOICE_FROM_SCOPE_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type PrismaClient = (typeof import("../src/db/prisma.js"))["prisma"];
type InvoiceService = typeof import("../src/modules/invoices/invoice.service.js");
type AuthContext = import("../src/common/auth/auth.types.js").AuthContext;

let app: App;
let prisma: PrismaClient;
let invoices: InvoiceService;
const createdCompanyIds: string[] = [];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  invoices = await import("../src/modules/invoices/invoice.service.js");
}, 60000);

afterAll(async () => {
  await prisma.invoice.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
  await prisma.job.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

const TECH_PART_PRICE = 98765;
const TECH_CHANGE_PRICE = 54321;
const OFFICE_PART_PRICE = 12345;
const OFFICE_CHANGE_PRICE = 67890;

// Any of these appearing anywhere in a technician body is a leak.
const FORBIDDEN_KEYS = [
  "unitPriceMinor",
  "totalMinor",
  "estimatedPriceMinor",
  "subtotalMinor",
  "balanceDueMinor",
];

function expectNoPrices(body: unknown) {
  const text = JSON.stringify(body);
  for (const key of FORBIDDEN_KEYS) {
    expect(text, `body leaked key ${key}`).not.toContain(`"${key}"`);
  }
  for (const value of [TECH_PART_PRICE, TECH_CHANGE_PRICE]) {
    expect(text, `body leaked value ${value}`).not.toContain(String(value));
  }
}

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function registerOwner(label: string) {
  const id = suffix(label);
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${id}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${id}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  createdCompanyIds.push(companyId);
  const member = await prisma.companyMember.findFirstOrThrow({
    where: { companyId, role: "OWNER" },
  });
  return {
    token: res.body.data.accessToken as string,
    companyId,
    userId: member.userId,
  };
}

async function inviteMember(
  ownerToken: string,
  label: string,
  role: "TECHNICIAN" | "DISPATCHER",
) {
  const email = `${role.toLowerCase()}-${suffix(label)}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerToken))
    .send({ email, firstName: label, lastName: role, role });
  expect(invite.status).toBe(201);
  const accept = await request(app)
    .post("/api/v1/auth/accept-invitation")
    .send({
      token: invite.body.data.invitationToken,
      email,
      password: "TestPassword123!",
    });
  expect(accept.status).toBe(200);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: accept.body.data.accessToken as string, userId: user.id };
}

type Owner = Awaited<ReturnType<typeof registerOwner>>;

function ownerContext(owner: Owner): AuthContext {
  return {
    userId: owner.userId,
    companyId: owner.companyId,
    role: "OWNER",
  } as unknown as AuthContext;
}

async function createJob(
  owner: Owner,
  technicianId: string,
  status: "IN_PROGRESS" | "COMPLETED" = "IN_PROGRESS",
) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(owner.token))
    .send({ firstName: "Casey", lastName: "Customer" });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;
  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(owner.token))
    .send({
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  const created = await request(app)
    .post("/api/v1/jobs")
    .set(bearer(owner.token))
    .send({
      customerId,
      serviceAddressId: address.body.data.id as string,
      serviceType: "AC repair",
      problemDescription: "No cooling",
    });
  expect(created.status).toBe(201);
  const jobId = created.body.data.id as string;
  await prisma.job.update({
    where: { id: jobId },
    data: {
      assignedTechnicianId: technicianId,
      status,
      startedAt: new Date(),
      ...(status === "COMPLETED" ? { completedAt: new Date() } : {}),
      scheduledStart: new Date(),
      scheduledEnd: new Date(Date.now() + 3_600_000),
    },
  });
  return jobId;
}

describe("technician price discard and office pricing (A2 Slice 2)", () => {
  let ownerA: Owner;
  let techA: Awaited<ReturnType<typeof inviteMember>>;
  let dispatcherA: Awaited<ReturnType<typeof inviteMember>>;
  let ownerB: Owner;

  beforeAll(async () => {
    ownerA = await registerOwner("discard-a");
    techA = await inviteMember(ownerA.token, "techa", "TECHNICIAN");
    dispatcherA = await inviteMember(ownerA.token, "dispa", "DISPATCHER");
    ownerB = await registerOwner("discard-b");
  });

  describe("log part", () => {
    it("technician price is discarded: 201, stored null, never echoed", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(techA.token))
        .send({
          name: "Capacitor",
          quantity: 1,
          unitPriceMinor: TECH_PART_PRICE,
          currency: "usd",
        });
      expect(res.status).toBe(201);
      expectNoPrices(res.body);
      const stored = await prisma.jobPart.findUniqueOrThrow({
        where: { id: res.body.data.id as string },
      });
      expect(stored.unitPriceMinor).toBeNull();
      expect(stored.currency).toBe("USD");
    });

    it("technician may omit price and currency; currency defaults to the company's", async () => {
      await prisma.company.update({
        where: { id: ownerA.companyId },
        data: { defaultCurrency: "CAD" },
      });
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(techA.token))
        .send({ name: "Contactor", quantity: 2 });
      expect(res.status).toBe(201);
      expectNoPrices(res.body);
      const stored = await prisma.jobPart.findUniqueOrThrow({
        where: { id: res.body.data.id as string },
      });
      expect(stored.unitPriceMinor).toBeNull();
      expect(stored.currency).toBe("CAD");
      await prisma.company.update({
        where: { id: ownerA.companyId },
        data: { defaultCurrency: "USD" },
      });
    });

    it("an invalid technician price is still rejected (existing validation)", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(techA.token))
        .send({ name: "Capacitor", quantity: 1, unitPriceMinor: -5 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    });

    it("office-supplied price is stored; office may also omit it", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const priced = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(ownerA.token))
        .send({
          name: "Capacitor",
          quantity: 1,
          unitPriceMinor: OFFICE_PART_PRICE,
          currency: "USD",
        });
      expect(priced.status).toBe(201);
      expect(priced.body.data.unitPriceMinor).toBe(String(OFFICE_PART_PRICE));
      const unpriced = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(ownerA.token))
        .send({ name: "Filter", quantity: 1 });
      expect(unpriced.status).toBe(201);
      expect(unpriced.body.data.unitPriceMinor).toBeNull();
    });
  });

  describe("request change", () => {
    it("technician estimate is discarded: 201, stored null, never echoed", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/change-requests`)
        .set(bearer(techA.token))
        .send({
          reason: "Extra duct work",
          description: "Duct is split behind the wall",
          estimatedPriceMinor: TECH_CHANGE_PRICE,
          currency: "USD",
        });
      expect(res.status).toBe(201);
      expectNoPrices(res.body);
      const stored = await prisma.jobChangeRequest.findUniqueOrThrow({
        where: { id: res.body.data.id as string },
      });
      expect(stored.estimatedPriceMinor).toBeNull();
    });

    it("technician may omit estimate and currency", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/change-requests`)
        .set(bearer(techA.token))
        .send({ reason: "Extra duct work", description: "Split duct" });
      expect(res.status).toBe(201);
      expectNoPrices(res.body);
      const stored = await prisma.jobChangeRequest.findUniqueOrThrow({
        where: { id: res.body.data.id as string },
      });
      expect(stored.estimatedPriceMinor).toBeNull();
      expect(stored.currency).toBe("USD");
    });

    it("office-supplied estimate is stored", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/change-requests`)
        .set(bearer(ownerA.token))
        .send({
          reason: "Extra duct work",
          description: "Split duct",
          estimatedPriceMinor: OFFICE_CHANGE_PRICE,
          currency: "USD",
        });
      expect(res.status).toBe(201);
      expect(res.body.data.estimatedPriceMinor).toBe(
        String(OFFICE_CHANGE_PRICE),
      );
    });
  });

  describe("PATCH /jobs/:jobId/parts/:partId", () => {
    it("owner and dispatcher price a part, including after completion", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const logged = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(techA.token))
        .send({ name: "Capacitor", quantity: 1 });
      const partId = logged.body.data.id as string;

      const byOwner = await request(app)
        .patch(`/api/v1/jobs/${jobId}/parts/${partId}`)
        .set(bearer(ownerA.token))
        .send({ unitPriceMinor: OFFICE_PART_PRICE });
      expect(byOwner.status).toBe(200);
      expect(byOwner.body.data.unitPriceMinor).toBe(String(OFFICE_PART_PRICE));

      await prisma.job.update({
        where: { id: jobId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      const byDispatcher = await request(app)
        .patch(`/api/v1/jobs/${jobId}/parts/${partId}`)
        .set(bearer(dispatcherA.token))
        .send({ unitPriceMinor: 0 });
      expect(byDispatcher.status).toBe(200);
      expect(byDispatcher.body.data.unitPriceMinor).toBe("0");
    });

    it("rejects technicians, other companies, bad ids and bad prices", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const logged = await request(app)
        .post(`/api/v1/jobs/${jobId}/parts`)
        .set(bearer(techA.token))
        .send({ name: "Capacitor", quantity: 1 });
      const partId = logged.body.data.id as string;
      const path = `/api/v1/jobs/${jobId}/parts/${partId}`;

      const asTech = await request(app)
        .patch(path)
        .set(bearer(techA.token))
        .send({ unitPriceMinor: TECH_PART_PRICE });
      expect(asTech.status).toBe(403);
      expectNoPrices(asTech.body);

      const cross = await request(app)
        .patch(path)
        .set(bearer(ownerB.token))
        .send({ unitPriceMinor: 100 });
      expect(cross.status).toBe(404);
      expect(cross.body.error.code).toBe("RESOURCE_NOT_FOUND");

      const missing = await request(app)
        .patch(
          `/api/v1/jobs/${jobId}/parts/00000000-0000-4000-8000-000000000000`,
        )
        .set(bearer(ownerA.token))
        .send({ unitPriceMinor: 100 });
      expect(missing.status).toBe(404);

      for (const body of [
        { unitPriceMinor: -1 },
        { unitPriceMinor: 1.5 },
        { unitPriceMinor: 100_000_001 },
        {},
      ]) {
        const bad = await request(app)
          .patch(path)
          .set(bearer(ownerA.token))
          .send(body);
        expect(bad.status).toBe(422);
        expect(bad.body.error.code).toBe("VALIDATION_FAILED");
      }
      const stored = await prisma.jobPart.findUniqueOrThrow({
        where: { id: partId },
      });
      expect(stored.unitPriceMinor).toBeNull();
    });

    it("is 409 JOB_ALREADY_INVOICED once the job has an invoice", async () => {
      const jobId = await createJob(ownerA, techA.userId, "COMPLETED");
      const part = await prisma.jobPart.create({
        data: {
          companyId: ownerA.companyId,
          jobId,
          name: "Capacitor",
          quantity: 1,
          unitPriceMinor: 10000n,
          currency: "USD",
        },
      });
      await invoices.generateInvoiceFromJob(ownerContext(ownerA), jobId);
      const res = await request(app)
        .patch(`/api/v1/jobs/${jobId}/parts/${part.id}`)
        .set(bearer(ownerA.token))
        .send({ unitPriceMinor: 99999 });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("JOB_ALREADY_INVOICED");
      const stored = await prisma.jobPart.findUniqueOrThrow({
        where: { id: part.id },
      });
      expect(stored.unitPriceMinor).toBe(10000n);
    });
  });

  describe("PATCH /jobs/:jobId/change-requests/:changeRequestId", () => {
    async function openChangeRequest(jobId: string) {
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/change-requests`)
        .set(bearer(techA.token))
        .send({ reason: "Extra duct work", description: "Split duct" });
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    }

    it("owner and dispatcher price an OPEN change request", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const changeRequestId = await openChangeRequest(jobId);
      const path = `/api/v1/jobs/${jobId}/change-requests/${changeRequestId}`;

      const byOwner = await request(app)
        .patch(path)
        .set(bearer(ownerA.token))
        .send({ estimatedPriceMinor: OFFICE_CHANGE_PRICE });
      expect(byOwner.status).toBe(200);
      expect(byOwner.body.data.estimatedPriceMinor).toBe(
        String(OFFICE_CHANGE_PRICE),
      );

      const byDispatcher = await request(app)
        .patch(path)
        .set(bearer(dispatcherA.token))
        .send({ estimatedPriceMinor: 0 });
      expect(byDispatcher.status).toBe(200);
      expect(byDispatcher.body.data.estimatedPriceMinor).toBe("0");
    });

    it("rejects technicians, other companies, non-OPEN requests and bad prices", async () => {
      const jobId = await createJob(ownerA, techA.userId);
      const changeRequestId = await openChangeRequest(jobId);
      const path = `/api/v1/jobs/${jobId}/change-requests/${changeRequestId}`;

      const asTech = await request(app)
        .patch(path)
        .set(bearer(techA.token))
        .send({ estimatedPriceMinor: TECH_CHANGE_PRICE });
      expect(asTech.status).toBe(403);
      expectNoPrices(asTech.body);

      const cross = await request(app)
        .patch(path)
        .set(bearer(ownerB.token))
        .send({ estimatedPriceMinor: 100 });
      expect(cross.status).toBe(404);
      expect(cross.body.error.code).toBe("RESOURCE_NOT_FOUND");

      for (const body of [
        { estimatedPriceMinor: -1 },
        { estimatedPriceMinor: 2.5 },
        { estimatedPriceMinor: 1_000_000_001 },
        {},
      ]) {
        const bad = await request(app)
          .patch(path)
          .set(bearer(ownerA.token))
          .send(body);
        expect(bad.status).toBe(422);
        expect(bad.body.error.code).toBe("VALIDATION_FAILED");
      }

      for (const status of ["WITHDRAWN", "DECLINED", "QUOTED"] as const) {
        await prisma.jobChangeRequest.update({
          where: { id: changeRequestId },
          data: { status },
        });
        const res = await request(app)
          .patch(path)
          .set(bearer(ownerA.token))
          .send({ estimatedPriceMinor: 100 });
        expect(res.status, status).toBe(409);
        expect(res.body.error.code).toBe("CHANGE_REQUEST_NOT_OPEN");
      }
      const stored = await prisma.jobChangeRequest.findUniqueOrThrow({
        where: { id: changeRequestId },
      });
      expect(stored.estimatedPriceMinor).toBeNull();
    });

    it("a priced request can then be authorized (gate from Slice 1)", async () => {
      await prisma.company.update({
        where: { id: ownerA.companyId },
        data: { emergencyAuthorizationAllowed: true },
      });
      const jobId = await createJob(ownerA, techA.userId);
      const changeRequestId = await openChangeRequest(jobId);
      const base = `/api/v1/jobs/${jobId}/change-requests/${changeRequestId}`;
      const body = { reason: "Customer verbally approved" };

      const before = await request(app)
        .post(`${base}/authorize`)
        .set(bearer(ownerA.token))
        .send(body);
      expect(before.status).toBe(409);
      expect(before.body.error.code).toBe("CHANGE_REQUEST_UNPRICED");

      const priced = await request(app)
        .patch(base)
        .set(bearer(ownerA.token))
        .send({ estimatedPriceMinor: OFFICE_CHANGE_PRICE });
      expect(priced.status).toBe(200);

      const after = await request(app)
        .post(`${base}/authorize`)
        .set(bearer(ownerA.token))
        .send(body);
      expect(after.status).toBe(200);
    });
  });

  it("end to end: tech logs unpriced part, completes, office prices, invoice generates", async () => {
    const jobId = await createJob(ownerA, techA.userId);
    const logged = await request(app)
      .post(`/api/v1/jobs/${jobId}/parts`)
      .set(bearer(techA.token))
      .send({ name: "Capacitor", quantity: 2, unitPriceMinor: TECH_PART_PRICE });
    expect(logged.status).toBe(201);
    const partId = logged.body.data.id as string;

    const done = await request(app)
      .post(`/api/v1/jobs/${jobId}/complete`)
      .set(bearer(techA.token))
      .send({ summary: "Replaced capacitor", autoInvoice: true });
    expect(done.status).toBe(200);
    expectNoPrices(done.body);
    expect(
      await prisma.invoice.count({
        where: { companyId: ownerA.companyId, jobId },
      }),
    ).toBe(0);

    await expect(
      invoices.generateInvoiceFromJob(ownerContext(ownerA), jobId),
    ).rejects.toMatchObject({
      code: "INVOICE_UNPRICED_ITEMS",
      data: { itemIds: [partId] },
    });

    const priced = await request(app)
      .patch(`/api/v1/jobs/${jobId}/parts/${partId}`)
      .set(bearer(ownerA.token))
      .send({ unitPriceMinor: 5000 });
    expect(priced.status).toBe(200);

    const invoice = await invoices.generateInvoiceFromJob(
      ownerContext(ownerA),
      jobId,
    );
    expect(invoice.totalMinor).toBe("10000");
  });
});
