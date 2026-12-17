/**
 * Technician pricing rulings, Patch A2 Slice 1: unpriced billable items.
 *
 * Unpriced (null-price) parts and authorized change requests never invoice
 * at $0:
 *  - office generation refuses with 422 INVOICE_UNPRICED_ITEMS (item ids);
 *  - the preview lists them in unpricedItems and is not issueable;
 *  - the completion auto-invoice path skips, and completion still succeeds;
 *  - authorizing an unpriced change request is 409 CHANGE_REQUEST_UNPRICED;
 *  - quoting one drafts a 0 placeholder line (findings precedent).
 *
 * Null prices are seeded through Prisma: the technician write path that
 * produces them ships in Slice 2. Flags are set before src imports.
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

async function inviteTechnician(ownerToken: string, label: string) {
  const email = `tech-${suffix(label)}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerToken))
    .send({ email, firstName: label, lastName: "Tech", role: "TECHNICIAN" });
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

// Service-level calls need an auth context; the shape mirrors what the
// auth middleware attaches (only these three fields are read here).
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
  status: "IN_PROGRESS" | "COMPLETED",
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
  return { jobId, customerId };
}

async function addPart(
  owner: Owner,
  jobId: string,
  name: string,
  unitPriceMinor: bigint | null,
) {
  return prisma.jobPart.create({
    data: {
      companyId: owner.companyId,
      jobId,
      name,
      quantity: 1,
      unitPriceMinor,
      currency: "USD",
    },
  });
}

async function addChangeRequest(
  owner: Owner,
  jobId: string,
  technicianId: string,
  options: { price: bigint | null; authorized?: boolean },
) {
  return prisma.jobChangeRequest.create({
    data: {
      companyId: owner.companyId,
      jobId,
      technicianId,
      reason: "Extra duct work",
      description: "Duct is split behind the wall",
      estimatedPriceMinor: options.price,
      currency: "USD",
      ...(options.authorized
        ? {
            authorizedBy: owner.userId,
            authorizedAt: new Date(),
            authorizationReason: "Customer verbally approved",
          }
        : {}),
    },
  });
}

describe("unpriced billable items (A2 Slice 1)", () => {
  let ownerA: Owner;
  let techA: Awaited<ReturnType<typeof inviteTechnician>>;
  let ownerB: Owner;

  beforeAll(async () => {
    ownerA = await registerOwner("unpriced-a");
    techA = await inviteTechnician(ownerA.token, "techa");
    ownerB = await registerOwner("unpriced-b");
    await prisma.company.update({
      where: { id: ownerA.companyId },
      data: { emergencyAuthorizationAllowed: true },
    });
  });

  it("preview lists unpriced parts, excludes them from totals, not issueable", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "COMPLETED");
    const priced = await addPart(ownerA, jobId, "Capacitor", 10000n);
    const zero = await addPart(ownerA, jobId, "Courtesy gasket", 0n);
    const unpriced = await addPart(ownerA, jobId, "Contactor", null);

    const preview = await invoices.previewInvoiceFromJob(
      ownerContext(ownerA),
      jobId,
    );
    expect(preview.unpricedItems).toEqual([
      { id: unpriced.id, kind: "JOB_PART", name: "Contactor" },
    ]);
    expect(preview.items.map((item) => item.sourceId).sort()).toEqual(
      [priced.id, zero.id].sort(),
    );
    expect(preview.totalMinor).toBe("10000");
    expect(preview.issueable).toBe(false);
  });

  it("office generation refuses with 422 INVOICE_UNPRICED_ITEMS and persists nothing", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "COMPLETED");
    await addPart(ownerA, jobId, "Capacitor", 10000n);
    const unpriced = await addPart(ownerA, jobId, "Contactor", null);

    await expect(
      invoices.generateInvoiceFromJob(ownerContext(ownerA), jobId),
    ).rejects.toMatchObject({
      code: "INVOICE_UNPRICED_ITEMS",
      statusCode: 422,
      data: { itemIds: [unpriced.id] },
    });
    expect(
      await prisma.invoice.count({
        where: { companyId: ownerA.companyId, jobId },
      }),
    ).toBe(0);

    // Office prices the part; an explicit 0 counts as priced.
    await prisma.jobPart.update({
      where: { id: unpriced.id },
      data: { unitPriceMinor: 2500n },
    });
    const invoice = await invoices.generateInvoiceFromJob(
      ownerContext(ownerA),
      jobId,
    );
    expect(invoice.totalMinor).toBe("12500");
  });

  it("only-unpriced parts report INVOICE_UNPRICED_ITEMS, not a zero-amount error", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "COMPLETED");
    const unpriced = await addPart(ownerA, jobId, "Contactor", null);
    await expect(
      invoices.generateInvoiceFromJob(ownerContext(ownerA), jobId),
    ).rejects.toMatchObject({
      code: "INVOICE_UNPRICED_ITEMS",
      data: { itemIds: [unpriced.id] },
    });
  });

  it("an authorized change request with no price blocks invoicing", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "COMPLETED");
    const changeRequest = await addChangeRequest(ownerA, jobId, techA.userId, {
      price: null,
      authorized: true,
    });
    await expect(
      invoices.generateInvoiceFromJob(ownerContext(ownerA), jobId),
    ).rejects.toMatchObject({
      code: "INVOICE_UNPRICED_ITEMS",
      statusCode: 422,
      data: { itemIds: [changeRequest.id] },
    });
    const preview = await invoices.previewInvoiceFromJob(
      ownerContext(ownerA),
      jobId,
    );
    expect(preview.unpricedItems).toEqual([
      { id: changeRequest.id, kind: "AUTHORIZATION", name: "Extra duct work" },
    ]);
    expect(preview.issueable).toBe(false);
  });

  it("completion with unpriced parts succeeds and skips the invoice; pricing then invoices", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "IN_PROGRESS");
    const unpriced = await addPart(ownerA, jobId, "Contactor", null);

    const done = await request(app)
      .post(`/api/v1/jobs/${jobId}/complete`)
      .set(bearer(techA.token))
      .send({ summary: "Replaced contactor", autoInvoice: true });
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe("COMPLETED");
    expect(
      await prisma.invoice.count({
        where: { companyId: ownerA.companyId, jobId },
      }),
    ).toBe(0);

    // Re-completing (idempotent branch) still skips while unpriced.
    const again = await request(app)
      .post(`/api/v1/jobs/${jobId}/complete`)
      .set(bearer(techA.token))
      .send({ summary: "Replaced contactor", autoInvoice: true });
    expect(again.status).toBe(200);
    expect(
      await prisma.invoice.count({
        where: { companyId: ownerA.companyId, jobId },
      }),
    ).toBe(0);

    await prisma.jobPart.update({
      where: { id: unpriced.id },
      data: { unitPriceMinor: 4200n },
    });
    const invoice = await invoices.generateInvoiceFromJob(
      ownerContext(ownerA),
      jobId,
    );
    expect(invoice.totalMinor).toBe("4200");
  });

  it("completion with fully priced parts still auto-invoices (regression)", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "IN_PROGRESS");
    await addPart(ownerA, jobId, "Capacitor", 10000n);
    const done = await request(app)
      .post(`/api/v1/jobs/${jobId}/complete`)
      .set(bearer(techA.token))
      .send({ summary: "Replaced capacitor", autoInvoice: true });
    expect(done.status).toBe(200);
    const invoice = await prisma.invoice.findFirstOrThrow({
      where: { companyId: ownerA.companyId, jobId },
      include: { items: true },
    });
    expect(invoice.totalMinor).toBe(10000n);
    expect(invoice.items).toHaveLength(1);
  });

  it("authorizing an unpriced change request is 409 CHANGE_REQUEST_UNPRICED", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "IN_PROGRESS");
    const unpriced = await addChangeRequest(ownerA, jobId, techA.userId, {
      price: null,
    });
    const res = await request(app)
      .post(`/api/v1/jobs/${jobId}/change-requests/${unpriced.id}/authorize`)
      .set(bearer(ownerA.token))
      .send({ reason: "Customer verbally approved" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("CHANGE_REQUEST_UNPRICED");
    const stored = await prisma.jobChangeRequest.findUniqueOrThrow({
      where: { id: unpriced.id },
    });
    expect(stored.authorizedBy).toBeNull();

    const priced = await addChangeRequest(ownerA, jobId, techA.userId, {
      price: 5400n,
    });
    const ok = await request(app)
      .post(`/api/v1/jobs/${jobId}/change-requests/${priced.id}/authorize`)
      .set(bearer(ownerA.token))
      .send({ reason: "Customer verbally approved" });
    expect(ok.status).toBe(200);
  });

  it("quoting an unpriced change request drafts a 0 placeholder line", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "IN_PROGRESS");
    const unpriced = await addChangeRequest(ownerA, jobId, techA.userId, {
      price: null,
    });
    const res = await request(app)
      .post(`/api/v1/jobs/${jobId}/change-requests/${unpriced.id}/quote`)
      .set(bearer(ownerA.token));
    expect(res.status).toBe(201);
    const quote = await prisma.quote.findFirstOrThrow({
      where: { companyId: ownerA.companyId, jobId, kind: "CHANGE_ORDER" },
      include: { items: true },
    });
    expect(quote.status).toBe("DRAFT");
    expect(quote.items).toHaveLength(1);
    expect(quote.items[0].unitPriceMinor).toBe(0n);
    expect(quote.assumptions).toContain("placeholder");
    const after = await prisma.jobChangeRequest.findUniqueOrThrow({
      where: { id: unpriced.id },
    });
    expect(after.status).toBe("QUOTED");
  });

  it("technicians cannot authorize; other companies get 404", async () => {
    const { jobId } = await createJob(ownerA, techA.userId, "IN_PROGRESS");
    const changeRequest = await addChangeRequest(ownerA, jobId, techA.userId, {
      price: null,
    });
    const asTech = await request(app)
      .post(
        `/api/v1/jobs/${jobId}/change-requests/${changeRequest.id}/authorize`,
      )
      .set(bearer(techA.token))
      .send({ reason: "Customer verbally approved" });
    expect(asTech.status).toBe(403);

    for (const action of ["authorize", "quote"]) {
      const cross = await request(app)
        .post(
          `/api/v1/jobs/${jobId}/change-requests/${changeRequest.id}/${action}`,
        )
        .set(bearer(ownerB.token))
        .send({ reason: "Customer verbally approved" });
      expect(cross.status).toBe(404);
      expect(cross.body.error.code).toBe("RESOURCE_NOT_FOUND");
    }

    await expect(
      invoices.generateInvoiceFromJob(ownerContext(ownerB), jobId),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", statusCode: 404 });
    await expect(
      invoices.previewInvoiceFromJob(ownerContext(ownerB), jobId),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND", statusCode: 404 });
  });
});
